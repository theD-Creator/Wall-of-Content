'use strict';
/**
 * Sicherheitswarnungen per E-Mail (optional).
 * Aktiv nur, wenn auf dem Server-Rechner diese Umgebungsvariablen gesetzt sind (nie im Git-Repository):
 *   ALERT_SMTP_URL   z. B. smtps://name%40gmail.com:APP-PASSWORT@smtp.gmail.com:465
 *   ALERT_EMAIL_TO   Empfänger
 *   ALERT_EMAIL_FROM Absender (optional, sonst = Empfänger)
 * Die Mail enthält nie Codes, Passwörter oder Links, mit denen man etwas freigeben könnte – sie informiert nur.
 * Gleiche Warnungen werden höchstens alle 10 Minuten verschickt.
 */
module.exports = function mailer({ log = console } = {}) {
  const url = process.env.ALERT_SMTP_URL;
  const to = process.env.ALERT_EMAIL_TO;
  const status = { configured: !!(url && to), lastSent: null, lastError: null };
  if (!status.configured) return { status, alert() {}, test: async () => { throw new Error('E-Mail-Warnungen sind nicht eingerichtet'); } };
  const nodemailer = require('nodemailer');
  const transport = nodemailer.createTransport(url, { disableFileAccess: true, disableUrlAccess: true });
  const from = process.env.ALERT_EMAIL_FROM || to;
  const last = new Map();

  async function send(subject, text) {
    try {
      await transport.sendMail({ from, to, subject, text, disableFileAccess: true, disableUrlAccess: true });
      status.lastSent = Date.now();
      status.lastError = null;
    } catch (e) {
      status.lastError = e.message;
      log.error('Sicherheits-Mail fehlgeschlagen:', e.message);
      throw e;
    }
  }
  return {
    status,
    alert(a) {
      const key = a.action + '|' + (a.userName || '');
      if (Date.now() - (last.get(key) || 0) < 10 * 60_000) return;
      last.set(key, Date.now());
      const lines = [
        `Sicherheitswarnung (${a.severity === 'critical' ? 'KRITISCH' : 'Warnung'}): ${a.text}`,
        '',
        `Zeit (UTC): ${a.ts}`,
        a.userName ? `Benutzer: ${a.userName}` : null,
        a.device ? `Gerät: ${a.device}` : null,
        a.ip ? `IP-Adresse: ${a.ip}` : null,
        a.target ? `Betroffen: ${a.target}` : null,
        '',
        'Details siehst du im Admin-Panel unter „Security Center“.',
        'Diese E-Mail ist nur eine Information – sie gibt nichts frei. Warst du das nicht, ändere sofort dein Passwort',
        'und beende im Security Center alle Sitzungen.',
      ].filter((l) => l !== null);
      send(`[Wall of Content] ${a.text}`, lines.join('\n')).catch(() => {});
    },
    test: () => send('[Wall of Content] Test der Sicherheitswarnungen', 'Die E-Mail-Warnungen der Wall of Content funktionieren.'),
  };
};
