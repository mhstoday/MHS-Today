'use strict';
// Fixes from the second December audit: the Accept-Encoding parser and friend codes of archived accounts.
const test = require('node:test');
const assert = require('node:assert/strict');
const { pickEncoding } = require('../src/app');
const { startApp, closeAll, user } = require('./helpers');
const { startMockGoogle } = require('./mock-google');

let mock;
test.before(async () => { mock = await startMockGoogle(); });
test.after(async () => { await mock.close(); });
test.afterEach(closeAll);

const enc = (v) => pickEncoding({ headers: v === undefined ? {} : { 'accept-encoding': v } });

test('Accept-Encoding: Brotli first, then gzip, and q=0 means no', () => {
  for (const [header, want] of [
    [undefined, null], ['', null], ['identity', null], ['br', 'br'], ['gzip', 'gzip'], ['gzip, deflate, br', 'br'],
    ['BR', 'br'], [' gzip ;q=0.5 , br;q=0', 'gzip'], ['br;q=0, gzip', 'gzip'], ['br;q=0.0, gzip;q=0.000', null],
    ['br;q=0.1', 'br'], ['br; q=1', 'br'], ['gzip;q=nope', null], ['xbr, gzipx', null], ['deflate', null]
  ]) assert.equal(enc(header), want, String(header));
});

test('Accept-Encoding: a huge header costs nothing (no regex backtracking)', () => {
  const t = process.hrtime.bigint();
  for (let i = 0; i < 50; i++) {
    enc('br' + ' '.repeat(15000) + 'x');
    enc('xx,gzip' + '\t'.repeat(15000) + '!');
  }
  const ms = Number(process.hrtime.bigint() - t) / 1e6;
  assert.ok(ms < 200, `100 huge headers took ${ms} ms`);
  assert.equal(enc('x'.repeat(300) + ', br'), null, 'only the first 256 characters are read');
});

test('friend codes: an archived (graduated) account is not found by its code', async () => {
  const ctx = await startApp({ mock });
  const a = ctx.client(), b = ctx.client();
  await a.signIn(mock, user(1));
  await b.signIn(mock, user(2));
  const code = (await b.me()).friendCode;
  assert.equal((await a.post('/api/friends/lookup', { code })).status, 200);
  const gone = Object.values(ctx.app.state.users).find((u) => u.friendCode === code);
  gone.archived = { at: Date.now(), deleteAfter: Date.now() + 86400e3, reason: 'graduated' };
  const look = await a.post('/api/friends/lookup', { code });
  assert.equal(look.status, 404);
  assert.ok(!JSON.stringify(look.data).includes(gone.name));
  assert.equal((await a.post('/api/friends/request', { code })).status, 404);
});
