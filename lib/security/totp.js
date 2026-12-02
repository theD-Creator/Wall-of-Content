'use strict';
/**
 * Einmal-Codes aus einer Authenticator-App (TOTP, RFC 6238 / HOTP RFC 4226):
 * HMAC-SHA1, 30 Sekunden, 6 Ziffern – kompatibel mit Google Authenticator, Microsoft Authenticator,
 * 1Password, Apple-Passwörter usw. Implementiert mit Node-crypto (HMAC), geprüft gegen die Testwerte aus RFC 6238.
 */
const crypto = require('crypto');

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const s = String(str).toUpperCase().replace(/[^A-Z2-7]/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of s) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

function hotp(secret, counter, digits = 6, algo = 'sha1') {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac(algo, secret).update(msg).digest();
  const off = h[h.length - 1] & 15;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** digits).padStart(digits, '0');
}
const STEP = 30;
const counterAt = (ms) => Math.floor(ms / 1000 / STEP);

function newSecret() { return base32Encode(crypto.randomBytes(20)); }

/**
 * Prüft einen Code (±1 Zeitfenster gegen Uhrabweichung). Gibt den benutzten Zähler zurück oder null.
 * lastCounter verhindert, dass derselbe Code zweimal benutzt wird (Replay).
 */
function verify(secretB32, code, { lastCounter = -1, now = Date.now() } = {}) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const secret = base32Decode(secretB32);
  const base = counterAt(now);
  for (const d of [0, -1, 1]) {
    const ctr = base + d;
    if (ctr <= lastCounter) continue;
    const want = Buffer.from(hotp(secret, ctr));
    if (crypto.timingSafeEqual(want, Buffer.from(c))) return ctr;
  }
  return null;
}

function otpauthUrl({ secret, account, issuer = 'Wall of Content' }) {
  const label = encodeURIComponent(`${issuer}:${account}`);
  return `otpauth://totp/${label}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

module.exports = { newSecret, verify, otpauthUrl, hotp, base32Encode, base32Decode, counterAt };
