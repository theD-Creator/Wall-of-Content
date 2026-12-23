'use strict';
/**
 * Sicherheitsprotokoll (Audit-Log).
 *
 *  1. Lokal: <Daten>/security/audit.log – nur anhängen, jede Zeile AES-256-GCM-verschlüsselt, alle Einträge per
 *     SHA-256-Hash-Kette verbunden (nachträgliches Ändern/Löschen fällt bei verify() auf).
 *  2. Zentral: Supabase (siehe supabase/migrations/001_security_audit_log.sql). Der Server ruft nur die
 *     RPC-Funktion woc_log_event mit dem publishable Key und seinem geheimen Installations-Token auf.
 *     Einträge sind dort unveränderlich. Fällt das Netz aus, werden sie später nachgereicht.
 *
 * Geschrieben wird ausschließlich hier auf dem Server – es gibt keinen Endpunkt, über den das Frontend
 * Einträge anlegen, ändern oder löschen kann. Session-Tokens, Passwörter und Codes landen nie im Log.
 */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const https = require('https');

const ZERO = '0'.repeat(64);
const SEVERITY = { info: 'info', warning: 'warning', critical: 'critical' };

/** Browser + Betriebssystem aus dem User-Agent – genug, um Geräte zu unterscheiden, ohne Fingerprinting. */
function deviceOf(ua) {
  const s = String(ua || '');
  const os = /iPhone|iPad/.test(s) ? (s.includes('iPad') ? 'iPad' : 'iPhone') : /Android/.test(s) ? 'Android'
    : /Mac OS X|Macintosh/.test(s) ? 'Mac' : /Windows/.test(s) ? 'Windows' : /Linux/.test(s) ? 'Linux' : 'Unbekannt';
  const br = /Edg\//.test(s) ? 'Edge' : /Firefox\//.test(s) ? 'Firefox' : /Chrome\//.test(s) ? 'Chrome' : /Safari\//.test(s) ? 'Safari'
    : /curl|node|python|wget|Go-http/i.test(s) ? 'Skript/Tool' : 'Browser';
  return `${br} auf ${os}`;
}
const ipOf = (req) => (req && req.socket ? String(req.socket.remoteAddress || '').replace(/^::ffff:/, '') : null);

function canon(e) {
  return [e.seq, e.ts, e.userId || '', e.action, e.result, e.severity, e.ip || '', e.device || '', e.target || '', JSON.stringify(e.details || null)].join('|');
}

class Audit {
  constructor({ dir, keyring, onAlert = () => {}, log = console }) {
    this.dir = dir;
    this.file = path.join(dir, 'audit.log');
    this.syncFile = path.join(dir, 'audit.synced');
    this.keyring = keyring;
    this.onAlert = onAlert;
    this.log = log;
    this.recent = [];       // letzte Einträge (entschlüsselt) für das Security Center
    this.seq = 0;
    this.last = ZERO;
    this.writing = Promise.resolve();
    this.syncing = false;
    this.remote = { configured: false, ok: null, error: null, lastSync: null, pending: 0 };
    this.integrity = { ok: true, checked: 0, badSeq: null };
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.loadLocal();
  }

  /** Liest das lokale Log, prüft die Hash-Kette und merkt sich die letzten Einträge. */
  loadLocal() {
    let text = '';
    try { text = fs.readFileSync(this.file, 'utf8'); } catch { /* noch keins */ }
    let prev = ZERO;
    let n = 0;
    const keep = [];
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let e;
      try { e = JSON.parse(this.keyring.decrypt(JSON.parse(line), 'woc-audit').toString('utf8')); } catch {
        this.integrity = { ok: false, checked: n, badSeq: n + 1 };
        break;
      }
      const want = crypto.createHash('sha256').update(prev + '|' + canon(e)).digest('hex');
      if (e.prev !== prev || e.hash !== want) { this.integrity = { ok: false, checked: n, badSeq: e.seq }; }
      prev = e.hash;
      n++;
      this.seq = e.seq;
      keep.push(e);
      if (keep.length > 2000) keep.shift();
    }
    if (this.integrity.ok) this.integrity.checked = n;
    this.last = prev;
    this.recent = keep;
  }

  /**
   * Ereignis protokollieren.
   * @param {object} o  action, result ('success'|'failure'|'info'), severity, userId, target, details, req
   */
  record(o) {
    const req = o.req;
    const e = {
      seq: ++this.seq,
      ts: new Date().toISOString(),
      userId: o.userId || (req && req.user && req.user.id) || null,
      action: String(o.action).slice(0, 80),
      result: ['success', 'failure', 'info'].includes(o.result) ? o.result : 'info',
      severity: SEVERITY[o.severity] || 'info',
      ip: o.ip !== undefined ? o.ip : ipOf(req),
      device: o.device !== undefined ? o.device : req ? deviceOf(req.headers['user-agent']) : null,
      target: o.target ? String(o.target).slice(0, 200) : null,
      details: o.details || null,
    };
    e.prev = this.last;
    e.hash = crypto.createHash('sha256').update(e.prev + '|' + canon(e)).digest('hex');
    this.last = e.hash;
    this.recent.push(e);
    if (this.recent.length > 2000) this.recent.shift();
    const line = JSON.stringify(this.keyring.encrypt(JSON.stringify(e), 'woc-audit')) + '\n';
    this.writing = this.writing.then(() => fsp.appendFile(this.file, line, { mode: 0o600 })).catch((err) => this.log.error('Audit-Log:', err.message));
    if (e.severity !== 'info') {
      try { this.onAlert(e); } catch (err) { this.log.error('Alarm:', err.message); }
    }
    this.scheduleSync();
    return e;
  }

  verify() {
    this.loadLocal();
    return this.integrity;
  }

  /* ---------- Supabase ---------- */
  config() {
    const extra = this.keyring.extra('supabase') || {};
    const url = (process.env.SUPABASE_URL || extra.url || '').replace(/\/+$/, '');
    const key = process.env.SUPABASE_PUBLISHABLE_KEY || process.env.SUPABASE_ANON_KEY || extra.key || '';
    return { url, key, paired: !!extra.paired };
  }

  rpc(fn, body, timeout = 10000) {
    const { url, key } = this.config();
    return new Promise((resolve, reject) => {
      if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(url) || !key) return reject(new Error('Supabase ist nicht eingerichtet'));
      const data = Buffer.from(JSON.stringify(body));
      const r = https.request(`${url}/rest/v1/rpc/${fn}`, {
        method: 'POST', timeout,
        headers: { apikey: key, 'Content-Type': 'application/json', 'Content-Length': data.length, Accept: 'application/json' },
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch { /* kein JSON */ }
          if (res.statusCode >= 200 && res.statusCode < 300) resolve(json);
          else reject(Object.assign(new Error((json && json.message) || `Supabase-Fehler ${res.statusCode}`), { status: res.statusCode }));
        });
      });
      r.on('timeout', () => r.destroy(new Error('Zeitüberschreitung bei Supabase')));
      r.on('error', reject);
      r.end(data);
    });
  }

  /** Koppelt diese Installation einmalig mit dem Supabase-Projekt (Kopplungscode vom Projektbesitzer). */
  async pair({ url, key, code, label }) {
    const prev = this.keyring.extra('supabase');
    this.keyring.setExtra('supabase', { url, key, paired: false });
    try {
      const hash = crypto.createHash('sha256').update(this.keyring.auditToken).digest('hex');
      await this.rpc('woc_pair', { p_code: code, p_token_hash: hash, p_label: label });
      this.keyring.setExtra('supabase', { url, key, paired: true });
      this.scheduleSync(0);
    } catch (e) {
      this.keyring.setExtra('supabase', prev || null);
      throw e;
    }
  }

  syncedSeq() { try { return Number(fs.readFileSync(this.syncFile, 'utf8')) || 0; } catch { return 0; } }

  scheduleSync(delay = 500) {
    const cfg = this.config();
    this.remote.configured = !!(cfg.url && cfg.key && (cfg.paired || process.env.SUPABASE_URL));
    if (!this.remote.configured || this.syncTimer) return;
    this.syncTimer = setTimeout(() => { this.syncTimer = null; this.sync().catch(() => {}); }, delay);
    this.syncTimer.unref?.();
  }

  async sync() {
    if (this.syncing) return;
    this.syncing = true;
    try {
      await this.writing;
      let done = this.syncedSeq();
      const todo = this.allSince(done);
      this.remote.pending = todo.length;
      for (const e of todo) {
        await this.rpc('woc_log_event', {
          p_token: this.keyring.auditToken, p_seq: e.seq, p_event_ts: e.ts, p_user_id: e.userId, p_action: e.action,
          p_result: e.result, p_severity: e.severity, p_ip: e.ip, p_device: e.device, p_target: e.target,
          p_details: e.details, p_local_hash: e.hash,
        });
        done = e.seq;
        fs.writeFileSync(this.syncFile, String(done), { mode: 0o600 });
        this.remote.pending--;
      }
      this.remote.ok = true;
      this.remote.error = null;
      this.remote.lastSync = Date.now();
    } catch (e) {
      this.remote.ok = false;
      this.remote.error = e.message;
      setTimeout(() => this.scheduleSync(0), 30_000).unref?.(); // später erneut versuchen
    } finally {
      this.syncing = false;
    }
  }

  /** Alle Einträge mit seq > n (für Nachreichen); liest bei Bedarf die Datei. */
  allSince(n) {
    if (this.recent.length && this.recent[0].seq <= n + 1) return this.recent.filter((e) => e.seq > n);
    const out = [];
    let text = '';
    try { text = fs.readFileSync(this.file, 'utf8'); } catch { return out; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(this.keyring.decrypt(JSON.parse(line), 'woc-audit').toString('utf8'));
        if (e.seq > n) out.push(e);
      } catch { break; }
    }
    return out;
  }

  async readRemote(limit = 100) {
    return this.rpc('woc_read_events', { p_token: this.keyring.auditToken, p_limit: limit });
  }
  async verifyRemote() {
    const r = await this.rpc('woc_verify_chain', { p_token: this.keyring.auditToken });
    return Array.isArray(r) ? r[0] : r;
  }
}

module.exports = { Audit, deviceOf, ipOf };
