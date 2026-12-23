'use strict';
/**
 * Anmeldung, Zwei-Faktor-Authentifizierung, Sitzungen und Security Center.
 *
 * Grundsätze (alles serverseitig geprüft):
 *  - Admins und der Global Admin melden sich IMMER mit Passwort UND zweitem Faktor an:
 *      Passkey (WebAuthn, Face ID/Fingerabdruck/Geräte-PIN des Handys) oder 6-stelliger Code aus einer
 *      Authenticator-App auf dem Handy. Backup-Codes (einmalig, scrypt-gehasht) nur als Notfall.
 *  - Redaktion: Passwort; ein neues Gerät braucht einen Freigabe-Code, den NUR der Global Admin im
 *      Security Center sieht.
 *  - Ersteinrichtung der 2FA: Global Admin nur direkt am Server-Rechner (localhost); alle anderen nur mit
 *      einem einmaligen Einrichtungscode vom Global Admin. Es gibt kein Master-Passwort und keine Hintertür.
 *  - Kritische Aktionen verlangen eine frische Bestätigung mit dem Handy (Step-up, max. 5 Minuten alt).
 *  - Sitzungen: zufällige 256-Bit-Tokens, serverseitig nur als SHA-256-Hash gespeichert, HttpOnly/SameSite=Strict/
 *      Secure-Cookies, Inaktivitäts-Timeout, absolute Laufzeit, regelmäßige Erneuerung, Widerruf.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const {
  generateRegistrationOptions, verifyRegistrationResponse, generateAuthenticationOptions, verifyAuthenticationResponse,
} = require('@simplewebauthn/server');
const totp = require('./totp');
const { deviceOf, ipOf } = require('./audit');

const MIN = 60_000;
const HOUR = 60 * MIN;
const POLICY = {
  idle: { admin: 30 * MIN, global: 30 * MIN, redaktion: 12 * HOUR },
  absolute: { admin: 12 * HOUR, global: 12 * HOUR, redaktion: 24 * HOUR },
  rotateEvery: 15 * MIN,
  rotateGrace: 60 * 1000,
  pendingTtl: 10 * MIN,
  stepUp: 5 * MIN,
  stepUpCritical: 2 * MIN,
  deviceTtl: 180 * 24 * HOUR,
  approvalTtl: 15 * MIN,
  inviteTtl: 24 * HOUR,
  backupCodes: 10,
  minPassword: 10,
};
// scrypt nach OWASP-Empfehlung (N=2^17, r=8, p=1)
const SCRYPT = { N: 1 << 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
const SCRYPT_CODES = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const scrypt = (pw, salt, opts) => new Promise((res, rej) => crypto.scrypt(String(pw).normalize('NFKC'), salt, 32, opts, (e, k) => (e ? rej(e) : res(k))));
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');
const COMMON = new Set(['passwort', 'password', '123456789', '1234567890', 'qwertzuiop', 'qwertyuiop', 'wallofcontent', 'tecspaze', 'tecspaze123', 'passwort123', 'password123', 'hallo12345', 'admin12345', 'iloveyou12']);

module.exports = function auth(ctx) {
  const {
    app, express, getDb, save, audit, keyring, QRCode, rateLimit, clean, newId, broadcast, mailer, HTTPS_PORT, DATA,
  } = ctx;
  const db = () => getDb();
  const S = () => {
    const d = db();
    d.security ||= {};
    const s = d.security;
    s.sessions ||= {}; s.devices ||= []; s.approvals ||= []; s.invites ||= []; s.alerts ||= [];
    return s;
  };
  const users = () => db().users;
  const findUser = (id) => users().find((u) => u.id === id) || null;
  const globalAdmin = () => users().find((u) => u.role === 'global') || null;

  /* ================================================================ */
  /* Hilfen                                                            */
  /* ================================================================ */
  function cookies(req) {
    const out = {};
    for (const part of (req.headers.cookie || '').split(';')) {
      const i = part.indexOf('=');
      if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
    }
    return out;
  }
  const isLocal = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
    && !req.headers['x-forwarded-for'] && !req.headers.forwarded;
  const secureTransport = (req) => req.secure || isLocal(req);
  function setCookie(res, req, name, value, maxAgeMs, sameSite = 'Strict') {
    const parts = [`${name}=${value}`, 'HttpOnly', `SameSite=${sameSite}`, 'Path=/', `Max-Age=${Math.max(0, Math.floor(maxAgeMs / 1000))}`];
    if (req.secure) parts.push('Secure');
    res.append('Set-Cookie', parts.join('; '));
  }
  function sameOrigin(req) {
    if (req.headers['sec-fetch-site'] && !['same-origin', 'none'].includes(req.headers['sec-fetch-site'])) return false;
    const origin = req.headers.origin;
    if (!origin) return true;
    try { return new URL(origin).host === req.headers.host; } catch { return false; }
  }
  const fail = (res, status, error, extra = {}) => res.status(status).json({ error, ...extra });
  const publicUser = (u) => ({
    id: u.id, name: u.name, role: u.role, hasPassword: !!u.pass,
    avatar: u.avatar ? `/assets/avatars/${encodeURIComponent(u.avatar)}` : null,
  });
  const loginUser = (u) => ({ id: u.id, name: u.name, avatar: u.avatar ? `/assets/avatars/${encodeURIComponent(u.avatar)}` : null });
  const mfaOf = (u) => (u.mfa ||= { totp: null, passkeys: [], backup: [] });
  const hasFactor = (u) => !!(u.mfa && (u.mfa.totp || (u.mfa.passkeys && u.mfa.passkeys.length)));
  const needs2fa = (u) => u.role === 'admin' || u.role === 'global';
  const methodsOf = (u) => {
    const m = u.mfa || {};
    const out = [];
    if (m.passkeys && m.passkeys.length) out.push('passkey');
    if (m.totp) out.push('totp');
    if (m.backup && m.backup.some((b) => !b.usedAt)) out.push('backup');
    return out;
  };

  /* ---------- Passwörter ---------- */
  async function hashPassword(pw) {
    const salt = crypto.randomBytes(16).toString('base64');
    const hash = (await scrypt(pw, salt, SCRYPT)).toString('base64');
    return { alg: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt, hash };
  }
  const DUMMY = { alg: 'scrypt', N: SCRYPT.N, r: 8, p: 1, salt: 'AAAAAAAAAAAAAAAAAAAAAA==', hash: Buffer.alloc(32).toString('base64') };
  /** Prüft ein Passwort (konstante Laufzeit, auch für unbekannte Benutzer). Liefert {ok, upgrade}. */
  async function verifyPassword(u, pw) {
    const p = (u && u.pass) || DUMMY;
    let got, want;
    if (p.alg === 'scrypt') {
      got = await scrypt(pw ?? '', p.salt, { N: p.N, r: p.r, p: p.p, maxmem: 256 * 1024 * 1024 });
      want = Buffer.from(p.hash, 'base64');
    } else { // altes Format {salt, hash} (scrypt N=16384, Hex) – wird beim nächsten Login aufgewertet
      got = await new Promise((res, rej) => crypto.scrypt(String(pw ?? ''), p.salt, 32, (e, k) => (e ? rej(e) : res(k))));
      want = Buffer.from(p.hash, 'hex');
    }
    const ok = want.length === got.length && crypto.timingSafeEqual(got, want) && !!(u && u.pass);
    return { ok, upgrade: ok && (p.alg !== 'scrypt' || p.N < SCRYPT.N) };
  }
  function passwordProblem(pw, u) {
    if (typeof pw !== 'string' || pw.length < POLICY.minPassword || pw.length > 200) return `Das Passwort muss ${POLICY.minPassword} bis 200 Zeichen lang sein`;
    const low = pw.toLowerCase();
    if (COMMON.has(low) || /^(.)\1+$/.test(pw) || /^(0123456789|1234567890|abcdefghij)/.test(low)) return 'Dieses Passwort ist zu leicht zu erraten';
    if (u && u.name && low.includes(u.name.toLowerCase().replace(/[^a-zäöü]/g, '').slice(0, 5)) && u.name.length >= 4) return 'Das Passwort darf den Namen nicht enthalten';
    return null;
  }
  async function setPassword(u, pw, { mustChange = false } = {}) {
    u.pass = await hashPassword(pw);
    u.passChangedAt = Date.now();
    u.mustChangePassword = !!mustChange;
    if (u.role === 'global' && ctx.onStartPasswordGone) ctx.onStartPasswordGone();
    save();
  }

  /* ---------- Backup-Codes ---------- */
  async function newBackupCodes(u) {
    const codes = [];
    const list = [];
    for (let i = 0; i < POLICY.backupCodes; i++) {
      const raw = totp.base32Encode(crypto.randomBytes(7)).slice(0, 10).toLowerCase();
      const code = `${raw.slice(0, 5)}-${raw.slice(5)}`;
      codes.push(code);
      const salt = crypto.randomBytes(16).toString('base64');
      list.push({ salt, hash: (await scrypt(raw, salt, SCRYPT_CODES)).toString('base64'), usedAt: null });
    }
    mfaOf(u).backup = list;
    save();
    return codes;
  }
  async function useBackupCode(u, input) {
    const raw = String(input || '').toLowerCase().replace(/[^a-z2-7]/g, '');
    if (raw.length !== 10) return false;
    let hit = null;
    for (const b of mfaOf(u).backup) { // alle prüfen (gleiche Laufzeit), nur unbenutzte zählen
      const got = await scrypt(raw, b.salt, SCRYPT_CODES);
      if (crypto.timingSafeEqual(got, Buffer.from(b.hash, 'base64')) && !b.usedAt && !hit) hit = b;
    }
    if (!hit) return false;
    hit.usedAt = Date.now();
    save();
    return true;
  }

  /* ================================================================ */
  /* Sitzungen                                                         */
  /* ================================================================ */
  const live = new Map(); // tokenHash -> Sitzung (Kopie von S().sessions, schneller Zugriff)
  for (const [h, s] of Object.entries(S().sessions)) live.set(h, s);
  let saveSessionsAt = 0;
  function persistSessions(force = false) {
    const now = Date.now();
    if (!force && now - saveSessionsAt < 60_000) return;
    saveSessionsAt = now;
    S().sessions = Object.fromEntries(live);
    save();
  }
  function dropSession(hash, why, req) {
    const s = live.get(hash);
    if (!s) return;
    live.delete(hash);
    for (const [h, x] of live) if (x.aliasOf === hash) live.delete(h);
    persistSessions(true);
    if (why) audit.record({ action: 'session.revoke', result: 'success', userId: s.userId, target: `Sitzung ${s.id}`, details: { why }, req });
  }
  function createSession(req, res, u, { mfa = false, viaBackup = false, deviceHash = null } = {}) {
    const old = cookies(req).woc_s;
    if (old) dropSession(sha256(old)); // Session-Fixation: alte Sitzung nie weiterverwenden
    const token = rand(32);
    const now = Date.now();
    const s = {
      id: crypto.randomBytes(6).toString('hex'), userId: u.id, role: u.role, createdAt: now, lastSeen: now,
      absExp: now + POLICY.absolute[u.role], ip: ipOf(req), device: deviceOf(req.headers['user-agent']),
      deviceHash, mfaAt: mfa ? now : null, stepUpAt: mfa ? now : null, viaBackup, rotatedAt: now,
    };
    live.set(sha256(token), s);
    persistSessions(true);
    setCookie(res, req, 'woc_s', token, POLICY.absolute[u.role]);
    setCookie(res, req, 'woc_pending', '', 0);
    return s;
  }
  /** Sitzung zur Anfrage (prüft Ablauf, Inaktivität; erneuert das Token regelmäßig). */
  function sessionOf(req, res) {
    if (req._sess !== undefined) return req._sess;
    req._sess = null;
    const token = cookies(req).woc_s;
    if (!token) return null;
    const h = sha256(token);
    let s = live.get(h);
    if (!s) { noteBadToken(req); return null; }
    if (s.aliasOf) { // altes Token kurz nach der Erneuerung (parallele Anfragen)
      if (s.graceUntil < Date.now()) { live.delete(h); return null; }
      const target = s.aliasOf;
      s = live.get(target);
      if (!s) return null;
      req._sess = { s, hash: target };
      return req._sess;
    }
    const u = findUser(s.userId);
    const now = Date.now();
    if (!u || u.role !== s.role || now > s.absExp || now - s.lastSeen > POLICY.idle[u.role]) {
      dropSession(h, !u ? 'Benutzer gelöscht' : u.role !== s.role ? 'Rolle geändert' : now > s.absExp ? 'abgelaufen' : 'inaktiv');
      return null;
    }
    // Aktivität: Hintergrund-Abfragen (Header X-Idle) zählen nicht als Benutzeraktivität
    const idle = Number(req.headers['x-idle']);
    const seen = Number.isFinite(idle) && idle >= 0 ? now - idle * 1000 : now;
    if (!req.path.startsWith('/api/events')) s.lastSeen = Math.max(s.lastSeen, Math.min(now, seen));
    persistSessions();
    if (res && now - s.rotatedAt > POLICY.rotateEvery && !res.headersSent) { // Token erneuern
      const token2 = rand(32);
      const h2 = sha256(token2);
      live.delete(h);
      live.set(h2, s);
      live.set(h, { aliasOf: h2, graceUntil: now + POLICY.rotateGrace });
      s.rotatedAt = now;
      setCookie(res, req, 'woc_s', token2, s.absExp - now);
      persistSessions(true);
      req._sess = { s, hash: h2 };
      return req._sess;
    }
    req._sess = { s, hash: h };
    return req._sess;
  }
  setInterval(() => { // abgelaufene Sitzungen aufräumen
    const now = Date.now();
    let changed = false;
    for (const [h, s] of live) {
      if (s.aliasOf ? s.graceUntil < now : now > s.absExp || now - s.lastSeen > POLICY.idle[s.role]) { live.delete(h); changed = true; }
    }
    if (changed) persistSessions(true);
    S().approvals = S().approvals.filter((a) => a.expires > now);
    S().invites = S().invites.filter((i) => i.expires > now && !i.usedAt);
  }, MIN).unref();

  function currentUser(req, res) {
    const r = sessionOf(req, res);
    if (!r) return null;
    const u = findUser(r.s.userId);
    if (!u) return null;
    if (needs2fa(u) && !r.s.mfaAt) return null; // Admin-Sitzung ohne 2FA gibt es nicht
    req.session = r.s;
    return u;
  }
  const isAdmin = (req) => { const u = currentUser(req); return !!u && u.role !== 'redaktion'; };

  /* ---------- Sperre nach Fehlversuchen (nur Fehlschläge zählen) ---------- */
  const fails = new Map(); // key -> [Zeitpunkte]
  const failWindow = 15 * MIN;
  function failedRecently(key) {
    const now = Date.now();
    const list = (fails.get(key) || []).filter((t) => now - t < failWindow);
    fails.set(key, list);
    return list.length;
  }
  const noteFail = (key) => { const l = fails.get(key) || []; l.push(Date.now()); fails.set(key, l); };
  setInterval(() => { const now = Date.now(); for (const [k, l] of fails) if (!l.some((t) => now - t < failWindow)) fails.delete(k); }, 5 * MIN).unref();
  const LIMIT = { ip: 10, user: 10, mfa: 8 };

  /* ---------- ungewöhnliche Zugriffe ---------- */
  const strikes = new Map();
  function noteBadToken(req) { strike(req, 'ungültiges oder widerrufenes Sitzungs-Token'); }
  function strike(req, why) {
    const ip = ipOf(req);
    const now = Date.now();
    const s = strikes.get(ip) || { n: 0, since: now, warned: 0 };
    if (now - s.since > 5 * MIN) { s.n = 0; s.since = now; }
    s.n++;
    strikes.set(ip, s);
    if (s.n >= 15 && now - s.warned > 10 * MIN) {
      s.warned = now;
      audit.record({ action: 'api.unusual', result: 'failure', severity: 'warning', target: req.path, details: { why, count: s.n }, req });
    }
  }
  setInterval(() => { const now = Date.now(); for (const [k, s] of strikes) if (now - s.since > 15 * MIN) strikes.delete(k); }, 5 * MIN).unref();

  /* ---------- Middleware ---------- */
  function guard(check) {
    return (req, res, next) => {
      if (!secureTransport(req)) return fail(res, 403, 'Nur über HTTPS erlaubt');
      if (req.method !== 'GET' && req.method !== 'HEAD' && !sameOrigin(req)) { strike(req, 'fremde Herkunft'); return fail(res, 403, 'Ungültige Herkunft'); }
      const u = currentUser(req, res);
      if (!u) { strike(req, 'nicht angemeldet'); return fail(res, 401, 'Nicht angemeldet'); }
      const why = check(u);
      if (why) { strike(req, why); return fail(res, 403, why); }
      req.user = u;
      next();
    };
  }
  const requireEditor = guard(() => null);
  const requireAdmin = guard((u) => (u.role === 'redaktion' ? 'Die Redaktion hat nur Zugriff auf die Live-Kamera' : null));
  const requireGlobal = guard((u) => (u.role !== 'global' ? 'Das darf nur der Global Admin' : null));
  /** Frische Bestätigung mit dem zweiten Faktor verlangen (kritische Aktionen). */
  const requireStepUp = (maxAge = POLICY.stepUp) => (req, res, next) => {
    const s = req.session;
    if (!s || !s.stepUpAt || Date.now() - s.stepUpAt > maxAge) {
      return fail(res, 403, 'Bitte mit deinem Handy bestätigen', { stepUp: true, methods: methodsOf(req.user) });
    }
    next();
  };

  /* ================================================================ */
  /* Ausstehende Anmeldung (nach dem Passwort)                         */
  /* ================================================================ */
  const pendings = new Map(); // hash -> { userId, step, created, attempts, ... }
  function newPending(req, res, u, step, extra = {}) {
    const token = rand(32);
    const p = { userId: u.id, step, created: Date.now(), attempts: 0, local: isLocal(req), ...extra };
    pendings.set(sha256(token), p);
    setCookie(res, req, 'woc_pending', token, POLICY.pendingTtl);
    return p;
  }
  function pendingOf(req) {
    const t = cookies(req).woc_pending;
    if (!t) return null;
    const p = pendings.get(sha256(t));
    if (!p) return null;
    if (Date.now() - p.created > POLICY.pendingTtl) { pendings.delete(sha256(t)); return null; }
    return p;
  }
  function killPending(req, res) {
    const t = cookies(req).woc_pending;
    if (t) pendings.delete(sha256(t));
    setCookie(res, req, 'woc_pending', '', 0);
  }
  setInterval(() => { const now = Date.now(); for (const [k, p] of pendings) if (now - p.created > POLICY.pendingTtl) pendings.delete(k); }, MIN).unref();
  const tooMany = (p) => { p.attempts++; return p.attempts > 5; };

  /* ---------- Geräte ---------- */
  function deviceOfReq(req, u) {
    const t = cookies(req).woc_dev;
    if (!t) return null;
    const h = sha256(t);
    return S().devices.find((d) => d.hash === h && d.userId === u.id && d.expires > Date.now()) || null;
  }
  function trustDevice(req, res, u, { approvedBy = null } = {}) {
    let t = cookies(req).woc_dev;
    if (!t || !/^[\w-]{40,}$/.test(t)) t = rand(32);
    const h = sha256(t);
    let d = S().devices.find((x) => x.hash === h && x.userId === u.id);
    const now = Date.now();
    if (!d) {
      d = { id: crypto.randomBytes(6).toString('hex'), hash: h, userId: u.id, device: deviceOf(req.headers['user-agent']), ip: ipOf(req), createdAt: now, approvedBy };
      S().devices.push(d);
    }
    d.lastSeen = now;
    d.expires = now + POLICY.deviceTtl;
    setCookie(res, req, 'woc_dev', t, POLICY.deviceTtl, 'Strict');
    save();
    return d;
  }

  /* ---------- Session nach erfolgreicher Anmeldung ---------- */
  function finishLogin(req, res, u, { mfa, via }) {
    let dev = deviceOfReq(req, u);
    const known = !!dev;
    dev = trustDevice(req, res, u, dev ? {} : { approvedBy: via });
    if (!known) audit.record({ action: 'device.new', result: 'info', severity: u.role === 'redaktion' ? 'info' : 'warning', userId: u.id, target: dev.device, details: { via }, req });
    const s = createSession(req, res, u, { mfa, viaBackup: via === 'backup', deviceHash: dev.hash });
    killPending(req, res);
    audit.record({ action: 'login.success', result: 'success', severity: via === 'backup' ? 'warning' : u.role === 'global' ? 'info' : 'info', userId: u.id, details: { via, role: u.role }, req });
    return s;
  }
  const onFactorOk = (req, res, ctxt, u, via) => {
    if (ctxt.kind === 'pending') {
      const p = ctxt.p;
      if (p.needsPwChange) { p.step = 'password'; p.mfaOk = via; return res.json({ next: 'password' }); }
      finishLogin(req, res, u, { mfa: true, via });
      return res.json({ ok: true, user: publicUser(u) });
    }
    ctxt.s.stepUpAt = Date.now();
    if (via === 'backup') ctxt.s.viaBackup = true;
    persistSessions(true);
    audit.record({ action: 'stepup.success', result: 'success', userId: u.id, details: { via }, req });
    return res.json({ ok: true });
  };

  /** Kontext für Faktor-Prüfungen: ausstehende Anmeldung (Schritt „mfa“) oder angemeldete Sitzung (Step-up). */
  function factorContext(req, res) {
    const p = pendingOf(req);
    if (p && p.step === 'mfa') return { kind: 'pending', p, u: findUser(p.userId) };
    const u = currentUser(req, res);
    if (u && needs2fa(u)) return { kind: 'session', s: req.session, u };
    return null;
  }

  /* ================================================================ */
  /* Routen                                                            */
  /* ================================================================ */
  const json = express.json({ limit: '64kb' });
  const authLimit = (req, res, next) => {
    if (!rateLimit('auth:' + ipOf(req), 60, 10 * MIN)) return fail(res, 429, 'Zu viele Versuche. Bitte später erneut probieren.');
    next();
  };
  app.use(['/api/auth', '/api/account', '/api/security'], json, (req, res, next) => {
    if (!secureTransport(req)) return fail(res, 403, 'Nur über HTTPS erlaubt');
    if (req.method !== 'GET' && !sameOrigin(req)) { strike(req, 'fremde Herkunft'); return fail(res, 403, 'Ungültige Herkunft'); }
    next();
  });

  // Benutzerliste für die Anmeldeseite: nur Name und Bild (keine Rollen, keine Sicherheitsinfos)
  app.get('/api/admin/users', (req, res) => res.json({ users: users().map(loginUser) }));
  // alte Login-Routen gibt es nicht mehr – keine Umgehung der 2FA
  app.post(['/api/admin/login', '/api/admin/reset-password'], (req, res) => {
    strike(req, 'alte Login-Route');
    audit.record({ action: 'login.legacy_route', result: 'failure', severity: 'warning', target: req.path, req });
    fail(res, 410, 'Diese Anmeldung gibt es nicht mehr. Bitte die Seite neu laden.');
  });

  /* ---------- Schritt 1: Passwort ---------- */
  app.post('/api/auth/login', authLimit, async (req, res) => {
    const ip = ipOf(req);
    const u = findUser(String(req.body?.userId || ''));
    if (failedRecently('ip:' + ip) >= LIMIT.ip || (u && failedRecently('user:' + u.id) >= LIMIT.user)) {
      audit.record({ action: 'login.ratelimit', result: 'failure', severity: 'warning', userId: u && u.id, req });
      return fail(res, 429, 'Zu viele Versuche. Bitte 15 Minuten warten.');
    }
    const { ok, upgrade } = await verifyPassword(u, req.body?.password);
    if (!ok) {
      noteFail('ip:' + ip);
      if (u) noteFail('user:' + u.id);
      audit.record({ action: 'login.password_wrong', result: 'failure', userId: u ? u.id : null, target: u ? null : 'unbekannter Benutzer', req });
      const n = (failCount.get(u ? u.id : ip) || 0) + 1;
      failCount.set(u ? u.id : ip, n);
      if (n === 5 || n === 15) audit.record({ action: 'login.many_failures', result: 'failure', severity: 'warning', userId: u ? u.id : null, details: { count: n }, req });
      return fail(res, 401, u && !u.pass ? 'Für diesen Benutzer wurde noch kein Passwort vergeben.' : 'Benutzer oder Passwort falsch');
    }
    failCount.delete(u.id);
    if (upgrade) { u.pass = await hashPassword(req.body.password); save(); }
    const needsPwChange = !!u.mustChangePassword || (u.role === 'global' && !!ctx.startPasswordActive());

    if (u.role === 'redaktion') {
      if (deviceOfReq(req, u)) {
        if (needsPwChange) { newPending(req, res, u, 'password', { needsPwChange: true, mfaOk: 'device' }); return res.json({ next: 'password' }); }
        finishLogin(req, res, u, { mfa: false, via: 'device' });
        return res.json({ ok: true, user: publicUser(u) });
      }
      const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
      const a = { id: crypto.randomBytes(6).toString('hex'), userId: u.id, code, createdAt: Date.now(), expires: Date.now() + POLICY.approvalTtl, ip, device: deviceOf(req.headers['user-agent']) };
      S().approvals = S().approvals.filter((x) => x.userId !== u.id);
      S().approvals.push(a);
      save();
      newPending(req, res, u, 'device', { approvalId: a.id, needsPwChange });
      audit.record({ action: 'device.approval_requested', result: 'info', severity: 'warning', userId: u.id, target: a.device, req });
      broadcast('security', { approvals: true }, ['admin']);
      return res.json({ next: 'device' });
    }

    if (hasFactor(u)) {
      newPending(req, res, u, 'mfa', { needsPwChange });
      return res.json({ next: 'mfa', methods: methodsOf(u) });
    }
    // noch keine 2FA eingerichtet
    if (u.role === 'global' && isLocal(req)) { // Ersteinrichtung direkt am Server-Rechner
      newPending(req, res, u, 'enroll', { needsPwChange });
      return res.json({ next: 'enroll' });
    }
    if (u.role === 'global' && !u.enrollAllowed) {
      audit.record({ action: 'mfa.enroll_blocked', result: 'failure', severity: 'warning', userId: u.id, details: { why: 'nicht am Server-Rechner' }, req });
      return fail(res, 403, 'Die Zwei-Faktor-Einrichtung für den Global Admin geht nur direkt am Rechner, auf dem die Wall of Content läuft (http://localhost:3000/admin).');
    }
    newPending(req, res, u, 'invite', { needsPwChange });
    return res.json({ next: 'invite' });
  });
  const failCount = new Map();
  setInterval(() => failCount.clear(), 60 * MIN).unref();

  /* ---------- Redaktion: neues Gerät freigeben ---------- */
  app.post('/api/auth/device', authLimit, (req, res) => {
    const p = pendingOf(req);
    if (!p || p.step !== 'device') return fail(res, 401, 'Anmeldung abgelaufen – bitte neu anmelden');
    const u = findUser(p.userId);
    const a = S().approvals.find((x) => x.id === p.approvalId && x.userId === p.userId && x.expires > Date.now());
    if (!u || !a) { killPending(req, res); return fail(res, 401, 'Freigabe abgelaufen – bitte neu anmelden'); }
    if (tooMany(p)) {
      killPending(req, res);
      S().approvals = S().approvals.filter((x) => x !== a); save();
      audit.record({ action: 'device.approval_locked', result: 'failure', severity: 'warning', userId: u.id, req });
      return fail(res, 429, 'Zu viele falsche Codes – bitte neu anmelden');
    }
    const got = String(req.body?.code || '').replace(/\D/g, '');
    if (got.length !== 6 || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(a.code))) {
      audit.record({ action: 'device.approval_wrong', result: 'failure', userId: u.id, req });
      return fail(res, 401, 'Code falsch');
    }
    S().approvals = S().approvals.filter((x) => x !== a);
    save();
    audit.record({ action: 'device.approved', result: 'success', userId: u.id, target: a.device, req });
    if (p.needsPwChange) { p.step = 'password'; p.mfaOk = 'device'; return res.json({ next: 'password' }); }
    finishLogin(req, res, u, { mfa: false, via: 'device' });
    res.json({ ok: true, user: publicUser(u) });
  });

  /* ---------- Einrichtungscode (Ersteinrichtung der 2FA für Admins) ---------- */
  app.post('/api/auth/invite', authLimit, (req, res) => {
    const p = pendingOf(req);
    if (!p || p.step !== 'invite') return fail(res, 401, 'Anmeldung abgelaufen – bitte neu anmelden');
    if (tooMany(p)) { killPending(req, res); return fail(res, 429, 'Zu viele Versuche – bitte neu anmelden'); }
    const code = String(req.body?.code || '').trim().toUpperCase().replace(/[^A-Z2-7]/g, '');
    const inv = S().invites.find((i) => i.userId === p.userId && !i.usedAt && i.expires > Date.now()
      && crypto.timingSafeEqual(Buffer.from(i.hash, 'hex'), Buffer.from(sha256(code), 'hex')));
    if (!inv) {
      audit.record({ action: 'mfa.invite_wrong', result: 'failure', severity: 'warning', userId: p.userId, req });
      return fail(res, 401, 'Einrichtungscode falsch oder abgelaufen');
    }
    inv.usedAt = Date.now();
    save();
    p.step = 'enroll';
    audit.record({ action: 'mfa.invite_used', result: 'success', userId: p.userId, req });
    res.json({ next: 'enroll' });
  });

  /* ---------- Ersteinrichtung bzw. weiteres Gerät: Authenticator-App ---------- */
  /** Wer darf gerade einen Faktor hinzufügen? Ausstehende Ersteinrichtung oder Sitzung mit frischem Step-up. */
  function enrollContext(req, res) {
    const p = pendingOf(req);
    if (p && p.step === 'enroll') return { kind: 'pending', p, u: findUser(p.userId), store: p };
    const u = currentUser(req, res);
    if (u && needs2fa(u) && req.session.stepUpAt && Date.now() - req.session.stepUpAt < POLICY.stepUp) {
      return { kind: 'session', s: req.session, u, store: req.session };
    }
    return null;
  }
  app.post('/api/auth/totp/setup', authLimit, async (req, res) => {
    const c = enrollContext(req, res);
    if (!c) return fail(res, 403, 'Bitte zuerst mit dem Handy bestätigen', { stepUp: true });
    const secret = totp.newSecret();
    c.store.totpPending = { secret, created: Date.now() };
    if (c.kind === 'session') persistSessions(true);
    const uri = totp.otpauthUrl({ secret, account: c.u.name });
    const svg = await QRCode.toString(uri, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
    res.json({ secret: secret.replace(/(.{4})/g, '$1 ').trim(), uri, qr: svg });
  });
  app.post('/api/auth/totp/confirm', authLimit, (req, res) => {
    const c = enrollContext(req, res);
    if (!c || !c.store.totpPending) return fail(res, 400, 'Bitte die Einrichtung neu starten');
    if (c.kind === 'pending' && tooMany(c.p)) { killPending(req, res); return fail(res, 429, 'Zu viele Versuche – bitte neu anmelden'); }
    const ctr = totp.verify(c.store.totpPending.secret, req.body?.code);
    if (ctr === null) return fail(res, 401, 'Code stimmt nicht – Uhrzeit am Handy prüfen und den aktuellen Code eingeben');
    const m = mfaOf(c.u);
    m.totp = { secret: c.store.totpPending.secret, lastCounter: ctr, createdAt: Date.now() };
    delete c.store.totpPending;
    if (c.kind === 'pending') c.p.added = true;
    save();
    audit.record({ action: 'mfa.totp_added', result: 'success', severity: c.kind === 'session' ? 'warning' : 'info', userId: c.u.id, req });
    res.json({ ok: true });
  });

  /* ---------- Passkeys (WebAuthn) ---------- */
  const rpOf = (req) => ({ rpID: req.hostname, origin: `${req.secure ? 'https' : 'http'}://${req.headers.host}` });
  app.post('/api/auth/passkey/register-options', authLimit, async (req, res) => {
    const c = enrollContext(req, res);
    if (!c) return fail(res, 403, 'Bitte zuerst mit dem Handy bestätigen', { stepUp: true });
    const { rpID } = rpOf(req);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(rpID) || rpID.includes(':')) {
      return fail(res, 400, 'Passkeys funktionieren nur über „localhost“ oder einen Namen mit echtem Zertifikat, nicht über eine IP-Adresse. Bitte die Authenticator-App verwenden.');
    }
    const m = mfaOf(c.u);
    const options = await generateRegistrationOptions({
      rpName: 'Wall of Content', rpID, userName: c.u.name, userDisplayName: c.u.name,
      userID: Buffer.from(c.u.id, 'utf8'), attestationType: 'none',
      excludeCredentials: m.passkeys.map((k) => ({ id: k.id, transports: k.transports })),
      authenticatorSelection: { residentKey: 'preferred', userVerification: 'required' },
    });
    c.store.webauthnReg = { challenge: options.challenge, rpID, created: Date.now() };
    if (c.kind === 'session') persistSessions(true);
    res.json(options);
  });
  app.post('/api/auth/passkey/register', authLimit, async (req, res) => {
    const c = enrollContext(req, res);
    if (!c || !c.store.webauthnReg) return fail(res, 400, 'Bitte die Einrichtung neu starten');
    const { origin } = rpOf(req);
    const exp = c.store.webauthnReg;
    delete c.store.webauthnReg;
    if (Date.now() - exp.created > 5 * MIN) return fail(res, 400, 'Zeit abgelaufen – bitte erneut versuchen');
    let v;
    try {
      v = await verifyRegistrationResponse({ response: req.body?.response, expectedChallenge: exp.challenge, expectedOrigin: origin, expectedRPID: exp.rpID, requireUserVerification: true });
    } catch (e) {
      audit.record({ action: 'mfa.passkey_register_failed', result: 'failure', userId: c.u.id, details: { why: String(e.message).slice(0, 120) }, req });
      return fail(res, 400, 'Passkey konnte nicht geprüft werden');
    }
    if (!v.verified) return fail(res, 400, 'Passkey wurde nicht bestätigt');
    const cred = v.registrationInfo.credential;
    const m = mfaOf(c.u);
    m.passkeys.push({
      id: cred.id, publicKey: Buffer.from(cred.publicKey).toString('base64'), counter: cred.counter, transports: cred.transports || [],
      rpID: exp.rpID, name: clean(req.body?.name, 40) || `Passkey ${m.passkeys.length + 1}`, createdAt: Date.now(), lastUsedAt: null,
    });
    if (c.kind === 'pending') c.p.added = true;
    save();
    audit.record({ action: 'mfa.passkey_added', result: 'success', severity: c.kind === 'session' ? 'warning' : 'info', userId: c.u.id, target: m.passkeys[m.passkeys.length - 1].name, req });
    res.json({ ok: true });
  });

  app.post('/api/auth/passkey/options', authLimit, async (req, res) => {
    const c = factorContext(req, res);
    if (!c || !c.u) return fail(res, 401, 'Anmeldung abgelaufen – bitte neu anmelden');
    const { rpID } = rpOf(req);
    const keys = mfaOf(c.u).passkeys.filter((k) => k.rpID === rpID);
    if (!keys.length) return fail(res, 400, 'Für diese Adresse ist kein Passkey eingerichtet. Bitte den Code aus der Authenticator-App verwenden.');
    const options = await generateAuthenticationOptions({ rpID, allowCredentials: keys.map((k) => ({ id: k.id, transports: k.transports })), userVerification: 'required' });
    (c.kind === 'pending' ? c.p : c.s).webauthnAuth = { challenge: options.challenge, rpID, created: Date.now() };
    res.json(options);
  });
  app.post('/api/auth/passkey/verify', authLimit, async (req, res) => {
    const c = factorContext(req, res);
    if (!c || !c.u) return fail(res, 401, 'Anmeldung abgelaufen – bitte neu anmelden');
    const holder = c.kind === 'pending' ? c.p : c.s;
    const exp = holder.webauthnAuth;
    delete holder.webauthnAuth;
    if (!exp || Date.now() - exp.created > 5 * MIN) return fail(res, 400, 'Zeit abgelaufen – bitte erneut versuchen');
    if (c.kind === 'pending' && tooMany(c.p)) { killPending(req, res); return fail(res, 429, 'Zu viele Versuche – bitte neu anmelden'); }
    const resp = req.body?.response;
    const key = mfaOf(c.u).passkeys.find((k) => resp && k.id === resp.id);
    let v = null;
    if (key) {
      try {
        v = await verifyAuthenticationResponse({
          response: resp, expectedChallenge: exp.challenge, expectedOrigin: rpOf(req).origin, expectedRPID: exp.rpID, requireUserVerification: true,
          credential: { id: key.id, publicKey: new Uint8Array(Buffer.from(key.publicKey, 'base64')), counter: key.counter, transports: key.transports },
        });
      } catch { v = null; }
    }
    if (!v || !v.verified) {
      noteFail('mfa:' + c.u.id);
      audit.record({ action: c.kind === 'pending' ? 'login.mfa_failed' : 'stepup.failed', result: 'failure', severity: 'warning', userId: c.u.id, details: { via: 'passkey' }, req });
      return fail(res, 401, 'Passkey nicht akzeptiert');
    }
    key.counter = v.authenticationInfo.newCounter;
    key.lastUsedAt = Date.now();
    save();
    onFactorOk(req, res, c, c.u, 'passkey');
  });

  /* ---------- zweiter Faktor: Code aus der App / Backup-Code ---------- */
  app.post('/api/auth/totp', authLimit, (req, res) => {
    const c = factorContext(req, res);
    if (!c || !c.u) return fail(res, 401, 'Anmeldung abgelaufen – bitte neu anmelden');
    const u = c.u;
    if (failedRecently('mfa:' + u.id) >= LIMIT.mfa || (c.kind === 'pending' && tooMany(c.p))) {
      if (c.kind === 'pending') killPending(req, res);
      audit.record({ action: 'mfa.locked', result: 'failure', severity: 'critical', userId: u.id, req });
      return fail(res, 429, 'Zu viele falsche Codes. Bitte 15 Minuten warten.');
    }
    const t = mfaOf(u).totp;
    const ctr = t ? totp.verify(t.secret, req.body?.code, { lastCounter: t.lastCounter ?? -1 }) : null;
    if (ctr === null) {
      noteFail('mfa:' + u.id);
      audit.record({ action: c.kind === 'pending' ? 'login.mfa_failed' : 'stepup.failed', result: 'failure', severity: 'warning', userId: u.id, details: { via: 'totp' }, req });
      return fail(res, 401, 'Code falsch oder schon benutzt');
    }
    t.lastCounter = ctr;
    save();
    onFactorOk(req, res, c, u, 'totp');
  });
  app.post('/api/auth/backup', authLimit, async (req, res) => {
    const c = factorContext(req, res);
    if (!c || !c.u) return fail(res, 401, 'Anmeldung abgelaufen – bitte neu anmelden');
    const u = c.u;
    if (failedRecently('mfa:' + u.id) >= LIMIT.mfa || (c.kind === 'pending' && tooMany(c.p))) {
      if (c.kind === 'pending') killPending(req, res);
      return fail(res, 429, 'Zu viele Versuche. Bitte 15 Minuten warten.');
    }
    if (!(await useBackupCode(u, req.body?.code))) {
      noteFail('mfa:' + u.id);
      audit.record({ action: 'mfa.backup_failed', result: 'failure', severity: 'warning', userId: u.id, req });
      return fail(res, 401, 'Backup-Code falsch oder schon benutzt');
    }
    const left = mfaOf(u).backup.filter((b) => !b.usedAt).length;
    audit.record({ action: 'mfa.backup_used', result: 'success', severity: 'critical', userId: u.id, details: { left }, req });
    onFactorOk(req, res, c, u, 'backup');
  });

  /* ---------- Einrichtung abschließen: Backup-Codes einmalig anzeigen ---------- */
  app.post('/api/auth/enroll/finish', authLimit, async (req, res) => {
    const p = pendingOf(req);
    if (!p || p.step !== 'enroll') return fail(res, 401, 'Anmeldung abgelaufen – bitte neu anmelden');
    const u = findUser(p.userId);
    if (!u || !hasFactor(u) || !p.added) return fail(res, 400, 'Bitte zuerst Passkey oder Authenticator-App einrichten');
    const codes = await newBackupCodes(u);
    u.enrollAllowed = false;
    mfaOf(u).enrolledAt = Date.now();
    save();
    audit.record({ action: 'mfa.enrolled', result: 'success', severity: u.role === 'global' ? 'warning' : 'info', userId: u.id, details: { methods: methodsOf(u) }, req });
    if (p.needsPwChange) { p.step = 'password'; p.mfaOk = 'enroll'; return res.json({ next: 'password', backupCodes: codes }); }
    finishLogin(req, res, u, { mfa: true, via: 'enroll' });
    res.json({ ok: true, backupCodes: codes, user: publicUser(u) });
  });

  /* ---------- Passwort ändern müssen (Startpasswort / vom Global Admin gesetzt) ---------- */
  app.post('/api/auth/password', authLimit, async (req, res) => {
    const p = pendingOf(req);
    if (!p || p.step !== 'password' || !p.mfaOk) return fail(res, 401, 'Anmeldung abgelaufen – bitte neu anmelden');
    const u = findUser(p.userId);
    const why = passwordProblem(req.body?.next, u);
    if (why) return fail(res, 400, why);
    if ((await verifyPassword(u, req.body.next)).ok) return fail(res, 400, 'Bitte ein neues Passwort wählen');
    await setPassword(u, req.body.next);
    audit.record({ action: 'password.changed', result: 'success', severity: u.role === 'global' ? 'warning' : 'info', userId: u.id, details: { by: 'self', at: 'login' }, req });
    finishLogin(req, res, u, { mfa: needs2fa(u), via: p.mfaOk });
    res.json({ ok: true, user: publicUser(u) });
  });

  app.get('/api/auth/me', (req, res) => {
    const u = currentUser(req, res);
    const p = pendingOf(req);
    res.json({
      user: u ? publicUser(u) : null, admin: !!u && u.role !== 'redaktion', editor: !!u,
      pending: p ? { step: p.step, methods: p.step === 'mfa' ? methodsOf(findUser(p.userId)) : undefined } : null,
      secure: secureTransport(req), local: isLocal(req),
      httpsUrl: HTTPS_PORT ? `https://${req.hostname}:${HTTPS_PORT}` : null,
    });
  });
  app.get('/api/admin/me', (req, res) => {
    const u = currentUser(req, res);
    res.json({ admin: !!u && u.role !== 'redaktion', editor: !!u, user: u ? publicUser(u) : null });
  });

  app.post(['/api/auth/logout', '/api/admin/logout'], json, (req, res) => {
    const r = sessionOf(req);
    if (r && r.hash) {
      audit.record({ action: 'logout', result: 'success', userId: r.s.userId, req });
      dropSession(r.hash);
    }
    killPending(req, res);
    setCookie(res, req, 'woc_s', '', 0);
    res.json({ ok: true });
  });

  /* ================================================================ */
  /* Eigenes Konto                                                     */
  /* ================================================================ */
  const ownSessions = (u, curHash) => [...live.entries()].filter(([, s]) => !s.aliasOf && s.userId === u.id)
    .map(([h, s]) => ({ id: s.id, device: s.device, ip: s.ip, createdAt: s.createdAt, lastSeen: s.lastSeen, current: h === curHash }));
  app.get('/api/account/security', requireEditor, (req, res) => {
    const u = req.user;
    const m = u.mfa || {};
    res.json({
      user: publicUser(u),
      needs2fa: needs2fa(u),
      totp: !!m.totp,
      passkeys: (m.passkeys || []).map((k) => ({ id: k.id, name: k.name, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt, rpID: k.rpID })),
      backupLeft: (m.backup || []).filter((b) => !b.usedAt).length,
      passChangedAt: u.passChangedAt || null,
      sessions: ownSessions(u, req._sess && req._sess.hash),
      devices: S().devices.filter((d) => d.userId === u.id).map((d) => ({ id: d.id, device: d.device, createdAt: d.createdAt, lastSeen: d.lastSeen })),
      stepUpValid: !!(req.session.stepUpAt && Date.now() - req.session.stepUpAt < POLICY.stepUp),
    });
  });
  app.post('/api/account/logout-all', requireEditor, (req, res) => {
    const cur = req._sess && req._sess.hash;
    let n = 0;
    for (const [h, s] of [...live]) if (!s.aliasOf && s.userId === req.user.id && h !== cur) { dropSession(h); n++; }
    audit.record({ action: 'session.revoke_all_own', result: 'success', details: { count: n }, req });
    res.json({ ok: true, count: n });
  });
  app.delete('/api/account/sessions/:id', requireEditor, (req, res) => {
    const hit = [...live].find(([, s]) => !s.aliasOf && s.id === req.params.id && s.userId === req.user.id);
    if (!hit) return fail(res, 404, 'Sitzung nicht gefunden');
    dropSession(hit[0], 'vom Benutzer beendet', req);
    res.json({ ok: true });
  });
  app.post('/api/account/password', requireEditor, (req, res, next) => (needs2fa(req.user) ? requireStepUp()(req, res, next) : next()), async (req, res) => {
    if (!rateLimit('pw:' + req.user.id, 10, 15 * MIN)) return fail(res, 429, 'Zu viele Versuche');
    const { current, next } = req.body || {};
    if (!(await verifyPassword(req.user, current)).ok) {
      audit.record({ action: 'password.change_failed', result: 'failure', severity: 'warning', details: { why: 'aktuelles Passwort falsch' }, req });
      return fail(res, 403, 'Aktuelles Passwort ist falsch');
    }
    const why = passwordProblem(next, req.user);
    if (why) return fail(res, 400, why);
    await setPassword(req.user, next);
    const cur = req._sess && req._sess.hash;
    for (const [h, s] of [...live]) if (!s.aliasOf && s.userId === req.user.id && h !== cur) dropSession(h);
    audit.record({ action: 'password.changed', result: 'success', severity: req.user.role === 'global' ? 'critical' : 'warning', details: { by: 'self' }, req });
    res.json({ ok: true });
  });
  app.post('/api/account/backup-codes', requireAdmin, requireStepUp(), async (req, res) => {
    const codes = await newBackupCodes(req.user);
    audit.record({ action: 'mfa.backup_regenerated', result: 'success', severity: 'warning', req });
    res.json({ backupCodes: codes });
  });
  const keepOne = (u, drop) => { const m = mfaOf(u); const left = (m.totp && drop !== 'totp' ? 1 : 0) + m.passkeys.filter((k) => k.id !== drop).length; return left > 0; };
  app.delete('/api/account/totp', requireAdmin, requireStepUp(POLICY.stepUpCritical), (req, res) => {
    if (!keepOne(req.user, 'totp')) return fail(res, 400, 'Mindestens ein zweiter Faktor muss bleiben. Richte zuerst einen Passkey ein.');
    mfaOf(req.user).totp = null;
    save();
    audit.record({ action: 'mfa.totp_removed', result: 'success', severity: 'critical', req });
    res.json({ ok: true });
  });
  app.delete('/api/account/passkeys/:id', requireAdmin, requireStepUp(POLICY.stepUpCritical), (req, res) => {
    const m = mfaOf(req.user);
    const k = m.passkeys.find((x) => x.id === req.params.id);
    if (!k) return fail(res, 404, 'Passkey nicht gefunden');
    if (!keepOne(req.user, k.id)) return fail(res, 400, 'Mindestens ein zweiter Faktor muss bleiben.');
    m.passkeys = m.passkeys.filter((x) => x !== k);
    save();
    audit.record({ action: 'mfa.passkey_removed', result: 'success', severity: 'critical', target: k.name, req });
    res.json({ ok: true });
  });

  /* ================================================================ */
  /* Benutzerverwaltung (nur Global Admin, mit Handy-Bestätigung)      */
  /* ================================================================ */
  app.post('/api/admin/users', requireGlobal, requireStepUp(), (req, res) => {
    const name = clean(req.body?.name, 40);
    if (name.length < 2) return fail(res, 400, 'Bitte einen Namen angeben');
    if (users().length >= 50) return fail(res, 400, 'Zu viele Benutzer');
    if (users().some((u) => u.name.toLowerCase() === name.toLowerCase())) return fail(res, 409, 'Diesen Namen gibt es schon');
    const role = req.body?.role === 'redaktion' ? 'redaktion' : 'admin';
    const u = { id: newId(), name, role, avatar: null, pass: null, mfa: { totp: null, passkeys: [], backup: [] } };
    users().push(u);
    save();
    audit.record({ action: 'user.created', result: 'success', severity: 'warning', target: `${u.id} (${name}, ${role})`, req });
    res.status(201).json({ user: publicUser(u) });
  });
  app.patch('/api/admin/users/:id', requireGlobal, requireStepUp(), async (req, res) => {
    const u = findUser(req.params.id);
    if (!u) return fail(res, 404, 'Benutzer nicht gefunden');
    const { name, password, role } = req.body || {};
    if (name !== undefined) {
      const n = clean(name, 40);
      if (n.length < 2) return fail(res, 400, 'Bitte einen Namen angeben');
      u.name = n;
    }
    if (role !== undefined) {
      if (!['admin', 'global', 'redaktion'].includes(role)) return fail(res, 400, 'Unbekannte Rolle');
      if (u.role === 'global' && role !== 'global' && users().filter((x) => x.role === 'global').length < 2) return fail(res, 400, 'Es muss mindestens einen Global Admin geben');
      if (u.id === req.user.id && role !== 'global') return fail(res, 400, 'Du kannst dir die Global-Admin-Rolle nicht selbst nehmen');
      if (u.role !== role) {
        audit.record({ action: 'user.role_changed', result: 'success', severity: role === 'global' || u.role === 'global' ? 'critical' : 'warning', target: u.id, details: { from: u.role, to: role }, req });
        u.role = role;
        for (const [h, s] of [...live]) if (!s.aliasOf && s.userId === u.id) dropSession(h); // neue Rolle -> neu anmelden
      }
    }
    if (password !== undefined && password !== '') {
      const why = passwordProblem(password, u);
      if (why) return fail(res, 400, why);
      if (u.id === req.user.id) return fail(res, 400, 'Dein eigenes Passwort änderst du unter „Mein Konto“');
      await setPassword(u, password, { mustChange: true });
      for (const [h, s] of [...live]) if (!s.aliasOf && s.userId === u.id) dropSession(h);
      audit.record({ action: 'password.reset_by_admin', result: 'success', severity: 'warning', target: u.id, req });
    }
    save();
    res.json({ user: publicUser(u) });
  });
  app.delete('/api/admin/users/:id', requireGlobal, requireStepUp(POLICY.stepUpCritical), async (req, res) => {
    const u = findUser(req.params.id);
    if (!u) return fail(res, 404, 'Benutzer nicht gefunden');
    if (u.id === req.user.id) return fail(res, 400, 'Du kannst dich nicht selbst löschen');
    if (u.role === 'global' && users().filter((x) => x.role === 'global').length < 2) return fail(res, 400, 'Der letzte Global Admin kann nicht gelöscht werden');
    db().users = users().filter((x) => x !== u);
    for (const [h, s] of [...live]) if (!s.aliasOf && s.userId === u.id) dropSession(h);
    S().devices = S().devices.filter((d) => d.userId !== u.id);
    save();
    if (ctx.onUserDeleted) await ctx.onUserDeleted(u);
    audit.record({ action: 'user.deleted', result: 'success', severity: 'critical', target: `${u.id} (${u.name})`, req });
    res.json({ ok: true });
  });

  /* ================================================================ */
  /* Security Center (nur Global Admin)                                */
  /* ================================================================ */
  const userName = (id) => { const u = findUser(id); return u ? u.name : id || '–'; };
  app.get('/api/security/overview', requireGlobal, (req, res) => {
    const now = Date.now();
    const recent = audit.recent.slice(-600);
    const pick = (fn, n = 30) => recent.filter(fn).slice(-n).reverse().map((e) => ({ ...e, userName: e.userId ? userName(e.userId) : null }));
    res.json({
      now,
      status: ctx.status(),
      policy: { idleMin: POLICY.idle.admin / MIN, absoluteH: POLICY.absolute.admin / HOUR, stepUpMin: POLICY.stepUp / MIN, minPassword: POLICY.minPassword },
      users: users().map((u) => ({
        ...publicUser(u), needs2fa: needs2fa(u), totp: !!(u.mfa && u.mfa.totp), passkeys: (u.mfa && u.mfa.passkeys || []).length,
        backupLeft: (u.mfa && u.mfa.backup || []).filter((b) => !b.usedAt).length, passChangedAt: u.passChangedAt || null,
        mustChangePassword: !!u.mustChangePassword, enrolled: hasFactor(u),
      })),
      sessions: [...live.entries()].filter(([, s]) => !s.aliasOf).map(([h, s]) => ({
        id: s.id, userId: s.userId, userName: userName(s.userId), role: s.role, device: s.device, ip: s.ip, createdAt: s.createdAt,
        lastSeen: s.lastSeen, viaBackup: !!s.viaBackup, current: req._sess && h === req._sess.hash,
      })),
      devices: S().devices.map((d) => ({ id: d.id, userId: d.userId, userName: userName(d.userId), device: d.device, ip: d.ip, createdAt: d.createdAt, lastSeen: d.lastSeen, approvedBy: d.approvedBy })),
      approvals: S().approvals.filter((a) => a.expires > now).map((a) => ({ id: a.id, userId: a.userId, userName: userName(a.userId), code: a.code, device: a.device, ip: a.ip, createdAt: a.createdAt, expires: a.expires })),
      invites: S().invites.filter((i) => !i.usedAt && i.expires > now).map((i) => ({ userId: i.userId, userName: userName(i.userId), expires: i.expires })),
      alerts: S().alerts.slice(-100).reverse(),
      logins: pick((e) => e.action === 'login.success'),
      failures: pick((e) => e.result === 'failure', 50),
      newDevices: pick((e) => e.action === 'device.new' || e.action === 'device.approval_requested'),
      lastBackupAt: S().lastBackupAt || null,
    });
  });
  app.get('/api/security/audit', requireGlobal, async (req, res) => {
    const limit = Math.min(500, Math.max(1, Number(req.query.limit) || 200));
    if (req.query.source === 'remote') {
      try { return res.json({ source: 'supabase', events: await audit.readRemote(limit) }); } catch (e) { return fail(res, 502, 'Supabase nicht erreichbar: ' + e.message); }
    }
    res.json({ source: 'lokal', events: audit.recent.slice(-limit).reverse().map((e) => ({ ...e, userName: e.userId ? userName(e.userId) : null })) });
  });
  app.post('/api/security/verify', requireGlobal, async (req, res) => {
    const local = audit.verify();
    let remote = null;
    try { remote = await audit.verifyRemote(); } catch (e) { remote = { error: e.message }; }
    audit.record({ action: 'audit.verify', result: local.ok && (!remote || remote.ok !== false) ? 'success' : 'failure', severity: local.ok ? 'info' : 'critical', details: { local, remote }, req });
    res.json({ local, remote });
  });
  app.post('/api/security/alerts/ack', requireGlobal, (req, res) => {
    for (const a of S().alerts) if (!req.body?.id || a.id === req.body.id) a.ack = Date.now();
    save();
    res.json({ ok: true });
  });
  app.delete('/api/security/sessions/:id', requireGlobal, requireStepUp(), (req, res) => {
    const hit = [...live].find(([, s]) => !s.aliasOf && s.id === req.params.id);
    if (!hit) return fail(res, 404, 'Sitzung nicht gefunden');
    dropSession(hit[0], 'vom Global Admin beendet', req);
    res.json({ ok: true });
  });
  app.post('/api/security/sessions/revoke-all', requireGlobal, requireStepUp(), (req, res) => {
    const cur = req._sess && req._sess.hash;
    let n = 0;
    for (const [h, s] of [...live]) if (!s.aliasOf && h !== cur) { live.delete(h); n++; }
    persistSessions(true);
    audit.record({ action: 'session.revoke_all', result: 'success', severity: 'warning', details: { count: n }, req });
    res.json({ ok: true, count: n });
  });
  app.delete('/api/security/devices/:id', requireGlobal, requireStepUp(), (req, res) => {
    const d = S().devices.find((x) => x.id === req.params.id);
    if (!d) return fail(res, 404, 'Gerät nicht gefunden');
    S().devices = S().devices.filter((x) => x !== d);
    for (const [h, s] of [...live]) if (!s.aliasOf && s.deviceHash === d.hash) dropSession(h);
    save();
    audit.record({ action: 'device.removed', result: 'success', severity: 'warning', userId: req.user.id, target: `${userName(d.userId)}: ${d.device}`, req });
    res.json({ ok: true });
  });
  app.post('/api/security/approvals/:id/deny', requireGlobal, (req, res) => {
    const a = S().approvals.find((x) => x.id === req.params.id);
    S().approvals = S().approvals.filter((x) => x !== a);
    save();
    if (a) audit.record({ action: 'device.approval_denied', result: 'success', severity: 'warning', target: `${userName(a.userId)}: ${a.device}`, req });
    res.json({ ok: true });
  });
  app.post('/api/security/users/:id/invite', requireGlobal, requireStepUp(), (req, res) => {
    const u = findUser(req.params.id);
    if (!u || !needs2fa(u)) return fail(res, 404, 'Benutzer nicht gefunden');
    if (hasFactor(u)) return fail(res, 400, `${u.name} hat die Zwei-Faktor-Anmeldung schon eingerichtet. Zum Neu-Einrichten zuerst „2FA zurücksetzen“.`);
    const code = totp.base32Encode(crypto.randomBytes(10)).slice(0, 12);
    S().invites = S().invites.filter((i) => i.userId !== u.id);
    S().invites.push({ userId: u.id, hash: sha256(code), expires: Date.now() + POLICY.inviteTtl, createdBy: req.user.id });
    if (u.role === 'global') u.enrollAllowed = true; // zweiter Global Admin darf dann auch übers Netz einrichten
    save();
    audit.record({ action: 'mfa.invite_created', result: 'success', severity: 'warning', target: u.id, req });
    res.json({ code: code.replace(/(.{4})/g, '$1-').slice(0, -1), expires: Date.now() + POLICY.inviteTtl });
  });
  app.post('/api/security/users/:id/reset-2fa', requireGlobal, requireStepUp(POLICY.stepUpCritical), (req, res) => {
    const u = findUser(req.params.id);
    if (!u) return fail(res, 404, 'Benutzer nicht gefunden');
    if (u.id === req.user.id) return fail(res, 400, 'Deine eigene 2FA verwaltest du unter „Mein Konto“');
    u.mfa = { totp: null, passkeys: [], backup: [] };
    for (const [h, s] of [...live]) if (!s.aliasOf && s.userId === u.id) dropSession(h);
    S().devices = S().devices.filter((d) => d.userId !== u.id);
    save();
    audit.record({ action: 'mfa.reset_by_admin', result: 'success', severity: 'critical', target: u.id, req });
    res.json({ ok: true });
  });

  /* ---------- Alarme ---------- */
  const ALERT_TEXT = {
    'login.many_failures': 'Mehrere fehlgeschlagene Anmeldungen',
    'login.ratelimit': 'Anmeldung wegen zu vieler Versuche gesperrt',
    'login.mfa_failed': 'Falscher zweiter Faktor bei der Anmeldung',
    'login.legacy_route': 'Zugriff auf eine abgeschaltete Login-Route',
    'device.new': 'Anmeldung von einem neuen Gerät',
    'device.approval_requested': 'Redaktion möchte ein neues Gerät freischalten',
    'mfa.locked': '2FA nach zu vielen falschen Codes gesperrt',
    'mfa.backup_used': 'Backup-Code wurde benutzt',
    'mfa.totp_removed': '2FA (Authenticator-App) wurde entfernt',
    'mfa.passkey_removed': 'Passkey wurde entfernt',
    'mfa.reset_by_admin': '2FA eines Benutzers wurde zurückgesetzt',
    'mfa.enrolled': 'Zwei-Faktor-Anmeldung eingerichtet',
    'mfa.totp_added': 'Authenticator-App als neuer Faktor hinzugefügt',
    'mfa.passkey_added': 'Neuer Passkey hinzugefügt',
    'mfa.invite_wrong': 'Falscher Einrichtungscode eingegeben',
    'mfa.invite_created': 'Einrichtungscode erzeugt',
    'mfa.enroll_blocked': '2FA-Einrichtung von außen blockiert',
    'mfa.backup_failed': 'Falscher Backup-Code',
    'mfa.backup_regenerated': 'Neue Backup-Codes erzeugt',
    'stepup.failed': 'Bestätigung mit dem Handy fehlgeschlagen',
    'device.approval_locked': 'Gerätefreigabe nach Fehlversuchen gesperrt',
    'device.approval_denied': 'Gerätefreigabe abgelehnt',
    'device.removed': 'Vertrauenswürdiges Gerät entfernt',
    'session.revoke_all': 'Alle Sitzungen beendet',
    'password.change_failed': 'Passwortänderung mit falschem Passwort versucht',
    'backup.created': 'Sicherung fehlgeschlagen',
    'data.hunt_reset': 'Color Hunt zurückgesetzt',
    'data.quiz_reset': 'Quiz-Rangliste gelöscht',
    'data.portal_reset': 'Besucher-App-Daten zurückgesetzt',
    'data.package_export': 'Komplettpaket exportiert',
    'password.changed': 'Passwort geändert',
    'password.reset_by_admin': 'Passwort von einem Admin zurückgesetzt',
    'user.role_changed': 'Berechtigung geändert',
    'user.created': 'Neuer Benutzer angelegt',
    'user.deleted': 'Benutzer gelöscht',
    'api.unusual': 'Ungewöhnliche Zugriffe auf geschützte Bereiche',
    'security.config': 'Sicherheitskonfiguration geändert',
    'security.key_rotated': 'Verschlüsselungsschlüssel rotiert',
    'backup.restore': 'Sicherung wird eingespielt',
    'recovery.cli': 'Notfall-Wiederherstellung am Server-Rechner',
    'audit.verify': 'Prüfung des Sicherheitsprotokolls fehlgeschlagen',
  };
  function onAlert(e) {
    const text = ALERT_TEXT[e.action] || e.action;
    const a = { id: crypto.randomBytes(6).toString('hex'), ts: e.ts, severity: e.severity, action: e.action, text, userName: e.userId ? userName(e.userId) : null, device: e.device, ip: e.ip, target: e.target, ack: null };
    S().alerts.push(a);
    if (S().alerts.length > 500) S().alerts.splice(0, S().alerts.length - 500);
    save();
    broadcast('security', { alert: a }, ['admin']);
    if (mailer) mailer.alert(a);
  }

  return {
    currentUser, isAdmin, requireEditor, requireAdmin, requireGlobal, requireStepUp, publicUser, sameOrigin, isLocal,
    secureTransport, hashPassword, verifyPassword, setPassword, globalAdmin, cookies, onAlert, POLICY, strike,
    sessionCount: () => [...live.values()].filter((s) => !s.aliasOf).length,
    revokeAll: () => { live.clear(); persistSessions(true); },
  };
};
