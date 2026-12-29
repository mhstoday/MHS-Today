'use strict';
// A stand-in for Cloudflare Access, for tests only: serves the team's public keys at
// /cdn-cgi/access/certs and signs login tokens the way Access does (RS256, iss = the team address,
// aud = the application's AUD tag).
const http = require('node:http');
const crypto = require('node:crypto');

const AUD = 'testaudience0123456789abcdef';

async function startMockAccess() {
  const keyPair = () => crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  let current = { kid: 'access-key-1', ...keyPair() };
  const keys = [current];
  let certsHits = 0;
  const server = http.createServer((req, res) => {
    if (req.url !== '/cdn-cgi/access/certs') { res.writeHead(404); return res.end(); }
    certsHits++;
    const body = JSON.stringify({ keys: keys.map((k) => ({ ...k.publicKey.export({ format: 'jwk' }), kid: k.kid, alg: 'RS256', use: 'sig' })) });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const team = `http://127.0.0.1:${server.address().port}`;

  function sign(header, claims, privateKey) {
    const enc = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const data = `${enc(header)}.${enc(claims)}`;
    return `${data}.${crypto.sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url')}`;
  }
  const mock = {
    team, aud: AUD,
    get certsHits() { return certsHits; },
    // a login token for `email` (claims and the header can be changed; `key` signs it instead)
    token(email, { claims = {}, header = {}, key } = {}) {
      const now = Math.floor(Date.now() / 1000);
      return sign({ alg: 'RS256', kid: current.kid, typ: 'JWT', ...header },
        { aud: [AUD], email, exp: now + 600, iat: now, nbf: now, iss: team, type: 'app', identity_nonce: crypto.randomBytes(8).toString('hex'), sub: crypto.randomUUID(), country: 'US', ...claims },
        key || current.privateKey);
    },
    otherKey: () => keyPair().privateKey,
    // Access starts signing with a new key (the old one is still listed, as Access does for a while)
    rotate() { current = { kid: `access-key-${keys.length + 1}`, ...keyPair() }; keys.push(current); },
    configure(config) { config.cfAccess = { team, aud: [AUD] }; },
    close: () => new Promise((resolve) => server.close(resolve))
  };
  return mock;
}

module.exports = { startMockAccess, AUD };
