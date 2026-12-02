#!/usr/bin/env node
'use strict';
/**
 * Notfall-Wiederherstellung – NUR direkt am Server-Rechner, bei beendeter App.
 *
 *   npm run notfall -- 2fa-zuruecksetzen [benutzer-id]   Zwei-Faktor eines Kontos löschen (Standard: Global Admin).
 *                                                        Danach richtet der Global Admin die 2FA neu ein – nur
 *                                                        direkt an diesem Rechner (http://localhost:3000/admin).
 *   npm run notfall -- passwort [benutzer-id]            neues Passwort setzen (verdeckte Eingabe)
 *   npm run notfall -- sitzungen-beenden                 alle Sitzungen aller Benutzer beenden
 *   npm run notfall -- benutzer                          Benutzer und 2FA-Status anzeigen
 *
 * Warum ist das keine Hintertür? Wer dieses Werkzeug benutzen kann, sitzt bereits am Server-Rechner, ist dort als
 * Benutzer angemeldet und hat Zugriff auf den Schlüsselbund – also ohnehin auf alle Daten. Über das Netzwerk ist
 * nichts davon erreichbar. Jede Benutzung wird als KRITISCH im Sicherheitsprotokoll vermerkt (und beim nächsten
 * Start nach Supabase übertragen) und löst eine Warnung aus.
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { resolveDataDir } = require('../lib/datadir');
const { Keyring, isEncrypted } = require('../lib/security/keyring');
const { Audit } = require('../lib/security/audit');

const ROOT = path.join(__dirname, '..');
const DATA = resolveDataDir(ROOT).dir;
const DB_FILE = path.join(DATA, 'db.json');
const SECURITY = path.join(DATA, 'security');

function die(msg) { console.error('\n  ' + msg + '\n'); process.exit(1); }
function serverRunning() {
  try {
    const pid = Number(fs.readFileSync(path.join(SECURITY, 'server.pid'), 'utf8'));
    if (!pid) return false;
    process.kill(pid, 0);
    return true;
  } catch { return false; }
}
function askHidden(q) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl._writeToOutput = (s) => { if (s.includes(q)) process.stdout.write(s); };
    rl.question(q, (a) => { rl.close(); process.stdout.write('\n'); resolve(a); });
  });
}

(async () => {
  const [cmd, arg] = process.argv.slice(2);
  if (!cmd || cmd === 'hilfe') {
    console.log(fs.readFileSync(__filename, 'utf8').split('*/')[0].replace(/^[\s\S]*?\/\*\*/, '').replace(/^ \* ?/gm, ''));
    return;
  }
  if (serverRunning()) die('Die Wall of Content läuft noch. Bitte zuerst beenden (Fenster schließen oder Strg+C).');
  if (!fs.existsSync(DB_FILE)) die(`Keine Datenbank gefunden in ${DATA}`);
  let keyring;
  try { keyring = new Keyring().load({ create: false }); } catch { die('Der Schlüsselring wurde nicht gefunden – ohne ihn lassen sich die Daten nicht öffnen.'); }
  const outer = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  const db = isEncrypted(outer) ? JSON.parse(keyring.decrypt(outer, 'woc-db').toString('utf8')) : outer;
  const audit = new Audit({ dir: SECURITY, keyring, log: console });
  const save = () => fs.writeFileSync(DB_FILE, JSON.stringify(keyring.encrypt(JSON.stringify(db), 'woc-db')), { mode: 0o600 });
  const pick = () => {
    const u = arg ? db.users.find((x) => x.id === arg) : db.users.find((x) => x.role === 'global');
    if (!u) die(`Benutzer „${arg}“ nicht gefunden. Liste: npm run notfall -- benutzer`);
    return u;
  };
  const record = (action, target) => {
    const e = audit.record({ action: 'recovery.cli', result: 'success', severity: 'critical', ip: 'lokal (Notfall-Werkzeug)', device: `Kommandozeile ${require('os').hostname()}`, target, details: { command: action } });
    // Warnung erscheint beim nächsten Start im Security Center
    db.security ||= {};
    db.security.alerts ||= [];
    db.security.alerts.push({ id: crypto.randomBytes(6).toString('hex'), ts: e.ts, severity: 'critical', action: 'recovery.cli', text: `Notfall-Wiederherstellung am Server-Rechner: ${action}`, userName: null, device: e.device, ip: e.ip, target, ack: null });
    save();
  };

  if (cmd === 'benutzer') {
    for (const u of db.users) {
      const m = u.mfa || {};
      console.log(`  ${u.id.padEnd(16)} ${u.name.padEnd(22)} ${u.role.padEnd(10)} 2FA: ${m.totp || (m.passkeys || []).length ? 'eingerichtet' : '—'}`);
    }
    return;
  }
  if (cmd === '2fa-zuruecksetzen') {
    const u = pick();
    u.mfa = { totp: null, passkeys: [], backup: [] };
    if (db.security) {
      db.security.sessions = Object.fromEntries(Object.entries(db.security.sessions || {}).filter(([, s]) => s.userId !== u.id));
      db.security.devices = (db.security.devices || []).filter((d) => d.userId !== u.id);
    }
    save();
    record('2fa-zuruecksetzen', u.id);
    await audit.writing;
    console.log(`\n  Zwei-Faktor von ${u.name} gelöscht, alle Sitzungen beendet.`);
    console.log(u.role === 'global'
      ? '  Jetzt die App starten und DIREKT AN DIESEM RECHNER http://localhost:3000/admin öffnen –\n  nach dem Passwort richtest du die 2FA neu ein (neue Backup-Codes!).\n'
      : '  Der Global Admin erzeugt im Security Center einen neuen Einrichtungscode.\n');
    return;
  }
  if (cmd === 'passwort') {
    const u = pick();
    const a = await askHidden(`Neues Passwort für ${u.name} (mind. 10 Zeichen): `);
    if (a.length < 10) die('Zu kurz – mindestens 10 Zeichen.');
    if (a !== await askHidden('Wiederholen: ')) die('Die Passwörter stimmen nicht überein.');
    const salt = crypto.randomBytes(16).toString('base64');
    const N = 1 << 17;
    u.pass = { alg: 'scrypt', N, r: 8, p: 1, salt, hash: crypto.scryptSync(a.normalize('NFKC'), salt, 32, { N, r: 8, p: 1, maxmem: 256 * 1024 * 1024 }).toString('base64') };
    u.passChangedAt = Date.now();
    u.mustChangePassword = false;
    if (db.security) db.security.sessions = Object.fromEntries(Object.entries(db.security.sessions || {}).filter(([, s]) => s.userId !== u.id));
    save();
    record('passwort', u.id);
    await audit.writing;
    console.log(`\n  Passwort von ${u.name} gesetzt, alte Sitzungen beendet. Die 2FA bleibt unverändert.\n`);
    return;
  }
  if (cmd === 'sitzungen-beenden') {
    if (db.security) db.security.sessions = {};
    save();
    record('sitzungen-beenden', 'alle');
    await audit.writing;
    console.log('\n  Alle Sitzungen beendet.\n');
    return;
  }
  die(`Unbekannter Befehl „${cmd}“. Hilfe: npm run notfall`);
})().catch((e) => die(e.message));
