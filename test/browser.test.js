'use strict';
/**
 * Browser-Tests mit echtem Chromium (Playwright) und virtuellem Passkey-Authenticator (WebAuthn über CDP).
 *   npm run test:browser      (wird übersprungen, wenn Playwright nicht installiert ist)
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { startServer, codeFor, restartWith } = require('./helpers');

let chromium = null;
try { ({ chromium } = require('playwright')); } catch { /* nicht installiert */ }
const skip = !chromium && 'Playwright ist nicht installiert';

let srv;
let browser;
const s = {};

test.before(async () => {
  if (skip) return;
  srv = await startServer();
  srv.web = srv.base.replace('127.0.0.1', 'localhost'); // Passkeys gehen nur über einen Namen (localhost), nicht über eine IP
  browser = await chromium.launch();
});
test.after(async () => { if (browser) await browser.close(); if (srv) await srv.stop(); });

async function pageWithPasskey() {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const pg = await ctx.newPage();
  const errors = [];
  pg.on('pageerror', (e) => errors.push(e.message));
  const cdp = await ctx.newCDPSession(pg);
  await cdp.send('WebAuthn.enable');
  const { authenticatorId } = await cdp.send('WebAuthn.addVirtualAuthenticator', {
    options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
  });
  return { ctx, pg, cdp, authenticatorId, errors };
}

test('Ersteinrichtung im Browser: Passkey + Authenticator-App, Backup-Codes, neues Passwort', { skip }, async () => {
  const p = await pageWithPasskey();
  s.p = p;
  const { pg } = p;
  await pg.goto(srv.web + '/admin');
  await pg.waitForSelector('#login:not([hidden])');
  await pg.fill('#password', fs.readFileSync(path.join(srv.data, 'admin-password.txt'), 'utf8').trim());
  await pg.click('#login button.primary');
  await pg.waitForSelector('dialog[open] >> text=Zwei-Faktor-Anmeldung einrichten');
  await pg.click('text=Passkey erstellen');
  await pg.waitForSelector('text=✔ Passkey eingerichtet');
  await pg.click('text=Authenticator-App (Google');
  await pg.waitForSelector('.auth-secret', { state: 'attached' });
  s.secret = (await pg.textContent('.auth-secret')).replace(/\s/g, '');
  await pg.fill('.auth-totp .auth-code', codeFor(s.secret));
  await pg.click('.auth-totp button.primary');
  await pg.waitForSelector('text=✔ Authenticator-App eingerichtet');
  await pg.click('dialog[open] button:has-text("Weiter")');
  await pg.waitForSelector('.auth-codes code');
  assert.equal((await pg.$$('.auth-codes code')).length, 10);
  await pg.check('.auth-check input');
  await pg.click('dialog[open] button:has-text("Weiter")');
  await pg.fill('dialog[open] input[placeholder^="Neues Passwort"]', 'Browser Test Passwort 2026');
  await pg.fill('dialog[open] input[placeholder="Wiederholen"]', 'Browser Test Passwort 2026');
  await pg.click('dialog[open] button:has-text("Passwort speichern")');
  await pg.waitForSelector('#app:not([hidden])');
  assert.deepEqual(p.errors, []);
});

test('Anmeldung mit Passkey; ohne Passkey-Bestätigung kein Zugang', { skip }, async () => {
  const { pg } = s.p;
  await pg.click('#logout');
  await pg.waitForSelector('#login:not([hidden])');
  await pg.fill('#password', 'Browser Test Passwort 2026');
  await pg.click('#login button.primary');
  await pg.waitForSelector('dialog[open] >> text=Mit dem Handy bestätigen');
  // ohne Bestätigung: Admin-API gesperrt
  const st = await pg.evaluate(() => fetch('/api/admin/overview').then((r) => r.status));
  assert.equal(st, 401);
  await pg.click('dialog[open] >> text=Mit Passkey bestätigen');
  await pg.waitForSelector('#app:not([hidden])');
});

test('Kritische Aktion fragt nach dem Handy (Passkey) und wird danach ausgeführt', { skip }, async () => {
  const { pg } = s.p;
  // Handy-Bestätigung künstlich veralten lassen (gilt sonst 5 Minuten): Server stoppen, Datenbank ändern, neu starten.
  // Cookies gelten pro Rechnername, nicht pro Port – die Browser-Sitzung bleibt also erhalten.
  srv = await restartWith(srv, (db) => { for (const x of Object.values(db.security.sessions)) x.stepUpAt = Date.now() - 60 * 60_000; });
  srv.web = srv.base.replace('127.0.0.1', 'localhost');
  await pg.goto(srv.web + '/admin');
  await pg.waitForSelector('#app:not([hidden])');
  await pg.click('#tabs button[data-tab="users"]');
  await pg.fill('#userForm input[name="name"]', 'Browser Redaktion');
  await pg.selectOption('#userForm select[name="role"]', 'redaktion');
  await pg.click('#userForm button');
  // Server verlangt die Bestätigung -> Dialog erscheint, Passkey bestätigt, Aktion wird wiederholt
  await pg.waitForSelector('dialog[open] >> text=Diese Aktion ist sicherheitskritisch');
  assert.equal(await pg.evaluate(() => fetch('/api/admin/overview').then((r) => r.json()).then((d) => d.users.some((u) => u.name === 'Browser Redaktion'))), false, 'vor der Bestätigung nicht angelegt');
  await pg.click('dialog[open] >> text=Mit Passkey bestätigen');
  await pg.waitForSelector('#users >> text=Browser Redaktion');
  assert.deepEqual(s.p.errors, []);
});

test('Security Center zeigt Status, Warnungen, Sitzungen und Protokoll', { skip }, async () => {
  const { pg } = s.p;
  await pg.click('#tabs button[data-tab="security"]');
  await pg.waitForSelector('#secCenter:not([hidden]) .sec-tile');
  await pg.waitForSelector('#secAudit table tbody tr');
  const tiles = await pg.$$eval('.sec-tile b', (x) => x.map((t) => t.textContent));
  for (const t of ['Verschlüsselung', 'Zwei-Faktor', 'Protokoll lokal', 'Supabase', 'E-Mail-Warnungen', 'HTTPS', 'Letzte Sicherung']) assert.ok(tiles.includes(t), t);
  assert.ok((await pg.textContent('#secSessions')).includes('David R.'));
  await pg.screenshot({ path: path.join(srv.data, 'security-center.png'), fullPage: true });
  if (process.env.WOC_SCREENSHOT_DIR) fs.copyFileSync(path.join(srv.data, 'security-center.png'), path.join(process.env.WOC_SCREENSHOT_DIR, 'security-center.png'));
});

test('Live-Kamera: Redaktion braucht auf neuem Gerät den Freigabe-Code', { skip }, async () => {
  const { pg } = s.p;
  const users = (await pg.evaluate(() => fetch('/api/security/overview').then((r) => r.json()))).users;
  const red = users.find((u) => u.name === 'Browser Redaktion');
  // Übergangspasswort per API (mit frischer Bestätigung aus dem Browser-Login)
  const st = await pg.evaluate((id) => fetch('/api/admin/users/' + id, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: 'Uebergang Redaktion 9' }) }).then((r) => r.status), red.id);
  assert.equal(st, 200);
  const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true });
  const ph = await phone.newPage();
  const errors = [];
  ph.on('pageerror', (e) => errors.push(e.message));
  await ph.goto(srv.web + '/live');
  await ph.waitForSelector('#liveLogin:not([hidden])');
  await ph.click(`#liveUsers button[data-id="${red.id}"]`);
  await ph.fill('#livePw', 'Uebergang Redaktion 9');
  await ph.click('#liveLoginForm button[type="submit"], #liveLoginForm button:not([type])');
  await ph.waitForSelector('dialog[open] >> text=Neues Gerät freischalten');
  const ov = await pg.evaluate(() => fetch('/api/security/overview').then((r) => r.json()));
  const code = ov.approvals.find((a) => a.userId === red.id).code;
  // Der Global Admin sieht die Anfrage im Security Center
  await pg.click('#tabs button[data-tab="security"]');
  await pg.waitForSelector(`#secApprovals >> text=${code}`, { timeout: 20000 }).catch(() => {});
  await ph.fill('dialog[open] .auth-code', code);
  await ph.click('dialog[open] button:has-text("Bestätigen")');
  await ph.waitForSelector('dialog[open] >> text=Neues Passwort festlegen');
  await ph.fill('dialog[open] input[placeholder^="Neues Passwort"]', 'Redaktion eigenes Passwort 9');
  await ph.fill('dialog[open] input[placeholder="Wiederholen"]', 'Redaktion eigenes Passwort 9');
  await ph.click('dialog[open] button:has-text("Passwort speichern")');
  await ph.waitForSelector('#liveApp:not([hidden])');
  assert.deepEqual(errors, []);
  await phone.close();
});

test('Wall, Fotostation, Color Hunt und Besucher-App laden ohne Fehler', { skip }, async () => {
  const ctx = await browser.newContext();
  for (const u of ['/', '/station', '/hunt', '/app', '/quiz']) {
    const pg = await ctx.newPage();
    const errors = [];
    pg.on('pageerror', (e) => errors.push(e.message));
    await pg.goto(srv.web + u);
    await pg.waitForTimeout(800);
    assert.deepEqual(errors, [], u);
    await pg.close();
  }
  await ctx.close();
});
