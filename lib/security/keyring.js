'use strict';
/**
 * Schlüsselring für die Verschlüsselung im Ruhezustand (AES-256-GCM, Node-crypto – keine Eigenbau-Kryptografie).
 *
 * Die Schlüssel liegen GETRENNT von den Daten:
 *   - macOS: im Schlüsselbund (Keychain) des angemeldeten Benutzers, Dienst „Wall of Content“
 *   - sonst bzw. als Rückfall: Datei <Schlüsselordner>/keyring.json (nur für den Benutzer lesbar, 0600)
 *     Schlüsselordner = WOC_KEY_DIR oder ~/.wall-of-content-schluessel
 * Der Datenordner (~/Wall of Content Daten) enthält nur verschlüsselte Daten – wer ihn kopiert, kann ohne
 * Schlüssel nichts lesen.
 *
 * Inhalt des Schlüsselrings:
 *   keys[]        Datenschlüssel (32 Byte) mit ID; der neueste verschlüsselt, ältere bleiben zum Entschlüsseln
 *   auditToken    geheimes Token, mit dem nur dieser Server ins Supabase-Sicherheitsprotokoll schreiben darf
 *   installation  zufällige ID dieser Installation
 *
 * Rotation: rotate() erzeugt einen neuen Datenschlüssel; Daten werden danach mit ihm neu verschlüsselt.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const SERVICE = 'Wall of Content';
const ACCOUNT = 'keyring';
const MAGIC = 'woc-enc';

function keyDir() {
  return path.resolve(process.env.WOC_KEY_DIR || path.join(os.homedir(), '.wall-of-content-schluessel'));
}

/* ---------- Ablage: macOS-Schlüsselbund oder Datei ---------- */
const useKeychain = () => process.platform === 'darwin' && process.env.WOC_KEYSTORE !== 'file' && !process.env.WOC_KEY_DIR;

function keychainRead() {
  try {
    return execFileSync('security', ['find-generic-password', '-s', SERVICE, '-a', ACCOUNT, '-w'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 10000 }).toString().trim() || null;
  } catch { return null; }
}
function keychainWrite(text) {
  try {
    // -U: vorhandenen Eintrag aktualisieren
    execFileSync('security', ['add-generic-password', '-U', '-s', SERVICE, '-a', ACCOUNT, '-w', text], { stdio: 'ignore', timeout: 10000 });
    return keychainRead() === text;
  } catch { return false; }
}
function fileRead() {
  try { return fs.readFileSync(path.join(keyDir(), 'keyring.json'), 'utf8'); } catch { return null; }
}
function fileWrite(text) {
  const dir = keyDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch { /* Windows */ }
  const file = path.join(dir, 'keyring.json');
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
}

class Keyring {
  constructor() {
    this.store = null;
    this.data = null;
  }

  /** Lädt den Schlüsselring oder legt ihn beim allerersten Start an. */
  load({ create = true } = {}) {
    let text = null;
    if (useKeychain()) { text = keychainRead(); if (text) this.store = 'macOS-Schlüsselbund'; }
    if (!text) { text = fileRead(); if (text) this.store = 'Datei ' + path.join(keyDir(), 'keyring.json'); }
    if (text) {
      this.data = JSON.parse(Buffer.from(text, 'base64').toString('utf8'));
      return this;
    }
    if (!create) throw new Error('Kein Schlüsselring gefunden');
    this.data = {
      v: 1,
      installation: crypto.randomUUID(),
      keys: [{ id: crypto.randomBytes(4).toString('hex'), key: crypto.randomBytes(32).toString('base64'), created: Date.now() }],
      auditToken: crypto.randomBytes(32).toString('base64url'),
      created: Date.now(),
    };
    this.persist();
    return this;
  }

  persist() {
    const text = Buffer.from(JSON.stringify(this.data), 'utf8').toString('base64');
    if (useKeychain() && keychainWrite(text)) { this.store = 'macOS-Schlüsselbund'; return; }
    fileWrite(text);
    this.store = 'Datei ' + path.join(keyDir(), 'keyring.json');
  }

  get current() { return this.data.keys[this.data.keys.length - 1]; }
  keyById(id) {
    const k = this.data.keys.find((x) => x.id === id);
    return k ? Buffer.from(k.key, 'base64') : null;
  }
  get auditToken() { return this.data.auditToken; }
  get installation() { return this.data.installation; }
  get lastRotation() { return this.current.created; }

  /** Neuer Datenschlüssel; alte bleiben zum Entschlüsseln älterer Daten erhalten. */
  rotate() {
    this.data.keys.push({ id: crypto.randomBytes(4).toString('hex'), key: crypto.randomBytes(32).toString('base64'), created: Date.now() });
    this.persist();
    return this.current.id;
  }

  /** Beliebige Einstellung im Schlüsselring (z. B. Supabase-Adresse), nie im Datenordner. */
  setExtra(name, value) {
    this.data.extra = { ...(this.data.extra || {}), [name]: value };
    this.persist();
  }
  extra(name) { return (this.data.extra || {})[name]; }

  /* ---------- AES-256-GCM ---------- */
  encrypt(plain, aad = MAGIC) {
    const k = this.current;
    const iv = crypto.randomBytes(12);
    const c = crypto.createCipheriv('aes-256-gcm', Buffer.from(k.key, 'base64'), iv);
    c.setAAD(Buffer.from(aad));
    const ct = Buffer.concat([c.update(Buffer.isBuffer(plain) ? plain : Buffer.from(String(plain), 'utf8')), c.final()]);
    return { [MAGIC]: 1, kid: k.id, iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), ct: ct.toString('base64') };
  }
  decrypt(box, aad = MAGIC) {
    const key = this.keyById(box.kid);
    if (!key) throw new Error(`Schlüssel ${box.kid} fehlt – Daten können nicht entschlüsselt werden`);
    const d = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(box.iv, 'base64'));
    d.setAAD(Buffer.from(aad));
    d.setAuthTag(Buffer.from(box.tag, 'base64'));
    return Buffer.concat([d.update(Buffer.from(box.ct, 'base64')), d.final()]);
  }
}

const isEncrypted = (obj) => !!obj && typeof obj === 'object' && obj[MAGIC] === 1 && typeof obj.ct === 'string';

/* ---------- Passwort-basierte Verschlüsselung für Sicherungsdateien (scrypt + AES-256-GCM) ---------- */
const BACKUP_MAGIC = Buffer.from('WOCBAK01');
const SCRYPT = { N: 1 << 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

function backupKey(password, salt) {
  return crypto.scryptSync(String(password).normalize('NFKC'), salt, 32, SCRYPT);
}
/** Kopf einer verschlüsselten Sicherung: MAGIC | salt(16) | iv(12); am Ende folgt der GCM-Tag (16). */
function backupCipher(password) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', backupKey(password, salt), iv);
  cipher.setAAD(BACKUP_MAGIC);
  return { header: Buffer.concat([BACKUP_MAGIC, salt, iv]), cipher };
}
function backupDecipher(password, header, tag) {
  if (header.length !== 36 || !header.subarray(0, 8).equals(BACKUP_MAGIC)) throw new Error('Keine verschlüsselte Wall-of-Content-Sicherung');
  const d = crypto.createDecipheriv('aes-256-gcm', backupKey(password, header.subarray(8, 24)), header.subarray(24, 36));
  d.setAAD(BACKUP_MAGIC);
  d.setAuthTag(tag);
  return d;
}

module.exports = { Keyring, isEncrypted, keyDir, backupCipher, backupDecipher, BACKUP_MAGIC, MAGIC };
