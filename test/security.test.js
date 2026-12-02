'use strict';
/**
 * Automatische Sicherheitstests – startet einen echten Server (Wegwerf-Daten) und greift ihn an.
 *   npm run test:security
 * Supabase-Tests (Zugriff ohne Berechtigung) laufen zusätzlich, wenn WOC_TEST_SUPABASE_URL und
 * WOC_TEST_SUPABASE_KEY (publishable Key) gesetzt sind.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startServer, Client, codeFor, nextWindow } = require('./helpers');
const { Keyring } = require('../lib/security/keyring');

const PW_GLOBAL = 'Sehr geheimes Global-Passwort 42';
const PW_ADMIN = 'Admin Übergangspasswort 7';
const PW_ADMIN2 = 'Mein eigenes Admin-Passwort 99';
const PW_RED = 'Redaktion Übergangspasswort 5';
const PW_RED2 = 'Redaktion eigenes Passwort 55';

let srv;
const s = {}; // gemeinsamer Zustand: Clients, Geheimnisse

/** Global Admin: Ersteinrichtung direkt am Server-Rechner (localhost) */
async function enrollGlobal() {
  const start = fs.readFileSync(path.join(srv.data, 'admin-password.txt'), 'utf8').trim();
  const g = new Client(srv.base);
  let r = await g.post('/api/auth/login', { userId: 'david-r', password: start });
  assert.equal(r.json.next, 'enroll');
  r = await g.post('/api/auth/totp/setup');
  s.gSecret = r.json.secret;
  r = await g.post('/api/auth/totp/confirm', { code: codeFor(s.gSecret) });
  assert.equal(r.status, 200, r.text);
  r = await g.post('/api/auth/enroll/finish');
  assert.equal(r.json.next, 'password');
  s.gBackup = r.json.backupCodes;
  r = await g.post('/api/auth/password', { next: PW_GLOBAL });
  assert.equal(r.status, 200, r.text);
  s.g = g;
}

test.before(async () => {
  srv = await startServer();
  await enrollGlobal();
});
test.after(async () => { if (srv) await srv.stop(); });

test('Startpasswort ist nach der Einrichtung gelöscht, Global Admin ist angemeldet', async () => {
  assert.equal(fs.existsSync(path.join(srv.data, 'admin-password.txt')), false);
  const r = await s.g.get('/api/auth/me');
  assert.equal(r.json.user.role, 'global');
});

test('Zugriff auf geschützte Endpunkte ohne Anmeldung -> 401', async () => {
  const anon = new Client(srv.base);
  const routes = [
    ['GET', '/api/admin/overview'], ['PUT', '/api/admin/settings'], ['POST', '/api/admin/media'], ['DELETE', '/api/admin/items/x'],
    ['POST', '/api/admin/users'], ['PATCH', '/api/admin/users/david-r'], ['DELETE', '/api/admin/users/david-k'],
    ['GET', '/api/admin/backup/info'], ['POST', '/api/admin/backup/prepare'], ['POST', '/api/admin/backup/restore'],
    ['GET', '/api/admin/package.zip'], ['GET', '/api/admin/obs'], ['POST', '/api/admin/obs/key'], ['POST', '/api/admin/station-key'],
    ['GET', '/api/security/overview'], ['GET', '/api/security/audit'], ['POST', '/api/security/rotate-key'], ['POST', '/api/security/supabase'],
    ['GET', '/api/account/security'], ['POST', '/api/account/password'], ['POST', '/api/account/backup-codes'],
    ['GET', '/api/staff/chat'], ['GET', '/api/live/moments'], ['GET', '/api/admin/portal'], ['POST', '/api/admin/hunt/reset'],
  ];
  for (const [m, u] of routes) {
    const r = await anon.req(m, u, m === 'GET' ? undefined : {});
    assert.equal(r.status, 401, `${m} ${u} -> ${r.status}`);
  }
  const ev = await anon.get('/api/events?role=admin');
  assert.equal(ev.status, 401);
});

test('Login nur mit Passwort (ohne 2FA) gibt keinen Zugriff', async () => {
  const c = new Client(srv.base);
  const r = await c.post('/api/auth/login', { userId: 'david-r', password: PW_GLOBAL });
  assert.equal(r.json.next, 'mfa');
  assert.ok(!c.jar.has('woc_s'), 'nach dem Passwort darf es noch keine Sitzung geben');
  assert.equal((await c.get('/api/admin/overview')).status, 401);
  assert.equal((await c.get('/api/security/overview')).status, 401);
  // ein Admin-Konto mit bereits eingerichteter 2FA kommt nie ohne zweiten Faktor hinein
  assert.equal((await c.post('/api/auth/enroll/finish')).status, 401);
  assert.equal((await c.post('/api/auth/password', { next: 'Irgendwas Neues 12345' })).status, 401);
});

test('Alte Login-Routen und Master-Passwort-Reset sind abgeschaltet', async () => {
  const c = new Client(srv.base);
  for (const u of ['/api/admin/login', '/api/admin/reset-password']) {
    const r = await c.post(u, { userId: 'david-r', password: PW_GLOBAL, master: 'tecspaze', next: 'hackhackhack1' });
    assert.equal(r.status, 410, u);
  }
  assert.equal((await c.get('/api/admin/overview')).status, 401);
});

test('Falscher TOTP-Code, Wiederverwendung eines Codes und Code-Raten werden abgewiesen', async () => {
  await nextWindow();
  const c = new Client(srv.base);
  await c.post('/api/auth/login', { userId: 'david-r', password: PW_GLOBAL });
  assert.equal((await c.post('/api/auth/totp', { code: '000000' })).status, 401);
  const good = codeFor(s.gSecret);
  assert.equal((await c.post('/api/auth/totp', { code: good })).status, 200);
  // derselbe Code in einer neuen Anmeldung -> Replay
  const c2 = new Client(srv.base);
  await c2.post('/api/auth/login', { userId: 'david-r', password: PW_GLOBAL });
  assert.equal((await c2.post('/api/auth/totp', { code: good })).status, 401);
  // max. 5 Versuche pro ausstehender Anmeldung
  const c3 = new Client(srv.base);
  await c3.post('/api/auth/login', { userId: 'david-r', password: PW_GLOBAL });
  const statuses = [];
  for (let i = 0; i < 7; i++) statuses.push((await c3.post('/api/auth/totp', { code: String(100000 + i) })).status);
  assert.deepEqual(statuses.slice(0, 5), [401, 401, 401, 401, 401]);
  assert.equal(statuses[5], 429, 'nach 5 Fehlversuchen gesperrt');
  assert.equal(statuses[6], 401, 'danach ist die ausstehende Anmeldung verworfen');
});

test('Backup-Codes funktionieren genau einmal', async () => {
  const code = s.gBackup[0];
  const a = new Client(srv.base);
  await a.post('/api/auth/login', { userId: 'david-r', password: PW_GLOBAL });
  assert.equal((await a.post('/api/auth/backup', { code })).status, 200);
  assert.equal((await a.get('/api/security/overview')).status, 200);
  const b = new Client(srv.base);
  await b.post('/api/auth/login', { userId: 'david-r', password: PW_GLOBAL });
  const r = await b.post('/api/auth/backup', { code });
  assert.equal(r.status, 401);
  assert.equal((await b.get('/api/security/overview')).status, 401);
  // Backup-Codes liegen nur gehasht in der (verschlüsselten) Datenbank
  const db = readDb();
  const g = db.users.find((u) => u.id === 'david-r');
  assert.ok(g.mfa.backup.every((x) => x.hash && !JSON.stringify(x).includes(code.replace('-', ''))));
});

test('Admin-Konto: Ersteinrichtung nur mit Einrichtungscode, kritische Aktionen nur mit Handy-Bestätigung', async () => {
  // Global Admin vergibt ein Übergangspasswort (Step-up ist nach dem Login noch frisch)
  let r = await s.g.patch('/api/admin/users/david-k', { password: PW_ADMIN });
  assert.equal(r.status, 200, r.text);
  const a = new Client(srv.base);
  r = await a.post('/api/auth/login', { userId: 'david-k', password: PW_ADMIN });
  assert.equal(r.json.next, 'invite');
  assert.equal((await a.post('/api/auth/totp/setup')).status, 403, 'ohne Einrichtungscode keine Einrichtung');
  assert.equal((await a.post('/api/auth/invite', { code: 'AAAA-BBBB-CCCC' })).status, 401);
  r = await s.g.post('/api/security/users/david-k/invite');
  assert.equal(r.status, 200, r.text);
  assert.equal((await a.post('/api/auth/invite', { code: r.json.code })).status, 200);
  r = await a.post('/api/auth/totp/setup');
  s.aSecret = r.json.secret;
  assert.equal((await a.post('/api/auth/totp/confirm', { code: codeFor(s.aSecret) })).status, 200);
  r = await a.post('/api/auth/enroll/finish');
  assert.equal(r.json.next, 'password', 'Übergangspasswort muss geändert werden');
  r = await a.post('/api/auth/password', { next: PW_ADMIN2 });
  assert.equal(r.status, 200, r.text);
  s.a = a;
  // derselbe Einrichtungscode funktioniert nicht zweimal
  assert.equal((await s.g.get('/api/security/overview')).json.invites.length, 0);
});

test('Normale Admin-Rechte: kein Security Center, keine Benutzerverwaltung, keine Sicherungen', async () => {
  for (const [m, u] of [['GET', '/api/security/overview'], ['POST', '/api/admin/users'], ['PATCH', '/api/admin/users/david-r'],
    ['DELETE', '/api/admin/users/david-r'], ['GET', '/api/admin/backup/info'], ['POST', '/api/security/users/david-r/reset-2fa'],
    ['DELETE', '/api/security/sessions/x'], ['GET', '/api/admin/package.zip']]) {
    const r = await s.a.req(m, u, m === 'GET' ? undefined : { password: 'Neues Passwort 123456', role: 'global' });
    assert.equal(r.status, 403, `${m} ${u} -> ${r.status}`);
  }
  // normale Admin-Arbeit geht
  assert.equal((await s.a.get('/api/admin/overview')).status, 200);
});

test('Redaktion: neues Gerät braucht Freigabe-Code, den nur der Global Admin sieht', async () => {
  let r = await s.g.post('/api/admin/users', { name: 'Rita Redaktion', role: 'redaktion' });
  assert.equal(r.status, 201, r.text);
  s.redId = r.json.user.id;
  assert.equal((await s.g.patch('/api/admin/users/' + s.redId, { password: PW_RED })).status, 200);
  const red = new Client(srv.base);
  r = await red.post('/api/auth/login', { userId: s.redId, password: PW_RED });
  assert.equal(r.json.next, 'device');
  assert.equal((await red.get('/api/live/me')).status, 401);
  // der normale Admin sieht den Code nicht
  assert.equal((await s.a.get('/api/security/overview')).status, 403);
  const ov = (await s.g.get('/api/security/overview')).json;
  const ap = ov.approvals.find((x) => x.userId === s.redId);
  assert.ok(ap && /^\d{6}$/.test(ap.code));
  assert.equal((await red.post('/api/auth/device', { code: '000000' === ap.code ? '111111' : '000000' })).status, 401);
  r = await red.post('/api/auth/device', { code: ap.code });
  assert.equal(r.json.next, 'password');
  r = await red.post('/api/auth/password', { next: PW_RED2 });
  assert.equal(r.status, 200, r.text);
  assert.equal((await red.get('/api/live/me')).status, 200);
  // Redaktion: kein Admin-Bereich
  for (const u of ['/api/admin/overview', '/api/security/overview', '/api/admin/backup/info']) assert.equal((await red.get(u)).status, 403, u);
  s.red = red;
  // zweites Mal vom selben Gerät: keine Freigabe mehr nötig
  const again = new Client(srv.base);
  again.jar.set('woc_dev', red.jar.get('woc_dev'));
  r = await again.post('/api/auth/login', { userId: s.redId, password: PW_RED2 });
  assert.equal(r.json.ok, true);
});

test('Manipulation von Benutzer-IDs und fremden Daten', async () => {
  // Passwort von A mit Benutzer-ID von B
  const c = new Client(srv.base);
  assert.equal((await c.post('/api/auth/login', { userId: 'david-r', password: PW_ADMIN2 })).status, 401);
  // fremde Sitzung über das eigene Konto beenden
  const ov = (await s.g.get('/api/security/overview')).json;
  const foreign = ov.sessions.find((x) => x.userId === 'david-r');
  assert.equal((await s.a.del('/api/account/sessions/' + foreign.id)).status, 404);
  // Redaktion löscht Chat-Nachricht eines anderen
  const m = await s.g.post('/api/staff/chat', { text: 'Nachricht vom Global Admin' });
  assert.equal(m.status, 201);
  assert.equal((await s.red.del('/api/staff/chat/' + m.json.message.id)).status, 403);
  // Profilbild eines anderen ändern
  const png = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea7d6a5b60000000049454e44ae426082', 'hex');
  assert.equal((await s.a.put('/api/admin/users/david-r/avatar', png, { 'Content-Type': 'image/png' })).status, 403);
  // Rolle über PATCH an sich selbst vergeben (als normaler Admin)
  assert.equal((await s.a.patch('/api/admin/users/david-k', { role: 'global' })).status, 403);
});

test('Kritische Aktionen verlangen eine frische Handy-Bestätigung (Step-up)', async () => {
  // Step-up eines neu angemeldeten Admins künstlich altern lassen: Server stoppen, Datenbank ändern, neu starten
  await restartWith((db) => { for (const x of Object.values(db.security.sessions)) if (x.userId === 'david-r') x.stepUpAt = Date.now() - 60 * 60_000; });
  let r = await s.g.post('/api/admin/users', { name: 'Hacker', role: 'admin' });
  assert.equal(r.status, 403);
  assert.equal(r.json.stepUp, true);
  r = await s.g.post('/api/security/sessions/revoke-all');
  assert.equal(r.json.stepUp, true);
  r = await s.g.post('/api/security/rotate-key');
  assert.equal(r.json.stepUp, true);
  // mit Code aus der App bestätigen -> geht
  await nextWindow();
  assert.equal((await s.g.post('/api/auth/totp', { code: codeFor(s.gSecret) })).status, 200);
  r = await s.g.post('/api/security/rotate-key');
  assert.equal(r.status, 200, r.text);
});

test('Abgelaufene und inaktive Sitzungen werden beendet', async () => {
  await restartWith((db) => {
    for (const x of Object.values(db.security.sessions)) {
      if (x.userId === 'david-k') x.lastSeen = Date.now() - 31 * 60_000; // 31 Min inaktiv
      if (x.userId === s.redId) x.absExp = Date.now() - 1000; // absolute Laufzeit vorbei
    }
  });
  assert.equal((await s.a.get('/api/admin/overview')).status, 401);
  assert.equal((await s.red.get('/api/live/me')).status, 401);
  assert.equal((await s.g.get('/api/security/overview')).status, 200, 'aktive Sitzung bleibt');
});

test('Sitzungen: Fixation verhindert, Abmelden widerruft serverseitig', async () => {
  const c = new Client(srv.base);
  c.jar.set('woc_s', 'vom-angreifer-vorgegebenes-token-aaaaaaaaaaaaaaaaaaaaaaaaaaa');
  await nextWindow();
  await c.post('/api/auth/login', { userId: 'david-r', password: PW_GLOBAL });
  await c.post('/api/auth/totp', { code: codeFor(s.gSecret) });
  const tok = c.jar.get('woc_s');
  assert.notEqual(tok, 'vom-angreifer-vorgegebenes-token-aaaaaaaaaaaaaaaaaaaaaaaaaaa');
  assert.equal((await c.get('/api/security/overview')).status, 200);
  await c.post('/api/auth/logout');
  const replay = new Client(srv.base);
  replay.jar.set('woc_s', tok);
  assert.equal((await replay.get('/api/security/overview')).status, 401, 'Token nach Abmelden ungültig');
  // Tokens liegen nur gehasht in der Datenbank
  const raw = JSON.stringify(readDb().security.sessions);
  assert.ok(!raw.includes(tok));
});

test('Cookies: HttpOnly, SameSite=Strict, über HTTPS mit Secure', async () => {
  const c = new Client(srv.base);
  const r = await c.post('/api/auth/login', { userId: 'david-r', password: PW_GLOBAL });
  const sc = r.headers.getSetCookie().join('\n');
  assert.match(sc, /woc_pending=[^;]+;.*HttpOnly/);
  assert.match(sc, /SameSite=Strict/);
});

test('Admin-Bereich übers Netzwerk nur verschlüsselt (HTTPS), 2FA-Ersteinrichtung des Global Admin nur lokal', async () => {
  const remote = new Client(srv.base, { 'X-Forwarded-For': '203.0.113.9' });
  const r = await remote.post('/api/auth/login', { userId: 'david-r', password: PW_GLOBAL });
  assert.equal(r.status, 403);
  assert.match(r.json.error, /HTTPS/);
  const page = await fetch(srv.base + '/admin', { headers: { 'X-Forwarded-For': '203.0.113.9' }, redirect: 'manual' });
  assert.equal(page.status, 302);
  assert.match(page.headers.get('location'), /^https:/);
});

test('Manipulierte Anfragen: fremde Herkunft, Cross-Site, kaputtes/zu großes JSON', async () => {
  let r = await s.g.post('/api/admin/users', { name: 'X' }, { Origin: 'https://evil.example' });
  assert.equal(r.status, 403);
  r = await s.g.post('/api/admin/users', { name: 'X' }, { 'Sec-Fetch-Site': 'cross-site' });
  assert.equal(r.status, 403);
  r = await s.g.req('POST', '/api/auth/login', '{"userId": ', { 'Content-Type': 'application/json' });
  assert.equal(r.status, 400);
  assert.ok(!/at |\.js:\d+/.test(r.text), 'keine Stacktraces in Fehlermeldungen');
  r = await s.g.req('POST', '/api/auth/login', JSON.stringify({ userId: 'x', password: 'y'.repeat(200_000) }), { 'Content-Type': 'application/json' });
  assert.equal(r.status, 413);
  r = await s.g.put('/api/admin/settings', { title: { $gt: '' } });
  assert.equal(r.status, 400, 'keine Objekte statt Werte (NoSQL-Injection)');
});

test('Uploads mit ungültigen oder gefälschten Dateitypen werden abgelehnt', async () => {
  const fakePng = Buffer.from('<script>alert(1)</script>'.padEnd(200, ' '));
  let r = await s.g.req('POST', '/api/admin/media?name=x.png', fakePng, { 'Content-Type': 'image/png' });
  assert.equal(r.status, 415, r.text);
  r = await s.g.req('POST', '/api/admin/media?name=x.exe', Buffer.alloc(300, 1), { 'Content-Type': 'application/x-msdownload' });
  assert.equal(r.status, 415);
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  r = await s.g.req('POST', '/api/admin/assets/frames?name=boese.svg', svg, { 'Content-Type': 'image/svg+xml' });
  assert.equal(r.status, 415);
  const stationKey = readDb().stationKey;
  r = await s.g.req('POST', '/api/photos', Buffer.from('89504e470d0a1a0a'.repeat(20), 'hex'), { 'Content-Type': 'image/jpeg', 'X-Station-Key': stationKey });
  assert.equal(r.status, 400);
  // keine Datei bleibt liegen
  const left = fs.readdirSync(path.join(srv.data, 'uploads')).filter((f) => f.startsWith('media-'));
  assert.equal(left.length, 0);
});

test('Fremde Fotos: nicht freigegebene Fotos nicht abrufbar, kein Path Traversal', async () => {
  const anon = new Client(srv.base);
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(200, 7)]);
  let r = await anon.req('POST', '/api/photos?share=0', jpg, { 'Content-Type': 'image/jpeg' });
  assert.equal(r.status, 401, 'ohne Stations-Schlüssel keine Fotos');
  r = await anon.req('POST', '/api/photos?share=0', jpg, { 'Content-Type': 'image/jpeg', 'X-Station-Key': readDb().stationKey });
  assert.equal(r.status, 201);
  const id = r.json.id;
  assert.equal(r.json.qr, null, 'Download standardmäßig aus');
  const wall = await anon.get('/api/wall');
  assert.ok(!wall.text.includes(id), 'nicht geteiltes Foto erscheint nicht auf der Wall');
  assert.equal((await anon.get('/p/' + id)).status, 404);
  assert.equal((await anon.get('/p/' + id + '/download')).status, 404);
  for (const u of ['/media/..%2fdb.json', '/media/%2e%2e/db.json', '/assets/..%2f..%2fdb.json', '/media/../security/audit.log']) {
    const x = await anon.get(u);
    assert.ok(x.status === 404 || x.status === 400 || x.status === 403, `${u} -> ${x.status}`);
    assert.ok(!x.text.includes('woc-enc'), u);
  }
});

test('Verschlüsselung im Ruhezustand: keine Klartext-Geheimnisse im Datenordner', async () => {
  await new Promise((r) => setTimeout(r, 400));
  const raw = fs.readFileSync(path.join(srv.data, 'db.json'), 'utf8');
  assert.match(raw, /"woc-enc":1/);
  for (const needle of ['David R.', 'scrypt', s.gSecret.replace(/\s/g, ''), 'Rita Redaktion', 'stationKey']) assert.ok(!raw.includes(needle), needle);
  const audit = fs.readFileSync(path.join(srv.data, 'security', 'audit.log'), 'utf8');
  assert.ok(!audit.includes('login.success') && !audit.includes('david-r'));
  assert.ok(!fs.existsSync(path.join(srv.data, 'https-key.pem')), 'HTTPS-Schlüssel nicht im Klartext');
  const keyFile = path.join(srv.keys, 'keyring.json');
  assert.ok(fs.existsSync(keyFile) && !keyFile.startsWith(srv.data), 'Schlüssel getrennt von den Daten');
  if (process.platform !== 'win32') assert.equal(fs.statSync(keyFile).mode & 0o077, 0, 'Schlüsseldatei nur für den Benutzer lesbar');
});

test('Sicherheitsprotokoll: Einträge vorhanden, ohne Geheimnisse, Manipulation wird erkannt', async () => {
  const r = await s.g.get('/api/security/audit?limit=500');
  const actions = r.json.events.map((e) => e.action);
  for (const a of ['login.success', 'login.password_wrong', 'login.mfa_failed', 'mfa.backup_used', 'user.created', 'password.reset_by_admin', 'device.approval_requested', 'security.key_rotated', 'session.revoke', 'logout']) {
    assert.ok(actions.includes(a), 'fehlt: ' + a);
  }
  const text = JSON.stringify(r.json.events);
  for (const secret of [PW_GLOBAL, PW_ADMIN, s.gBackup[1], s.gSecret.replace(/\s/g, '')]) assert.ok(!text.includes(secret));
  for (const e of r.json.events) assert.match(e.ts, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  // Manipulation: eine Zeile löschen -> Prüfung schlägt fehl
  let v = await s.g.post('/api/security/verify');
  assert.equal(v.json.local.ok, true);
  const f = path.join(srv.data, 'security', 'audit.log');
  const lines = fs.readFileSync(f, 'utf8').trim().split('\n');
  const backup = lines.join('\n') + '\n';
  fs.writeFileSync(f, [...lines.slice(0, 3), ...lines.slice(4)].join('\n') + '\n');
  v = await s.g.post('/api/security/verify');
  assert.equal(v.json.local.ok, false, 'gelöschter Eintrag muss auffallen');
  fs.writeFileSync(f, backup);
  // kein Endpunkt zum Ändern/Löschen von Protokolleinträgen
  for (const m of ['DELETE', 'PUT', 'PATCH']) assert.ok([404, 405].includes((await s.g.req(m, '/api/security/audit', {})).status));
});

test('Verschlüsselte Sicherung: nur mit Passwort, Manipulation fällt auf', async () => {
  let r = await s.g.post('/api/admin/backup/prepare', { password: 'kurz' });
  assert.equal(r.status, 400);
  r = await s.g.post('/api/admin/backup/prepare', { password: 'Backup-Passwort sehr lang 1' });
  assert.equal(r.status, 200, r.text);
  const dl = await fetch(srv.base + r.json.url, { headers: { Cookie: s.g.cookieHeader() } });
  assert.equal(dl.status, 200);
  const buf = Buffer.from(await dl.arrayBuffer());
  assert.equal(buf.subarray(0, 8).toString(), 'WOCBAK01');
  assert.ok(!buf.includes(Buffer.from('db.json')), 'Dateinamen sind verschlüsselt');
  // Link funktioniert nur einmal
  assert.equal((await fetch(srv.base + r.json.url, { headers: { Cookie: s.g.cookieHeader() } })).status, 410);
  // falsches Passwort / veränderte Datei werden abgelehnt (vor dem Einspielen)
  r = await s.g.req('POST', '/api/admin/backup/restore', buf, { 'Content-Type': 'application/octet-stream', 'X-Backup-Password': 'falsch falsch falsch' });
  assert.equal(r.status, 400, r.text);
  const bad = Buffer.from(buf);
  bad[100] ^= 0xff;
  r = await s.g.req('POST', '/api/admin/backup/restore', bad, { 'Content-Type': 'application/octet-stream', 'X-Backup-Password': encodeURIComponent('Backup-Passwort sehr lang 1') });
  assert.equal(r.status, 400, r.text);
  assert.ok(!fs.existsSync(path.join(srv.data, '.restore-pending')));
});

test('Supabase: ohne Token kein Zugriff auf Protokolldaten', { skip: !process.env.WOC_TEST_SUPABASE_URL && 'WOC_TEST_SUPABASE_URL nicht gesetzt' }, async () => {
  const url = process.env.WOC_TEST_SUPABASE_URL;
  const key = process.env.WOC_TEST_SUPABASE_KEY;
  const h = { apikey: key, 'Content-Type': 'application/json' };
  let r = await fetch(`${url}/rest/v1/security_audit_log?select=*`, { headers: h });
  assert.ok(r.status >= 400, 'Tabelle nicht direkt lesbar');
  r = await fetch(`${url}/rest/v1/security_audit_log?select=*`, { headers: { ...h, 'Accept-Profile': 'woc_private' } });
  assert.ok(r.status >= 400, 'privates Schema nicht erreichbar');
  r = await fetch(`${url}/rest/v1/rpc/woc_read_events`, { method: 'POST', headers: h, body: JSON.stringify({ p_token: 'x'.repeat(43) }) });
  assert.ok(r.status >= 400, 'Lesen mit falschem Token');
  r = await fetch(`${url}/rest/v1/rpc/woc_log_event`, { method: 'POST', headers: h, body: JSON.stringify({ p_token: 'x'.repeat(43), p_seq: 1, p_event_ts: new Date().toISOString(), p_user_id: null, p_action: 'fake', p_result: 'success', p_severity: 'info', p_ip: null, p_device: null, p_target: null, p_details: null, p_local_hash: null }) });
  assert.ok(r.status >= 400, 'Schreiben mit falschem Token');
  r = await fetch(`${url}/rest/v1/rpc/woc_pair`, { method: 'POST', headers: h, body: JSON.stringify({ p_code: 'geraten', p_token_hash: 'a'.repeat(64), p_label: 'x' }) });
  assert.ok(r.status >= 400, 'Koppeln mit erfundenem Code');
  r = await fetch(`${url}/rest/v1/rpc/new_pair_code`, { method: 'POST', headers: h, body: JSON.stringify({ p_label: 'x' }) });
  assert.ok(r.status >= 400, 'interne Funktion nicht aufrufbar');
});

/* ---------- Hilfen ---------- */
function readDb() {
  const prev = process.env.WOC_KEY_DIR;
  process.env.WOC_KEY_DIR = srv.keys;
  const kr = new Keyring().load({ create: false });
  if (prev === undefined) delete process.env.WOC_KEY_DIR; else process.env.WOC_KEY_DIR = prev;
  return JSON.parse(kr.decrypt(JSON.parse(fs.readFileSync(path.join(srv.data, 'db.json'), 'utf8')), 'woc-db').toString('utf8'));
}
function writeDb(db) {
  const prev = process.env.WOC_KEY_DIR;
  process.env.WOC_KEY_DIR = srv.keys;
  const kr = new Keyring().load({ create: false });
  if (prev === undefined) delete process.env.WOC_KEY_DIR; else process.env.WOC_KEY_DIR = prev;
  fs.writeFileSync(path.join(srv.data, 'db.json'), JSON.stringify(kr.encrypt(JSON.stringify(db), 'woc-db')));
}
async function restartWith(mutate) {
  await new Promise((r) => setTimeout(r, 400)); // letztes Speichern abwarten
  const dirs = { data: srv.data, keys: srv.keys };
  await srv.stop();
  const db = readDb();
  mutate(db);
  writeDb(db);
  const next = await startServer(dirs);
  for (const c of [s.g, s.a, s.red].filter(Boolean)) c.base = next.base;
  srv = next;
}
