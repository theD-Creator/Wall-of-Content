'use strict';
/* Hilfen für die Sicherheitstests: echten Server in einem Wegwerf-Ordner starten, HTTP-Client mit Cookies. */
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const totp = require('../lib/security/totp');

const ROOT = path.join(__dirname, '..');

function freePort() {
  return new Promise((resolve) => {
    const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function startServer(dirs) {
  const data = (dirs && dirs.data) || fs.mkdtempSync(path.join(os.tmpdir(), 'woc-test-data-'));
  const keys = (dirs && dirs.keys) || fs.mkdtempSync(path.join(os.tmpdir(), 'woc-test-keys-'));
  const port = await freePort();
  const httpsPort = await freePort();
  const env = {
    ...process.env, DATA_DIR: data, WOC_KEY_DIR: keys, PORT: String(port), HTTPS_PORT: String(httpsPort), RTMP_PORT: '0',
    WOC_NO_SUPERVISOR: '1', ALERT_SMTP_URL: '', ALERT_EMAIL_TO: '', SUPABASE_URL: '', SUPABASE_PUBLISHABLE_KEY: '',
  };
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(base + '/api/state'); if (r.ok) break; } catch { /* startet noch */ }
    await new Promise((r) => setTimeout(r, 150));
    if (child.exitCode !== null) throw new Error('Server beendet:\n' + log);
  }
  return {
    base, port, httpsPort, data, keys, child, log: () => log,
    stop: () => new Promise((r) => { if (child.exitCode !== null) return r(); child.once('exit', r); child.kill('SIGTERM'); }),
  };
}

class Client {
  constructor(base, headers = {}) { this.base = base; this.jar = new Map(); this.headers = headers; }
  cookieHeader() { return [...this.jar].map(([k, v]) => `${k}=${v}`).join('; '); }
  async req(method, url, body, headers = {}) {
    const h = { Origin: this.base, ...this.headers, ...headers };
    if (this.jar.size) h.Cookie = this.cookieHeader();
    let payload = body;
    if (body !== undefined && !Buffer.isBuffer(body) && typeof body !== 'string') { payload = JSON.stringify(body); h['Content-Type'] ||= 'application/json'; }
    const res = await fetch(this.base + url, { method, headers: h, body: payload, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) {
      const [kv, ...attrs] = c.split(';');
      const i = kv.indexOf('=');
      const k = kv.slice(0, i).trim();
      const v = kv.slice(i + 1).trim();
      if (!v || attrs.some((a) => /max-age=0\b/i.test(a.trim()))) this.jar.delete(k); else this.jar.set(k, v);
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* kein JSON */ }
    return { status: res.status, json, text, headers: res.headers };
  }
  get(u, h) { return this.req('GET', u, undefined, h); }
  post(u, b, h) { return this.req('POST', u, b ?? {}, h); }
  patch(u, b, h) { return this.req('PATCH', u, b ?? {}, h); }
  put(u, b, h) { return this.req('PUT', u, b, h); }
  del(u, h) { return this.req('DELETE', u, undefined, h); }
}

const codeFor = (secret, offset = 0) => totp.hotp(totp.base32Decode(secret.replace(/\s/g, '')), totp.counterAt(Date.now()) + offset);
/** Wartet bis zum nächsten 30-s-Fenster, damit ein frischer (nicht benutzter) Code entsteht. */
async function nextWindow() {
  const ms = 30_000 - (Date.now() % 30_000) + 200;
  await new Promise((r) => setTimeout(r, ms));
}

/** Verschlüsselte Datenbank eines (gestoppten) Test-Servers lesen/schreiben – nur für Tests */
function keyringFor(srv) {
  const { Keyring } = require('../lib/security/keyring');
  const prev = process.env.WOC_KEY_DIR;
  process.env.WOC_KEY_DIR = srv.keys;
  try { return new Keyring().load({ create: false }); } finally { if (prev === undefined) delete process.env.WOC_KEY_DIR; else process.env.WOC_KEY_DIR = prev; }
}
function readDb(srv) {
  return JSON.parse(keyringFor(srv).decrypt(JSON.parse(fs.readFileSync(path.join(srv.data, 'db.json'), 'utf8')), 'woc-db').toString('utf8'));
}
function writeDb(srv, db) {
  fs.writeFileSync(path.join(srv.data, 'db.json'), JSON.stringify(keyringFor(srv).encrypt(JSON.stringify(db), 'woc-db')));
}
/** Server stoppen, Datenbank verändern, neu starten (gleiche Ordner) */
async function restartWith(srv, mutate) {
  await new Promise((r) => setTimeout(r, 400));
  await srv.stop();
  const db = readDb(srv);
  mutate(db);
  writeDb(srv, db);
  return startServer({ data: srv.data, keys: srv.keys });
}

module.exports = { startServer, Client, codeFor, nextWindow, readDb, writeDb, restartWith, ROOT };
