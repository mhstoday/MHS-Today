'use strict';
// src/access.js: the Cloudflare Access token check on its own (keys from a stand-in fetch, a clock we move).
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createAccess, AccessError } = require('../src/access');

const TEAM = 'https://your-team.cloudflareaccess.com';
const AUD = 'aud-for-the-admin-app-0123456789';

function setup() {
  let clock = 1_800_000_000_000;
  const keys = [];
  const addKey = () => { const k = { kid: `k${keys.length + 1}`, ...crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }) }; keys.push(k); return k; };
  addKey();
  let fetches = 0;
  let down = false;
  const fetchFn = async (url) => {
    fetches++;
    assert.equal(url, `${TEAM}/cdn-cgi/access/certs`);
    if (down) return { ok: false, status: 503, json: async () => ({}) };
    return { ok: true, status: 200, json: async () => ({ keys: keys.map((k) => ({ ...k.publicKey.export({ format: 'jwk' }), kid: k.kid, use: 'sig' })) }) };
  };
  const access = createAccess({ team: TEAM, aud: [AUD], fetchFn, now: () => clock });
  const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const token = (claims = {}, { key = keys[keys.length - 1], header = {} } = {}) => {
    const t = Math.floor(clock / 1000);
    const data = `${enc({ alg: 'RS256', kid: key.kid, ...header })}.${enc({ iss: TEAM, aud: [AUD], email: 'a@school.test', iat: t, nbf: t, exp: t + 300, ...claims })}`;
    return `${data}.${crypto.sign('RSA-SHA256', Buffer.from(data), key.privateKey).toString('base64url')}`;
  };
  return { access, token, addKey, tick: (ms) => { clock += ms; }, fetches: () => fetches, setDown: (v) => { down = v; } };
}
async function refused(p, code) {
  await assert.rejects(p, (e) => e instanceof AccessError && e.code === code);
}

test('a good token gives its claims; every way of getting it wrong is refused', async () => {
  const s = setup();
  assert.equal((await s.access.verify(s.token())).email, 'a@school.test');
  assert.equal((await s.access.verify(s.token({ aud: AUD }))).email, 'a@school.test', 'aud may be a plain string');
  const t = Math.floor(1_800_000_000_000 / 1000);
  await refused(s.access.verify(undefined), 'missing');
  await refused(s.access.verify(''), 'missing');
  await refused(s.access.verify('a.b'), 'invalid');
  await refused(s.access.verify('x'.repeat(20000)), 'invalid');
  await refused(s.access.verify(s.token({}, { header: { alg: 'HS256' } })), 'invalid');
  await refused(s.access.verify(s.token({}, { header: { kid: 'nope' } })), 'signature');
  const forged = s.token(); // the payload changed after signing
  const [hd, , sig] = forged.split('.');
  await refused(s.access.verify(`${hd}.${Buffer.from(JSON.stringify({ iss: TEAM, aud: [AUD], email: 'boss@school.test', exp: t + 300 })).toString('base64url')}.${sig}`), 'signature');
  await refused(s.access.verify(s.token({ iss: 'https://evil.cloudflareaccess.com' })), 'issuer');
  await refused(s.access.verify(s.token({ aud: ['other'] })), 'audience');
  await refused(s.access.verify(s.token({ exp: t })), 'expired');
  await refused(s.access.verify(s.token({ exp: undefined })), 'expired');
  await refused(s.access.verify(s.token({ nbf: t + 3600 })), 'invalid');
  await refused(s.access.verify(s.token({ email: undefined, common_name: 'service-token' })), 'email');
});

test('keys: fetched once and reused, fetched again for a new key id (each id at most every 30 s), kept when Access is down', async () => {
  const s = setup();
  await s.access.verify(s.token());
  await s.access.verify(s.token());
  assert.equal(s.fetches(), 1);
  s.addKey(); // Access starts signing with a new key
  await s.access.verify(s.token());
  assert.equal(s.fetches(), 2);
  // a made-up key id: looked up once, then not again for 30 seconds
  const bogus = s.token({}, { header: { kid: 'made-up' } });
  await refused(s.access.verify(bogus), 'signature');
  await refused(s.access.verify(bogus), 'signature');
  assert.equal(s.fetches(), 3);
  s.tick(31e3);
  await refused(s.access.verify(bogus), 'signature');
  assert.equal(s.fetches(), 4);
  // after an hour the list is fetched again; if Access can't be reached, the keys we have still work
  s.setDown(true);
  s.tick(3700e3);
  assert.equal((await s.access.verify(s.token())).email, 'a@school.test');
  assert.equal(s.fetches(), 5);
});

test('no keys at all (Access unreachable from the start): refused, not let through', async () => {
  const s = setup();
  s.setDown(true);
  await refused(s.access.verify(s.token()), 'certs');
});
