# Wall of Content – Sicherheit

Dieses Dokument beschreibt, **wie die Wall of Content abgesichert ist**, was beim Sicherheitsupdate gefunden und
behoben wurde, wie man es installiert und was es **nicht** leisten kann. Es richtet sich an drei Gruppen:

- **Zum Vorzeigen** (Kunden, Partner, Veranstalter): Abschnitt 1 reicht.
- **Für Betreiber** (Global Admin): Abschnitte 1, 6, 9, 10 und 11.
- **Für Entwickler:** alles, besonders Abschnitte 3 bis 8 und 12.

Auch als PDF zum Weitergeben: [Wall-of-Content-Sicherheit.pdf](Wall-of-Content-Sicherheit.pdf)

Stand: Dezember 2026 · Sicherheitsupdate auf Branch `claude/wall-of-content-photo-stations-blixdl`

---

## 1. Auf einen Blick

| Bereich | Schutz |
|---|---|
| **Anmeldung** | Passwort **und** zweiter Faktor mit dem eigenen Handy für alle Admins: Passkey (Face ID, Fingerabdruck oder Geräte-PIN) oder 6-stelliger Code aus einer Authenticator-App. Keine SMS. |
| **Backup-Codes** | 10 Notfall-Codes, jeder funktioniert genau einmal und ist mit scrypt gehasht gespeichert. |
| **Redaktion** | Ein neues Handy braucht einen Freigabe-Code, den **nur der Global Admin** im Security Center sieht. |
| **Global Admin** | Kritische Aktionen verlangen eine **frische Bestätigung mit dem Handy** (Step-up). |
| **Hintertüren** | Es gibt kein Master-Passwort, kein Standardpasswort, keine versteckte Admin-Route und kein `ADMIN_PASSWORD` mehr. |
| **Verschlüsselung** | Datenbank, HTTPS-Schlüssel, Sicherheitsprotokoll und Sicherungen mit **AES-256-GCM**. Die Schlüssel liegen getrennt von den Daten (macOS-Schlüsselbund). |
| **Passwörter** | scrypt (N=2¹⁷, r=8, p=1, OWASP-Empfehlung), nie im Klartext gespeichert. |
| **Sitzungen** | 256-Bit-Zufallstokens, serverseitig nur als Hash gespeichert. Cookies sind HttpOnly, SameSite=Strict und Secure. Abmeldung nach 30 Minuten Inaktivität, Token-Erneuerung alle 15 Minuten, Widerruf jederzeit möglich. |
| **Netzwerk** | Admin-Panel, Live-Kamera und Team-Chat sind im Netzwerk nur über HTTPS erreichbar. |
| **Protokoll** | Jedes sicherheitsrelevante Ereignis landet in einem fälschungssicheren Protokoll (Hash-Kette): lokal verschlüsselt und zentral in **Supabase**. Dort kann niemand Einträge ändern oder löschen, auch kein Admin. |
| **Überwachung** | Security Center im Admin-Panel mit Warnungen. Optional zusätzlich Warnungen per E-Mail. |
| **Uploads** | Der Dateityp wird am tatsächlichen Inhalt geprüft. SVG-Dateien mit Skripten werden abgelehnt. Hochgeladene Dateien werden nie als Webseite ausgeführt. |
| **Tests** | 37 automatische Sicherheits-, Regressions- und Browsertests (Abschnitt 9). |

![Security Center im Admin-Panel](screenshots/security-center.png)

---

## 2. Sicherheitsanalyse: Was vor dem Update gefunden wurde

| # | Schwere | Befund | Behoben durch |
|---|---|---|---|
| 1 | **Kritisch** | Fest eingebautes **Master-Passwort „tecspaze“**. Sein Hash stand im Git-Repository, und das Wort ist leicht zu erraten (es steht als Logo auf der Wall). Damit ließ sich das Global-Admin-Passwort zurücksetzen, anfangs sogar von jedem Gerät im WLAN aus. | Komplett entfernt. Wiederherstellung nur noch per Backup-Code oder mit dem Notfall-Werkzeug direkt am Server-Rechner (Abschnitt 11). |
| 2 | **Kritisch** | **Jedes Gerät im WLAN konnte Fotos auf die Wall schicken**, ohne Fotostation zu sein. | Freischalt-Schlüssel für Fotostationen (QR-Code im Admin-Panel), kann erneuert werden. |
| 3 | Hoch | Admin-Anmeldung **nur mit Passwort**. | Pflicht-2FA (Passkey oder Authenticator-App) und Backup-Codes. |
| 4 | Hoch | Umgebungsvariable **`ADMIN_PASSWORD`** setzte bei jedem Start das Passwort des Global Admins, also eine dauerhafte Hintertür. | Entfernt (nur noch ein Warnhinweis, falls sie gesetzt ist). |
| 5 | Hoch | Admin-Panel per **HTTP im WLAN**: Passwort und Sitzungs-Cookie gingen unverschlüsselt durchs Netz. | Im Netzwerk nur noch über HTTPS. HTTP geht nur noch direkt am Server-Rechner (localhost). |
| 6 | Hoch | **Datenbank im Klartext** (Benutzer, Passwort-Hashes, Coupons, Stations- und OBS-Schlüssel), privater HTTPS-Schlüssel im Klartext. | AES-256-GCM, Schlüssel getrennt im Schlüsselbund. |
| 7 | Mittel | **Sicherungen und „Paket teilen“** enthielten alle Passwort-Hashes unverschlüsselt. | Sicherungen sind mit einem Passwort verschlüsselt. Pakete enthalten keine Zugangsdaten mehr. |
| 8 | Mittel | **Kein Sicherheitsprotokoll**: Angriffe und Änderungen an Konten waren nicht nachvollziehbar. | Audit-Log lokal und in Supabase, Security Center, Warnungen. |
| 9 | Mittel | Sitzungen ohne Inaktivitäts-Timeout, ohne Übersicht und ohne Widerruf einzelner Geräte. Tokens lagen im Klartext als Schlüssel im Speicher. | Neues Sitzungsmanagement (Abschnitt 5). |
| 10 | Mittel | Uploads wurden nur am vom Browser angegebenen Typ geprüft. | Prüfung der „Magic Bytes“, SVG-Skript-Filter. |
| 11 | Mittel | Kritische Aktionen ohne erneute Bestätigung, z. B. Benutzer anlegen, Rollen ändern, Sicherung einspielen. | Step-up mit dem Handy (Liste in Abschnitt 4). |
| 12 | Niedrig | Die öffentliche Benutzerliste auf der Anmeldeseite zeigte Rollen und den Passwort-Status. | Es werden nur noch Name und Bild gezeigt. |
| 13 | Niedrig | Beim Beenden der App gingen Änderungen der letzten 150 ms verloren, z. B. ein gerade geändertes Passwort. | Sauberes Herunterfahren mit Speichern. |
| 14 | Niedrig | Nach dem Einspielen einer Sicherung lag die Datenbank kurz im Klartext auf der Platte. | Wird schon beim Einspielen verschlüsselt (beim Testen gefunden). |

**Zum „Login-Fehler“ und zu möglicherweise kompromittierten Konten:** Ich hatte keinen Zugriff auf die echten Daten
auf deinem Mac. Darum konnte ich nicht prüfen, ob dort schon jemand ein Admin-Konto angelegt oder geändert hat.

Nach dem Update gilt Folgendes:

- **Alle alten Sitzungen sind ungültig.** Sie lagen nur im Arbeitsspeicher und sind mit dem Neustart weg.
- Es gibt **keine Anmeldung ohne zweiten Faktor** mehr.
- Ein Konto, das ein Angreifer angelegt haben könnte, kommt ohne Einrichtungscode vom Global Admin nicht hinein.

**Pflicht nach dem Update** (siehe Abschnitt 10):

1. Im Security Center die Benutzerliste prüfen und unbekannte Konten löschen.
2. Alle Passwörter neu vergeben.
3. Den OBS-Stream-Key erneuern.
4. Den Stations-Schlüssel erneuern.

---

## 3. Anmeldung und Zwei-Faktor-Authentifizierung

### Ablauf

```
Passwort richtig?
 ├─ Admin / Global Admin
 │   ├─ 2FA eingerichtet ──► Passkey ODER Code aus der App ODER Backup-Code ──► Sitzung
 │   └─ noch nicht eingerichtet
 │       ├─ Global Admin am Server-Rechner (localhost) ──► Einrichtung ──► Backup-Codes ──► Sitzung
 │       ├─ Global Admin übers Netzwerk ──► abgelehnt (keine Einrichtung von außen)
 │       └─ Admin ──► Einrichtungscode vom Global Admin (einmalig, 24 h) ──► Einrichtung ──► Sitzung
 └─ Redaktion
     ├─ bekanntes Gerät ──► Sitzung
     └─ neues Gerät ──► 6-stelliger Freigabe-Code (nur im Security Center sichtbar, 15 Min, 5 Versuche) ──► Sitzung
```

Bei einem **Start- oder Übergangspasswort** muss zusätzlich ein neues Passwort gesetzt werden, bevor eine Sitzung
entsteht. Das betrifft das Startpasswort einer neuen Installation und Passwörter, die der Global Admin vergeben hat.

- **Nach dem Passwort gibt es noch keine Sitzung.** Es existiert nur ein kurzlebiger, serverseitiger Zwischenstand
  (Cookie `woc_pending`, 10 Minuten, höchstens 5 Versuche). Damit lässt sich keine einzige geschützte Route aufrufen.
- **Die alte Login-Route** `/api/admin/login` und der Reset `/api/admin/reset-password` antworten mit `410`. Jeder
  Aufruf wird als Warnung protokolliert.
- **Passkeys (WebAuthn)** laufen über die etablierte Bibliothek `@simplewebauthn/server`. Die Benutzerverifizierung
  (Face ID, Fingerabdruck oder PIN) ist Pflicht. Der Origin wird geprüft, der Signaturzähler fortgeschrieben.
  Passkeys setzen eine echte Adresse voraus: `localhost` oder einen Namen mit gültigem Zertifikat. Über eine
  IP-Adresse mit dem selbst erstellten Zertifikat lassen Browser Passkeys nicht zu. Dort gilt der Code aus der App.
  Am Mac kann Chrome über „Anderes Gerät verwenden“ das **Handy per QR-Code** als Passkey nutzen.
- **Authenticator-App (TOTP, RFC 6238):** HMAC-SHA1, 30 Sekunden, 6 Ziffern, ±1 Zeitfenster. **Jeder Code
  funktioniert nur einmal** (Replay-Schutz). Das Geheimnis liegt nur verschlüsselt in der Datenbank.
- **Sperren:** 10 falsche Passwörter pro Gerät oder Konto in 15 Minuten. 8 falsche Codes pro Konto in 15 Minuten,
  das löst eine kritische Warnung aus.
- **Backup-Codes:** 10 Codes zu je 50 Bit, scrypt-gehasht. Sie werden nur einmal angezeigt. Eine Anmeldung damit
  löst eine kritische Warnung aus, und die Sitzung ist im Security Center markiert.

## 4. Rechte und Step-up

| Aktion | Redaktion | Admin | Global Admin | Handy-Bestätigung |
|---|:-:|:-:|:-:|---|
| Moments posten, Team-Chat | ✓ | ✓ | ✓ | – |
| Inhalte, Show, Einstellungen, Color Hunt, Quiz | – | ✓ | ✓ | – |
| Color Hunt, Quiz oder Besucher-App zurücksetzen | – | ✓ | ✓ | ✓ |
| Stations-Schlüssel oder OBS-Stream-Key erneuern | – | ✓ | ✓ | ✓ |
| Eigenes Passwort ändern | ✓ | ✓ | ✓ | ✓ (Admins) |
| Eigene 2FA: Faktor hinzufügen, entfernen, neue Backup-Codes | – | ✓ | ✓ | ✓ (entfernen: max. 2 Min alt) |
| Benutzer anlegen, umbenennen, Passwort vergeben, Rolle ändern | – | – | ✓ | ✓ |
| Benutzer löschen, 2FA eines Benutzers zurücksetzen | – | – | ✓ | ✓ (max. 2 Min alt) |
| Sitzungen und Geräte anderer beenden | – | – | ✓ | ✓ |
| Security Center, Protokoll lesen | – | – | ✓ | – |
| Verschlüsselungsschlüssel rotieren | – | – | ✓ | ✓ (max. 2 Min alt) |
| Supabase koppeln (Sicherheitskonfiguration) | – | – | ✓ | ✓ |
| Sicherung herunterladen, Paket teilen | – | – | ✓ | ✓ |
| Sicherung einspielen, alte Daten übernehmen | – | – | ✓ | ✓ (max. 2 Min alt) |

Die Handy-Bestätigung gilt sonst 5 Minuten. Alle Prüfungen passieren **auf dem Server**: Ein ausgeblendeter Knopf ist
nie der Schutz. Der Server antwortet mit `403 {stepUp: true}`, und das Admin-Panel öffnet dann den
Bestätigungsdialog.

## 5. Sitzungen

- **Token:** 32 Byte aus `crypto.randomBytes`. Gespeichert wird nur der **SHA-256-Hash**, in der verschlüsselten
  Datenbank. Sitzungen überleben deshalb einen Neustart, sind aber auch dann noch widerrufbar.
- **Cookie** `woc_s`: `HttpOnly; SameSite=Strict; Path=/`, über HTTPS zusätzlich `Secure`.
- **Session-Fixation:** Bei jeder Anmeldung entsteht ein neues Token. Ein mitgebrachtes Token wird verworfen.
- **Erneuerung** alle 15 Minuten. Das alte Token gilt noch 60 Sekunden für parallele Anfragen.
- **Inaktivität:** Admins nach 30 Minuten, Redaktion nach 12 Stunden. Die **absolute Laufzeit** beträgt 12 bzw.
  24 Stunden. Automatische Hintergrund-Abfragen des Admin-Panels zählen nicht als Aktivität (Header `X-Idle`).
- **Widerruf:** Abmelden; „Alle anderen Geräte abmelden“; im Security Center einzelne oder alle Sitzungen beenden.
  Ein Passwortwechsel, eine Rollenänderung, das Zurücksetzen der 2FA oder das Löschen des Kontos beendet die
  Sitzungen automatisch.

## 6. Verschlüsselung

| Was | Wie |
|---|---|
| `db.json` (Benutzer, 2FA-Geheimnisse, Sitzungs-Hashes, Coupons, Einstellungen, Schlüssel für Stationen und OBS) | AES-256-GCM, zufälliger 96-Bit-IV pro Schreibvorgang, AAD `woc-db` |
| Privater HTTPS-Schlüssel | AES-256-GCM (`https-key.pem.enc`) |
| Lokales Sicherheitsprotokoll | jede Zeile einzeln mit AES-256-GCM verschlüsselt, zusätzlich SHA-256-Hash-Kette |
| Sicherungen (`.wocbackup`) | scrypt (N=2¹⁷) aus dem Sicherungs-Passwort plus AES-256-GCM über die ganze ZIP-Datei. Der Authentifizierungs-Tag wird vor dem Einspielen geprüft. |
| Übertragung | HTTPS (TLS) für alle Mitarbeiter-Seiten im Netzwerk, HTTPS zu Supabase und zum Mailserver |

**Schlüssel:** Sie liegen auf dem Mac im **Schlüsselbund** (Dienst „Wall of Content“). Auf anderen Systemen oder mit
`WOC_KEY_DIR` liegen sie in `~/.wall-of-content-schluessel/keyring.json`, nur für den Benutzer lesbar (Rechte 0600).
Sie liegen also nie im Datenordner und nie im Git-Repository.

**Rotation:** Mit „Schlüssel jetzt rotieren“ im Security Center entsteht ein neuer Datenschlüssel, mit dem die Daten
neu verschlüsselt werden. Ältere Schlüssel bleiben zum Lesen alter Protokollzeilen im Schlüsselring.
Empfehlung: alle 90 Tage. Das Security Center zeigt das Alter des Schlüssels an.

**Zufall:** ausschließlich `crypto.randomBytes`, `crypto.randomInt` und `crypto.randomUUID`.

**Keine Eigenbau-Kryptografie:** Verwendet werden Node.js `crypto` (OpenSSL) für AES-GCM, scrypt, SHA-256 und HMAC,
dazu `@simplewebauthn/server` für Passkeys.

## 7. Sicherheitsprotokoll (Audit-Log) und Supabase

**Protokolliert werden:**

- Anmeldungen: erfolgreich, mit falschem Passwort, mit falschem zweiten Faktor, wegen zu vieler Versuche gesperrt.
- Backup-Codes: benutzt, falsch eingegeben.
- Geräte: neu, Freigabe angefragt, freigegeben, abgelehnt, entfernt.
- 2FA: eingerichtet, Faktor hinzugefügt oder entfernt, zurückgesetzt.
- Passwörter: geändert, vom Admin zurückgesetzt.
- Benutzer: angelegt, gelöscht, Rolle geändert.
- Sitzungen: Abmeldung, einzelner und gesammelter Widerruf.
- Ungewöhnliche Zugriffe: viele 401/403-Antworten, fremde Herkunft, abgeschaltete Routen.
- Sicherheitskonfiguration: Supabase gekoppelt, Schlüssel rotiert, Stations- oder OBS-Schlüssel erneuert.
- Sicherungen: erstellt, eingespielt, fehlgeschlagen.
- Kritische Datenänderungen (Zurücksetzen, Paket-Export), Nutzung des Notfall-Werkzeugs, Serverstart.

**Jeder Eintrag enthält:**

- Zeitstempel in UTC, Folgenummer und Benutzer-ID.
- Aktion, Ergebnis (`success`, `failure` oder `info`) und Schwere (`info`, `warning` oder `critical`).
- Gerät in grober Form, z. B. „Safari auf iPhone“: kein Fingerprinting, nur Browser und Betriebssystem.
- IP-Adresse (im LAN nötig, um Angriffe zuordnen zu können).
- Betroffener Datensatz und kurze Details.

**Nie im Protokoll stehen:** Passwörter, Codes, Session-Tokens, 2FA-Geheimnisse.

### Supabase-Aufbau

Siehe [`supabase/migrations/001_security_audit_log.sql`](../supabase/migrations/001_security_audit_log.sql).
Projekt: `wall-of-content-security`, Region Frankfurt (`eu-central-1`).

- **Tabellen** im Schema `woc_private`. Dieses Schema ist **nicht** über die Supabase-API erreichbar. Zusätzlich ist
  RLS aktiv und erzwungen, ohne eine einzige Policy. Damit gibt es keinen direkten Zugriff, weder lesend noch
  schreibend.
- **Unveränderlich:** Trigger verbieten `UPDATE`, `DELETE` und `TRUNCATE` auf dem Protokoll. Das gilt auch für den
  Service-Role-Key und den Datenbank-Besitzer im SQL-Editor (getestet).
- **Hash-Kette in der Datenbank:** Jeder Eintrag enthält den Hash des vorherigen. `woc_verify_chain` erkennt Lücken
  und Veränderungen.
- **Zugriff nur über vier Funktionen** (`SECURITY DEFINER`, `search_path=''`):

  | Funktion | Zweck |
  |---|---|
  | `woc_pair` | einmalige Kopplung mit einem Kopplungscode |
  | `woc_log_event` | Eintrag **anhängen** (idempotent) |
  | `woc_read_events` | nur die eigene Installation lesen |
  | `woc_verify_chain` | Hash-Kette prüfen |

  Jede verlangt das geheime **Installations-Token** des Servers (256 Bit). In Supabase liegt davon nur der SHA-256-Hash.
- **Kein Service-Role-Key:** Der Server benutzt nur den öffentlichen *publishable* Key. Das Token liegt im
  Schlüsselring, nicht in der Datenbank und nicht im Frontend.
  - Ein normaler Admin kommt an keine Stelle heran, an der er Protokolle ändern könnte. Es gibt keinen Endpunkt dafür.
  - Selbst wer den ganzen Server übernimmt, kann damit nur **neue** Einträge anhängen und lesen, aber nichts ändern
    oder löschen.
- Der Supabase-Linter meldet „SECURITY DEFINER-Funktion für anon aufrufbar“. **Das ist so gewollt:** Die Funktionen
  prüfen das Token selbst und verweigern ohne gültiges Token (Fehler `42501`). Für angemeldete Supabase-Benutzer ist
  die Ausführung entzogen.
- **Offline:** Ist Supabase nicht erreichbar, läuft das lokale Protokoll weiter. Die Einträge werden später der Reihe
  nach nachgereicht. Status und Rückstand zeigt das Security Center.
- **Datensparsamkeit:** Gespeichert werden nur Benutzer-ID, Aktion, Gerätetyp, IP und Ziel. Keine Namen von Gästen,
  keine Inhalte und keine Fotos.

### Alarmierung

**Warnungen entstehen bei:**

- mehreren fehlgeschlagenen Logins, falschen Codes, gesperrten Konten
- neuen Geräten
- jeder Änderung am Global Admin (Passwort, Rolle, 2FA)
- Passwort-Resets
- entfernter 2FA und benutzten Backup-Codes
- ungewöhnlichen Zugriffen
- Änderungen an der Sicherheitskonfiguration
- eingespielten Sicherungen und dem Notfall-Werkzeug

**Wo sie erscheinen:**

- sofort im Security Center: rotes Abzeichen am Tab „Sicherheit“ und Liste
- optional per E-Mail (Abschnitt 10, Schritt 6)

Eine Benachrichtigung **gibt nie etwas frei**: Die Mail enthält keine Codes und keine Links.

## 8. API- und Server-Härtung

- **Authentifizierung und Berechtigung** an jedem geschützten Endpunkt serverseitig: `requireEditor`,
  `requireAdmin`, `requireGlobal` und `requireStepUp` aus `lib/security/auth.js`.
- **CSRF:** `SameSite=Strict`-Cookies. Zusätzlich lehnen alle schreibenden Anfragen fremde `Origin`-Header und
  `Sec-Fetch-Site: cross-site` ab.
- **CORS:** Es werden keine CORS-Header gesetzt. Fremde Webseiten können die API also nicht lesen.
- **XSS:** strenge CSP (`script-src 'self'`, kein `unsafe-eval`, `object-src 'none'`). Die Oberfläche setzt Text nur
  über `textContent`. Hochgeladene Dateien bekommen `Content-Security-Policy: sandbox`.
- **Injection:** Es gibt keine SQL-Datenbank. Eingaben werden typgeprüft; Objekte statt Werten, z. B. `{"$gt": ""}`,
  werden abgelehnt. In Supabase gibt es nur parametrisierte RPC-Aufrufe.
- **Uploads:** Der Typ wird am Inhalt erkannt. Passt er nicht, gibt es `415` und die Datei wird gelöscht.
  SVG-Dateien mit `<script>`, Event-Handlern, `javascript:` oder Entitäten werden abgelehnt. Dateinamen erzeugt immer
  der Server; Pfade wie `..` laufen ins Leere (getestet).
- **Request-Größen:** JSON ist auf 20–100 kB begrenzt (Login 64 kB). Medien sind über `MAX_UPLOAD_MB` begrenzbar.
- **Rate-Limits:** Login, 2FA, Gerätefreigabe, Fotos, Color Hunt, Quiz, Chat und Passwortänderung.
- **Fehlermeldungen** ohne Stacktraces oder interne Pfade (`500` → „Serverfehler“).
- **Fotostationen** brauchen den Freigabe-Schlüssel. Die Download-Freigabe für Fotos ist standardmäßig aus.
- **Sicherheitsheader:** `X-Content-Type-Options`, `Referrer-Policy: no-referrer`, `X-Frame-Options`,
  `Permissions-Policy`, `Cross-Origin-Resource-Policy`.
- **Abhängigkeiten:** Neue Bibliotheken sind mit fester Version eingetragen und waren zum Zeitpunkt der Aufnahme
  mindestens zwei Wochen alt. `npm audit` meldet 0 Schwachstellen.

## 9. Tests und Ergebnisse

```bash
npm run test:security     # Angriffe auf Anmeldung, Rechte, Sitzungen, Uploads, Verschlüsselung, Protokoll
npm run test:regression   # bestehende Funktionen und Übernahme einer alten Installation
npm run test:browser      # echter Browser mit virtuellem Passkey (Playwright nötig)
```

Für die Supabase-Tests zusätzlich `WOC_TEST_SUPABASE_URL` und `WOC_TEST_SUPABASE_KEY` (publishable Key) setzen.

| Test | Ergebnis |
|---|---|
| Login nur mit Passwort, ohne 2FA, gibt keinen Zugriff | ✅ |
| 25 geschützte Endpunkte ohne Anmeldung → 401 | ✅ |
| Normale Admin-Rechte: kein Security Center, keine Benutzerverwaltung, keine Sicherungen → 403 | ✅ |
| Redaktion: kein Admin-Bereich; neues Gerät nur mit Freigabe-Code | ✅ |
| Manipulierte Benutzer-IDs (fremdes Passwort, fremde Sitzung, fremde Chat-Nachricht, fremdes Profilbild, Rolle selbst erhöhen) | ✅ |
| Abgelaufene und inaktive Sitzungen → 401 | ✅ |
| Session-Fixation, Token nach Abmelden ungültig, Tokens nur gehasht gespeichert | ✅ |
| Backup-Code ein zweites Mal verwenden → abgelehnt | ✅ |
| TOTP: falscher Code, wiederverwendeter Code, Code-Raten (Sperre nach 5 Versuchen) | ✅ |
| Unberechtigter Passwort-Reset (alte Route, Master-Passwort, normaler Admin, ohne Step-up) | ✅ |
| Kritische Aktionen ohne frische Handy-Bestätigung → `stepUp`; mit Bestätigung → ausgeführt | ✅ |
| Ersteinrichtung des Global Admin übers Netzwerk → abgelehnt; Admin-Bereich übers Netzwerk nur per HTTPS | ✅ |
| Fremde Fotos: nicht geteiltes Foto nicht abrufbar, Download gesperrt, kein Path Traversal | ✅ |
| Uploads mit gefälschtem Typ, EXE, SVG mit Skript, PNG statt JPEG → abgelehnt, keine Datei bleibt liegen | ✅ |
| Manipulierte Anfragen: fremde Herkunft, Cross-Site, kaputtes JSON, zu großes JSON, NoSQL-Objekte | ✅ |
| Verschlüsselung im Ruhezustand: keine Klartext-Geheimnisse, Schlüssel getrennt mit Rechten 0600 | ✅ |
| Sicherheitsprotokoll vollständig, ohne Geheimnisse, UTC; gelöschte Zeile wird erkannt; kein Endpunkt zum Ändern | ✅ |
| Verschlüsselte Sicherung: zu kurzes Passwort, Einmal-Link, falsches Passwort, veränderte Datei → abgelehnt | ✅ |
| Supabase ohne Berechtigung: Tabelle, privates Schema, falsches Token beim Lesen/Schreiben, erfundener Kopplungscode, interne Funktion → abgelehnt | ✅ |
| Supabase: `UPDATE`/`DELETE` auf dem Protokoll mit Datenbank-Admin-Rechten → vom Trigger blockiert | ✅ |
| Supabase Ende-zu-Ende: koppeln, Kopplungscode nur einmal, Übertragung, Lesen, Hash-Kette in beiden Protokollen intakt | ✅ |
| Notfall-Werkzeug: verweigert bei laufender App; 2FA-Reset → Neueinrichtung nur lokal; als kritisch protokolliert | ✅ |
| Regression: alte Installation übernommen und verschlüsselt, altes Passwort aufgewertet, Fotostation, Color Hunt, Quiz, Besucher-App, Uploads, Redaktion mit Moments und Chat, Sicherung hin und zurück, Paket ohne Zugangsdaten | ✅ |
| Browser: Ersteinrichtung mit Passkey und App, Backup-Codes, Login per Passkey, Step-up-Dialog, Security Center, Redaktions-Freigabe auf dem Handy, Wall/Station/Hunt/App ohne JS-Fehler | ✅ |

**Nicht getestet** (in dieser Umgebung nicht möglich):

- echter Mac mit Schlüsselbund
- echtes iPhone oder Android als Passkey über QR-Code
- echte Authenticator-App (der Algorithmus ist gegen die offiziellen RFC-6238-Testwerte geprüft)
- Versand echter E-Mails
- Windows

## 10. Installation und Migration (für dich am Mac)

Vorher: die App beenden (Fenster schließen bzw. Strg+C).

1. **Update holen** im Programmordner:

   ```bash
   git pull
   ```

   ```bash
   npm install
   ```

   Neu dazugekommen sind die Pakete für Passkeys und E-Mail. Mindestens Node.js 20 ist nötig;
   `Start-Mac.command` lädt es bei Bedarf selbst.
2. **Starten** wie immer (`Start-Mac.command` oder `npm start`). Beim ersten Start passiert automatisch:
   - Die Datenbank wird verschlüsselt. Vorher wird eine verschlüsselte Kopie angelegt:
     `security/db-vor-verschluesselung-<Datum>.json.enc` im Datenordner.
   - Der Schlüssel wird im macOS-Schlüsselbund gespeichert.
   - Der HTTPS-Schlüssel wird verschlüsselt.
   - Alle alten Sitzungen sind beendet.
3. **Direkt an diesem Mac** `http://localhost:3000/admin` öffnen und dich mit deinem bisherigen Passwort anmelden.
   Du wirst durch die Einrichtung geführt:
   - **Authenticator-App** auf dem Handy, z. B. Google Authenticator, Microsoft Authenticator oder 1Password: QR-Code
     scannen und Code eingeben.
   - **und/oder Passkey:** „Passkey erstellen“. Chrome zeigt dann einen QR-Code, den du mit dem Handy scannst. Das Handy
     speichert den Passkey und bestätigt künftig mit Face ID.
   - **Backup-Codes** ausdrucken oder notieren und getrennt vom Handy aufbewahren.
4. **Aufräumen** im Tab „Sicherheit“ → Security Center:
   - Benutzerliste prüfen und Unbekannte löschen.
   - Allen Admins ein neues **Übergangspasswort** geben (Tab „Benutzer“). Pro Admin auf **„Einrichtungscode
     erzeugen“** klicken und den Code **persönlich** übergeben. Der Admin meldet sich an, richtet sein Handy ein und
     setzt ein eigenes Passwort.
   - Redaktion: Übergangspasswort vergeben. Bei der ersten Anmeldung auf dem Handy erscheint bei dir eine
     Freigabe-Anfrage mit 6-stelligem Code.
   - Tab „Livestream“ → **neuen Stream-Key** erzeugen und in OBS eintragen.
   - Übersicht → **Stations-Schlüssel erneuern** und die Stationen neu scannen.
5. **Supabase koppeln** (zentrales Protokoll):
   1. Im [Supabase-Dashboard](https://supabase.com/dashboard/project/talplxdovygzoytkjznj/sql/new) im SQL-Editor
      ausführen:

      ```sql
      select woc_private.new_pair_code('Mac Wall');
      ```

   2. Im Security Center bei „Supabase-Protokoll koppeln“ eintragen:
      - Adresse: `https://talplxdovygzoytkjznj.supabase.co`
      - Key: den **publishable** Key aus *Project Settings → API Keys* (beginnt mit `sb_publishable_`)
      - den Kopplungscode aus dem SQL-Editor
   3. Mit dem Handy bestätigen.

   Der Code gilt 7 Tage und nur einmal.
6. **E-Mail-Warnungen (optional, später):** Beim Start diese Umgebungsvariablen setzen. Die Werte nie ins Repository
   schreiben. Bei Gmail: Google-Konto → Sicherheit → App-Passwörter. Danach im Security Center „Test-Warnung per
   E-Mail“.

   ```bash
   ALERT_SMTP_URL="smtps://dein.name%40gmail.com:APP-PASSWORT@smtp.gmail.com:465" ALERT_EMAIL_TO="dein.name@gmail.com" npm start
   ```

7. **Sicherung:** Tab „Sicherung“ → „Verschlüsselte Sicherung herunterladen“. Dabei ein **eigenes** langes
   Sicherungs-Passwort vergeben. Ohne dieses Passwort lässt sich die Sicherung nicht öffnen.

**Fotostationen und Wall** funktionieren wie bisher. Neu ist nur: Jede Station muss einmal den Stations-QR-Code aus
der Übersicht scannen.

## 11. Wiederherstellung (Handy weg, Passwort vergessen)

| Situation | Lösung |
|---|---|
| Handy verloren, Backup-Codes vorhanden | Anmelden, „Backup-Code verwenden“. Danach unter „Sicherheit“ den alten Passkey bzw. die App entfernen und das neue Handy hinzufügen. |
| Admin hat Handy oder Passwort verloren | Global Admin: im Security Center „2FA zurücksetzen“ bzw. Übergangspasswort vergeben, dann Einrichtungscode erzeugen. |
| Redaktion hat ein neues Handy | Anmelden; du gibst den Freigabe-Code aus dem Security Center weiter. |
| **Global Admin**: Handy **und** Backup-Codes verloren | Direkt am Server-Rechner, App beendet: `npm run notfall -- 2fa-zuruecksetzen`. Dann die App starten und unter `http://localhost:3000/admin` neu einrichten. Wird als kritisch protokolliert. |
| Global Admin hat das Passwort vergessen | Direkt am Server-Rechner, App beendet: `npm run notfall -- passwort`. Die 2FA bleibt bestehen. |
| Verdacht auf Einbruch | Security Center: „Alle anderen Sitzungen beenden“, Geräte prüfen, Passwörter neu vergeben, Schlüssel rotieren, Protokoll prüfen (auch in Supabase). |
| Schlüsselbund-Eintrag „Wall of Content“ gelöscht oder Mac neu aufgesetzt | Die Daten sind dann **nicht mehr lesbar**. Die App startet nicht und verändert nichts. Lösung: die zuletzt heruntergeladene **verschlüsselte Sicherung** einspielen (frische Installation, dann Tab „Sicherung“). **Deshalb regelmäßig Sicherungen machen.** |

Das Notfall-Werkzeug ist **keine Hintertür**:

- Es läuft nur am Server-Rechner selbst, nur bei beendeter App und nur mit Zugriff auf den Schlüsselbund.
- Wer das kann, hat ohnehin Zugriff auf alles.
- Übers Netzwerk ist nichts davon erreichbar.
- Jede Nutzung wird kritisch protokolliert und erscheint als Warnung.

## 12. Grenzen und bewusste Entscheidungen

- **Selbst erstelltes HTTPS-Zertifikat:**
  - Die Verbindung im WLAN ist verschlüsselt, aber Browser warnen beim ersten Mal.
  - Wer die Warnung wegklickt, ohne hinzusehen, könnte theoretisch einem Angreifer im selben WLAN aufsitzen.
  - Für den Admin-Zugang am besten direkt am Mac arbeiten (localhost) oder ein eigenes WLAN nutzen.
  - Für Passkeys im Netzwerk wäre ein Name mit echtem Zertifikat nötig.
  - Deshalb ist auch HSTS nicht aktiviert.
- **Fotos und Videos** liegen unverschlüsselt im Datenordner. Sie werden auf der Wall ohnehin öffentlich gezeigt, und
  eine Verschlüsselung würde die Wiedergabe stark bremsen. **Empfehlung:** macOS-FileVault aktivieren; damit ist die
  ganze Festplatte verschlüsselt.
- **Gäste-Bereiche** sind bewusst ohne Konto nutzbar: Wall, Color Hunt, Quiz, Besucher-App. Sie sind durch
  Rate-Limits geschützt und haben keinen Zugriff auf Admin-Daten.
- **Schlüsselbund am Mac:** Beim Anlegen oder Rotieren wird der Schlüsselring kurz als Argument an das
  macOS-Programm `security` übergeben. Andere Benutzer **desselben Macs** könnten ihn in diesem Moment in der
  Prozessliste sehen. Für einen Ein-Personen-Mac ist das unkritisch.
- **Supabase Free-Plan:** Projekte werden nach längerer Inaktivität pausiert. Dann puffert die App das Protokoll
  lokal; nach dem Fortsetzen im Dashboard wird es nachgereicht.
- **Root/Administrator am Server-Rechner** kann grundsätzlich alles. Dagegen hilft keine Software, sondern nur ein
  gesperrter, verschlüsselter Mac.
- **Die IP-Adresse** wird im Protokoll gespeichert. Im LAN ist das zur Zuordnung von Angriffen nötig. Die Einträge
  in Supabase sind unveränderlich; wer sie nach einer Frist löschen möchte, muss das bewusst als Datenbank-Besitzer
  tun (Trigger vorher deaktivieren).

## 13. Für Entwickler

| Datei | Inhalt |
|---|---|
| `lib/security/keyring.js` | Schlüsselring (Schlüsselbund/Datei), AES-256-GCM, Rotation, Sicherungs-Verschlüsselung |
| `lib/security/auth.js` | Anmeldung, 2FA (TOTP, WebAuthn, Backup-Codes), Gerätefreigabe, Sitzungen, Step-up, Benutzerverwaltung, Security-Center-API, Alarme |
| `lib/security/totp.js` | RFC 6238 |
| `lib/security/audit.js` | lokales Protokoll (Hash-Kette, verschlüsselt), Supabase-Synchronisation |
| `lib/security/filetype.js` | Erkennung von Dateitypen am Inhalt |
| `lib/security/mailer.js` | E-Mail-Warnungen |
| `tools/notfall.js` | Notfall-Werkzeug |
| `public/js/auth.js` | Anmelde-Dialoge, Step-up |
| `public/js/admin-security.js` | Tab „Sicherheit“ |
| `supabase/migrations/001_security_audit_log.sql` | Datenbank für das zentrale Protokoll |
| `test/*.test.js` | Sicherheits-, Regressions- und Browsertests |

**Neue Endpunkte absichern:**

```js
app.post('/api/admin/etwas', requireAdmin, (req, res) => { /* req.user ist geprüft */ });
app.post('/api/admin/kritisch', requireGlobal, stepUp(), (req, res) => {
  audit.record({ action: 'data.etwas_geloescht', result: 'success', severity: 'warning', req });
});
```

**Regeln für die Weiterentwicklung:**

- Nie dem Frontend vertrauen.
- Nie Geheimnisse ins Protokoll schreiben.
- Uploads immer mit `saveStream(req, ziel, max, contentType(req))`.
- Neue sensible Daten in `db` speichern, denn `db` ist verschlüsselt.
- Danach `npm run test:security` ausführen.
