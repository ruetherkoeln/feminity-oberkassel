# Urlaubsplanung (urlaub.feminity-oberkassel.de)

Passwortgeschützter interner Bereich für Urlaubsanträge, Genehmigung und
Kalender. Läuft im selben Projekt wie die Hauptseite, erreichbar nur über die
Subdomain `urlaub.feminity-oberkassel.de` (noindex).

## Architektur

- **Statisch + Serverless**, bewusst ohne Build-Schritt und ohne Zusatzpakete –
  wie der Rest der Site.
- **Oberfläche:** `urlaub/index.html` (eine Vanilla-JS-Seite, Login + App).
- **API:** `api/urlaub/`
  - `_lib.js` – Datenzugriff (Upstash Redis über REST), Passwort-Hashing
    (scrypt), Sitzungen, Werktage-/NRW-Feiertagsberechnung.
  - `auth.js` – Anmelden, Abmelden, Sitzungsabfrage (`me`), Passwortwechsel.
  - `data.js` – Übersicht, Antrag, Genehmigen/Ablehnen, Abwesenheit eintragen,
    Antrag zurückziehen, Mitglied anlegen/ändern.
- **Datenspeicher:** Upstash Redis, Region Frankfurt (`feminity-urlaub-kv`),
  Marketplace-Integration. Zugang über `KV_REST_API_URL` / `KV_REST_API_TOKEN`.
- **E-Mail:** nutzt den bestehenden IONOS-Versand (`_smtp.js` / `_bogen.js`).
  Benachrichtigung über neue Anträge geht an `MAIL_AN_URLAUB`
  (Standard `admin@feminity-oberkassel.de`).

## Routing (vercel.json)

- `urlaub.feminity-oberkassel.de/` → `rewrite` auf `/urlaub/index.html`
  (alle Nicht-`/api`-Pfade der Subdomain landen in `/urlaub`).
- Auf allen anderen Hosts wird `/urlaub*` auf die Subdomain umgeleitet, damit
  der Bereich nicht über den öffentlichen Auftritt erreichbar ist.
- `X-Robots-Tag: noindex` für `/urlaub*`.

## Rollen & Daten

- **chef** (Andreas Ruether): genehmigt Anträge, kann Abwesenheiten auch direkt
  eintragen, kein eigener Urlaubszähler.
- **ma** (festangestellt, `tracked:true`): stellt Anträge (Genehmigung durch
  Chef), sieht eigenen Resturlaub + Kalender.
- **Freie Mitarbeiterin** (`tracked:false`, eigener Login): trägt Urlaub/
  Abwesenheit selbst ein – wird direkt bestätigt und ist sofort im Teamkalender
  sichtbar (bewusst unabhängig von Treatwell); kein Resturlaub-Zähler.
- `tracked: true` → Resturlaub-Zähler (Jahresanspruch + Übertrag − genommen).
- Server entscheidet anhand von `me.tracked`: `request` legt bei freien MA
  `status:'genehmigt'` an, bei festangestellten `status:'offen'`.

Keys in Redis: `member:<id>`, Set `members`, `login:<name>` → id,
`req:<id>`, Set `reqs`, `sess:<token>` (TTL), `rl:login:<name>` (Ratenlimit).

## Urlaubsberechnung

- Werktage = Mo–Fr im Zeitraum, **ohne NRW-Feiertage** (bewegliche Feiertage
  über Osterdatum berechnet).
- Vollzeit-Bezug: 5-Tage-Woche. Teilzeit anteilig (z. B. Evelin 1,6/5 × 24 ≈ 8).

## Betrieb

- **Startaufstellung:** Nicky 24 T, Zahra 24 T, Evelin 8 T (mit Zähler);
  Jackie, NN (frei, eigener Login, Einträge direkt im Kalender); Andreas = genehmigt.
- **Mitglied/Passwort/Übertrag ändern:** über `data.js?action=member` (Chef)
  oder per Seed-/Pflegeskript. Erst-Passwort kann behalten werden; „Passwort
  ändern" ist freiwillig (kein Zwangswechsel).
- **DNS:** CNAME `urlaub` → `eec1dd327726c848.vercel-dns-017.com` bei IONOS.
- **Datenschutz:** EU-Hosting (Frankfurt), noindex, Passwort-Hashes, Zugriff nur
  angemeldet. AV-Vertrag mit Upstash erforderlich (Mitarbeiterdaten).
