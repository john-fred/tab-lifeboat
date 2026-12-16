// Tab Lifeboat — background service worker
// Snapshots every normal (non-incognito) window: tabs, pinned state, tab groups
// (title, colour, collapsed) and window geometry. Snapshots live in
// chrome.storage.local, which survives browser restarts and OS upgrades.
// Encryption is the default: tab data is sealed with a public key (see crypto.js)
// and only the manager page, unlocked with the passphrase, can read it. Until the
// user sets a passphrase (or explicitly opts out), snapshots stay in memory only.

importScripts('crypto.js');

const KEY = 'snapshots';
const CRYPTO_KEY = 'crypto';
const MAX_UNPROTECTED = 100;   // rolling history of recent changes
const MAX_PROTECTED = 30;      // "kept" snapshots (manual, pre-restart, before big drops)
const STARTUP_GRACE_MS = 20000; // don't auto-save while Chrome is still restoring windows
const SELF = chrome.runtime.getURL('');

let startupAt = 0;
let debounce = null;

// ---------- serialised queue so storage writes never race ----------
let queue = Promise.resolve();
function enqueue(fn) {
  const p = queue.then(fn);
  queue = p.catch(e => console.error('[Tab Lifeboat]', e));
  return p;
}

// ---------- capture ----------
async function capture() {
  const wins = await chrome.windows.getAll({ populate: true, windowTypes: ['normal'] });
  const out = [];
  for (const w of wins) {
    if (w.incognito) continue;
    const groups = await chrome.tabGroups.query({ windowId: w.id });
    const tabs = (w.tabs || [])
      .map(t => ({
        url: t.url || t.pendingUrl || '',
        title: t.title || '',
        pinned: !!t.pinned,
        active: !!t.active,
        groupId: t.groupId ?? -1,
      }))
      .filter(t => t.url && !t.url.startsWith(SELF));
    if (!tabs.length) continue;
    out.push({
      focused: !!w.focused,
      state: w.state,
      left: w.left, top: w.top, width: w.width, height: w.height,
      groups: groups.map(g => ({ id: g.id, title: g.title || '', color: g.color, collapsed: !!g.collapsed })),
      tabs,
    });
  }
  return out;
}

// Group IDs change across restarts, so fingerprint by group title/colour instead.
function fingerprint(windows) {
  return JSON.stringify(windows.map(w => {
    const gmap = new Map(w.groups.map(g => [g.id, g.title + '|' + g.color]));
    return w.tabs.map(t => [t.url, t.pinned ? 1 : 0, gmap.get(t.groupId) || '']);
  }));
}

function stats(windows) {
  let tabCount = 0, groupCount = 0;
  for (const w of windows) { tabCount += w.tabs.length; groupCount += w.groups.length; }
  return { windowCount: windows.length, tabCount, groupCount };
}

// ---------- storage ----------
// Three modes:
//  'encrypted' — an encryption config exists; snapshots are sealed and kept on disk.
//  'plain'     — the user explicitly accepted the risk; snapshots are kept on disk unencrypted.
//  'unset'     — no choice made yet; snapshots are kept ONLY in memory-backed session
//                storage, so nothing unencrypted is ever written to disk by default.
const SETTINGS_KEY = 'settings';
const BUDGET_FRACTION = 0.8; // never use more than 80% of the storage quota

async function getCryptoCfg() {
  return (await chrome.storage.local.get(CRYPTO_KEY))[CRYPTO_KEY] || null;
}
async function getSettings() {
  return (await chrome.storage.local.get(SETTINGS_KEY))[SETTINGS_KEY] || {};
}
async function getMode() {
  if (await getCryptoCfg()) return 'encrypted';
  if ((await getSettings()).plainAck) return 'plain';
  return 'unset';
}
const areaFor = mode => (mode === 'unset' ? chrome.storage.session : chrome.storage.local);

async function loadFrom(area) {
  const s = (await area.get(KEY))[KEY] || [];
  s.sort((a, b) => b.ts - a.ts);
  return s;
}
async function load() { return loadFrom(areaFor(await getMode())); }

const byteSize = v => new TextEncoder().encode(JSON.stringify(v)).length;

function prune(s, quota) {
  s.sort((a, b) => b.ts - a.ts);
  let p = 0, u = 0;
  s = s.filter(x => (x.protected ? ++p <= MAX_PROTECTED : ++u <= MAX_UNPROTECTED));
  // Size backstop: drop the oldest unprotected snapshots (then the oldest kept ones)
  // until we're comfortably inside the quota. The newest snapshot is always kept.
  const budget = quota * BUDGET_FRACTION;
  while (s.length > 1 && byteSize(s) > budget) {
    let i = s.map(x => !x.protected).lastIndexOf(true);
    if (i <= 0) i = s.length - 1;
    s.splice(i, 1);
  }
  return s;
}

async function saveTo(area, s) {
  const quota = area.QUOTA_BYTES || 10 * 1024 * 1024;
  let list = prune(s, quota);
  try {
    await area.set({ [KEY]: list });
  } catch (e) {
    // Quota exceeded despite the budget (e.g. other data): shed a quarter and retry once.
    console.warn('[Tab Lifeboat] storage write failed, pruning harder', e);
    list = list.slice(0, Math.max(1, Math.floor(list.length * 0.75)));
    await area.set({ [KEY]: list });
  }
}
async function save(s) { return saveTo(areaFor(await getMode()), s); }

// Run a change against snapshots in both areas (used for delete/keep, which may
// target older on-disk snapshots while no mode has been chosen yet).
async function mutateAll(fn) {
  for (const area of [chrome.storage.local, chrome.storage.session]) {
    const s = await loadFrom(area);
    if (!s.length) continue;
    fn(s);
    await saveTo(area, s);
  }
}

// Move anything held in memory (from before a choice was made) onto disk in the chosen form.
async function settleIntoLocal(transform) {
  const merged = [...(await loadFrom(chrome.storage.local)), ...(await loadFrom(chrome.storage.session))];
  const seen = new Set();
  const out = [];
  for (const s of merged) {
    if (seen.has(s.id)) continue;
    seen.add(s.id);
    delete s.fp; // legacy v1.0 field that contained URLs
    out.push(await transform(s));
  }
  await saveTo(chrome.storage.local, out);
  await chrome.storage.session.remove(KEY);
  return out;
}

// Put the tab data into a snapshot record: sealed if encryption is on, plain otherwise.
async function attachWindows(snap, windows, cfg) {
  delete snap.fp;
  if (cfg) { snap.enc = await LB.seal(windows, cfg.pub); delete snap.windows; }
  else { snap.windows = windows; delete snap.enc; }
  return snap;
}

// The "has anything changed?" fingerprint is kept only in memory-backed
// session storage, as a hash, so no readable URLs sit on disk.
async function getLastFp() { return (await chrome.storage.session.get('lastFp')).lastFp; }
async function setLastFp(h) { await chrome.storage.session.set({ lastFp: h }); }

// Toolbar badge: a red "!" until the user has chosen how snapshots are stored.
async function updateBadge() {
  const mode = await getMode();
  await chrome.action.setBadgeText({ text: mode === 'unset' ? '!' : '' });
  if (mode === 'unset') await chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
  await chrome.action.setTitle({
    title: mode === 'unset' ? 'Tab Lifeboat – set up encryption to keep snapshots across restarts'
      : mode === 'plain' ? 'Tab Lifeboat – snapshots NOT encrypted'
      : 'Tab Lifeboat – saved sessions',
  });
}

async function openManager() {
  const url = chrome.runtime.getURL('manager.html');
  const [existing] = await chrome.tabs.query({ url });
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
  } else {
    await chrome.tabs.create({ url });
  }
}

function addLabel(snap, text) {
  if (!snap.label) snap.label = text;
  else if (!snap.label.includes(text)) snap.label += ' · ' + text;
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}

// ---------- snapshot ----------
async function takeSnapshot(reason) {
  const windows = await capture();
  const st = stats(windows);
  const snaps = await load();
  const now = Date.now();
  const last = snaps[0];
  const fp = await LB.hash(fingerprint(windows));

  if (reason === 'auto') {
    if (st.tabCount === 0) return null;
    if (last && (await getLastFp()) === fp) { // nothing changed — just note we checked
      last.lastSeen = now;
      await save(snaps);
      return last;
    }
    // Big drop in tabs? Keep the previous state permanently, just in case.
    if (last && last.tabCount >= 5 && st.tabCount < last.tabCount * 0.5) {
      last.protected = true;
      addLabel(last, `kept: tabs dropped ${last.tabCount} → ${st.tabCount}`);
    }
  }

  const snap = {
    id: newId(), ts: now, lastSeen: now, ...st,
    protected: reason === 'manual',
    label: reason === 'manual' ? 'Saved manually' : '',
  };
  await attachWindows(snap, windows, await getCryptoCfg());
  snaps.unshift(snap);
  await save(snaps);
  await setLastFp(fp);
  return snap;
}

// Switch to encrypted storage: seal everything (memory-held and on-disk plain snapshots).
async function encryptExisting() {
  const cfg = await getCryptoCfg();
  if (!cfg) throw new Error('Encryption is not set up');
  let n = 0;
  await settleIntoLocal(async s => {
    if (s.windows) { await attachWindows(s, s.windows, cfg); n++; }
    return s;
  });
  return { encrypted: n };
}

function scheduleSnapshot() {
  clearTimeout(debounce);
  const graceLeft = startupAt ? startupAt + STARTUP_GRACE_MS - Date.now() : 0;
  debounce = setTimeout(() => enqueue(() => takeSnapshot('auto')), Math.max(3000, graceLeft));
}

// On browser start, permanently keep the last state(s) of the previous session.
async function protectPreviousSession() {
  const snaps = await load();
  if (!snaps.length) return;
  const latest = snaps[0];
  latest.protected = true;
  addLabel(latest, 'last session before Chrome restarted');
  // Also keep the biggest snapshot from the hour before that, in case the
  // final one was taken mid-shutdown with some windows already closed.
  const cutoff = (latest.lastSeen || latest.ts) - 60 * 60 * 1000;
  const biggest = snaps.filter(s => s.ts >= cutoff).sort((a, b) => b.tabCount - a.tabCount)[0];
  if (biggest && biggest !== latest && biggest.tabCount > latest.tabCount) {
    biggest.protected = true;
    addLabel(biggest, 'largest in final hour before restart');
  }
  await save(snaps);
}

// ---------- restore ----------
// `wins` comes from the manager page, which has already decrypted it if needed.
async function restore(wins) {
  if (!Array.isArray(wins) || !wins.length) throw new Error('Nothing to restore');

  let opened = 0;
  const failed = [];
  const errors = [];
  let lastWindowId = null;

  for (const w of wins) {
   try {
    // Create a plain focused window first (the most compatible call), then
    // apply size/state separately so a bad geometry can't block the restore.
    const win = await chrome.windows.create({ focused: true });
    lastWindowId = win.id;
    if (w.state === 'maximized' || w.state === 'fullscreen') {
      await chrome.windows.update(win.id, { state: 'maximized' }).catch(e => console.warn('[Tab Lifeboat] maximise', e));
    } else if (w.width && w.height) {
      await chrome.windows.update(win.id, { left: w.left, top: w.top, width: w.width, height: w.height })
        .catch(e => console.warn('[Tab Lifeboat] resize', e));
    }
    const placeholderId = win.tabs?.[0]?.id;

    const groupTabs = new Map();
    let activeId = null;
    for (const t of w.tabs) {
      try {
        const tab = await chrome.tabs.create({ windowId: win.id, url: t.url, pinned: t.pinned, active: false });
        opened++;
        if (t.active) activeId = tab.id;
        if (t.groupId != null && t.groupId !== -1) {
          if (!groupTabs.has(t.groupId)) groupTabs.set(t.groupId, []);
          groupTabs.get(t.groupId).push(tab.id);
        }
      } catch (e) {
        console.warn('[Tab Lifeboat] could not open', t.url, e);
        failed.push(t.url);
      }
    }

    for (const g of w.groups) {
      const ids = groupTabs.get(g.id);
      if (!ids?.length) continue;
      try {
        const gid = await chrome.tabs.group({ tabIds: ids, createProperties: { windowId: win.id } });
        await chrome.tabGroups.update(gid, { title: g.title, color: g.color, collapsed: g.collapsed });
      } catch (e) { console.warn('[Tab Lifeboat] group restore failed', e); }
    }

    if (activeId) await chrome.tabs.update(activeId, { active: true }).catch(() => {});
    if (placeholderId) await chrome.tabs.remove(placeholderId).catch(() => {});
   } catch (e) {
    console.error('[Tab Lifeboat] window restore failed', e);
    errors.push(String(e?.message || e));
   }
  }
  if (lastWindowId) await chrome.windows.update(lastWindowId, { focused: true }).catch(() => {});
  if (!opened && errors.length) throw new Error(errors.join('; '));
  return { opened, failed, errors };
}

// ---------- import ----------
async function importSnapshots(list) {
  if (!Array.isArray(list)) throw new Error('File does not contain a list of snapshots');
  const snaps = await load();
  const cfg = await getCryptoCfg();
  const have = new Set(snaps.map(s => s.id));
  let added = 0;
  for (const s of list) {
    if (!s || !Array.isArray(s.windows) || !s.ts) continue;
    const { windows, enc: _e, fp: _f, ...meta } = s;
    const snap = { ...meta, ...stats(windows), protected: true };
    await attachWindows(snap, windows, cfg);
    if (!snap.id || have.has(snap.id)) snap.id = newId();
    addLabel(snap, 'imported');
    snaps.push(snap);
    have.add(snap.id);
    added++;
  }
  await save(snaps);
  return { added };
}

// ---------- events ----------
chrome.runtime.onStartup.addListener(() => {
  startupAt = Date.now();
  enqueue(protectPreviousSession);
  enqueue(updateBadge);
  scheduleSnapshot();
});

chrome.runtime.onInstalled.addListener(async details => {
  enqueue(() => takeSnapshot('auto'));
  await updateBadge();
  // First install, or an upgrade where no storage choice has been made yet:
  // open the page so the user can set a passphrase (or explicitly opt out).
  if (details.reason === 'install' || (details.reason === 'update' && (await getMode()) === 'unset')) {
    openManager();
  }
});

chrome.alarms.get('periodic', a => {
  if (!a) chrome.alarms.create('periodic', { periodInMinutes: 5 });
});
chrome.alarms.onAlarm.addListener(a => {
  if (a.name === 'periodic') scheduleSnapshot();
});

[
  chrome.tabs.onCreated, chrome.tabs.onRemoved, chrome.tabs.onMoved,
  chrome.tabs.onAttached, chrome.tabs.onDetached,
  chrome.tabGroups.onCreated, chrome.tabGroups.onUpdated,
  chrome.tabGroups.onRemoved, chrome.tabGroups.onMoved,
  chrome.windows.onCreated, chrome.windows.onRemoved,
].forEach(ev => ev.addListener(() => scheduleSnapshot()));

chrome.tabs.onUpdated.addListener((_id, info) => {
  if (info.url || info.pinned !== undefined || info.groupId !== undefined || info.status === 'complete') {
    scheduleSnapshot();
  }
});

chrome.action.onClicked.addListener(() => openManager());
updateBadge().catch(() => {}); // refresh the badge whenever the worker wakes

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const handlers = {
    list: () => enqueue(async () => {
      const mode = await getMode();
      let snapshots = await load();
      if (mode === 'unset') {
        // Show older on-disk snapshots too (from before encryption became the default).
        const ids = new Set(snapshots.map(s => s.id));
        snapshots = [...snapshots, ...(await loadFrom(chrome.storage.local)).filter(s => !ids.has(s.id))]
          .sort((a, b) => b.ts - a.ts);
      }
      return { snapshots, mode, crypto: await getCryptoCfg(), settings: await getSettings() };
    }),
    snapshot: () => enqueue(() => takeSnapshot('manual')),
    restore: () => restore(msg.windows),
    // Turn encryption on (or change passphrase): store the config, then seal everything.
    setCrypto: () => enqueue(async () => {
      const old = await getCryptoCfg();
      if (!msg.cfg?.pub || !msg.cfg?.wrapped) throw new Error('Invalid encryption config');
      if (old && JSON.stringify(old.pub) !== JSON.stringify(msg.cfg.pub)) {
        throw new Error('Encryption is already set up with a different key');
      }
      await chrome.storage.local.set({ [CRYPTO_KEY]: msg.cfg });
      const s = await getSettings();
      delete s.plainAck;
      await chrome.storage.local.set({ [SETTINGS_KEY]: s });
      const r = await encryptExisting();
      await updateBadge();
      return r;
    }),
    // Opt out of encryption. Requires the explicit acknowledgement, and — if
    // snapshots are currently encrypted — their decrypted contents from the
    // (unlocked) manager page, since the background can't decrypt.
    setPlain: () => enqueue(async () => {
      const ack = msg.ack;
      if (!ack?.accepted || !ack.statement || !ack.at) throw new Error('Acknowledgement missing');
      const cfg = await getCryptoCfg();
      const plain = new Map((msg.decrypted || []).map(d => [d.id, d.windows]));
      if (cfg) {
        const encrypted = (await loadFrom(chrome.storage.local)).filter(s => s.enc);
        const missing = encrypted.filter(s => !plain.has(s.id));
        if (missing.length) throw new Error(`Unlock first: ${missing.length} snapshots could not be decrypted`);
      }
      await chrome.storage.local.set({ [SETTINGS_KEY]: { ...(await getSettings()), plainAck: ack } });
      await chrome.storage.local.remove(CRYPTO_KEY);
      await settleIntoLocal(async s => {
        if (s.enc) { s.windows = plain.get(s.id); delete s.enc; }
        return s;
      });
      await updateBadge();
      return { ok: true };
    }),
    // Forgotten passphrase: delete the encrypted snapshots and ask again how to store them.
    resetCrypto: () => enqueue(async () => {
      const keep = (await loadFrom(chrome.storage.local)).filter(s => !s.enc);
      await chrome.storage.local.remove(CRYPTO_KEY);
      await chrome.storage.local.remove(KEY);
      await chrome.storage.session.set({ [KEY]: keep });
      await chrome.storage.session.remove('lastFp');
      await updateBadge();
      return takeSnapshot('auto');
    }),
    remove: () => enqueue(() => mutateAll(s => {
      const i = s.findIndex(x => x.id === msg.id);
      if (i >= 0) s.splice(i, 1);
    })),
    protect: () => enqueue(() => mutateAll(s => {
      const x = s.find(y => y.id === msg.id);
      if (x) x.protected = !!msg.value;
    })),
    import: () => enqueue(() => importSnapshots(msg.data)),
  };
  const h = handlers[msg?.type];
  if (!h) return;
  h().then(result => sendResponse({ ok: true, result }), e => sendResponse({ ok: false, error: String(e?.message || e) }));
  return true;
});
