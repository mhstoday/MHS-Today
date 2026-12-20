'use strict';
// ADMIN_HOST: the admin panel on its own address. Cloudflare Access signs people in there, the app
// checks Access's signed token on every request and keeps no session of its own; the main site keeps
// nothing of the admin panel. (In these tests the site is 127.0.0.1:<port> and the admin host localhost:<port>.)
const test = require('node:test');
const assert = require('node:assert/strict');
const { startApp, closeAll, Client, user } = require('./helpers');
const { startMockGoogle } = require('./mock-google');
const { startMockAccess } = require('./mock-access');
const { loadConfig } = require('../src/config');

// A browser on the admin address behind Cloudflare Access: every request carries the Access token.
class AccessClient extends Client {
  constructor(base, token) { super(base); this.token = token; }
  raw(method, p, opts = {}) {
    return super.raw(method, p, { ...opts, headers: { ...(this.token ? { 'cf-access-jwt-assertion': this.token } : {}), ...(opts.headers || {}) } });
  }
}

let mock, cf;
test.before(async () => { mock = await startMockGoogle(); cf = await startMockAccess(); });
test.after(async () => { await mock.close(); await cf.close(); });
test.afterEach(closeAll);

const withAdminHost = ({ env, access = true } = {}) => startApp({ mock, env, tweak: (c) => {
  c.adminHost = `localhost:${c.port}`; c.adminUrl = `http://localhost:${c.port}`;
  if (access) cf.configure(c);
} });
// on the admin address, signed in to Access as `email` (null: no token at all)
const adminClient = (ctx, email = null, opts) => new AccessClient(`http://localhost:${ctx.config.port}`, email ? cf.token(email, opts) : null);
const auditActions = async (owner) => JSON.stringify((await owner.get('/api/admin/audit')).data);
async function as(ctx, n, extra, client = ctx.client()) {
  assert.equal((await client.signIn(mock, user(n, extra))).status, 302);
  return client;
}
const OWNER = { email: 'admin@school.test', given_name: 'Ada' };

test('ADMIN_HOST is checked: a host name, different from the site', () => {
  const base = { PUBLIC_URL: 'https://mhstoday.example', PORT: '8080' };
  assert.equal(loadConfig({ ...base, ADMIN_HOST: 'Admin.MHSToday.example' }).adminUrl, 'https://admin.mhstoday.example');
  assert.equal(loadConfig(base).adminHost, '');
  for (const bad of ['https://admin.mhstoday.example', 'admin.mhstoday.example/x', 'mhstoday.example', 'a b']) {
    assert.throws(() => loadConfig({ ...base, ADMIN_HOST: bad }), /ADMIN_HOST/, bad);
  }
});

test('main site: the admin page, its script and every /api/admin route answer 404, even for owners', async () => {
  const ctx = await withAdminHost();
  const boss = await as(ctx, 99, OWNER);
  for (const p of ['/admin.html', '/admin', '/js/pages/admin.js']) assert.equal((await boss.raw('GET', p)).status, 404, p);
  for (const p of ['/api/admin/status', '/api/admin/users', '/api/admin/audit']) assert.equal((await boss.get(p)).status, 404, p);
  assert.equal((await boss.post('/api/admin/backup', { passphrase: 'x'.repeat(12) })).status, 404);
  // the rest of the site works as usual, and keeps nothing of the admin panel: not even its address or a link
  assert.equal((await boss.raw('GET', '/index.html')).status, 200);
  const me = (await boss.get('/api/me')).data;
  assert.equal(me.user.admin, true);
  assert.equal(me.config.adminUrl, '');
  assert.equal(me.config.adminLinks, false);
  assert.equal(me.config.adminHost, false);
  assert.doesNotMatch(JSON.stringify(me), /localhost/);
});

test('admin host: signed in by Cloudflare Access on every request, no session or cookie, nothing kept in the cache, nothing but the admin panel', async () => {
  const ctx = await withAdminHost();
  await as(ctx, 99, OWNER); // the owner's account exists on the site
  const kid = await as(ctx, 1);
  const a = adminClient(ctx, OWNER.email);

  const status = await a.get('/api/admin/status');
  assert.equal(status.status, 200);
  assert.equal(status.data.adminSignIn, 'access');
  assert.equal(status.headers.get('cache-control'), 'no-store');
  const page = await a.raw('GET', '/admin.html');
  assert.equal(page.status, 200);
  assert.equal(page.headers.get('cache-control'), 'no-store, no-transform', 'admin pages are not kept in the browser cache');
  assert.equal((await a.raw('GET', '/js/pages/admin.js')).headers.get('cache-control'), 'no-store');
  assert.equal((await a.raw('GET', '/events.html')).headers.get('cache-control'), 'no-store', '(its 404 answer too)');
  // no cookie and no session: every request is checked against the token
  assert.equal(a.jar.size, 0, 'no cookie set on the admin address');
  assert.equal(Object.values(ctx.app.state.sessions).filter((s) => s.admin).length, 0);
  const me = (await a.get('/api/me')).data;
  assert.equal(me.user.owner, true);
  assert.equal(me.config.accessSignIn, true);
  assert.equal((await adminClient(ctx).get('/api/admin/status')).status, 401, 'the same browser without the token is nobody');
  for (const p of ['/', '/index.html', '/index']) assert.equal((await a.raw('GET', p)).headers.get('location'), '/admin.html', p);
  // there is no Google sign-in on the admin address any more
  for (const p of ['/auth/google', '/auth/google/callback?code=x&state=y']) assert.equal((await a.raw('GET', p)).status, 404, p);
  // the admin host serves nothing else
  for (const p of ['/events.html', '/friends.html', '/js/pages/friends.js', '/cal/abc.ics', '/share.html']) assert.equal((await a.raw('GET', p)).status, 404, p);
  for (const p of ['/api/friends', '/api/classes', '/api/events', '/api/me/export']) assert.equal((await a.get(p)).status, 404, p);
  // a site session doesn't work on the admin host, and the Access token means nothing on the site
  const siteCookie = [...(await as(ctx, 99, OWNER)).jar].find(([k]) => k === 'mhs_sid');
  const mixed = adminClient(ctx); mixed.jar.set(...siteCookie);
  assert.equal((await mixed.get('/api/admin/status')).status, 401);
  const onSite = new AccessClient(`http://127.0.0.1:${ctx.config.port}`, cf.token(OWNER.email));
  assert.equal((await onSite.get('/api/me')).data.user, null);
  // signing out: nothing to end on the server (the page signs out of Access)
  assert.equal((await a.post('/api/logout')).status, 200);
  assert.ok((await kid.me()), 'the student\'s own site session is untouched');
  // one sign-in in the activity log for one Access login, however many requests it makes
  const log = await auditActions(a);
  assert.equal(log.match(/sign-in \(admin panel\)"/g).length, 1, log);
});

test('admin host: a missing, forged, expired, wrong-audience or wrong-issuer token, and anyone not on the list, are refused', async () => {
  const ctx = await withAdminHost();
  await as(ctx, 99, OWNER);
  await as(ctx, 1); // a student with an account
  const now = Math.floor(Date.now() / 1000);
  const refused = {
    'no token': adminClient(ctx),
    'bad signature': adminClient(ctx, OWNER.email, { key: cf.otherKey() }),
    'wrong audience': adminClient(ctx, OWNER.email, { claims: { aud: ['someone-elses-app-aud'] } }),
    expired: adminClient(ctx, OWNER.email, { claims: { exp: now - 5, iat: now - 700 } }),
    'wrong issuer': adminClient(ctx, OWNER.email, { claims: { iss: 'https://other.cloudflareaccess.com' } }),
    'alg none': adminClient(ctx, OWNER.email, { header: { alg: 'none' } }),
    'not a token': new AccessClient(`http://localhost:${ctx.config.port}`, 'not.a.token'),
    'a student': adminClient(ctx, 'student@school.test'),
    'nobody we know': adminClient(ctx, 'stranger@school.test')
  };
  for (const [why, c] of Object.entries(refused)) {
    assert.equal((await c.get('/api/admin/status')).status, 401, why);
    assert.equal((await c.get('/api/me')).data.user, null, why);
  }
  // a plain email header (what Access also sends) is never enough on its own
  const plain = adminClient(ctx);
  assert.equal((await plain.get('/api/admin/status', { headers: { 'cf-access-authenticated-user-email': OWNER.email } })).status, 401);
  // a token signed with a key Access only just started using works (the key list is fetched again)
  const before = cf.certsHits;
  cf.rotate();
  assert.equal((await adminClient(ctx, OWNER.email).get('/api/admin/status')).status, 200);
  assert.ok(cf.certsHits > before);
  // the refusals are in the activity log
  const log = await auditActions(adminClient(ctx, OWNER.email));
  for (const code of ['signature', 'audience', 'expired', 'issuer', 'not an admin']) assert.match(log, new RegExp(`admin sign-in refused \\(${code}\\)`), code);
});

test('admin host: promoted admins get in, owner-only things stay owner-only; an admin who loses the role is out at once', async () => {
  const ctx = await withAdminHost();
  await as(ctx, 99, OWNER);
  const helperSite = await as(ctx, 2, { given_name: 'Hal', email: 'hal@school.test' });
  const owner = adminClient(ctx, OWNER.email);
  const id = (await helperSite.me()).id;
  assert.equal((await adminClient(ctx, 'hal@school.test').get('/api/admin/status')).status, 401, 'not an admin yet');
  await owner.put(`/api/admin/users/${id}`, { admin: true });
  const helper = adminClient(ctx, 'hal@school.test');
  assert.equal((await helper.get('/api/admin/users')).status, 200);
  assert.equal((await helper.get('/api/admin/audit')).status, 403);
  assert.equal((await helper.post('/api/admin/backup', { passphrase: 'x'.repeat(12) })).status, 403);
  await owner.put(`/api/admin/users/${id}`, { admin: false });
  assert.equal((await helper.get('/api/admin/users')).status, 401, 'the same token is refused once the role is gone');
});

test('admin host: district reviewers (DISTRICT_ADMINS) see what admins see, change nothing, and everything they open is recorded', async () => {
  const ctx = await withAdminHost({ env: { DISTRICT_ADMINS: 'Reviewer@District.test' } });
  assert.equal(ctx.config.districtRole, 'reviewer');
  await as(ctx, 99, OWNER);
  const kid = await as(ctx, 1);
  const r = adminClient(ctx, 'reviewer@district.test');
  const me = (await r.get('/api/me')).data.user;
  assert.equal(me.admin, true); assert.equal(me.reviewer, true); assert.equal(me.owner, false); assert.equal(me.mustAgree, false);
  assert.equal((await r.raw('GET', '/admin.html')).status, 200);
  // everything the admin page loads works for them (and nothing breaks on a stand-in user)
  for (const p of ['/api/admin/status', '/api/admin/users?q=sam', '/api/admin/feedback', '/api/admin/notices', '/api/admin/photos', '/api/admin/reports',
    '/api/admin/school-calendars', '/api/admin/shares', '/api/admin/tool-suggestions', '/api/admin/visits', '/api/calendar', '/api/links', '/api/tools', '/api/groups']) {
    assert.equal((await r.get(p)).status, 200, p);
  }
  // ...but not the owners' things: the activity log, backups, restore, testers
  for (const p of ['/api/admin/audit', '/api/admin/testers']) assert.equal((await r.get(p)).status, 403, p);
  // and no change at all, whatever it is
  const kidId = (await kid.me()).id;
  for (const [m, p, body] of [['PUT', `/api/admin/users/${kidId}`, { verified: true }], ['PUT', '/api/admin/notices', { announcements: [] }],
    ['PUT', '/api/admin/school', { graduation: null }], ['POST', '/api/admin/backup', { passphrase: 'x'.repeat(12) }], ['POST', '/api/admin/restore', {}],
    ['DELETE', `/api/admin/users/${kidId}`]]) {
    const res = await r.call(m, p, body);
    assert.equal(res.status, 403, `${m} ${p}`);
  }
  assert.ok(ctx.app.state.users[kidId], 'the student is still there');
  assert.equal(Object.keys(ctx.app.state.users).some((k) => k.startsWith('district-')), false, 'no account is made for them');
  // the activity log has their sign-in, each thing they opened or searched for, and each refusal
  const log = await auditActions(adminClient(ctx, OWNER.email));
  assert.match(log, /sign-in \(admin panel, district reviewer\)/);
  assert.match(log, /viewed \/api\/admin\/users/);
  assert.match(log, /"q":"sam"/);
  assert.match(log, /opened \/admin.html/);
  assert.match(log, /refused \(district reviewer: look only\)/);
  // someone not on the list (and not an admin) stays out
  assert.equal((await adminClient(ctx, 'other@district.test').get('/api/admin/status')).status, 401);
});

test('admin host: DISTRICT_ROLE=admin gives district staff the admins\' rights (still not the owners\')', async () => {
  const ctx = await withAdminHost({ env: { DISTRICT_ADMINS: 'boss@district.test', DISTRICT_ROLE: 'admin' } });
  await as(ctx, 99, OWNER);
  const d = adminClient(ctx, 'boss@district.test');
  assert.equal((await d.get('/api/me')).data.user.reviewer, false);
  assert.equal((await d.put('/api/admin/notices', { announcements: [] })).status, 200);
  assert.equal((await d.get('/api/admin/audit')).status, 403);
});

test('admin host without CF_ACCESS_TEAM/CF_ACCESS_AUD: nobody gets in (never a fallback)', async () => {
  const ctx = await withAdminHost({ access: false });
  await as(ctx, 99, OWNER);
  const a = adminClient(ctx, OWNER.email);
  assert.equal((await a.get('/api/admin/status')).status, 401);
  assert.equal((await a.get('/api/me')).data.config.accessSignIn, false);
  assert.ok(ctx.logs.some((l) => /nobody can sign in to the admin panel/.test(l)));
});

test('CF_ACCESS_TEAM, CF_ACCESS_AUD, DISTRICT_ADMINS and DISTRICT_ROLE are checked', () => {
  const base = { PUBLIC_URL: 'https://mhstoday.example', ADMIN_HOST: 'admin.mhstoday.example' };
  const aud = 'a'.repeat(64);
  for (const team of ['your-team', 'your-team.cloudflareaccess.com', 'https://your-team.cloudflareaccess.com/', 'Your-Team']) {
    assert.deepEqual(loadConfig({ ...base, CF_ACCESS_TEAM: team, CF_ACCESS_AUD: aud }).cfAccess, { team: 'https://your-team.cloudflareaccess.com', aud: [aud] }, team);
  }
  assert.deepEqual(loadConfig({ ...base, CF_ACCESS_TEAM: 'your-team', CF_ACCESS_AUD: `${aud}, ${'b'.repeat(64)}` }).cfAccess.aud, [aud, 'b'.repeat(64)]);
  assert.equal(loadConfig(base).cfAccess, null);
  assert.throws(() => loadConfig({ ...base, CF_ACCESS_TEAM: 'your-team' }), /CF_ACCESS/);
  assert.throws(() => loadConfig({ ...base, CF_ACCESS_AUD: aud }), /CF_ACCESS/);
  for (const bad of ['http://your-team.cloudflareaccess.com', 'https://your-team.cloudflareaccess.com/x', 'a b']) {
    assert.throws(() => loadConfig({ ...base, CF_ACCESS_TEAM: bad, CF_ACCESS_AUD: aud }), /CF_ACCESS_TEAM/, bad);
  }
  assert.throws(() => loadConfig({ ...base, CF_ACCESS_TEAM: 'your-team', CF_ACCESS_AUD: 'x y' }), /CF_ACCESS_AUD/);
  const c = loadConfig({ ...base, DISTRICT_ADMINS: 'A@District.example, b@district.example' });
  assert.deepEqual([...c.districtAdmins], ['a@district.example', 'b@district.example']);
  assert.equal(c.districtRole, 'reviewer');
  assert.equal(loadConfig({ ...base, DISTRICT_ROLE: 'Admin' }).districtRole, 'admin');
  assert.throws(() => loadConfig({ ...base, DISTRICT_ROLE: 'owner' }), /DISTRICT_ROLE/);
});

test('without ADMIN_HOST everything works on the one site, as before', async () => {
  const ctx = await startApp({ mock });
  const boss = await as(ctx, 99, OWNER);
  assert.equal((await boss.raw('GET', '/admin.html')).status, 200);
  assert.equal((await boss.get('/api/admin/status')).status, 200);
  assert.equal((await boss.get('/api/me')).data.config.adminUrl, '');
  assert.equal((await boss.get('/api/me')).data.config.adminLinks, true);
});
