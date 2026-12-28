// Gemeinsame Basis für die Urlaubsplanung.
//
// Bewusst ohne Zusatzpakete (wie der Rest der Site): Der Datenspeicher ist
// Upstash Redis, angesprochen über dessen REST-Schnittstelle per fetch. Die
// Zugangsdaten liefert Vercel als Umgebungsvariablen (KV_REST_API_URL,
// KV_REST_API_TOKEN). Passwörter werden nur als scrypt-Hash gespeichert,
// Sitzungen laufen über serverseitig hinterlegte Zufallstoken.

const crypto = require('crypto');

const KV_URL = process.env.KV_REST_API_URL;
const KV_TOKEN = process.env.KV_REST_API_TOKEN;

const SESSION_TTL = 12 * 60 * 60; // 12 Stunden
const COOKIE = 'furlaub';
const HOST = 'urlaub.feminity-oberkassel.de';

// ── Redis über REST ──────────────────────────────────────────────────────────
// Ein Kommando = ein JSON-Array ["SET","key","val", ...]. Upstash antwortet
// mit { result } oder { error }.
async function kv(...args) {
  if (!KV_URL || !KV_TOKEN) throw new Error('KV nicht konfiguriert');
  const r = await fetch(KV_URL, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${KV_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(args.map(String)),
  });
  const data = await r.json();
  if (data.error) throw new Error('KV: ' + data.error);
  return data.result;
}

// Mehrere Kommandos in einem Rundlauf.
async function kvPipeline(commands) {
  if (!commands.length) return [];
  const r = await fetch(`${KV_URL}/pipeline`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${KV_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(commands.map((c) => c.map(String))),
  });
  const data = await r.json();
  if (!Array.isArray(data)) throw new Error('KV-Pipeline fehlgeschlagen');
  return data.map((d) => (d && typeof d === 'object' ? d.result : d));
}

const j = {
  async get(key) {
    const v = await kv('GET', key);
    if (v == null) return null;
    try { return JSON.parse(v); } catch { return null; }
  },
  async set(key, obj) { return kv('SET', key, JSON.stringify(obj)); },
};

// ── Passwörter ───────────────────────────────────────────────────────────────
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(pw), salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

function verifyPassword(pw, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const [alg, salt, hash] = stored.split('$');
  if (alg !== 'scrypt' || !salt || !hash) return false;
  const test = crypto.scryptSync(String(pw), salt, 64).toString('hex');
  const a = Buffer.from(hash, 'hex');
  const b = Buffer.from(test, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ── Sitzungen ────────────────────────────────────────────────────────────────
async function createSession(member) {
  const token = crypto.randomBytes(32).toString('hex');
  await kv('SET', `sess:${token}`,
    JSON.stringify({ id: member.id, role: member.role, name: member.name }),
    'EX', SESSION_TTL);
  return token;
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie || '';
  raw.split(';').forEach((p) => {
    const i = p.indexOf('=');
    if (i > -1) out[p.slice(0, i).trim()] = decodeURIComponent(p.slice(i + 1).trim());
  });
  return out;
}

async function getSession(req) {
  const token = parseCookies(req)[COOKIE];
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const s = await j.get(`sess:${token}`);
  if (!s) return null;
  s.token = token;
  return s;
}

async function destroySession(req) {
  const token = parseCookies(req)[COOKIE];
  if (token) await kv('DEL', `sess:${token}`);
}

function sessionCookie(token) {
  return `${COOKIE}=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=${SESSION_TTL}`;
}
function clearCookie() {
  return `${COOKIE}=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0`;
}

// ── HTTP-Helfer ──────────────────────────────────────────────────────────────
async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') { try { return JSON.parse(req.body); } catch { return {}; } }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString('utf8');
  try { return raw ? JSON.parse(raw) : {}; } catch { return {}; }
}

function sendJson(res, status, obj, extraHeaders) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  if (extraHeaders) for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
  res.end(JSON.stringify(obj));
}

// Schutz gegen Cross-Site-Anfragen: Bei schreibenden Zugriffen muss die
// Herkunft zum eigenen Host passen (ergänzt SameSite-Cookie).
function csrfOk(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // same-origin-Fetches ohne Origin-Header zulassen
  try {
    const host = new URL(origin).host;
    return host === req.headers.host || host === HOST;
  } catch { return false; }
}

// ── Mitglieder & Anträge ─────────────────────────────────────────────────────
async function getMember(id) { return j.get(`member:${id}`); }

async function allMembers() {
  const ids = await kv('SMEMBERS', 'members');
  if (!ids || !ids.length) return [];
  const rows = await kvPipeline(ids.map((id) => ['GET', `member:${id}`]));
  return rows.map((v) => { try { return JSON.parse(v); } catch { return null; } })
    .filter(Boolean)
    .sort((a, b) => a.name.localeCompare(b.name, 'de'));
}

async function memberByLogin(name) {
  const id = await kv('GET', `login:${String(name).trim().toLowerCase()}`);
  if (!id) return null;
  return getMember(id);
}

async function allRequests() {
  const ids = await kv('SMEMBERS', 'reqs');
  if (!ids || !ids.length) return [];
  const rows = await kvPipeline(ids.map((id) => ['GET', `req:${id}`]));
  return rows.map((v) => { try { return JSON.parse(v); } catch { return null; } })
    .filter(Boolean)
    .sort((a, b) => (a.start < b.start ? 1 : -1));
}

// ── Werktage & NRW-Feiertage ─────────────────────────────────────────────────
// Osterdatum nach der anonymen gregorianischen Methode.
function easter(year) {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31); // 3=März, 4=April
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

const _holidayCache = {};
function nrwHolidays(year) {
  if (_holidayCache[year]) return _holidayCache[year];
  const iso = (dt) => dt.toISOString().slice(0, 10);
  const plus = (dt, n) => new Date(dt.getTime() + n * 86400000);
  const e = easter(year);
  const set = new Set([
    `${year}-01-01`,            // Neujahr
    iso(plus(e, -2)),           // Karfreitag
    iso(plus(e, 1)),            // Ostermontag
    `${year}-05-01`,            // Tag der Arbeit
    iso(plus(e, 39)),           // Christi Himmelfahrt
    iso(plus(e, 50)),           // Pfingstmontag
    iso(plus(e, 60)),           // Fronleichnam
    `${year}-10-03`,            // Tag der Deutschen Einheit
    `${year}-11-01`,            // Allerheiligen
    `${year}-12-25`,            // 1. Weihnachtstag
    `${year}-12-26`,            // 2. Weihnachtstag
  ]);
  _holidayCache[year] = set;
  return set;
}

function isHoliday(iso) {
  const year = Number(iso.slice(0, 4));
  return nrwHolidays(year).has(iso);
}

// Werktage (Mo–Fr) im Zeitraum, NRW-Feiertage ausgenommen. Inklusive Grenzen.
function workingDays(startIso, endIso) {
  const start = new Date(`${startIso}T00:00:00Z`);
  const end = new Date(`${endIso}T00:00:00Z`);
  if (isNaN(start) || isNaN(end) || end < start) return 0;
  let n = 0;
  for (let t = start.getTime(); t <= end.getTime(); t += 86400000) {
    const dt = new Date(t);
    const wd = dt.getUTCDay(); // 0=So, 6=Sa
    if (wd === 0 || wd === 6) continue;
    const iso = dt.toISOString().slice(0, 10);
    if (isHoliday(iso)) continue;
    n++;
  }
  return n;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
function validDate(s) {
  if (!DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !isNaN(d) && d.toISOString().slice(0, 10) === s;
}

// Verbleibender Urlaub einer Person für ein Jahr (nur getrackte Mitglieder).
function remainingDays(member, requests, year) {
  const used = requests
    .filter((r) => r.memberId === member.id && r.type === 'urlaub'
      && r.status === 'genehmigt' && Number(r.start.slice(0, 4)) === year)
    .reduce((s, r) => s + (Number(r.days) || 0), 0);
  const base = (Number(member.annualDays) || 0) + (Number(member.carryOver) || 0);
  return { annual: Number(member.annualDays) || 0, carryOver: Number(member.carryOver) || 0, used, remaining: base - used };
}

function uid() { return crypto.randomBytes(6).toString('hex'); }

// Query-Parameter robust lesen – auch wenn die Laufzeit req.query nicht füllt.
function q(req, key) {
  if (req.query && req.query[key] != null) return String(req.query[key]);
  try { return new URL(req.url, 'http://x').searchParams.get(key) || ''; } catch { return ''; }
}

module.exports = {
  kv, kvPipeline, j,
  hashPassword, verifyPassword,
  createSession, getSession, destroySession, sessionCookie, clearCookie, parseCookies,
  readBody, sendJson, csrfOk,
  getMember, allMembers, memberByLogin, allRequests,
  easter, nrwHolidays, isHoliday, workingDays, validDate, remainingDays, uid, q,
  SESSION_TTL, COOKIE, HOST,
};
