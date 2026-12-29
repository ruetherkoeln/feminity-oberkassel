// Haupt-Endpunkt der Urlaubsplanung: Übersicht laden, Antrag stellen,
// genehmigen/ablehnen, Abwesenheit direkt eintragen, Mitglieder verwalten.
// Alle Aktionen setzen eine gültige Sitzung voraus.
const L = require('./_lib.js');
const { smtpZugang, sendenMitZweitversuch, EMAIL_MUSTER } = require('../_bogen.js');

const ADMIN_MAIL = process.env.MAIL_AN_URLAUB || 'admin@feminity-oberkassel.de';
const TYPEN = ['urlaub', 'krank', 'fortbildung', 'frei'];

module.exports = async function (req, res) {
  try {
    const s = await L.getSession(req);
    if (!s) return L.sendJson(res, 401, { ok: false, error: 'Nicht angemeldet.' });
    const me = await L.getMember(s.id);
    if (!me || me.active === false) return L.sendJson(res, 401, { ok: false, error: 'Nicht angemeldet.' });
    const isChef = me.role === 'chef';
    const action = L.q(req, 'action');

    if (req.method !== 'GET' && !L.csrfOk(req)) {
      return L.sendJson(res, 403, { ok: false, error: 'Ungültige Herkunft.' });
    }

    // ── Übersicht ─────────────────────────────────────────────────────────────
    if (req.method === 'GET' && (action === 'overview' || action === '')) {
      const nd = new Date();
      const year = Number(L.q(req, 'year')) || (nd.getUTCMonth() >= 10 ? nd.getUTCFullYear() + 1 : nd.getUTCFullYear());
      const [members, requests] = await Promise.all([L.allMembers(), L.allRequests()]);
      const active = members.filter((m) => m.active !== false);

      const calendar = requests
        .filter((r) => r.status === 'genehmigt')
        .map(publicReq);

      const visibleReqs = (isChef ? requests : requests.filter((r) => r.memberId === me.id)).map(publicReq);

      const balanceFor = (m) => ({ memberId: m.id, name: m.name, ...L.remainingDays(m, requests, year) });
      const balances = isChef
        ? active.filter((m) => m.tracked).map(balanceFor)
        : (me.tracked ? [balanceFor(me)] : []);

      return L.sendJson(res, 200, {
        ok: true,
        me: { id: me.id, name: me.name, role: me.role, tracked: !!me.tracked, mustChange: !!me.mustChange },
        year,
        members: active.map((m) => isChef ? adminMember(m) : { id: m.id, name: m.name, tracked: !!m.tracked, role: m.role }),
        calendar,
        requests: visibleReqs,
        balances,
      });
    }

    // ── Antrag stellen (jede angemeldete Person für sich) ─────────────────────
    if (req.method === 'POST' && action === 'request') {
      const body = await L.readBody(req);
      const start = String(body.start || '');
      const end = String(body.end || '');
      const type = TYPEN.includes(body.type) ? body.type : 'urlaub';
      const note = String(body.note || '').slice(0, 500);
      if (!L.validDate(start) || !L.validDate(end)) return L.sendJson(res, 400, { ok: false, error: 'Ungültiges Datum.' });
      if (end < start) return L.sendJson(res, 400, { ok: false, error: 'Das Enddatum liegt vor dem Startdatum.' });
      const days = L.workingDays(start, end);
      if (days === 0) return L.sendJson(res, 400, { ok: false, error: 'Im gewählten Zeitraum liegt kein Arbeitstag.' });

      const requests = await L.allRequests();
      const overlaps = overlapList(requests, start, end, me.id);

      // Festangestellte (mit Resturlaub) → Antrag zur Genehmigung.
      // Freie Mitarbeiterinnen (kein Zähler) → direkt bestätigter Eintrag,
      // damit die Abwesenheit sofort im Teamkalender sichtbar ist.
      const direkt = !me.tracked;
      const now = new Date().toISOString();
      const r = {
        id: L.uid(), memberId: me.id, memberName: me.name,
        start, end, type, note, days,
        status: direkt ? 'genehmigt' : 'offen', createdAt: now,
      };
      if (direkt) { r.decidedAt = now; r.decidedBy = me.name; }
      await L.j.set(`req:${r.id}`, r);
      await L.kv('SADD', 'reqs', r.id);

      const mailed = await mailAdminNeuerAntrag(r, overlaps).catch(() => false);
      return L.sendJson(res, 200, { ok: true, request: publicReq(r), overlaps, mailed, direkt });
    }

    // ── Genehmigen / Ablehnen (nur Chef) ──────────────────────────────────────
    if (req.method === 'POST' && action === 'decide') {
      if (!isChef) return L.sendJson(res, 403, { ok: false, error: 'Nur für die genehmigende Person.' });
      const body = await L.readBody(req);
      const r = await L.j.get(`req:${String(body.id || '')}`);
      if (!r) return L.sendJson(res, 404, { ok: false, error: 'Antrag nicht gefunden.' });
      if (r.status !== 'offen') return L.sendJson(res, 409, { ok: false, error: 'Antrag ist bereits entschieden.' });
      const decision = body.decision === 'genehmigt' ? 'genehmigt' : (body.decision === 'abgelehnt' ? 'abgelehnt' : null);
      if (!decision) return L.sendJson(res, 400, { ok: false, error: 'Ungültige Entscheidung.' });

      r.status = decision;
      r.decidedAt = new Date().toISOString();
      r.decidedBy = me.name;
      r.decisionNote = String(body.note || '').slice(0, 500);
      await L.j.set(`req:${r.id}`, r);

      const member = await L.getMember(r.memberId);
      await mailMitarbeiterEntscheidung(r, member).catch(() => false);
      return L.sendJson(res, 200, { ok: true, request: publicReq(r) });
    }

    // ── Abwesenheit direkt eintragen (nur Chef, z. B. freie Mitarbeiterinnen) ──
    if (req.method === 'POST' && action === 'absence') {
      if (!isChef) return L.sendJson(res, 403, { ok: false, error: 'Nur für die genehmigende Person.' });
      const body = await L.readBody(req);
      const member = await L.getMember(String(body.memberId || ''));
      if (!member) return L.sendJson(res, 404, { ok: false, error: 'Mitglied nicht gefunden.' });
      const start = String(body.start || ''), end = String(body.end || '');
      const type = TYPEN.includes(body.type) ? body.type : 'frei';
      if (!L.validDate(start) || !L.validDate(end) || end < start) return L.sendJson(res, 400, { ok: false, error: 'Ungültiger Zeitraum.' });
      const r = {
        id: L.uid(), memberId: member.id, memberName: member.name,
        start, end, type, note: String(body.note || '').slice(0, 500),
        days: L.workingDays(start, end),
        status: 'genehmigt', createdAt: new Date().toISOString(),
        decidedAt: new Date().toISOString(), decidedBy: me.name,
      };
      await L.j.set(`req:${r.id}`, r);
      await L.kv('SADD', 'reqs', r.id);
      return L.sendJson(res, 200, { ok: true, request: publicReq(r) });
    }

    // ── Antrag/Eintrag zurückziehen ───────────────────────────────────────────
    if (req.method === 'POST' && action === 'cancel') {
      const body = await L.readBody(req);
      const r = await L.j.get(`req:${String(body.id || '')}`);
      if (!r) return L.sendJson(res, 404, { ok: false, error: 'Nicht gefunden.' });
      const darf = isChef || (r.memberId === me.id && r.status === 'offen');
      if (!darf) return L.sendJson(res, 403, { ok: false, error: 'Nicht erlaubt.' });
      await L.kv('DEL', `req:${r.id}`);
      await L.kv('SREM', 'reqs', r.id);
      return L.sendJson(res, 200, { ok: true });
    }

    // ── Mitglied anlegen/ändern (nur Chef) ────────────────────────────────────
    if (req.method === 'POST' && action === 'member') {
      if (!isChef) return L.sendJson(res, 403, { ok: false, error: 'Nur für die genehmigende Person.' });
      const body = await L.readBody(req);
      const name = String(body.name || '').trim();
      if (!name) return L.sendJson(res, 400, { ok: false, error: 'Name erforderlich.' });
      const email = String(body.email || '').trim();
      if (email && !EMAIL_MUSTER.test(email)) return L.sendJson(res, 400, { ok: false, error: 'Ungültige E-Mail.' });

      let m = body.id ? await L.getMember(String(body.id)) : null;
      const isNew = !m;
      m = m || { id: L.uid(), createdAt: new Date().toISOString() };
      m.name = name;
      m.email = email;
      m.role = body.role === 'chef' ? 'chef' : 'ma';
      m.tracked = !!body.tracked;
      m.annualDays = Number(body.annualDays) || 0;
      m.carryOver = Number(body.carryOver) || 0;
      m.active = body.active !== false;
      m.login = !!body.login;
      if (body.password) { m.pass = L.hashPassword(String(body.password)); }
      m.mustChange = false;

      await L.j.set(`member:${m.id}`, m);
      await L.kv('SADD', 'members', m.id);
      if (m.login) await L.kv('SET', `login:${name.toLowerCase()}`, m.id);
      return L.sendJson(res, 200, { ok: true, member: adminMember(m), isNew });
    }

    return L.sendJson(res, 404, { ok: false, error: 'Unbekannte Aktion.' });
  } catch (err) {
    return L.sendJson(res, 500, { ok: false, error: 'Serverfehler.' });
  }
};

// ── Hilfen ───────────────────────────────────────────────────────────────────
function publicReq(r) {
  return {
    id: r.id, memberId: r.memberId, memberName: r.memberName,
    start: r.start, end: r.end, type: r.type, note: r.note, days: r.days,
    status: r.status, createdAt: r.createdAt,
    decidedAt: r.decidedAt, decidedBy: r.decidedBy, decisionNote: r.decisionNote,
  };
}
function adminMember(m) {
  return {
    id: m.id, name: m.name, email: m.email || '', role: m.role,
    tracked: !!m.tracked, annualDays: m.annualDays || 0, carryOver: m.carryOver || 0,
    active: m.active !== false, login: !!m.login, mustChange: !!m.mustChange,
  };
}
function overlapList(requests, start, end, exceptMemberId) {
  return requests
    .filter((r) => r.status === 'genehmigt' && r.memberId !== exceptMemberId
      && r.start <= end && start <= r.end)
    .map((r) => ({ memberName: r.memberName, start: r.start, end: r.end, type: r.type }));
}
function deDatum(iso) {
  const [y, m, d] = iso.split('-');
  return `${d}.${m}.${y}`;
}
async function mailAdminNeuerAntrag(r, overlaps) {
  const zugang = smtpZugang();
  if (!zugang) return false;
  const von = process.env.MAIL_VON || zugang.benutzer;
  const direkt = r.status === 'genehmigt';
  let text = (direkt ? `Neuer Abwesenheits-Eintrag (freie Mitarbeiterin)\n\n` : `Neuer Urlaubsantrag\n\n`)
    + `Mitarbeiterin: ${r.memberName}\n`
    + `Zeitraum: ${deDatum(r.start)} – ${deDatum(r.end)} (${r.days} Arbeitstage)\n`
    + `Art: ${r.type}\n`;
  if (r.note) text += `Notiz: ${r.note}\n`;
  if (overlaps.length) {
    text += `\nAchtung – Überschneidung mit:\n`
      + overlaps.map((o) => `  • ${o.memberName}: ${deDatum(o.start)} – ${deDatum(o.end)}`).join('\n') + '\n';
  }
  text += direkt
    ? `\nDer Eintrag ist bereits im Teamkalender sichtbar. Übersicht: https://${L.HOST}/\n`
    : `\nZum Genehmigen anmelden: https://${L.HOST}/\n`;
  await sendenMitZweitversuch(zugang, {
    von, vonName: 'Feminity Urlaubsplanung', an: ADMIN_MAIL,
    betreff: direkt
      ? `Abwesenheit eingetragen: ${r.memberName} (${deDatum(r.start)}–${deDatum(r.end)})`
      : `Urlaubsantrag: ${r.memberName} (${deDatum(r.start)}–${deDatum(r.end)})`,
    text,
  });
  return true;
}
async function mailMitarbeiterEntscheidung(r, member) {
  const zugang = smtpZugang();
  if (!zugang || !member || !member.email || !EMAIL_MUSTER.test(member.email)) return false;
  const von = process.env.MAIL_VON || zugang.benutzer;
  const wort = r.status === 'genehmigt' ? 'genehmigt' : 'abgelehnt';
  let text = `Hallo ${member.name},\n\n`
    + `dein Urlaubsantrag für ${deDatum(r.start)} – ${deDatum(r.end)} (${r.days} Arbeitstage) wurde ${wort}.\n`;
  if (r.decisionNote) text += `\nAnmerkung: ${r.decisionNote}\n`;
  text += `\nViele Grüße\nFeminity`;
  await sendenMitZweitversuch(zugang, {
    von, vonName: 'Feminity Urlaubsplanung', an: member.email,
    betreff: `Dein Urlaubsantrag wurde ${wort}`,
    text,
  });
  return true;
}
