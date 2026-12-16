// Tab Lifeboat — manager page
const COLORS = {
  grey: '#5f6368', blue: '#1a73e8', red: '#d93025', yellow: '#e37400', green: '#188038',
  pink: '#d01884', purple: '#9334e6', cyan: '#007b83', orange: '#fa903e',
};
const open = new Set();
let snapshots = [];
let cryptoCfg = null;   // stored encryption config (public key + passphrase-wrapped private key)
let privKey = null;     // unwrapped private key — lives only in this page's memory
const plain = new Map(); // snapshot id -> decrypted windows (memory only)

function el(tag, attrs = {}, ...kids) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
    else if (v !== undefined && v !== null) n.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) n.append(k.nodeType ? k : document.createTextNode(String(k)));
  return n;
}

function send(msg) {
  return new Promise((resolve, reject) =>
    chrome.runtime.sendMessage(msg, r => (r?.ok ? resolve(r.result) : reject(new Error(r?.error || 'No response')))));
}

let statusTimer;
function toast(text) {
  const s = document.getElementById('status');
  s.textContent = text;
  s.classList.add('show');
  clearTimeout(statusTimer);
  statusTimer = setTimeout(() => s.classList.remove('show'), 3500);
}

function ago(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}
const fmt = ts => new Date(ts).toLocaleString(undefined, { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

function favicon(url) {
  const u = new URL(chrome.runtime.getURL('/_favicon/'));
  u.searchParams.set('pageUrl', url);
  u.searchParams.set('size', '16');
  return u.toString();
}

function download(name, data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = el('a', { href: URL.createObjectURL(blob), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
const stamp = ts => new Date(ts).toISOString().slice(0, 16).replace(/[:T]/g, '-');

// ---------- decryption ----------
const isLocked = () => !!cryptoCfg && !privKey;

async function getWindows(snap) {
  if (snap.windows) return snap.windows;
  if (plain.has(snap.id)) return plain.get(snap.id);
  if (!privKey) throw new Error('locked');
  const w = await LB.open(snap.enc, privKey);
  plain.set(snap.id, w);
  return w;
}

// Returns the tab data, or null (with a prompt to unlock) if the page is locked.
async function windowsOrAsk(snap) {
  if (!snap.windows && !privKey) {
    toast('Enter your passphrase at the top to unlock first');
    document.getElementById('pass')?.focus();
    return null;
  }
  try { return await getWindows(snap); }
  catch (e) { alert('Could not decrypt this snapshot: ' + e.message); return null; }
}

// Plain-text copy for Export (behaves exactly as before encryption existed).
async function exportable(snap) {
  const { enc: _e, fp: _f, ...meta } = snap;
  return { ...meta, windows: await getWindows(snap) };
}

// ---------- restore ----------
const recentRestores = new Map();
let restoring = false;

async function doRestore(snap, windowIdx) {
  if (restoring) return;
  const all = await windowsOrAsk(snap);
  if (!all) return;
  const wins = windowIdx ? windowIdx.map(i => all[i]).filter(Boolean) : all;
  const n = wins.reduce((a, w) => a + w.tabs.length, 0);
  const key = snap.id + ':' + (windowIdx ? windowIdx.join(',') : 'all');
  const prev = recentRestores.get(key);
  if (prev && Date.now() - prev < 10 * 60 * 1000) {
    if (!confirm(`You already restored this ${ago(prev)}. Open another copy (${plural(n, 'tab')})?`)) return;
  } else if (n > 40 && !confirm(`This will open ${n} tabs. Continue?`)) return;
  restoring = true;
  document.body.style.cursor = 'progress';
  toast('Restoring…');
  try {
    const r = await send({ type: 'restore', windows: wins });
    const problems = [];
    if (r.failed.length) problems.push(`${plural(r.failed.length, 'tab')} couldn't be opened:\n` + r.failed.slice(0, 10).join('\n'));
    if (r.errors?.length) problems.push('Errors: ' + r.errors.join('; '));
    if (r.opened) recentRestores.set(key, Date.now());
    toast(`Restored ${plural(r.opened, 'tab')} into a new window`);
    if (problems.length || r.opened === 0) alert(`Tab Lifeboat restored ${plural(r.opened, 'tab')}.\n\n` + problems.join('\n\n'));
  } catch (e) {
    alert('Tab Lifeboat: restore failed.\n\n' + e.message);
  } finally {
    restoring = false;
    document.body.style.cursor = '';
  }
}

// ---------- lock bar ----------
function passField(id, placeholder) {
  return el('input', { type: 'password', id, placeholder, autocomplete: 'new-password' });
}
const val = id => document.getElementById(id).value;

const RISK_STATEMENT = 'I know I could be taking a risk here, and I take utter and full responsibility ' +
  'for storing my saved tabs unencrypted on this computer.';
const RISK_PHRASE = 'I ACCEPT THE RISK';
let storeMode = 'unset';   // 'unset' | 'encrypted' | 'plain' (from the background)
let settings = {};
let lockbarFor = null;     // which storeMode the lock bar was last drawn for

function renderLockbar(view) {
  const bar = document.getElementById('lockbar');
  bar.className = '';
  bar.replaceChildren();
  lockbarFor = storeMode;

  // ----- explicit opt-out of encryption, with the big warning -----
  if (view === 'optout') {
    if (isLocked()) {
      toast('Unlock with your passphrase first, so your snapshots can be decrypted');
      return renderLockbar();
    }
    bar.className = 'danger-box';
    const tick = el('input', { type: 'checkbox', id: 'riskTick' });
    const phrase = el('input', { type: 'text', id: 'riskPhrase', placeholder: RISK_PHRASE, autocomplete: 'off', spellcheck: 'false' });
    const go = el('button', { class: 'danger-solid', disabled: '' }, 'Turn off encryption');
    const check = () => { go.disabled = !(tick.checked && phrase.value.trim().toUpperCase() === RISK_PHRASE); };
    tick.addEventListener('change', check);
    phrase.addEventListener('input', check);
    go.addEventListener('click', async () => {
      if (go.disabled) return;
      try {
        go.disabled = true;
        const decrypted = [];
        for (const s of snapshots) if (s.enc) decrypted.push({ id: s.id, windows: await getWindows(s) });
        await send({
          type: 'setPlain', decrypted,
          ack: { accepted: true, statement: RISK_STATEMENT, at: Date.now() },
        });
        cryptoCfg = null; privKey = null; plain.clear();
        storeMode = 'plain';
        toast('Encryption turned off');
        await refresh();
        renderLockbar();
      } catch (e) { alert('Could not turn off encryption: ' + e.message); check(); }
    });
    bar.append(
      el('h2', {}, '⚠️ Store your saved tabs without encryption?'),
      el('p', {}, 'If you continue, every web address, page title and tab group name Tab Lifeboat saves will be stored on this computer in ',
        el('strong', {}, 'plain, readable text'), '. That can include:'),
      el('ul', { class: 'risk' },
        el('li', {}, 'links to internal tools, customer or company records, and confidential documents'),
        el('li', {}, 'sign-in or password-reset links that contain access tokens'),
        el('li', {}, 'a detailed history of what you had open, going back weeks')),
      el('p', {}, 'Anyone or anything that can read this computer’s files, its backups or your Chrome profile — including malware — could read them. ',
        'This may also go against your organisation’s security policy.'),
      el('label', { class: 'tick' }, tick, ' ', RISK_STATEMENT),
      el('div', { class: 'row' },
        el('span', {}, 'Type ', el('code', {}, RISK_PHRASE), ' to confirm:'),
        phrase),
      el('div', { class: 'row', style: 'margin-top:12px' },
        el('button', { class: 'primary', onclick: () => renderLockbar() }, 'Keep encryption (recommended)'),
        el('span', { class: 'spacer' }),
        go));
    return;
  }

  // ----- choose / change a passphrase -----
  if (view === 'setup' || view === 'change' || storeMode === 'unset') {
    const changing = view === 'change';
    const firstTime = storeMode === 'unset';
    const submit = async () => {
      const a = val('pass1'), b = val('pass2');
      if (a.length < 10) return alert('Please use at least 10 characters.');
      if (a !== b) return alert("The two passphrases don't match.");
      try {
        toast(changing ? 'Changing passphrase…' : 'Encrypting your snapshots…');
        const cfg = changing ? await LB.rewrap(cryptoCfg, privKey, a) : await LB.setup(a);
        const r = await send({ type: 'setCrypto', cfg });
        cryptoCfg = cfg;
        storeMode = 'encrypted';
        if (!changing) privKey = await LB.unlock(cfg, a);
        toast(changing ? 'Passphrase changed' : `Encryption on — ${plural(r.encrypted, 'snapshot')} encrypted`);
        await refresh();
        renderLockbar();
      } catch (e) { alert('Could not ' + (changing ? 'change passphrase' : 'set up encryption') + ': ' + e.message); }
    };
    const p2 = passField('pass2', 'Type it again');
    p2.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
    if (firstTime) bar.className = 'setup-box';
    bar.append(
      firstTime ? el('h2', {}, '🔒 Choose a passphrase to protect your saved tabs') : null,
      firstTime ? el('p', {},
        'Tab Lifeboat encrypts everything it saves. Until you choose a passphrase, snapshots are only kept in memory and ',
        el('strong', {}, 'won’t survive a Chrome restart'), '.') : null,
      el('div', { class: 'row' },
        firstTime ? null : el('strong', {}, changing ? 'New passphrase' : 'Choose a passphrase'),
        passField('pass1', 'Passphrase'), p2,
        el('button', { class: 'small primary', onclick: submit }, changing ? 'Change' : 'Encrypt'),
        firstTime ? null : el('button', { class: 'small', onclick: () => renderLockbar() }, 'Cancel')),
      el('div', { class: 'note' },
        'Saving carries on automatically without it — you only need it to view or restore snapshots. ',
        el('strong', {}, "If you forget it, encrypted snapshots can't be recovered"), ', so keep it in your password manager.'),
      firstTime ? el('div', { class: 'note' },
        el('button', { class: 'linkish', onclick: () => renderLockbar('optout') }, 'Store snapshots without encryption instead…')) : null);
    setTimeout(() => document.getElementById('pass1')?.focus(), 0);
    return;
  }

  // ----- encryption deliberately turned off -----
  if (storeMode === 'plain') {
    bar.className = 'danger-box';
    const when = settings.plainAck?.at ? ` on ${fmt(settings.plainAck.at)}` : '';
    bar.append(el('div', { class: 'row' },
      el('span', {}, el('strong', {}, '⚠️ Encryption is OFF. '),
        `Your saved tabs are stored unencrypted. You accepted the risk${when}.`),
      el('span', { class: 'spacer' }),
      el('button', { class: 'small primary', onclick: () => renderLockbar('setup') }, 'Turn encryption on')));
    return;
  }

  // ----- encrypted & locked -----
  if (isLocked()) {
    const submit = async () => {
      try {
        privKey = await LB.unlock(cryptoCfg, val('pass'));
        renderLockbar();
        render();
      } catch (e) { toast(e.message); document.getElementById('pass').select(); }
    };
    const input = passField('pass', 'Passphrase');
    input.setAttribute('autocomplete', 'current-password');
    input.addEventListener('keydown', e => { if (e.key === 'Enter') submit(); });
    bar.append(
      el('div', { class: 'row' },
        el('span', {}, '🔒 Snapshots are encrypted.'),
        input,
        el('button', { class: 'small primary', onclick: submit }, 'Unlock')),
      el('div', { class: 'note' },
        el('button', {
          class: 'linkish',
          onclick: async () => {
            if (!confirm("Forgotten your passphrase?\n\nThis permanently deletes all encrypted snapshots, and you'll be asked to set up storage again. It can't be undone.")) return;
            await send({ type: 'resetCrypto' });
            cryptoCfg = null; privKey = null; plain.clear();
            await refresh();
            renderLockbar();
            toast('Encrypted snapshots deleted');
          },
        }, 'Forgotten passphrase?')));
    setTimeout(() => input.focus(), 0);
    return;
  }

  // ----- encrypted & unlocked -----
  bar.append(el('div', { class: 'row' },
    el('span', {}, '🔓 Encrypted · unlocked on this page only'),
    el('span', { class: 'spacer' }),
    el('button', { class: 'small', onclick: () => renderLockbar('change') }, 'Change passphrase'),
    el('button', { class: 'small', onclick: () => renderLockbar('optout') }, 'Turn off encryption…'),
    el('button', {
      class: 'small',
      onclick: () => { privKey = null; plain.clear(); open.clear(); renderLockbar(); render(); },
    }, 'Lock')));
}

// ---------- snapshot list ----------
function tabItem(t) {
  return el('li', {},
    el('img', { src: favicon(t.url), alt: '' }),
    t.pinned ? el('span', { class: 'pin' }, '📌') : null,
    el('a', { href: t.url, target: '_blank', title: t.url }, t.title || t.url));
}

function renderWindow(snap, w, i) {
  const byGroup = new Map();
  const loose = [];
  for (const t of w.tabs) {
    if (t.groupId !== -1 && w.groups.some(g => g.id === t.groupId)) {
      if (!byGroup.has(t.groupId)) byGroup.set(t.groupId, []);
      byGroup.get(t.groupId).push(t);
    } else loose.push(t);
  }
  return el('div', { class: 'win' },
    el('h3', {},
      `Window ${i + 1} — ${plural(w.tabs.length, 'tab')}, ${plural(w.groups.length, 'group')}`,
      el('button', { class: 'small', onclick: () => doRestore(snap, [i]) }, 'Restore this window')),
    w.groups.map(g => el('div', { class: 'group' },
      el('span', { class: 'chip', style: `background:${COLORS[g.color] || COLORS.grey}` }, g.title || '(untitled group)'),
      el('ul', {}, (byGroup.get(g.id) || []).map(tabItem)))),
    loose.length ? el('ul', {}, loose.map(tabItem)) : null);
}

function renderCard(snap) {
  const wins = snap.windows || plain.get(snap.id);
  const expanded = open.has(snap.id) && wins;
  const card = el('div', { class: 'card' + (snap.protected ? ' kept' : '') },
    el('div', { class: 'row' },
      snap.enc ? el('span', { title: 'Encrypted' }, '🔒') : null,
      el('span', { class: 'when', title: fmt(snap.ts) }, fmt(snap.ts)),
      el('span', { class: 'meta' },
        `· ${plural(snap.windowCount, 'window')}, ${plural(snap.tabCount, 'tab')}, ${plural(snap.groupCount, 'group')}` +
        (snap.lastSeen && snap.lastSeen - snap.ts > 60000 ? ` · unchanged until ${ago(snap.lastSeen)}` : '')),
      snap.label ? el('span', { class: 'label' }, snap.label) : null,
      el('span', { class: 'spacer' }),
      el('button', { class: 'small primary', onclick: () => doRestore(snap) }, 'Restore all'),
      el('button', {
        class: 'small',
        onclick: async () => {
          if (expanded) { open.delete(snap.id); return render(); }
          if (await windowsOrAsk(snap)) { open.add(snap.id); render(); }
        },
      }, expanded ? 'Hide tabs' : 'Show tabs'),
      el('button', {
        class: 'small', title: 'Kept snapshots are never rotated out automatically',
        onclick: async () => { await send({ type: 'protect', id: snap.id, value: !snap.protected }); refresh(); },
      }, snap.protected ? 'Unkeep' : 'Keep'),
      el('button', {
        class: 'small',
        onclick: async () => {
          if (!(await windowsOrAsk(snap))) return;
          download(`tab-lifeboat-${stamp(snap.ts)}.json`, [await exportable(snap)]);
        },
      }, 'Export'),
      el('button', {
        class: 'small danger',
        onclick: async () => { if (confirm('Delete this snapshot?')) { await send({ type: 'remove', id: snap.id }); refresh(); } },
      }, 'Delete')));
  if (expanded) wins.forEach((w, i) => card.append(renderWindow(snap, w, i)));
  return card;
}

function render() {
  const list = document.getElementById('list');
  list.replaceChildren();
  const kept = snapshots.filter(s => s.protected).length;
  const latest = snapshots[0];
  document.getElementById('summary').textContent = latest
    ? `Auto-saving whenever tabs change. Last checked ${ago(latest.lastSeen || latest.ts)}. ` +
      `${plural(snapshots.length, 'snapshot')} stored (${kept} kept permanently).`
    : 'No snapshots yet — one will be taken shortly.';
  if (!snapshots.length) list.append(el('div', { class: 'empty' }, 'Nothing saved yet.'));
  snapshots.forEach(s => list.append(renderCard(s)));
}

async function refresh() {
  const r = await send({ type: 'list' });
  snapshots = r.snapshots;
  cryptoCfg = r.crypto;
  settings = r.settings || {};
  storeMode = r.mode;
  if (!cryptoCfg) privKey = null;
  // Redraw the lock bar only if the storage mode changed (e.g. in another tab),
  // so we never wipe a passphrase someone is half-way through typing.
  if (lockbarFor !== null && lockbarFor !== storeMode) renderLockbar();
  render();
}

// ---------- header buttons ----------
document.getElementById('saveNow').onclick = async () => {
  await send({ type: 'snapshot' });
  toast('Snapshot saved and kept');
  refresh();
};
document.getElementById('exportAll').onclick = async () => {
  if (snapshots.some(s => s.enc) && !privKey) {
    toast('Enter your passphrase at the top to unlock first');
    return document.getElementById('pass')?.focus();
  }
  try {
    const all = [];
    for (const s of snapshots) all.push(await exportable(s));
    download(`tab-lifeboat-all-${stamp(Date.now())}.json`, all);
  } catch (e) { alert('Export failed: ' + e.message); }
};
document.getElementById('importBtn').onclick = () => document.getElementById('importFile').click();
document.getElementById('importFile').onchange = async e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  try {
    const r = await send({ type: 'import', data: JSON.parse(await f.text()) });
    toast(`Imported ${plural(r.added, 'snapshot')}`);
    refresh();
  } catch (err) { toast('Import failed: ' + err.message); }
};

chrome.storage.onChanged.addListener((changes, area) => {
  if ((area === 'local' || area === 'session') && (changes.snapshots || changes.crypto || changes.settings)) refresh();
});
setInterval(render, 60000);

(async () => {
  await refresh();
  renderLockbar();
})();
