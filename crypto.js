// Tab Lifeboat — encryption helpers, shared by the background worker and the manager page.
//
// Design: an ECDH P-256 key pair is created when encryption is set up.
//  - The PUBLIC key is stored as-is, so the background can encrypt new snapshots
//    at any time without the passphrase.
//  - The PRIVATE key is encrypted (AES-GCM) with a key derived from the user's
//    passphrase (PBKDF2-SHA256, 600k iterations). It's only ever unwrapped in
//    memory on the manager page, for reading/restoring.
//  - Each snapshot is gzip-compressed, then sealed with a fresh ephemeral ECDH
//    key + AES-GCM. Compression keeps storage well inside Chrome's standard
//    10 MB extension quota, so no "unlimitedStorage" permission is needed.
const LB = (() => {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const ECDH = { name: 'ECDH', namedCurve: 'P-256' };
  const ITER = 600000;

  const b64 = buf => {
    const b = new Uint8Array(buf);
    let s = '';
    for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
    return btoa(s);
  };
  const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

  async function pipe(bytes, stream) {
    const w = stream.writable.getWriter();
    w.write(bytes);
    w.close();
    return new Uint8Array(await new Response(stream.readable).arrayBuffer());
  }
  const gzip = bytes => pipe(bytes, new CompressionStream('gzip'));
  const gunzip = bytes => pipe(bytes, new DecompressionStream('gzip'));

  async function passKey(pass, salt, iterations) {
    const base = await crypto.subtle.importKey('raw', enc.encode(pass), 'PBKDF2', false, ['deriveKey']);
    return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
  }

  async function wrapPrivate(pkcs8, pass) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const k = await passKey(pass, salt, ITER);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, pkcs8);
    return { salt: b64(salt), iter: ITER, iv: b64(iv), wrapped: b64(ct) };
  }

  // Create a new key pair protected by `pass`. Returns the config to store.
  async function setup(pass) {
    const kp = await crypto.subtle.generateKey(ECDH, true, ['deriveKey']);
    const pub = await crypto.subtle.exportKey('jwk', kp.publicKey);
    const pkcs8 = await crypto.subtle.exportKey('pkcs8', kp.privateKey);
    return { v: 1, pub, ...(await wrapPrivate(pkcs8, pass)) };
  }

  // Returns the private CryptoKey, or throws 'Wrong passphrase'.
  async function unlock(cfg, pass) {
    const k = await passKey(pass, unb64(cfg.salt), cfg.iter);
    let pkcs8;
    try { pkcs8 = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(cfg.iv) }, k, unb64(cfg.wrapped)); }
    catch { throw new Error('Wrong passphrase'); }
    return crypto.subtle.importKey('pkcs8', pkcs8, ECDH, true, ['deriveKey']);
  }

  // Re-protect the same private key with a new passphrase.
  async function rewrap(cfg, privKey, newPass) {
    const pkcs8 = await crypto.subtle.exportKey('pkcs8', privKey);
    return { v: 1, pub: cfg.pub, ...(await wrapPrivate(pkcs8, newPass)) };
  }

  async function seal(obj, pubJwk) {
    const pub = await crypto.subtle.importKey('jwk', pubJwk, ECDH, false, []);
    const eph = await crypto.subtle.generateKey(ECDH, true, ['deriveKey']);
    const key = await crypto.subtle.deriveKey({ name: 'ECDH', public: pub }, eph.privateKey,
      { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const packed = await gzip(enc.encode(JSON.stringify(obj)));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, packed);
    return { z: 1, epk: await crypto.subtle.exportKey('jwk', eph.publicKey), iv: b64(iv), ct: b64(ct) };
  }

  async function open(sealed, privKey) {
    const epk = await crypto.subtle.importKey('jwk', sealed.epk, ECDH, false, []);
    const key = await crypto.subtle.deriveKey({ name: 'ECDH', public: epk }, privKey,
      { name: 'AES-GCM', length: 256 }, false, ['decrypt']);
    let pt = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(sealed.iv) }, key, unb64(sealed.ct)));
    if (sealed.z) pt = await gunzip(pt); // older snapshots (pre-1.2) weren't compressed
    return JSON.parse(dec.decode(pt));
  }

  async function hash(text) {
    return b64(await crypto.subtle.digest('SHA-256', enc.encode(text)));
  }

  return { setup, unlock, rewrap, seal, open, hash };
})();
