process.env.APP_SECRET = 'test-secret-test-secret-test-secret';
process.env.ADMIN_PASSWORD = 'admin-pass-1';
process.env.DB_FILE = ':memory:';
for (const k of Object.keys(process.env)) if (k.startsWith('EXOTEL_')) delete process.env[k];
const assert = require('node:assert'), test = require('node:test');
const { server, db, seedAdmin, archive, HOOK } = require('./server');

test('poora flow', async () => {
  seedAdmin();
  await new Promise(r => server.listen(0, r));
  const base = 'http://localhost:' + server.address().port;
  const call = async (path, token, body, method) => {
    const r = await fetch(base + path, { method: method || (body ? 'POST' : 'GET'), redirect: 'manual',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    const text = await r.text();
    return { status: r.status, body: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text };
  };
  const login = async (u, p) => (await call('/api/login', '', { username: u, password: p })).body.token;
  const admin = await login('admin', 'admin-pass-1');
  for (const [u, role] of [['a', 'recruiter'], ['b', 'recruiter'], ['r', 'receptionist']])
    assert.equal((await call('/api/users', admin, { name: u, username: u, password: 'password-1', role, phone: '9000000001' })).status, 200);
  const a = await login('a', 'password-1'), b = await login('b', 'password-1'), r = await login('r', 'password-1');

  const lead = (await call('/api/leads', a, { name: 'Ravi', phone: '+91 98765 43210' })).body.id;
  assert.equal((await call('/api/leads', a)).body[0].phone, 'XXXXXX3210');
  assert.equal((await call('/api/call', b, { lead_id: lead })).status, 404, 'doosre agent ka lead');
  assert.equal((await call('/api/leads', r)).status, 403);

  const c1 = (await call('/api/call', a, { lead_id: lead })).body.call_id;
  await call('/api/call/mock-result', a, { call_id: c1, connected: false });
  assert.equal((await call('/api/leads?queue=not_connected', a)).body.length, 1);

  await call('/api/call', a, { lead_id: lead });
  const sid = db.prepare('SELECT sid FROM call_logs ORDER BY id DESC').get().sid;
  const hook = { CallSid: sid, Status: 'completed', ConversationDuration: 60 };
  await call('/hooks/exotel/' + HOOK, '', hook);
  await call('/hooks/exotel/' + HOOK, '', hook);
  const d = (await call('/api/dashboard', a)).body;
  assert.deepEqual([d.dials, d.connected, d.connect_rate, d.aht_sec], [2, 1, 50, 60]);
  assert.equal((await call('/api/dashboard', b)).body.dials, 0);

  const iv = (await call('/api/interviews', a, { lead_id: lead, mode: 'f2f', at: '2027-01-02T11:00' })).body.path;
  assert.equal((await call(iv, '')).status, 200);
  assert.ok((await call('/api/interviews', r)).body[0].checked_in_at);

  await call('/api/profile', a, { aadhaar: '111122223333' }, 'PUT');
  assert.ok(!db.prepare("SELECT profile FROM users WHERE username='a'").get().profile.includes('1111'));
  assert.equal((await call('/api/profile', a)).body.aadhaar, '111122223333');
  assert.equal((await call('/api/profile?user_id=1', a)).status, 403);

  await call('/api/outcome', a, { lead_id: lead, status: 'dnd' });
  assert.equal((await call('/api/call', a, { lead_id: lead })).status, 409);
  assert.equal(archive(), 0);
  assert.equal(archive(Date.now() + 8 * 86400000), 1);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM call_logs_archive').get().n, 2);
  assert.equal((await call('/api/dashboard', a)).body.dials, 2);
  assert.equal((await call('/api/leads', a, { name: 'Ravi', phone: '9876543210' })).status, 409);
  server.close(); server.closeAllConnections();
});
