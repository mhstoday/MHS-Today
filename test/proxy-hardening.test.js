'use strict';
// What sits in front of the app: one spelling per path (the admin panel can't be reached on the main
// site by writing its address another way), the visitor's address from the proxy's header only when it
// is one, plain http sent on to https behind Cloudflare, and private calendar links closed by a lock.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, closeAll, user } = require('./helpers');
const { startMockGoogle } = require('./mock-google');
const { loadConfig } = require('../src/config');

let mock;
test.before(async () => { mock = await startMockGoogle(); });
test.after(async () => { await mock.close(); });
test.afterEach(closeAll);

const OWNER = { email: 'admin@school.test', given_name: 'Ada' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('main site: the admin page and its script answer 404 however the address is spelled', async () => {
  const ctx = await startApp({ mock, tweak: (c) => { c.adminHost = `localhost:${c.port}`; c.adminUrl = `http://localhost:${c.port}`; } });
  const c = ctx.client();
  for (const p of ['/admin.html', '/admin', '/%61dmin.html', '/%61dmin', '/admin%2ehtml', '//admin.html', '/js/pages/admin.js', '/js/pages/%61dmin.js',
    '/js//pages/admin.js', '/js%2fpages%2fadmin.js', '/js/pages//admin.js', '/js/./pages/admin.js', '/%2fadmin.html', '/api/admin/status', '/api//admin/status', '/api/%61dmin/status']) {
    const r = await c.raw('GET', p, { headers: { accept: 'text/html' } });
    const text = await r.text();
    assert.equal(r.status, 404, p);
    assert.ok(!/admin-tabs|Admin - MHS Today|api\('GET', '\/api\/admin/.test(text), `${p} must not serve the admin panel`);
  }
  // the rest of the site is as before, also when spelled oddly
  for (const p of ['/', '/index.html', '/%69ndex.html', '/js//app.js', '/css/style.css']) assert.equal((await c.raw('GET', p)).status, 200, p);
  for (const p of ['/%', '/%00', '/a%5cb']) assert.equal((await c.raw('GET', p)).status, 400, p);
});

test('TRUST_PROXY is checked; cloudflare reads CF-Connecting-IP', () => {
  const base = { PUBLIC_URL: 'https://mhstoday.example', PORT: '8080' };
  assert.deepEqual([loadConfig(base).trustProxy, loadConfig(base).clientIpHeader], [false, '']);
  assert.equal(loadConfig({ ...base, TRUST_PROXY: 'false' }).trustProxy, false);
  assert.equal(loadConfig({ ...base, TRUST_PROXY: 'true' }).clientIpHeader, 'x-real-ip');
  const cf = loadConfig({ ...base, TRUST_PROXY: 'Cloudflare' });
  assert.deepEqual([cf.trustProxy, cf.clientIpHeader, cf.behindCloudflare], [true, 'cf-connecting-ip', true]);
  assert.throws(() => loadConfig({ ...base, TRUST_PROXY: 'nginx' }), /TRUST_PROXY/);
});

const auditIps = async (owner) => (await owner.get('/api/admin/audit')).data.entries.map((e) => e.ip);

test('the visitor\'s address: from the proxy\'s header only when it is an address', async () => {
  const ctx = await startApp({ mock }); // TRUST_PROXY=true: X-Real-IP
  const owner = ctx.client();
  await owner.signIn(mock, user(1, OWNER));
  await owner.post('/api/me/friend-code', {}, { headers: { 'x-real-ip': '203.0.113.7' } });
  await owner.post('/api/me/friend-code', {}, { headers: { 'x-real-ip': '2001:db8::7' } });
  await owner.post('/api/me/friend-code', {}, { headers: { 'x-real-ip': 'nobody, "made up"' } });
  await owner.post('/api/me/friend-code', {}, { headers: { 'cf-connecting-ip': '198.51.100.1' } }); // not this proxy's header
  const ips = await auditIps(owner);
  assert.ok(ips.includes('203.0.113.7') && ips.includes('2001:db8::7'));
  assert.ok(!ips.some((ip) => /made up|nobody|198\.51\.100\.1/.test(String(ip))), JSON.stringify(ips));
});

test('behind Cloudflare: CF-Connecting-IP is the address (X-Real-IP is not), and http goes to https', async () => {
  const ctx = await startApp({ mock, env: { TRUST_PROXY: 'cloudflare' } });
  const owner = ctx.client();
  await owner.signIn(mock, user(1, OWNER));
  await owner.post('/api/me/friend-code', {}, { headers: { 'cf-connecting-ip': '203.0.113.50', 'x-real-ip': '198.51.100.99' } });
  const ips = await auditIps(owner);
  assert.ok(ips.includes('203.0.113.50'));
  assert.ok(!ips.includes('198.51.100.99'));
  // this test site is plain http (a development copy): nothing to send on
  assert.equal((await ctx.client().raw('GET', '/', { headers: { 'cf-visitor': '{"scheme":"http"}' } })).status, 200);

  ctx.config.secure = true; // an https site, as PUBLIC_URL=https://… makes it
  const c = ctx.client();
  const r = await c.raw('GET', '/events.html?x=1', { headers: { 'cf-visitor': '{"scheme":"http"}' } });
  assert.equal(r.status, 308);
  assert.equal(r.headers.get('location'), `${ctx.config.publicUrl}/events.html?x=1`);
  assert.equal((await c.raw('GET', '//evil.example/x', { headers: { 'cf-visitor': '{"scheme":"http"}' } })).headers.get('location'), `${ctx.config.publicUrl}/`);
  assert.equal((await c.raw('GET', '/', { headers: { 'cf-visitor': '{"scheme":"https"}' } })).status, 200);
  assert.equal((await c.raw('GET', '/api/health')).status, 200); // the proxy's own health check sends no such header
});

test('a lock closes the private calendar links too; they come back when it is unlocked', async () => {
  const ctx = await startApp({ mock });
  const owner = ctx.client();
  await owner.signIn(mock, user(1, OWNER));
  const sam = ctx.client();
  await sam.signIn(mock, user(2));
  const feed = new URL((await sam.post('/api/me/calendar')).data.url).pathname;
  const anyone = ctx.client();
  assert.equal((await anyone.raw('GET', feed)).status, 200);
  assert.equal((await owner.put('/api/admin/sign-in', { mode: 'admins' })).status, 200);
  assert.equal((await anyone.raw('GET', feed)).status, 200, 'a pause leaves calendar links alone');
  assert.equal((await owner.post('/api/admin/sign-in/lock', { confirm: 'LOCK' })).status, 200);
  const r = await anyone.raw('GET', feed);
  assert.equal(r.status, 503);
  assert.equal(r.headers.get('retry-after'), '3600');
  assert.ok(!/BEGIN:VCALENDAR/.test(await r.text()));
  fs.writeFileSync(path.join(ctx.dataDir, 'unlock-sign-in'), '');
  await sleep(3200);
  assert.equal((await anyone.raw('GET', '/api/health')).status, 200);
  assert.equal((await anyone.raw('GET', feed)).status, 200);
});
