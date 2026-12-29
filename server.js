'use strict';
const http = require('node:http'), fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const ROLES = ['admin', 'manager', 'tl', 'recruiter', 'receptionist'];
const OUTCOMES = ['interested', 'callback', 'rejected', 'dnd', 'interview'];
const DAY = 86400000;
const env = process.env;
const SECRET = env.APP_SECRET;
if (!SECRET || SECRET.length < 32) throw new Error('APP_SECRET (32+ characters) set karein');
const PII_KEY = crypto.createHash('sha256').update('pii:' + SECRET).digest();
const HOOK = crypto.createHmac('sha256', SECRET).update('webhook').digest('hex').slice(0, 32);

const db = new DatabaseSync(env.DB_FILE || path.join(__dirname, 'bpo.db'));
const cand = `id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, phone TEXT NOT NULL, owner_id INTEGER,
  status TEXT NOT NULL DEFAULT 'new', attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL`;
const calls = `id INTEGER PRIMARY KEY AUTOINCREMENT, candidate_id INTEGER NOT NULL, agent_id INTEGER NOT NULL, sid TEXT,
  status TEXT NOT NULL DEFAULT 'dialing', talk_sec INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL`;
db.exec(`PRAGMA journal_mode=WAL;
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT NOT NULL, username TEXT NOT NULL UNIQUE, pass TEXT NOT NULL,
  role TEXT NOT NULL, team_id INTEGER, phone TEXT, profile TEXT);
CREATE TABLE IF NOT EXISTS candidates(${cand});
CREATE TABLE IF NOT EXISTS candidate_archive(${cand});
CREATE TABLE IF NOT EXISTS call_logs(${calls});
CREATE TABLE IF NOT EXISTS call_logs_archive(${calls});
CREATE TABLE IF NOT EXISTS interviews(id INTEGER PRIMARY KEY, candidate_id INTEGER NOT NULL, mode TEXT NOT NULL, at TEXT NOT NULL,
  link TEXT, token TEXT NOT NULL UNIQUE, joined_at INTEGER, checked_in_at INTEGER, done_at INTEGER);
CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY, user_id INTEGER, action TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL);`);

const q = (sql, ...a) => db.prepare(sql).all(...a);
const one = (sql, ...a) => db.prepare(sql).get(...a);
const run = (sql, ...a) => db.prepare(sql).run(...a);
const audit = (uid, action, detail = '') => run('INSERT INTO audit(user_id,action,detail,at) VALUES(?,?,?,?)', uid, action, String(detail), Date.now());
const fail = (code, msg) => { throw Object.assign(new Error(msg), { code }); };

const hashPass = (p, salt = crypto.randomBytes(16).toString('hex')) => salt + ':' + crypto.scryptSync(p, salt, 32).toString('hex');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
const sign = s => crypto.createHmac('sha256', SECRET).update(s).digest('hex');
const makeToken = id => { const s = id + '.' + (Date.now() + DAY / 2); return s + '.' + sign(s); };
function auth(req) {
  const [id, exp, sig = ''] = (req.headers.authorization || '').replace('Bearer ', '').split('.');
  if (!same(sig, sign(id + '.' + exp)) || Date.now() > +exp) fail(401, 'Login karein');
  return one('SELECT id,name,role,team_id,phone FROM users WHERE id=?', +id) || fail(401, 'Login karein');
}
const need = (u, ...roles) => roles.includes(u.role) || fail(403, 'Permission nahi hai');

function seal(obj) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', PII_KEY, iv);
  const data = Buffer.concat([c.update(JSON.stringify(obj)), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), data]).toString('base64');
}
function unseal(s) {
  const b = Buffer.from(s, 'base64'), d = crypto.createDecipheriv('aes-256-gcm', PII_KEY, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return JSON.parse(Buffer.concat([d.update(b.subarray(28)), d.final()]));
}
const phone10 = p => { const d = String(p || '').replace(/\D/g, '').slice(-10); return d.length === 10 ? d : fail(400, '10 digit phone number chahiye'); };

// Kaun kaunse users ka data dekh sakta hai
function scope(u, col) {
  if (u.role === 'admin' || u.role === 'manager') return ['1=1', []];
  if (u.role === 'tl') return [`${col} IN (SELECT id FROM users WHERE id=? OR team_id=?)`, [u.id, u.team_id ?? -1]];
  return [`${col}=?`, [u.id]];
}
function myCandidate(u, id) {
  need(u, 'admin', 'manager', 'tl', 'recruiter');
  const [w, a] = scope(u, 'owner_id');
  return one(`SELECT * FROM candidates WHERE id=? AND ${w}`, +id, ...a) || fail(404, 'Lead nahi mila');
}

async function exotelDial(agentPhone, custPhone) {
  const { EXOTEL_KEY: k, EXOTEL_TOKEN: t, EXOTEL_SID: sid, EXOTEL_CALLER_ID: cid, PUBLIC_URL: url } = env;
  if (!k) return 'mock-' + crypto.randomUUID();
  const host = env.EXOTEL_SUBDOMAIN || 'api.in.exotel.com';
  const r = await fetch(`https://${host}/v1/Accounts/${sid}/Calls/connect.json`, {
    method: 'POST', signal: AbortSignal.timeout(15000),
    headers: { authorization: 'Basic ' + Buffer.from(k + ':' + t).toString('base64') },
    body: new URLSearchParams({ From: '0' + agentPhone, To: '0' + custPhone, CallerId: cid,
      StatusCallback: `${url}/hooks/exotel/${HOOK}`, StatusCallbackContentType: 'application/json' })
  });
  if (!r.ok) fail(502, 'Exotel ne call reject ki (' + r.status + ')');
  return (await r.json()).Call.Sid;
}

function finishCall(call, talk, connected) {
  if (call.status !== 'dialing') return; // webhook dobara aaye to kuch na badle
  run('UPDATE call_logs SET status=?, talk_sec=? WHERE id=?', connected ? 'connected' : 'not_connected', talk, call.id);
  run(`UPDATE candidates SET attempts=attempts+1, updated_at=?, status=CASE
         WHEN status IN ('dnd','rejected','interview') THEN status WHEN ? THEN 'contacted' ELSE 'not_connected' END WHERE id=?`,
    Date.now(), connected ? 1 : 0, call.candidate_id);
}

// 7 din se purane rejected/DND/inactive records cold tables me
function archive(now = Date.now()) {
  const cut = now - 7 * DAY;
  const where = `status IN ('rejected','dnd','inactive') AND updated_at < ${Math.floor(cut)}`;
  db.exec('BEGIN');
  try {
    db.exec(`INSERT INTO call_logs_archive SELECT * FROM call_logs WHERE candidate_id IN (SELECT id FROM candidates WHERE ${where});
      DELETE FROM call_logs WHERE candidate_id IN (SELECT id FROM candidates WHERE ${where});
      INSERT INTO candidate_archive SELECT * FROM candidates WHERE ${where};`);
    const n = run(`DELETE FROM candidates WHERE ${where}`).changes;
    audit(null, 'archive', n + ' candidates');
    db.exec('COMMIT');
    return n;
  } catch (e) { db.exec('ROLLBACK'); throw e; }
}

function dashboard(u, date) {
  const [w, a] = scope(u, 'c.agent_id');
  const rows = q(`SELECT users.name, COUNT(*) dials, SUM(c.status='connected') connected, SUM(c.talk_sec) talk
    FROM (SELECT * FROM call_logs UNION ALL SELECT * FROM call_logs_archive) c JOIN users ON users.id=c.agent_id
    WHERE date(c.created_at/1000,'unixepoch','+330 minutes')=? AND ${w} GROUP BY c.agent_id ORDER BY dials DESC`, date, ...a);
  const sum = k => rows.reduce((s, r) => s + r[k], 0);
  const dials = sum('dials'), connected = sum('connected'), talk = sum('talk');
  return { date, dials, connected, talk_sec: talk, connect_rate: dials ? Math.round(connected * 100 / dials) : 0,
    aht_sec: connected ? Math.round(talk / connected) : 0, agents: rows };
}
const today = () => new Date(Date.now() + 19800000).toISOString().slice(0, 10);

const routes = {
  'GET /api/me': u => u,
  'GET /api/users': u => { need(u, 'admin', 'manager', 'tl'); const [w, a] = scope(u, 'id'); return q(`SELECT id,name,username,role,team_id FROM users WHERE ${w}`, ...a); },
  'POST /api/users': (u, b) => {
    need(u, 'admin');
    if (!ROLES.includes(b.role)) fail(400, 'Galat role');
    if (!b.name || !b.username || String(b.password || '').length < 8) fail(400, 'Naam, username aur 8+ akshar ka password chahiye');
    if (one('SELECT 1 FROM users WHERE username=?', b.username)) fail(409, 'Username pehle se hai');
    const r = run('INSERT INTO users(name,username,pass,role,team_id,phone) VALUES(?,?,?,?,?,?)', b.name, b.username, hashPass(b.password), b.role,
      b.team_id ? +b.team_id : null, b.phone ? phone10(b.phone) : null);
    audit(u.id, 'user.create', r.lastInsertRowid);
    return { id: Number(r.lastInsertRowid) };
  },
  'GET /api/leads': (u, b, p) => {
    need(u, 'admin', 'manager', 'tl', 'recruiter');
    const [w, a] = scope(u, 'owner_id');
    const filter = { callback: "status='callback'", not_connected: "status='not_connected'" }[p.get('queue')] || "status NOT IN ('dnd','rejected','inactive')";
    // agent ko number nahi bhejte (masking)
    return q(`SELECT id,name,'XXXXXX'||substr(phone,7) phone,status,attempts FROM candidates WHERE ${w} AND ${filter} ORDER BY updated_at LIMIT 100`, ...a);
  },
  'POST /api/leads': (u, b) => {
    need(u, 'admin', 'manager', 'tl', 'recruiter');
    const ph = phone10(b.phone), now = Date.now();
    if (!b.name) fail(400, 'Naam chahiye');
    if (one("SELECT 1 FROM candidate_archive WHERE phone=? AND status='dnd'", ph)) fail(409, 'Ye number DND hai');
    if (one('SELECT 1 FROM candidates WHERE phone=?', ph)) fail(409, 'Ye number pehle se hai');
    let owner = u.id;
    if (b.owner_id && u.role !== 'recruiter') {
      const [w, a] = scope(u, 'id');
      owner = (one(`SELECT id FROM users WHERE id=? AND ${w}`, +b.owner_id, ...a) || fail(400, 'Galat agent')).id;
    }
    const r = run('INSERT INTO candidates(name,phone,owner_id,created_at,updated_at) VALUES(?,?,?,?,?)', b.name, ph, owner, now, now);
    audit(u.id, 'lead.create', r.lastInsertRowid);
    return { id: Number(r.lastInsertRowid) };
  },
  'POST /api/call': async (u, b) => {
    const c = myCandidate(u, b.lead_id);
    if (c.status === 'dnd') fail(409, 'DND lead ko call nahi kar sakte');
    if (!u.phone) fail(400, 'Aapke profile me phone number nahi hai');
    const sid = await exotelDial(u.phone, c.phone);
    const r = run('INSERT INTO call_logs(candidate_id,agent_id,sid,created_at) VALUES(?,?,?,?)', c.id, u.id, sid, Date.now());
    audit(u.id, 'call.dial', c.id);
    return { call_id: Number(r.lastInsertRowid), mock: sid.startsWith('mock-') };
  },
  'POST /api/call/mock-result': (u, b) => {
    const call = one("SELECT * FROM call_logs WHERE id=? AND agent_id=? AND sid LIKE 'mock-%'", +b.call_id, u.id) || fail(404, 'Mock call nahi mili');
    finishCall(call, b.connected ? 90 : 0, !!b.connected);
    return { ok: true };
  },
  'POST /api/outcome': (u, b) => {
    const c = myCandidate(u, b.lead_id);
    if (!OUTCOMES.includes(b.status)) fail(400, 'Galat outcome');
    run('UPDATE candidates SET status=?, updated_at=? WHERE id=?', b.status, Date.now(), c.id);
    audit(u.id, 'lead.outcome', c.id + ' ' + b.status);
    return { ok: true };
  },
  'POST /api/interviews': (u, b) => {
    const c = myCandidate(u, b.lead_id);
    if (!['virtual', 'f2f'].includes(b.mode) || !b.at) fail(400, 'Mode aur time chahiye');
    if (b.mode === 'virtual' && !/^https:\/\//.test(b.link || '')) fail(400, 'https video link chahiye');
    const token = crypto.randomBytes(12).toString('hex');
    run('INSERT INTO interviews(candidate_id,mode,at,link,token) VALUES(?,?,?,?,?)', c.id, b.mode, b.at, b.link || null, token);
    run("UPDATE candidates SET status='interview', updated_at=? WHERE id=?", Date.now(), c.id);
    audit(u.id, 'interview.create', c.id);
    return { path: (b.mode === 'virtual' ? '/join/' : '/checkin/') + token };
  },
  'GET /api/interviews': u => {
    // receptionist ko saare face-to-face, baaki ko apne scope ke
    const [w, a] = u.role === 'receptionist' ? ["i.mode='f2f'", []] : scope(u, 'c.owner_id');
    return q(`SELECT i.id,c.name,i.mode,i.at,i.joined_at,i.checked_in_at FROM interviews i JOIN candidates c ON c.id=i.candidate_id
      WHERE i.done_at IS NULL AND ${w} ORDER BY i.checked_in_at IS NULL, i.checked_in_at, i.at`, ...a);
  },
  'POST /api/interviews/done': (u, b) => {
    need(u, 'admin', 'manager', 'receptionist');
    run('UPDATE interviews SET done_at=? WHERE id=?', Date.now(), +b.id);
    audit(u.id, 'interview.done', b.id);
    return { ok: true };
  },
  'GET /api/dashboard': (u, b, p) => { need(u, 'admin', 'manager', 'tl', 'recruiter'); return dashboard(u, p.get('date') || today()); },
  // PII: khud apna, ya admin
  'PUT /api/profile': (u, b) => {
    const id = b.user_id ? +b.user_id : u.id;
    if (id !== u.id) need(u, 'admin');
    const { aadhaar = '', pan = '', bank_account = '', ifsc = '', shift = '' } = b;
    run('UPDATE users SET profile=? WHERE id=?', seal({ aadhaar, pan, bank_account, ifsc, shift }), id);
    audit(u.id, 'profile.write', id);
    return { ok: true };
  },
  'GET /api/profile': (u, b, p) => {
    const id = +(p.get('user_id') || u.id);
    if (id !== u.id) need(u, 'admin');
    const r = one('SELECT profile FROM users WHERE id=?', id);
    audit(u.id, 'profile.read', id);
    return r?.profile ? unseal(r.profile) : {};
  },
};

const attempts = new Map();
async function readBody(req) {
  let s = '';
  for await (const chunk of req) { s += chunk; if (s.length > 1e5) fail(413, 'Request bahut badi hai'); }
  if (!s) return {};
  if ((req.headers['content-type'] || '').includes('urlencoded')) return Object.fromEntries(new URLSearchParams(s));
  try { return JSON.parse(s) || {}; } catch { fail(400, 'Galat JSON'); }
}

const server = http.createServer(async (req, res) => {
  const send = (code, body, type = 'application/json') => {
    res.writeHead(code, { 'content-type': type + '; charset=utf-8', 'x-content-type-options': 'nosniff', 'cache-control': 'no-store' });
    res.end(type === 'application/json' ? JSON.stringify(body) : body);
  };
  try {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/') return send(200, fs.readFileSync(path.join(__dirname, 'public/index.html')), 'text/html');
    if (req.method === 'POST' && url.pathname === '/api/login') {
      const b = await readBody(req), key = String(b.username);
      const a = attempts.get(key);
      if (a && a.n >= 5 && Date.now() - a.at < 900000) fail(429, '15 minute baad try karein');
      const u = one('SELECT * FROM users WHERE username=?', key);
      if (!u || !same(hashPass(String(b.password), u.pass.split(':')[0]), u.pass)) {
        attempts.set(key, { n: (a?.n || 0) + 1, at: Date.now() });
        fail(401, 'Galat username ya password');
      }
      attempts.delete(key); audit(u.id, 'login');
      return send(200, { token: makeToken(u.id), name: u.name, role: u.role });
    }
    let m;
    if (req.method === 'POST' && url.pathname === '/hooks/exotel/' + HOOK) {
      const b = await readBody(req);
      const call = one('SELECT * FROM call_logs WHERE sid=?', String(b.CallSid));
      const talk = Number(b.ConversationDuration) || 0;
      if (call) finishCall(call, talk, b.Status === 'completed' && talk > 0);
      return send(200, { ok: true });
    }
    // Candidate ke public links: join telemetry aur QR check-in
    if (req.method === 'GET' && (m = url.pathname.match(/^\/(join|checkin)\/([a-f0-9]{24})$/))) {
      const i = one('SELECT * FROM interviews WHERE token=? AND done_at IS NULL', m[2]) || fail(404, 'Link valid nahi hai');
      if (m[1] === 'join' && i.mode === 'virtual') {
        run('UPDATE interviews SET joined_at=COALESCE(joined_at,?) WHERE id=?', Date.now(), i.id);
        res.writeHead(302, { location: new URL(i.link).href }); return res.end();
      }
      if (m[1] === 'checkin' && i.mode === 'f2f') {
        run('UPDATE interviews SET checked_in_at=COALESCE(checked_in_at,?) WHERE id=?', Date.now(), i.id);
        return send(200, '<meta name=viewport content="width=device-width"><h2>Check-in ho gaya. Kripya wait karein.</h2>', 'text/html');
      }
      fail(404, 'Link valid nahi hai');
    }
    const h = routes[req.method + ' ' + url.pathname] || fail(404, 'Nahi mila');
    const u = auth(req);
    send(200, await h(u, req.method === 'GET' ? {} : await readBody(req), url.searchParams));
  } catch (e) {
    const code = Number.isInteger(e.code) ? e.code : 500;
    if (code === 500) console.error(e);
    send(code, { error: code === 500 ? 'Server error' : e.message });
  }
});

function seedAdmin() {
  if (one('SELECT 1 FROM users')) return;
  if (String(env.ADMIN_PASSWORD || '').length < 8) throw new Error('Pehli baar ADMIN_PASSWORD (8+ akshar) set karein');
  run("INSERT INTO users(name,username,pass,role) VALUES('Admin','admin',?,'admin')", hashPass(env.ADMIN_PASSWORD));
}
// Har raat 2 baje IST; server band raha ho to start par bhi chalega
function scheduleArchive() {
  const ist = Date.now() + 19800000;
  let wait = Math.floor(ist / DAY) * DAY + 2 * 3600000 - ist;
  if (wait <= 0) wait += DAY;
  setTimeout(() => { try { archive(); } catch (e) { console.error(e); } scheduleArchive(); }, wait).unref();
}

if (require.main === module) {
  seedAdmin(); archive(); scheduleArchive();
  server.listen(env.PORT || 3000, () => console.log('http://localhost:' + (env.PORT || 3000)));
}
module.exports = { server, db, seedAdmin, archive, HOOK };
