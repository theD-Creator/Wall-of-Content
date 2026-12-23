'use strict';
/**
 * Regressionstests: Die bestehenden Funktionen (Fotostation, Wall, Color Hunt, Live-Kamera, Sicherung) laufen
 * nach dem Sicherheitsupdate weiter, und eine alte Installation wird korrekt übernommen.
 *   npm run test:regression
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { startServer, Client, codeFor } = require('./helpers');
const unzip = require('../lib/unzip');

let srv;
const s = {};
const jpg = () => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), crypto.randomBytes(400)]);

/** Alte Installation (vor dem Update): unverschlüsselte db.json, Passwort im alten Format, ein Foto */
function legacyInstall() {
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'woc-legacy-'));
  fs.mkdirSync(path.join(data, 'uploads'));
  fs.writeFileSync(path.join(data, 'uploads', 'photo-alt123.jpg'), jpg());
  const salt = crypto.randomBytes(16).toString('hex');
  const db = {
    settings: { title: 'ALTE PARTY' },
    items: [{ id: 'alt123', kind: 'photo', file: 'photo-alt123.jpg', thumb: null, title: '', createdAt: Date.now(), shared: true, reviewed: true, onWall: true }],
    users: [
      { id: 'david-r', name: 'David R.', role: 'global', avatar: null, pass: { salt, hash: crypto.scryptSync('altes passwort 1', salt, 32).toString('hex') } },
      { id: 'emily-b', name: 'Emily B.', role: 'admin', avatar: null, pass: null },
    ],
    hunt: {}, quiz: {}, portal: {}, chat: [],
  };
  fs.writeFileSync(path.join(data, 'db.json'), JSON.stringify(db, null, 2));
  fs.writeFileSync(path.join(data, 'https-key.pem'), '-----BEGIN PRIVATE KEY-----\nalt\n-----END PRIVATE KEY-----\n');
  return data;
}

test.before(async () => {
  const data = legacyInstall();
  srv = await startServer({ data });
});
test.after(async () => { if (srv) await srv.stop(); });

test('Alte Installation: Daten übernommen, jetzt verschlüsselt, Sicherungskopie angelegt', async () => {
  const raw = fs.readFileSync(path.join(srv.data, 'db.json'), 'utf8');
  assert.match(raw, /"woc-enc":1/);
  assert.ok(!raw.includes('ALTE PARTY'));
  const copies = fs.readdirSync(path.join(srv.data, 'security')).filter((f) => f.startsWith('db-vor-verschluesselung-'));
  assert.equal(copies.length, 1);
  assert.ok(!fs.readFileSync(path.join(srv.data, 'security', copies[0]), 'utf8').includes('ALTE PARTY'), 'auch die Kopie ist verschlüsselt');
  assert.ok(!fs.existsSync(path.join(srv.data, 'https-key.pem')), 'alter HTTPS-Schlüssel wurde verschlüsselt');
  const state = await (await fetch(srv.base + '/api/state')).json();
  assert.equal(state.settings.title, 'ALTE PARTY');
  const wall = await (await fetch(srv.base + '/api/wall')).json();
  assert.ok(wall.items.some((i) => i.id === 'alt123'), 'altes Foto weiter auf der Wall');
});

test('Altes Passwort funktioniert, danach Pflicht-Einrichtung der 2FA (lokal)', async () => {
  const g = new Client(srv.base);
  let r = await g.post('/api/auth/login', { userId: 'david-r', password: 'altes passwort 1' });
  assert.equal(r.json.next, 'enroll');
  r = await g.post('/api/auth/totp/setup');
  s.secret = r.json.secret;
  assert.equal((await g.post('/api/auth/totp/confirm', { code: codeFor(s.secret) })).status, 200);
  r = await g.post('/api/auth/enroll/finish');
  assert.equal(r.json.ok, true);
  assert.equal(r.json.backupCodes.length, 10);
  s.g = g;
  // Passwort wurde beim Login auf scrypt N=2^17 aufgewertet
  const st = (await g.get('/api/security/overview')).json.status;
  assert.equal(st.passwords.legacy, 0);
});

test('Fotostation: mit Stations-Schlüssel aus dem Admin-Panel funktioniert alles wie bisher', async () => {
  const ov = (await s.g.get('/api/admin/overview')).json;
  const key = ov.urls.station.split('#key=')[1];
  assert.ok(key && key.length > 20);
  const r = await fetch(srv.base + '/api/photos?share=1&station=Test', { method: 'POST', headers: { 'Content-Type': 'image/jpeg', 'X-Station-Key': key }, body: jpg() });
  assert.equal(r.status, 201);
  const { id } = await r.json();
  const wall = await (await fetch(srv.base + '/api/wall')).json();
  assert.ok(wall.items.some((i) => i.id === id));
  s.photoId = id;
});

test('Color Hunt: Gäste können ohne Konto mitmachen', async () => {
  assert.equal((await s.g.put('/api/admin/hunt', { active: true })).status, 200);
  const guest = new Client(srv.base);
  assert.equal((await guest.post('/api/hunt/join', { name: 'Gast Eins' })).status, 201);
  assert.equal((await guest.post('/api/hunt/start')).status, 200);
  const r = await guest.put('/api/hunt/photos/0', jpg(), { 'Content-Type': 'image/jpeg' });
  assert.equal(r.status, 200, r.text);
});

test('Quiz und Besucher-App bleiben ohne Anmeldung nutzbar', async () => {
  assert.equal((await fetch(srv.base + '/api/quiz/state')).status, 200);
  assert.equal((await fetch(srv.base + '/api/v/state')).status, 200);
  assert.equal((await fetch(srv.base + '/api/nowplaying')).status, 200);
});

test('Admin-Funktionen: Einstellungen, Inhalte hochladen, Foto löschen', async () => {
  assert.equal((await s.g.put('/api/admin/settings', { title: 'NEUE PARTY' })).status, 200);
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5b60000000049454e44ae426082', 'hex');
  const up = await s.g.req('POST', '/api/admin/media?name=logo.png', png, { 'Content-Type': 'image/png' });
  assert.equal(up.status, 201, up.text);
  assert.equal((await s.g.del('/api/admin/items/' + s.photoId)).status, 200);
});

test('Redaktion: Gerät freigeben, Moment posten, Team-Chat', async () => {
  let r = await s.g.post('/api/admin/users', { name: 'Rudi Redaktion', role: 'redaktion' });
  const id = r.json.user.id;
  await s.g.patch('/api/admin/users/' + id, { password: 'Übergang Redaktion 1' });
  const red = new Client(srv.base);
  r = await red.post('/api/auth/login', { userId: id, password: 'Übergang Redaktion 1' });
  assert.equal(r.json.next, 'device');
  const code = (await s.g.get('/api/security/overview')).json.approvals.find((a) => a.userId === id).code;
  r = await red.post('/api/auth/device', { code });
  assert.equal(r.json.next, 'password');
  assert.equal((await red.post('/api/auth/password', { next: 'Eigenes Redaktions-Passwort 1' })).status, 200);
  r = await red.req('POST', '/api/live/moments?caption=Backstage&tags=%23Live', jpg(), { 'Content-Type': 'image/jpeg' });
  assert.equal(r.status, 201, r.text);
  assert.equal((await red.post('/api/staff/chat', { text: 'Hallo Team' })).status, 201);
  const chat = (await s.g.get('/api/staff/chat')).json.messages.map((m) => m.text);
  assert.ok(chat.includes('Hallo Team'));
});

test('Sicherung: verschlüsselt herunterladen und wieder einspielen', async () => {
  let r = await s.g.post('/api/admin/backup/prepare', { password: 'Sicherungs-Passwort 2026!' });
  const dl = await fetch(srv.base + r.json.url, { headers: { Cookie: s.g.cookieHeader() } });
  const buf = Buffer.from(await dl.arrayBuffer());
  assert.equal(dl.status, 200);
  // Titel ändern, dann Sicherung einspielen -> alter Titel zurück
  await s.g.put('/api/admin/settings', { title: 'NACH DER SICHERUNG' });
  r = await s.g.req('POST', '/api/admin/backup/restore', buf, { 'Content-Type': 'application/octet-stream', 'X-Backup-Password': encodeURIComponent('Sicherungs-Passwort 2026!') });
  assert.equal(r.status, 200, r.text);
  const auditBefore = fs.readFileSync(path.join(srv.data, 'security', 'audit.log'), 'utf8').split('\n').length;
  const dirs = { data: srv.data, keys: srv.keys };
  await srv.stop();
  srv = await startServer(dirs);
  const state = await (await fetch(srv.base + '/api/state')).json();
  assert.equal(state.settings.title, 'NEUE PARTY');
  const auditAfter = fs.readFileSync(path.join(srv.data, 'security', 'audit.log'), 'utf8').split('\n').length;
  assert.ok(auditAfter >= auditBefore, 'Sicherheitsprotokoll wird durch das Einspielen nicht zurückgedreht');
  assert.match(fs.readFileSync(path.join(srv.data, 'db.json'), 'utf8'), /"woc-enc":1/);
  // Anmeldung nach dem Einspielen geht weiter (Benutzer + 2FA stammen aus der Sicherung)
  s.g.base = srv.base;
  const c = new Client(srv.base);
  r = await c.post('/api/auth/login', { userId: 'david-r', password: 'altes passwort 1' });
  assert.equal(r.json.next, 'mfa');
});

test('Paket teilen enthält keine Zugangsdaten', async () => {
  // frisch anmelden (Server wurde neu gestartet)
  const g = new Client(srv.base);
  await g.post('/api/auth/login', { userId: 'david-r', password: 'altes passwort 1' });
  await new Promise((r) => setTimeout(r, 30_500 - (Date.now() % 30_000)));
  assert.equal((await g.post('/api/auth/totp', { code: codeFor(s.secret) })).status, 200);
  const res = await fetch(srv.base + '/api/admin/package.zip?photos=0&node=0', { headers: { Cookie: g.cookieHeader() } });
  assert.equal(res.status, 200);
  const file = path.join(srv.data, 'paket-test.zip');
  fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'woc-pack-'));
  await unzip.extract(file, out, { prefix: 'Wall-of-Content/data/' });
  const db = JSON.parse(fs.readFileSync(path.join(out, 'db.json'), 'utf8'));
  assert.ok(db.users.every((u) => u.pass === null && !u.mfa));
  assert.equal(db.security, undefined);
  assert.equal(db.stationKey, undefined);
  assert.ok(!fs.existsSync(path.join(out, 'security')));
  fs.rmSync(file);
});
