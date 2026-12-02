'use strict';
/**
 * Sicherung & Übernahme (nur Global Admin, jede Aktion mit Handy-Bestätigung):
 *   GET  /api/admin/backup/info          – wo liegen die Daten, wie groß, wurde etwas übernommen
 *   POST /api/admin/backup/prepare {password} – Download vorbereiten (Einmal-Link, 2 Minuten gültig)
 *   GET  /api/admin/backup/download/:t   – Sicherung als .wocbackup: ZIP, verschlüsselt mit scrypt + AES-256-GCM
 *   POST /api/admin/backup/restore       – Sicherung einspielen (Body = Datei, Passwort im Header X-Backup-Password;
 *                                          alte unverschlüsselte ZIPs werden zur Übernahme noch angenommen)
 *   POST /api/admin/backup/import {path} – Daten aus einem alten Wall-of-Content-Ordner auf diesem Rechner übernehmen
 *   GET  /api/admin/backup/old           – alte Installationen auf diesem Rechner suchen
 *
 * Einspielen/Übernehmen legt den neuen Stand in <Daten>/.restore-pending ab und startet den Server neu.
 * Beim Start wird er übernommen; der bisherige Stand landet in <Daten>/.vorher-<Datum> (die zwei neuesten bleiben).
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { pipeline } = require('stream/promises');
const { ZipWriter } = require('./zip');
const unzip = require('./unzip');
const { copyInstall, findOldInstalls, hasDb } = require('./datadir');
const { RESTART } = require('./supervisor');
const crypto = require('crypto');
const { backupCipher, backupDecipher, BACKUP_MAGIC, isEncrypted } = require('./security/keyring');
// Diese Einträge des Datenordners gehören nie in eine Sicherung und werden beim Einspielen nie ersetzt:
// das Sicherheitsprotokoll (sonst ließe es sich mit einer alten Sicherung zurückdrehen), der verschlüsselte
// HTTPS-Schlüssel und das Startpasswort.
const PROTECTED = new Set(['security', 'https-key.pem.enc', 'https-key.pem', 'admin-password.txt']);

const PENDING = '.restore-pending';
const UPLOAD = '.restore-upload.zip';
const stamp = () => new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);

/** Beim Start: wartenden Stand übernehmen. Läuft vor dem Laden der Datenbank. */
function applyPending(DATA) {
  const pending = path.join(DATA, PENDING);
  try { fs.rmSync(path.join(DATA, UPLOAD), { force: true }); } catch { /* egal */ }
  if (!hasDb(pending)) { fs.rmSync(pending, { recursive: true, force: true }); return null; }
  const keep = path.join(DATA, '.vorher-' + stamp());
  fs.mkdirSync(keep, { recursive: true });
  for (const name of fs.readdirSync(DATA)) {
    if (name.startsWith('.restore') || name.startsWith('.vorher') || PROTECTED.has(name)) continue;
    fs.renameSync(path.join(DATA, name), path.join(keep, name));
  }
  for (const name of fs.readdirSync(pending)) {
    if (PROTECTED.has(name)) continue;
    fs.renameSync(path.join(pending, name), path.join(DATA, name));
  }
  fs.rmSync(pending, { recursive: true, force: true });
  // nur die zwei neuesten Zwischenstände behalten
  const old = fs.readdirSync(DATA).filter((n) => n.startsWith('.vorher-')).sort().reverse();
  for (const n of old.slice(2)) fs.rmSync(path.join(DATA, n), { recursive: true, force: true });
  console.log(`\n  ✔ Gesicherter Stand übernommen. Der vorherige Stand liegt in ${keep}\n`);
  return keep;
}

async function walk(dir, rel, out) {
  let list;
  try { list = await fsp.readdir(dir, { withFileTypes: true }); } catch { return out; }
  for (const d of list) {
    if (d.name.startsWith('.') || d.name.endsWith('.tmp')) continue; // Zwischenstände, .DS_Store
    if (!rel && (PROTECTED.has(d.name) || d.name === 'db.json')) continue; // db.json kommt entschlüsselt aus dem Speicher
    const abs = path.join(dir, d.name);
    const r = rel ? `${rel}/${d.name}` : d.name;
    if (d.isDirectory()) await walk(abs, r, out);
    else if (d.isFile()) out.push({ name: r, file: abs });
  }
  return out;
}

module.exports = function backup(ctx) {
  const { app, requireGlobal, stepUp, DATA, ROOT, dataInfo, flush, express, dbSnapshot, audit, keyring, onBackup } = ctx;
  const tokens = new Map(); // Einmal-Download-Links: hash -> { password, userId, expires }
  let busy = false;
  const supervised = !!process.env.WOC_CHILD;

  async function restartSoon(res, msg) {
    await flush();
    res.json({ ok: true, restart: supervised, message: supervised ? msg + ' Die App startet jetzt neu …' : msg + ' Bitte den Server jetzt neu starten.' });
    if (supervised) setTimeout(() => process.exit(RESTART), 800);
  }

  app.get('/api/admin/backup/info', requireGlobal, async (_req, res) => {
    const files = await walk(DATA, '', []);
    let size = 0;
    for (const f of files) { try { size += (await fsp.stat(f.file)).size; } catch { /* weg */ } }
    res.json({ dataDir: DATA, size, files: files.length, ...dataInfo(), supervised });
  });

  app.get('/api/admin/backup/old', requireGlobal, (_req, res) => {
    const list = findOldInstalls(ROOT, require('os').homedir()).slice(0, 10)
      .map((f) => ({ path: f.root, at: f.at }));
    res.json({ list });
  });

  app.post('/api/admin/backup/prepare', requireGlobal, stepUp(), express.json({ limit: '10kb' }), (req, res) => {
    const pw = String(req.body?.password || '');
    if (pw.length < 12) return res.status(400).json({ error: 'Das Sicherungs-Passwort muss mindestens 12 Zeichen lang sein. Ohne dieses Passwort lässt sich die Sicherung nicht öffnen – gut aufbewahren!' });
    const t = crypto.randomBytes(24).toString('base64url');
    tokens.set(crypto.createHash('sha256').update(t).digest('hex'), { password: pw, userId: req.user.id, expires: Date.now() + 2 * 60_000 });
    res.json({ url: `/api/admin/backup/download/${t}` });
  });

  // Download per Einmal-Link (Browser-Download ohne Passwort in der Adresse); Inhalt verschlüsselt
  app.get('/api/admin/backup/download/:t', requireGlobal, async (req, res) => {
    const h = crypto.createHash('sha256').update(String(req.params.t)).digest('hex');
    const job = tokens.get(h);
    tokens.delete(h);
    if (!job || job.expires < Date.now() || job.userId !== req.user.id) return res.status(410).json({ error: 'Link abgelaufen – bitte neu starten' });
    if (busy) return res.status(409).json({ error: 'Es läuft gerade schon eine Sicherung.' });
    busy = true;
    try {
      await flush();
      const files = await walk(DATA, '', []);
      const { header, cipher } = backupCipher(job.password);
      job.password = null;
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="Wall-of-Content-Sicherung-${stamp().slice(0, 10)}.wocbackup"`,
        'Cache-Control': 'no-store',
      });
      res.write(header);
      cipher.pipe(res, { end: false });
      res.on('close', () => { if (!res.writableEnded) cipher.destroy(); });
      const done = new Promise((resolve, reject) => { cipher.on('end', resolve); cipher.on('error', reject); });
      const zip = new ZipWriter(cipher);
      await zip.addBuffer('Wall-of-Content-Daten/db.json', Buffer.from(dbSnapshot()), { mode: 0o600 });
      for (const f of files) await zip.addFile(`Wall-of-Content-Daten/${f.name}`, f.file);
      await zip.finish();
      cipher.end();
      await done;
      res.end(cipher.getAuthTag());
      if (onBackup) onBackup();
      audit.record({ action: 'backup.created', result: 'success', severity: 'info', details: { files: files.length + 1, encrypted: true }, req });
    } catch (e) {
      audit.record({ action: 'backup.created', result: 'failure', severity: 'warning', details: { error: String(e.message).slice(0, 120) }, req });
      if (!res.headersSent) res.status(500).json({ error: 'Sicherung fehlgeschlagen' });
      else res.destroy(e);
    } finally {
      busy = false;
    }
  });

  // ZIP einspielen: erst komplett speichern, dann prüfen, dann entpacken
  app.post('/api/admin/backup/restore', requireGlobal, stepUp(2 * 60_000), async (req, res) => {
    if (busy) return res.status(409).json({ error: 'Es läuft gerade schon eine Sicherung.' });
    busy = true;
    const zipFile = path.join(DATA, UPLOAD);
    const rawFile = zipFile + '.in';
    const pending = path.join(DATA, PENDING);
    let encrypted = false;
    try {
      await pipeline(req, fs.createWriteStream(rawFile, { mode: 0o600 }));
      // verschlüsselte Sicherung: erst vollständig entschlüsseln und den GCM-Tag prüfen, dann weiter
      const fh = await fsp.open(rawFile, 'r');
      const { size } = await fh.stat();
      const head = Buffer.alloc(36);
      await fh.read(head, 0, 36, 0);
      const tag = Buffer.alloc(16);
      if (size > 52) await fh.read(tag, 0, 16, size - 16);
      await fh.close();
      if (head.subarray(0, 8).equals(BACKUP_MAGIC)) {
        encrypted = true;
        const pw = String(req.headers['x-backup-password'] || '');
        if (!pw) throw Object.assign(new Error('Bitte das Passwort der Sicherung eingeben.'), { status: 400 });
        let d;
        try { d = backupDecipher(decodeURIComponent(pw), head, tag); } catch (e) { throw Object.assign(new Error(e.message), { status: 400 }); }
        try {
          await pipeline(fs.createReadStream(rawFile, { start: 36, end: size - 17 }), d, fs.createWriteStream(zipFile, { mode: 0o600 }));
        } catch {
          throw Object.assign(new Error('Passwort falsch oder Sicherung beschädigt/verändert.'), { status: 400 });
        }
        await fsp.rm(rawFile, { force: true });
      } else {
        await fsp.rename(rawFile, zipFile);
      }
      const entries = await unzip.list(zipFile).catch(() => { throw Object.assign(new Error('Das ist keine gültige ZIP-Datei.'), { status: 400 }); });
      // db.json mit dem kürzesten Pfad bestimmt den Datenordner im Archiv (Sicherung, Paket oder alter data-Ordner)
      const dbEntry = entries.filter((e) => /(^|\/)db\.json$/.test(e.name) && !e.name.includes('__MACOSX'))
        .sort((a, b) => a.name.split('/').length - b.name.split('/').length)[0];
      if (!dbEntry) throw Object.assign(new Error('In der ZIP-Datei ist keine Sicherung (db.json fehlt).'), { status: 400 });
      const prefix = dbEntry.name.slice(0, -'db.json'.length);
      await fsp.rm(pending, { recursive: true, force: true });
      await unzip.extract(zipFile, pending, { prefix });
      // Stammt das ZIP aus „Paket teilen“ (…/data/db.json), kommen eigene Dateien aus …/assets mit
      const appPrefix = prefix.endsWith('data/') ? prefix.slice(0, -'data/'.length) : null;
      if (appPrefix !== null && entries.some((e) => e.name === appPrefix + 'server.js')) {
        const tmpApp = path.join(DATA, '.restore-app');
        await fsp.rm(tmpApp, { recursive: true, force: true });
        await unzip.extract(zipFile, path.join(tmpApp, 'assets'), { prefix: appPrefix + 'assets/' });
        copyAssetsOnly(tmpApp, pending, ROOT);
        await fsp.rm(tmpApp, { recursive: true, force: true });
      }
      const restored = JSON.parse(await fsp.readFile(path.join(pending, 'db.json'), 'utf8')); // muss lesbar sein
      if (isEncrypted(restored)) { // verschlüsselt mit einem anderen Schlüssel? Dann ließe sie sich nach dem Neustart nicht öffnen
        try { keyring.decrypt(restored, 'woc-db'); } catch { throw Object.assign(new Error('Diese db.json ist mit einem fremden Schlüssel verschlüsselt. Bitte eine mit Passwort gesicherte .wocbackup-Datei verwenden.'), { status: 400 }); }
      }
      for (const n of PROTECTED) await fsp.rm(path.join(pending, n), { recursive: true, force: true });
      if (!isEncrypted(restored)) { // auch im Wartebereich nie im Klartext liegen lassen
        await fsp.writeFile(path.join(pending, 'db.json'), JSON.stringify(keyring.encrypt(JSON.stringify(restored), 'woc-db')), { mode: 0o600 });
      }
      await fsp.rm(zipFile, { force: true });
      audit.record({ action: 'backup.restore', result: 'success', severity: 'critical', details: { encrypted }, req });
      await restartSoon(res, 'Sicherung geprüft.');
    } catch (e) {
      await fsp.rm(pending, { recursive: true, force: true }).catch(() => {});
      await fsp.rm(zipFile, { force: true }).catch(() => {});
      await fsp.rm(rawFile, { force: true }).catch(() => {});
      audit.record({ action: 'backup.restore', result: 'failure', severity: 'warning', details: { error: String(e.message).slice(0, 120) }, req });
      if (e instanceof SyntaxError) return res.status(400).json({ error: 'Die db.json in der Sicherung ist beschädigt.' });
      res.status(e.status || 500).json({ error: e.status ? e.message : 'Einspielen fehlgeschlagen: ' + e.message });
    } finally {
      busy = false;
    }
  });

  app.post('/api/admin/backup/import', requireGlobal, stepUp(2 * 60_000), express.json({ limit: '10kb' }), async (req, res) => {
    if (busy) return res.status(409).json({ error: 'Es läuft gerade schon eine Sicherung.' });
    let p = String(req.body?.path || '').trim().replace(/^['"]|['"]$/g, '');
    if (p.startsWith('~')) p = path.join(require('os').homedir(), p.slice(1));
    if (!p || !path.isAbsolute(p)) return res.status(400).json({ error: 'Bitte den vollständigen Pfad zum alten Ordner angeben.' });
    p = path.resolve(p);
    // akzeptiert: Programmordner (mit data/db.json) oder direkt einen Datenordner (mit db.json)
    const source = hasDb(path.join(p, 'data')) ? { root: p, data: path.join(p, 'data') }
      : hasDb(p) ? { root: fs.existsSync(path.join(p, '..', 'server.js')) ? path.dirname(p) : null, data: p } : null;
    if (!source) return res.status(400).json({ error: 'In diesem Ordner wurden keine Wall-of-Content-Daten gefunden (db.json fehlt).' });
    if (path.resolve(source.data) === path.resolve(DATA)) return res.status(400).json({ error: 'Das ist der Ordner, der gerade benutzt wird.' });
    busy = true;
    const pending = path.join(DATA, PENDING);
    try {
      await fsp.rm(pending, { recursive: true, force: true });
      copyInstall(source, pending, ROOT);
      for (const n of ['UMGEZOGEN.txt', 'migration.json']) await fsp.rm(path.join(pending, n), { force: true });
      for (const n of PROTECTED) await fsp.rm(path.join(pending, n), { recursive: true, force: true });
      try {
        const imported = JSON.parse(fs.readFileSync(path.join(pending, 'db.json'), 'utf8'));
        if (isEncrypted(imported)) keyring.decrypt(imported, 'woc-db');
      } catch { throw new Error('Die Datenbank in diesem Ordner ist nicht lesbar (fremder Schlüssel?)'); }
      audit.record({ action: 'backup.restore', result: 'success', severity: 'critical', target: source.data, details: { from: 'Ordner' }, req });
      await restartSoon(res, 'Daten gefunden und kopiert.');
    } catch (e) {
      await fsp.rm(pending, { recursive: true, force: true }).catch(() => {});
      res.status(500).json({ error: 'Übernehmen fehlgeschlagen: ' + e.message });
    } finally {
      busy = false;
    }
  });
};

/** Nur die eigenen Dateien aus einem entpackten Programm-assets-Ordner übernehmen. */
function copyAssetsOnly(appDir, dest, root) {
  const tmpData = path.join(appDir, '.nodata');
  fs.mkdirSync(tmpData, { recursive: true });
  copyInstall({ root: appDir, data: tmpData }, dest, root);
}

module.exports.applyPending = applyPending;
