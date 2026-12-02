'use strict';
/* Admin-Panel: Tab „Sicherheit“ – eigenes Konto (2FA, Passkeys, Sitzungen, Passwort) und Security Center (Global Admin) */
(() => {
  const { toast } = window.adminApi;
  const panel = $('[data-panel="security"]');
  const badge = $('#secBadge');
  const when = (ms) => (ms ? new Date(ms).toLocaleString('de-DE', { dateStyle: 'short', timeStyle: 'short' }) : '–');
  const ago = (ms) => {
    if (!ms) return '–';
    const s = Math.round((Date.now() - ms) / 1000);
    return s < 60 ? 'gerade eben' : s < 3600 ? `vor ${Math.floor(s / 60)} Min` : s < 86400 ? `vor ${Math.floor(s / 3600)} Std` : when(ms);
  };
  const ROLE = { global: 'Global Admin', admin: 'Admin', redaktion: 'Redaktion' };
  const SEV = { info: 'ℹ️', warning: '⚠️', critical: '🚨' };
  const run = async (fn, ok) => { try { const r = await fn(); if (ok) toast(ok); load(); return r; } catch (e) { if (!e.stepUp) toast(e.message, true); return null; } };
  const empty = (t) => el('p', { class: 'muted small', text: t });
  let me = null;
  let timer = null;

  /* ---------- Mein Konto ---------- */
  function renderMine(a) {
    const box = $('#secMine');
    const parts = [];
    if (a.needs2fa) {
      parts.push(el('div', { class: 'sec-factors' },
        el('div', { class: 'sec-factor ' + (a.totp ? 'on' : 'off') },
          el('b', { text: '🔢 Authenticator-App' }), el('span', { text: a.totp ? 'eingerichtet' : 'nicht eingerichtet' }),
          a.totp && el('button', { class: 'btn small ghost', type: 'button', text: 'Entfernen', onclick: () => confirm('Authenticator-App als zweiten Faktor entfernen?') && run(() => api('/api/account/totp', { method: 'DELETE' }), 'Entfernt') })),
        ...a.passkeys.map((k) => el('div', { class: 'sec-factor on' },
          el('b', { text: '📱 ' + k.name }), el('span', { text: `seit ${when(k.createdAt)} · zuletzt ${ago(k.lastUsedAt)} · ${k.rpID}` }),
          el('button', { class: 'btn small ghost', type: 'button', text: 'Entfernen', onclick: () => confirm(`Passkey „${k.name}“ entfernen?`) && run(() => api('/api/account/passkeys/' + encodeURIComponent(k.id), { method: 'DELETE' }), 'Passkey entfernt') }))),
        el('div', { class: 'sec-factor ' + (a.backupLeft > 2 ? 'on' : 'warn') },
          el('b', { text: '🧾 Backup-Codes' }), el('span', { text: `${a.backupLeft} von 10 übrig` }),
          el('button', { class: 'btn small ghost', type: 'button', text: 'Neue Codes', onclick: async () => {
            if (!confirm('Neue Backup-Codes erzeugen? Die alten werden ungültig.')) return;
            const r = await run(() => api('/api/account/backup-codes', { method: 'POST' }));
            if (r) { await Auth.showBackupCodes(r.backupCodes); Auth.close(); }
          } }))),
      el('button', { class: 'btn small primary', type: 'button', text: '+ Gerät / Faktor hinzufügen', onclick: () => Auth.addFactor().then(load, () => {}) }));
    }
    parts.push(el('h3', { text: 'Meine Sitzungen' }),
      ...a.sessions.map((s) => el('div', { class: 'sec-row' },
        el('span', { text: `${s.current ? '🟢 Dieses Gerät' : '💻 ' + s.device} · ${s.ip || ''}` }),
        el('small', { class: 'muted', text: `angemeldet ${when(s.createdAt)} · aktiv ${ago(s.lastSeen)}` }),
        !s.current && el('button', { class: 'btn small ghost', type: 'button', text: 'Beenden', onclick: () => run(() => api('/api/account/sessions/' + s.id, { method: 'DELETE' }), 'Sitzung beendet') }))),
      el('button', { class: 'btn small', type: 'button', text: 'Alle anderen Geräte abmelden', onclick: () => run(() => api('/api/account/logout-all', { method: 'POST' }), 'Andere Geräte abgemeldet') }),
      el('p', { class: 'muted small', text: `Passwort zuletzt geändert: ${when(a.passChangedAt)}` }));
    box.replaceChildren(...parts);
  }

  $('#secPwForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target.elements;
    if (f.next.value !== f.repeat.value) return toast('Die neuen Passwörter stimmen nicht überein', true);
    const r = await run(() => api('/api/account/password', { method: 'POST', json: { current: f.current.value, next: f.next.value } }), 'Passwort geändert – andere Geräte wurden abgemeldet');
    if (r) e.target.reset();
  });

  /* ---------- Security Center ---------- */
  function tile(icon, title, value, ok, hint) {
    return el('div', { class: 'sec-tile ' + (ok === true ? 'ok' : ok === false ? 'bad' : 'warn') },
      el('span', { class: 'sec-tile-icon', text: icon }), el('b', { text: title }), el('span', { text: value }), hint && el('small', { class: 'muted', text: hint }));
  }
  function renderCenter(o) {
    const st = o.status;
    const unread = o.alerts.filter((a) => !a.ack && a.severity !== 'info').length;
    badge.hidden = !unread && !o.approvals.length;
    badge.textContent = o.approvals.length ? '!' : unread;
    $('#secStatus').replaceChildren(
      tile('🔐', 'Verschlüsselung', `${st.encryption.algorithm}`, true, `Schlüssel: ${st.encryption.keyStore} · ${st.encryption.keyAgeDays} Tage alt`),
      tile('📱', 'Zwei-Faktor', `${st.twoFactor.enrolled} von ${st.twoFactor.admins} Admins`, st.twoFactor.enrolled === st.twoFactor.admins, st.twoFactor.enrolled < st.twoFactor.admins ? 'Einrichtungscodes unten erzeugen' : 'alle eingerichtet'),
      tile('📜', 'Protokoll lokal', st.audit.local.ok ? `${st.audit.entries} Einträge, Kette intakt` : `MANIPULATION bei Eintrag ${st.audit.local.badSeq}`, st.audit.local.ok),
      tile('☁️', 'Supabase', st.audit.remote.configured ? (st.audit.remote.ok === false ? 'Fehler: ' + st.audit.remote.error : st.audit.remote.lastSync ? `synchron ${ago(st.audit.remote.lastSync)}` : 'verbunden') : 'nicht gekoppelt',
        st.audit.remote.configured ? st.audit.remote.ok !== false : null, st.audit.remote.pending ? `${st.audit.remote.pending} Einträge warten` : null),
      tile('✉️', 'E-Mail-Warnungen', st.email.configured ? (st.email.lastError ? 'Fehler' : 'aktiv') : 'nicht eingerichtet', st.email.configured ? !st.email.lastError : null, st.email.configured ? null : 'siehe docs/SICHERHEIT.md'),
      tile('🔒', 'HTTPS', st.https ? 'aktiv' : 'aus', st.https),
      tile('🔑', 'Passwörter', st.passwords.algorithm, !st.passwords.legacy, st.passwords.legacy ? `${st.passwords.legacy} im alten Format (wird beim nächsten Login aufgewertet)` : null),
      tile('💾', 'Letzte Sicherung', o.lastBackupAt ? ago(o.lastBackupAt) : 'noch keine', o.lastBackupAt ? Date.now() - o.lastBackupAt < 14 * 86400_000 : false),
      tile('💻', 'Sitzungen', `${st.sessions} aktiv`, true, `Timeout nach ${o.policy.idleMin} Min Inaktivität`));

    const alerts = o.alerts.filter((a) => a.severity !== 'info').slice(0, 30);
    $('#secAlerts').replaceChildren(el('div', { class: 'row wrap' }, el('h2', { style: 'flex:1', text: `🚨 Sicherheitswarnungen ${unread ? `(${unread} neu)` : ''}` }),
      unread && el('button', { class: 'btn small', type: 'button', text: 'Alle als gelesen markieren', onclick: () => run(() => api('/api/security/alerts/ack', { method: 'POST', json: {} })) })),
    ...(alerts.length ? alerts.map((a) => el('div', { class: `sec-alert ${a.severity}${a.ack ? ' ack' : ''}` },
      el('span', { text: SEV[a.severity] }), el('b', { text: a.text }),
      el('small', { class: 'muted', text: [when(Date.parse(a.ts)), a.userName, a.device, a.ip, a.target].filter(Boolean).join(' · ') })))
      : [empty('Keine Warnungen.')]));

    $('#secApprovals').replaceChildren(...o.approvals.map((a) => el('div', { class: 'card sec-approval' },
      el('h2', { text: `📲 ${a.userName} möchte ein neues Gerät freischalten` }),
      el('p', { text: `${a.device} · ${a.ip} · gültig bis ${new Date(a.expires).toLocaleTimeString('de-DE', { timeStyle: 'short' })}` }),
      el('p', {}, 'Freigabe-Code (nur weitergeben, wenn du sicher bist, dass es die Person ist): ', el('code', { class: 'sec-code', text: a.code })),
      el('button', { class: 'btn small danger', type: 'button', text: 'Ablehnen', onclick: () => run(() => api(`/api/security/approvals/${a.id}/deny`, { method: 'POST' }), 'Abgelehnt') }))));

    $('#secUsers').replaceChildren(...o.users.map((u) => el('div', { class: 'sec-row' },
      el('span', {}, el('b', { text: u.name }), ` · ${ROLE[u.role] || u.role}`),
      el('small', { class: 'muted', text: u.needs2fa
        ? (u.enrolled ? `2FA ✓ (${[u.totp && 'App', u.passkeys && `${u.passkeys} Passkey`].filter(Boolean).join(', ')}) · ${u.backupLeft} Backup-Codes` : '⚠️ 2FA noch nicht eingerichtet')
        : 'Gerätefreigabe durch dich' }),
      el('small', { class: 'muted', text: `Passwort: ${u.hasPassword ? 'geändert ' + when(u.passChangedAt) : 'keins'}${u.mustChangePassword ? ' (Übergang)' : ''}` }),
      u.needs2fa && !u.enrolled && u.id !== me.id && el('button', { class: 'btn small primary', type: 'button', text: 'Einrichtungscode erzeugen', onclick: async () => {
        const r = await run(() => api(`/api/security/users/${u.id}/invite`, { method: 'POST' }));
        if (r) alert(`Einrichtungscode für ${u.name}:\n\n${r.code}\n\nGilt 24 Stunden und nur einmal. Persönlich übergeben – nicht per Chat/Mail.`);
      } }),
      u.needs2fa && u.enrolled && u.id !== me.id && el('button', { class: 'btn small ghost', type: 'button', text: '2FA zurücksetzen', onclick: () => confirm(`2FA von ${u.name} zurücksetzen? Alle Geräte werden abgemeldet; danach braucht ${u.name} einen neuen Einrichtungscode.`) && run(() => api(`/api/security/users/${u.id}/reset-2fa`, { method: 'POST' }), '2FA zurückgesetzt') }))));

    $('#secSessions').replaceChildren(...(o.sessions.length ? o.sessions.map((s) => el('div', { class: 'sec-row' },
      el('span', { text: `${s.current ? '🟢' : '💻'} ${s.userName} (${ROLE[s.role]}) · ${s.device}` }),
      el('small', { class: 'muted', text: `${s.ip || ''} · seit ${when(s.createdAt)} · aktiv ${ago(s.lastSeen)}${s.viaBackup ? ' · ⚠️ per Backup-Code' : ''}` }),
      !s.current && el('button', { class: 'btn small ghost', type: 'button', text: 'Beenden', onclick: () => run(() => api('/api/security/sessions/' + s.id, { method: 'DELETE' }), 'Sitzung beendet') })))
      : [empty('Keine.')]));
    $('#secDevices').replaceChildren(...(o.devices.length ? o.devices.map((d) => el('div', { class: 'sec-row' },
      el('span', { text: `${d.userName} · ${d.device}` }), el('small', { class: 'muted', text: `${d.ip || ''} · seit ${when(d.createdAt)} · zuletzt ${ago(d.lastSeen)}` }),
      el('button', { class: 'btn small ghost', type: 'button', text: 'Entfernen', onclick: () => confirm('Gerät entfernen? Es muss danach neu freigegeben werden.') && run(() => api('/api/security/devices/' + d.id, { method: 'DELETE' }), 'Gerät entfernt') })))
      : [empty('Noch keine.')]));
    const evRow = (e) => el('div', { class: `sec-row ${e.severity || ''}` },
      el('span', { text: `${SEV[e.severity] || ''} ${e.userName || e.userId || 'unbekannt'} · ${e.action}` }),
      el('small', { class: 'muted', text: [when(Date.parse(e.ts)), e.device, e.ip, e.target].filter(Boolean).join(' · ') }));
    $('#secLogins').replaceChildren(...(o.logins.length ? o.logins.slice(0, 15).map(evRow) : [empty('Noch keine.')]));
    $('#secFailures').replaceChildren(...(o.failures.length ? o.failures.slice(0, 20).map(evRow) : [empty('Keine.')]));
    $('#secNewDevices').replaceChildren(...(o.newDevices.length ? o.newDevices.slice(0, 15).map(evRow) : [empty('Keine.')]));
    $('#secCrypto').replaceChildren(
      el('p', { class: 'small', text: `Datenbank, HTTPS-Schlüssel und Protokoll: ${st.encryption.algorithm}. Schlüssel-ID ${st.encryption.keyId} (${st.encryption.keys} im Schlüsselring), aufbewahrt in: ${st.encryption.keyStore}.` }),
      el('p', { class: 'small', text: `Passwörter: ${st.passwords.algorithm}. Sitzungen: Inaktivität ${o.policy.idleMin} Min, max. ${o.policy.absoluteH} Std; Handy-Bestätigung gilt ${o.policy.stepUpMin} Min.` }));
  }

  async function loadAudit() {
    const box = $('#secAudit');
    try {
      const r = await api('/api/security/audit?limit=200&source=' + $('#secAuditSource').value);
      box.replaceChildren(el('table', {}, el('thead', {}, el('tr', {}, ...['Zeit (UTC)', 'Benutzer', 'Aktion', 'Ergebnis', 'Gerät', 'IP', 'Betroffen'].map((t) => el('th', { text: t })))),
        el('tbody', {}, ...r.events.map((e) => el('tr', { class: e.severity },
          el('td', { text: String(e.ts || e.event_ts).replace('T', ' ').slice(0, 19) }), el('td', { text: e.userName || e.userId || e.user_id || '–' }),
          el('td', { text: `${SEV[e.severity] || ''} ${e.action}` }), el('td', { text: e.result }), el('td', { text: e.device || '' }),
          el('td', { text: e.ip || '' }), el('td', { text: e.target || '' }))))));
    } catch (e) { box.replaceChildren(el('p', { class: 'error', text: e.message })); }
  }
  $('#secAuditSource').addEventListener('change', loadAudit);
  $('#secVerify').addEventListener('click', async () => {
    const r = await run(() => api('/api/security/verify', { method: 'POST' }));
    if (r) alert(`Lokales Protokoll: ${r.local.ok ? `intakt (${r.local.checked} Einträge geprüft)` : `MANIPULATION ab Eintrag ${r.local.badSeq}`}\n` +
      `Supabase: ${r.remote && r.remote.error ? r.remote.error : r.remote && r.remote.ok ? `intakt (${r.remote.checked} Einträge)` : r.remote ? `MANIPULATION bei ID ${r.remote.first_bad_id}` : '–'}`);
  });
  $('#secRevokeAll').addEventListener('click', () => confirm('Alle anderen Sitzungen aller Benutzer beenden?') && run(() => api('/api/security/sessions/revoke-all', { method: 'POST' }), 'Alle anderen Sitzungen beendet'));
  $('#secRotate').addEventListener('click', () => confirm('Neuen Verschlüsselungsschlüssel erzeugen und die Daten neu verschlüsseln?') && run(() => api('/api/security/rotate-key', { method: 'POST' }), 'Schlüssel rotiert'));
  $('#secTestMail').addEventListener('click', () => run(() => api('/api/security/test-mail', { method: 'POST' }), 'Test-Mail verschickt'));
  $('#secSupabase').addEventListener('submit', async (e) => {
    e.preventDefault();
    const f = e.target.elements;
    const r = await run(() => api('/api/security/supabase', { method: 'POST', json: { url: f.url.value, key: f.key.value, code: f.code.value } }), 'Supabase gekoppelt – das Protokoll wird jetzt übertragen');
    if (r) e.target.reset();
  });

  async function load() {
    clearTimeout(timer);
    try {
      const a = await api('/api/account/security');
      me = a.user;
      renderMine(a);
      $('#secCenter').hidden = me.role !== 'global';
      if (me.role === 'global') {
        renderCenter(await api('/api/security/overview'));
        if (panel.classList.contains('active')) loadAudit();
      }
    } catch { /* nicht angemeldet */ }
    timer = setTimeout(load, panel.classList.contains('active') ? 15000 : 60000);
  }
  $('#tabs').addEventListener('click', (e) => { if (e.target.closest('[data-tab="security"]')) load(); });
  // Live-Hinweis bei neuen Warnungen / Freigabe-Anfragen
  const watch = () => { if (!$('#app').hidden) { load(); } else setTimeout(watch, 1500); };
  watch();
  window.adminSecurityRefresh = load;
})();
