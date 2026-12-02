'use strict';
/**
 * Fehlende Bibliotheken (node_modules) beim Start automatisch installieren – z. B. nach dem Herunterladen
 * einer neuen Version als ZIP oder nach `git pull`, wenn neue Pakete dazugekommen sind.
 * Installiert wird nur, was in package.json/package-lock.json steht (feste Versionen, `npm ci` wenn möglich).
 */
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

module.exports = function ensureDeps(root) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const missing = Object.keys(pkg.dependencies || {}).filter((name) => {
    try { require.resolve(path.join(root, 'node_modules', name, 'package.json')); return false; } catch { return true; }
  });
  if (!missing.length) return;
  console.log(`\n  Fehlende Bibliotheken werden installiert (${missing.join(', ')}) – das dauert beim ersten Mal etwas …\n`);
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const lock = fs.existsSync(path.join(root, 'package-lock.json'));
  const args = [lock ? 'ci' : 'install', '--omit=dev', '--no-audit', '--no-fund'];
  let r = spawnSync(npm, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0 && lock) r = spawnSync(npm, ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: root, stdio: 'inherit', shell: process.platform === 'win32' });
  if (r.status !== 0) {
    console.error('\n  Die Bibliotheken konnten nicht installiert werden. Bitte im Programmordner ausführen:\n\n    npm install\n\n' +
      '  (Dafür wird eine Internetverbindung gebraucht. Ist „npm“ unbekannt, Node.js von https://nodejs.org installieren.)\n');
    process.exit(1);
  }
  console.log('\n  ✔ Bibliotheken installiert.\n');
};
