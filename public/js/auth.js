'use strict';
/**
 * Anmeldung in mehreren Schritten und Bestätigung kritischer Aktionen mit dem Handy (Admin-Panel und Live-Kamera).
 * Alle Prüfungen passieren auf dem Server – diese Datei zeigt nur die Schritte an.
 *
 *   Auth.login(userId, password)  -> Promise<user>  (führt durch 2FA / Einrichtung / Gerätefreigabe)
 *   Auth.stepUp(methods)          -> Promise<boolean> (Passkey oder Code bestätigen, z. B. vor kritischen Aktionen)
 *   Auth.enrollInto(box, onDone)  -> weiteren Faktor im eigenen Konto hinzufügen
 */
(() => {
  const WA = () => window.SimpleWebAuthnBrowser;
  const post = (url, json) => api(url, { method: 'POST', json: json || {} });

  /* ---------- Dialog ---------- */
  let dlg = null;
  function dialog() {
    if (dlg) return dlg;
    dlg = el('dialog', { class: 'auth-dialog', 'aria-modal': 'true' });
    dlg.addEventListener('cancel', (e) => { if (dlg.dataset.locked) e.preventDefault(); });
    document.body.append(dlg);
    return dlg;
  }
  function show(...children) {
    const d = dialog();
    d.replaceChildren(el('div', { class: 'auth-box' }, ...children));
    if (!d.open) d.showModal();
    const f = d.querySelector('input:not([type=hidden]), button.primary');
    if (f) setTimeout(() => f.focus(), 30);
  }
  function close() { if (dlg && dlg.open) dlg.close(); }
  const errBox = () => el('p', { class: 'error auth-error', role: 'alert' });
  const head = (title, text) => [el('span', { class: 'auth-icon', text: '🔐' }), el('h2', { text: title }), text && el('p', { class: 'muted', text })];
  const codeInput = (ph = '123456') => el('input', {
    class: 'auth-code', inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9 ]*', maxlength: 7, placeholder: ph, required: true,
  });
  async function busy(btn, fn) {
    btn.disabled = true;
    try { return await fn(); } finally { btn.disabled = false; }
  }

  /* ---------- Passkey ---------- */
  async function passkeyAuth() {
    if (!WA() || !WA().browserSupportsWebAuthn()) throw new Error('Dieser Browser unterstützt keine Passkeys');
    const options = await post('/api/auth/passkey/options');
    const response = await WA().startAuthentication({ optionsJSON: options });
    return post('/api/auth/passkey/verify', { response });
  }
  async function passkeyRegister(name) {
    if (!WA() || !WA().browserSupportsWebAuthn()) throw new Error('Dieser Browser unterstützt keine Passkeys');
    const options = await post('/api/auth/passkey/register-options');
    const response = await WA().startRegistration({ optionsJSON: options });
    return post('/api/auth/passkey/register', { response, name });
  }
  const passkeyError = (e) => (e && (e.name === 'NotAllowedError' || e.name === 'AbortError') ? 'Abgebrochen oder Zeit abgelaufen' : (e && e.message) || 'Passkey fehlgeschlagen');

  /* ---------- Schritt: zweiter Faktor ---------- */
  function mfaStep(methods, { title, text, onOk, onCancel }) {
    return new Promise((resolve) => {
      const err = errBox();
      const parts = [...head(title, text)];
      if (methods.includes('passkey')) {
        const b = el('button', { class: 'btn primary big auth-wide', type: 'button', text: '📱 Mit Passkey bestätigen (Face ID / Fingerabdruck / PIN)' });
        b.onclick = () => busy(b, async () => {
          err.textContent = '';
          try { const r = await passkeyAuth(); resolve(await onOk(r)); } catch (e) { err.textContent = passkeyError(e); }
        });
        parts.push(b);
      }
      if (methods.includes('totp')) {
        const inp = codeInput();
        const f = el('form', { class: 'auth-form' },
          el('label', { text: 'Code aus der Authenticator-App' }), inp, el('button', { class: 'btn primary', text: 'Bestätigen' }));
        f.onsubmit = (e) => {
          e.preventDefault();
          busy(f.querySelector('button'), async () => {
            err.textContent = '';
            try { const r = await post('/api/auth/totp', { code: inp.value }); resolve(await onOk(r)); } catch (x) { err.textContent = x.message; inp.select(); }
          });
        };
        parts.push(f);
      }
      if (methods.includes('backup')) {
        const inp = el('input', { placeholder: 'xxxxx-xxxxx', autocomplete: 'off', required: true });
        const f = el('form', { class: 'auth-form', hidden: true },
          el('label', { text: 'Backup-Code (jeder Code funktioniert nur einmal)' }), inp, el('button', { class: 'btn', text: 'Mit Backup-Code anmelden' }));
        f.onsubmit = (e) => {
          e.preventDefault();
          busy(f.querySelector('button'), async () => {
            err.textContent = '';
            try { const r = await post('/api/auth/backup', { code: inp.value }); resolve(await onOk(r)); } catch (x) { err.textContent = x.message; }
          });
        };
        parts.push(el('button', { class: 'btn ghost small', type: 'button', text: 'Handy nicht da? Backup-Code verwenden', onclick: (e) => { e.target.hidden = true; f.hidden = false; f.querySelector('input').focus(); } }), f);
      }
      parts.push(err, el('button', { class: 'btn ghost small', type: 'button', text: 'Abbrechen', onclick: () => { close(); resolve(onCancel ? onCancel() : null); } }));
      show(...parts);
    });
  }

  /* ---------- Schritt: Einrichtung (Authenticator-App und/oder Passkey) ---------- */
  function enrollStep({ finishUrl = '/api/auth/enroll/finish', account = false } = {}) {
    return new Promise((resolve, reject) => {
      const err = errBox();
      let added = 0;
      const done = el('button', { class: 'btn primary big auth-wide', type: 'button', text: 'Weiter', disabled: true });
      const status = el('p', { class: 'auth-status muted', text: 'Noch nichts eingerichtet.' });
      const mark = (what) => { added++; status.textContent = `✔ ${what} eingerichtet.` + (account ? '' : ' Du kannst zusätzlich das andere einrichten oder weitermachen.'); done.disabled = false; };

      const totpBox = el('div', { class: 'auth-totp', hidden: true });
      const tBtn = el('button', { class: 'btn', type: 'button', text: '🔢 Authenticator-App (Google/Microsoft Authenticator, 1Password …)' });
      tBtn.onclick = () => busy(tBtn, async () => {
        err.textContent = '';
        try {
          const r = await post('/api/auth/totp/setup');
          const inp = codeInput();
          const f = el('form', { class: 'auth-form' }, el('label', { text: 'Code aus der App eingeben' }), inp, el('button', { class: 'btn primary', text: 'Code prüfen' }));
          f.onsubmit = (e) => {
            e.preventDefault();
            busy(f.querySelector('button'), async () => {
              err.textContent = '';
              try { await post('/api/auth/totp/confirm', { code: inp.value }); totpBox.hidden = true; tBtn.disabled = true; mark('Authenticator-App'); } catch (x) { err.textContent = x.message; inp.select(); }
            });
          };
          totpBox.replaceChildren(
            el('p', { class: 'small', text: '1. App auf dem Handy öffnen → „+“ → QR-Code scannen:' }),
            el('img', { class: 'auth-qr', alt: 'QR-Code für die Authenticator-App', src: 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(r.qr) }),
            el('details', {}, el('summary', { class: 'small', text: 'QR-Code geht nicht? Schlüssel von Hand eingeben' }), el('code', { class: 'auth-secret', text: r.secret })),
            el('p', { class: 'small', text: '2. Den 6-stelligen Code aus der App eingeben:' }), f);
          totpBox.hidden = false;
          inp.focus();
        } catch (x) { err.textContent = x.message; }
      });
      const pBtn = el('button', { class: 'btn', type: 'button', text: '📱 Passkey erstellen (Handy per QR-Code oder dieses Gerät)' });
      pBtn.onclick = () => busy(pBtn, async () => {
        err.textContent = '';
        try { await passkeyRegister(navigator.platform ? `Passkey (${navigator.platform})` : 'Passkey'); mark('Passkey'); } catch (e) { err.textContent = passkeyError(e); }
      });
      if (!WA() || !WA().browserSupportsWebAuthn()) { pBtn.disabled = true; pBtn.title = 'Dieser Browser unterstützt keine Passkeys'; }

      done.onclick = () => busy(done, async () => {
        if (account) { close(); return resolve({ ok: true }); }
        try { resolve(await post(finishUrl)); } catch (x) { err.textContent = x.message; }
      });
      show(...head(account ? 'Zweiten Faktor hinzufügen' : 'Zwei-Faktor-Anmeldung einrichten',
        account ? 'Wähle, was du hinzufügen möchtest.'
          : 'Ab jetzt brauchst du für jede Anmeldung dein Passwort UND dein Handy. Richte mindestens eins davon ein – am besten beides.'),
      el('div', { class: 'auth-choices' }, tBtn, pBtn), totpBox, status, err, done,
      el('button', { class: 'btn ghost small', type: 'button', text: 'Abbrechen', onclick: () => { close(); reject(new Error('Abgebrochen')); } }));
    });
  }

  function backupCodesStep(codes) {
    return new Promise((resolve) => {
      const ok = el('input', { type: 'checkbox' });
      const go = el('button', { class: 'btn primary big auth-wide', type: 'button', text: 'Weiter', disabled: true });
      ok.onchange = () => { go.disabled = !ok.checked; };
      go.onclick = () => resolve();
      const text = 'Wall of Content – Backup-Codes\n' + new Date().toLocaleString('de-DE') + '\nJeder Code funktioniert nur einmal.\n\n' + codes.join('\n');
      show(...head('Deine Backup-Codes', 'Falls dein Handy verloren geht, kommst du nur mit einem dieser Codes wieder rein. Jetzt ausdrucken oder sicher aufschreiben – sie werden nie wieder angezeigt.'),
        el('ol', { class: 'auth-codes' }, ...codes.map((c) => el('li', {}, el('code', { text: c })))),
        el('div', { class: 'row' },
          el('button', { class: 'btn small', type: 'button', text: '⬇ Als Textdatei speichern', onclick: () => {
            const a = el('a', { href: URL.createObjectURL(new Blob([text], { type: 'text/plain' })), download: 'wall-of-content-backup-codes.txt' });
            document.body.append(a); a.click(); a.remove();
          } }),
          el('button', { class: 'btn small', type: 'button', text: '🖨 Drucken', onclick: () => window.print() })),
        el('label', { class: 'auth-check' }, ok, ' Ich habe die Codes sicher aufbewahrt'), go);
    });
  }

  function simpleCodeStep({ title, text, label, url, numeric = true }) {
    return new Promise((resolve, reject) => {
      const err = errBox();
      const inp = numeric ? codeInput() : el('input', { class: 'auth-code', autocomplete: 'off', placeholder: 'XXXX-XXXX-XXXX', required: true });
      const f = el('form', { class: 'auth-form' }, el('label', { text: label }), inp, el('button', { class: 'btn primary', text: 'Bestätigen' }));
      f.onsubmit = (e) => {
        e.preventDefault();
        busy(f.querySelector('button'), async () => {
          err.textContent = '';
          try { resolve(await post(url, { code: inp.value })); } catch (x) { err.textContent = x.message; if (x.status === 401 && /abgelaufen|neu anmelden/.test(x.message)) setTimeout(() => { close(); reject(x); }, 1500); }
        });
      };
      show(...head(title, text), f, err, el('button', { class: 'btn ghost small', type: 'button', text: 'Abbrechen', onclick: () => { close(); reject(new Error('Abgebrochen')); } }));
    });
  }

  function passwordStep() {
    return new Promise((resolve) => {
      const err = errBox();
      const a = el('input', { type: 'password', autocomplete: 'new-password', placeholder: 'Neues Passwort (mind. 10 Zeichen)', required: true, minlength: 10 });
      const b = el('input', { type: 'password', autocomplete: 'new-password', placeholder: 'Wiederholen', required: true });
      const f = el('form', { class: 'auth-form' }, a, b, el('button', { class: 'btn primary', text: 'Passwort speichern' }));
      f.onsubmit = (e) => {
        e.preventDefault();
        if (a.value !== b.value) { err.textContent = 'Die Passwörter stimmen nicht überein'; return; }
        busy(f.querySelector('button'), async () => {
          try { resolve(await post('/api/auth/password', { next: a.value })); } catch (x) { err.textContent = x.message; }
        });
      };
      show(...head('Neues Passwort festlegen', 'Das bisherige Passwort war ein Start- oder Übergangspasswort. Wähle jetzt ein eigenes – am besten einen Satz, den nur du kennst.'), f, err);
    });
  }

  /* ---------- Ablauf der Anmeldung ---------- */
  async function continueLogin(r) {
    for (let i = 0; i < 8; i++) {
      if (r.ok && !r.next) { close(); return r.user; }
      if (r.backupCodes) await backupCodesStep(r.backupCodes);
      if (r.ok && !r.next) { close(); return r.user; }
      if (r.next === 'mfa') r = await mfaStep(r.methods || [], { title: 'Mit dem Handy bestätigen', text: 'Bestätige die Anmeldung mit deinem Passkey oder dem Code aus deiner Authenticator-App.', onOk: (x) => x, onCancel: () => null });
      else if (r.next === 'enroll') r = await enrollStep();
      else if (r.next === 'invite') r = await simpleCodeStep({ title: 'Einrichtungscode', text: 'Für die erste Anmeldung brauchst du einen Einrichtungscode vom Global Admin. Er gilt 24 Stunden und nur einmal.', label: 'Einrichtungscode', url: '/api/auth/invite', numeric: false });
      else if (r.next === 'device') r = await simpleCodeStep({ title: 'Neues Gerät freischalten', text: 'Dieses Gerät ist neu. Frag den Global Admin nach dem 6-stelligen Freigabe-Code – nur er sieht ihn im Security Center. Der Code gilt 15 Minuten.', label: 'Freigabe-Code', url: '/api/auth/device' });
      else if (r.next === 'password') r = await passwordStep();
      else break;
      if (!r) throw new Error('Abgebrochen');
    }
    close();
    if (r && r.ok) return r.user;
    throw new Error('Anmeldung nicht abgeschlossen');
  }

  let stepUpRunning = null;
  window.Auth = {
    async login(userId, password) {
      const r = await post('/api/auth/login', { userId, password });
      return continueLogin(r);
    },
    /** Kritische Aktion: frische Bestätigung mit dem Handy. true = bestätigt. */
    stepUp(methods) {
      if (stepUpRunning) return stepUpRunning;
      stepUpRunning = mfaStep(methods && methods.length ? methods : ['passkey', 'totp', 'backup'], {
        title: 'Mit dem Handy bestätigen', text: 'Diese Aktion ist sicherheitskritisch. Bitte bestätige sie mit deinem Passkey oder dem Code aus deiner Authenticator-App.',
        onOk: () => { close(); return true; }, onCancel: () => false,
      }).finally(() => { stepUpRunning = null; });
      return stepUpRunning;
    },
    addFactor: () => enrollStep({ account: true }),
    showBackupCodes: backupCodesStep,
    close,
  };
})();
