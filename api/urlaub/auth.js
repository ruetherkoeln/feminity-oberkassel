// Anmeldung, Abmeldung, Sitzungsabfrage und Passwortwechsel.
const L = require('./_lib.js');

const MAX_VERSUCHE = 8;       // je Login-Name
const FENSTER = 900;          // 15 Minuten

module.exports = async function (req, res) {
  const action = (req.query && req.query.action) || '';

  try {
    // ── aktuelle Sitzung abfragen ───────────────────────────────────────────
    if (req.method === 'GET' && action === 'me') {
      const s = await L.getSession(req);
      if (!s) return L.sendJson(res, 200, { ok: true, user: null });
      const m = await L.getMember(s.id);
      if (!m || m.active === false) return L.sendJson(res, 200, { ok: true, user: null });
      return L.sendJson(res, 200, { ok: true, user: publicUser(m) });
    }

    // ── Anmelden ────────────────────────────────────────────────────────────
    if (req.method === 'POST' && action === 'login') {
      if (!L.csrfOk(req)) return L.sendJson(res, 403, { ok: false, error: 'Ungültige Herkunft.' });
      const body = await L.readBody(req);
      const name = String(body.name || '').trim();
      const password = String(body.password || '');
      if (!name || !password) return L.sendJson(res, 400, { ok: false, error: 'Name und Passwort erforderlich.' });

      // Ratenbegrenzung gegen Passwort-Raten
      const rlKey = `rl:login:${name.toLowerCase()}`;
      const n = await L.kv('INCR', rlKey);
      if (n === 1) await L.kv('EXPIRE', rlKey, FENSTER);
      if (n > MAX_VERSUCHE) {
        return L.sendJson(res, 429, { ok: false, error: 'Zu viele Versuche. Bitte in einigen Minuten erneut versuchen.' });
      }

      const m = await L.memberByLogin(name);
      if (!m || !m.login || m.active === false || !L.verifyPassword(password, m.pass)) {
        return L.sendJson(res, 401, { ok: false, error: 'Name oder Passwort falsch.' });
      }

      await L.kv('DEL', rlKey); // erfolgreich → Zähler zurücksetzen
      const token = await L.createSession(m);
      return L.sendJson(res, 200, { ok: true, user: publicUser(m) }, { 'Set-Cookie': L.sessionCookie(token) });
    }

    // ── Abmelden ────────────────────────────────────────────────────────────
    if (req.method === 'POST' && action === 'logout') {
      await L.destroySession(req);
      return L.sendJson(res, 200, { ok: true }, { 'Set-Cookie': L.clearCookie() });
    }

    // ── Eigenes Passwort ändern ───────────────────────────────────────────────
    if (req.method === 'POST' && action === 'password') {
      if (!L.csrfOk(req)) return L.sendJson(res, 403, { ok: false, error: 'Ungültige Herkunft.' });
      const s = await L.getSession(req);
      if (!s) return L.sendJson(res, 401, { ok: false, error: 'Nicht angemeldet.' });
      const body = await L.readBody(req);
      const current = String(body.current || '');
      const neu = String(body.neu || '');
      if (neu.length < 8) return L.sendJson(res, 400, { ok: false, error: 'Neues Passwort: mindestens 8 Zeichen.' });
      const m = await L.getMember(s.id);
      if (!m || !L.verifyPassword(current, m.pass)) {
        return L.sendJson(res, 400, { ok: false, error: 'Aktuelles Passwort falsch.' });
      }
      m.pass = L.hashPassword(neu);
      m.mustChange = false;
      await L.j.set(`member:${m.id}`, m);
      return L.sendJson(res, 200, { ok: true });
    }

    return L.sendJson(res, 404, { ok: false, error: 'Unbekannte Aktion.' });
  } catch (err) {
    return L.sendJson(res, 500, { ok: false, error: 'Serverfehler.' });
  }
};

function publicUser(m) {
  return {
    id: m.id, name: m.name, role: m.role,
    tracked: !!m.tracked, mustChange: !!m.mustChange,
  };
}
