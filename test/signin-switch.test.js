'use strict';
// The admins' sign-in switches: pause (only admins can sign in or stay signed in) and lock (nobody can,
// admins and the admin panel included; only the owner can undo it, on the server, with the unlock file).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { startApp, closeAll, user } = require('./helpers');
const { startMockGoogle } = require('./mock-google');
const { startMockAccess } = require('./mock-access');
const { Client } = require('./helpers');

let mock, cf;
test.before(async () => { mock = await startMockGoogle(); cf = await startMockAccess(); });
test.after(async () => { await mock.close(); await cf.close(); });
test.afterEach(closeAll);

const OWNER = { email: 'admin@school.test', given_name: 'Ada' };
async function as(ctx, n, extra, client = ctx.client()) {
  const r = await client.signIn(mock, user(n, extra));
  return Object.assign(client, { signInStatus: r.status, signInTo: r.headers.get('location') });
}
const refusedWith = async (ctx, n, extra) => (await as(ctx, n, extra)).signInTo;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const auditText = async (owner) => JSON.stringify((await owner.get('/api/admin/audit')).data);

test('pause: only admins can sign in or stay signed in; turning it back on lets everyone in again', async () => {
  const sent = [];
  const ctx = await startApp({ mock, env: { SMTP_HOST: '127.0.0.1', SMTP_PORT: '2525', SMTP_TLS: 'off', SMTP_USER: 'alerts@example.com' }, sendMail: async (_smtp, m) => { sent.push(m); } });
  const boss = await as(ctx, 99, OWNER);
  const helper = await as(ctx, 2);
  const kid = await as(ctx, 3);
  await boss.put(`/api/admin/users/${(await helper.me()).id}`, { admin: true });
  assert.equal((await kid.get('/api/me')).data.config.signInMode, 'open');

  // a student can't turn it off
  assert.equal((await kid.put('/api/admin/sign-in', { mode: 'admins' })).status, 403);
  assert.equal((await boss.put('/api/admin/sign-in', { mode: 'nobody' })).status, 400);

  const r = await helper.put('/api/admin/sign-in', { mode: 'admins' }); // any admin can pause it
  assert.equal(r.status, 200);
  assert.equal(r.data.mode, 'admins');
  // the student is signed out at once; the admins stay signed in
  assert.equal(await kid.me(), null);
  assert.equal((await kid.get('/api/todos')).status, 401);
  assert.ok(await boss.me());
  assert.ok(await helper.me());
  const me = (await kid.get('/api/me')).data;
  assert.equal(me.config.signInMode, 'admins');
  // nobody but admins can sign in: not the student, not a brand-new account
  assert.equal(await refusedWith(ctx, 3), '/login.html?error=paused');
  assert.equal(await refusedWith(ctx, 4), '/login.html?error=paused');
  assert.equal(Object.values(ctx.app.state.users).filter((u) => u.sub === 'sub-4').length, 0);
  // the owner and the promoted admin still can
  assert.equal((await as(ctx, 99, OWNER)).signInTo, '/index.html');
  assert.equal((await as(ctx, 2)).signInTo, '/index.html');
  const status = (await boss.get('/api/admin/status')).data.signInSwitch;
  assert.equal(status.mode, 'admins');
  assert.ok(status.changedAt);
  assert.match(await auditText(boss), /sign-in refused \(sign-in paused: admins only\)/);
  // the owners were emailed (no student's name in it)
  assert.ok(sent.some((m) => /sign-in paused/.test(m.subject)));

  assert.equal((await boss.put('/api/admin/sign-in', { mode: 'open' })).status, 200);
  assert.equal((await as(ctx, 3)).signInTo, '/index.html');
  assert.equal((await kid.get('/api/me')).data.config.signInMode, 'open');
  // the switch survives a restart (it is saved with the data)
  ctx.app.flush();
  assert.equal(JSON.parse(fs.readFileSync(path.join(ctx.dataDir, 'db.json'), 'utf8')).signIn.mode, 'open');
});

test('lock: everyone is signed out and refused, admins too, until the owner creates the unlock file', async () => {
  const ctx = await startApp({ mock });
  const boss = await as(ctx, 99, OWNER);
  const kid = await as(ctx, 3);
  // a schedule link the student made earlier, open to anyone who has it
  assert.equal((await boss.put('/api/admin/shares', { mode: 'on' })).status, 200);
  await kid.put('/api/classes', { red: { name: 'English 10', teacher: 'Wienke', room: '204' } });
  const share = await kid.post('/api/shares', { kind: 'schedule', expires: 'never' });
  assert.equal(share.status, 200);
  const shareToken = share.data.url.split('#t=')[1];
  assert.equal((await ctx.client().get(`/api/share/${shareToken}`)).status, 200);
  assert.equal((await boss.post('/api/admin/sign-in/lock', {})).status, 400); // needs LOCK typed
  assert.equal((await kid.post('/api/admin/sign-in/lock', { confirm: 'LOCK' })).status, 403);
  assert.equal((await boss.post('/api/admin/sign-in/lock', { confirm: 'LOCK' })).data.mode, 'locked');

  assert.equal(await boss.me(), null);
  assert.equal(await kid.me(), null);
  assert.equal(Object.keys(ctx.app.state.sessions).length, 0);
  assert.equal((await kid.get('/api/me')).data.config.signInMode, 'locked');
  // sign-in doesn't even go to Google, and a callback is refused too
  const start = await ctx.client().raw('GET', '/auth/google');
  assert.equal(start.headers.get('location'), '/login.html?error=locked');
  // there is no way to undo it from the site
  assert.equal((await boss.put('/api/admin/sign-in', { mode: 'open' })).status, 401);
  // the public share links are closed too (they answer again after the unlock), with a "try later" answer
  const shut = await ctx.client().raw('GET', `/api/share/${shareToken}`);
  assert.equal(shut.status, 503);
  assert.equal(shut.headers.get('retry-after'), '3600');
  // the public pages stay up
  assert.equal((await ctx.client().raw('GET', '/index.html')).status, 200);
  assert.equal((await ctx.client().get('/api/health')).status, 200);

  // the owner unlocks it on the server: sign-in comes back for admins only
  fs.writeFileSync(path.join(ctx.dataDir, 'unlock-sign-in'), '');
  await sleep(3100);
  await ctx.client().get('/api/me'); // (any request notices the file)
  assert.equal(fs.existsSync(path.join(ctx.dataDir, 'unlock-sign-in')), false);
  assert.equal((await ctx.client().get('/api/me')).data.config.signInMode, 'admins');
  const owner = await as(ctx, 99, OWNER);
  assert.equal(owner.signInTo, '/index.html');
  assert.equal(await refusedWith(ctx, 3), '/login.html?error=paused');
  const log = await auditText(owner);
  assert.match(log, /POST \/api\/admin\/sign-in\/lock/);
  assert.match(log, /sign-in unlocked \(on the server\)/);
  assert.ok(ctx.logs.some((l) => /Sign-in LOCKED/.test(l) && l.includes('unlock-sign-in')));
  assert.equal((await owner.put('/api/admin/sign-in', { mode: 'open' })).status, 200);
  assert.equal((await as(ctx, 3)).signInTo, '/index.html');
});

test('an unlock file with no lock just goes away', async () => {
  const ctx = await startApp({ mock });
  fs.writeFileSync(path.join(ctx.dataDir, 'unlock-sign-in'), '');
  await ctx.client().get('/api/me');
  assert.equal(fs.existsSync(path.join(ctx.dataDir, 'unlock-sign-in')), false);
  assert.equal((await ctx.client().get('/api/me')).data.config.signInMode, 'open');
});

// The admin address (Cloudflare Access): a pause leaves it to the admins; a lock closes it.
class AccessClient extends Client {
  constructor(base, token) { super(base); this.token = token; }
  raw(method, p, opts = {}) {
    return super.raw(method, p, { ...opts, headers: { ...(this.token ? { 'cf-access-jwt-assertion': this.token } : {}), ...(opts.headers || {}) } });
  }
}
test('admin address: open while paused, closed while locked', async () => {
  const ctx = await startApp({ mock, tweak: (c) => { c.adminHost = `localhost:${c.port}`; c.adminUrl = `http://localhost:${c.port}`; cf.configure(c); } });
  await as(ctx, 99, OWNER); // the owner's account
  const panel = () => new AccessClient(`http://localhost:${ctx.config.port}`, cf.token(OWNER.email));
  assert.equal((await panel().put('/api/admin/sign-in', { mode: 'admins' })).status, 200);
  assert.equal((await panel().get('/api/me')).data.user.admin, true);
  assert.equal((await panel().get('/api/admin/status')).data.signInSwitch.mode, 'admins');
  assert.equal((await panel().post('/api/admin/sign-in/lock', { confirm: 'LOCK' })).status, 200);
  assert.equal((await panel().get('/api/me')).data.user, null);
  assert.equal((await panel().get('/api/admin/status')).status, 401);
  assert.equal((await panel().get('/api/me')).data.config.signInMode, 'locked');
});
