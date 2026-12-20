'use strict';
// Cloudflare Access sign-in for the admin panel's own address (ADMIN_HOST).
//
// Cloudflare Access sits in front of the admin address and signs people in. Every request it lets
// through carries its signed login token in the Cf-Access-Jwt-Assertion header. This checks that token
// with Node's own crypto: an RS256 signature by one of the team's public keys (from
// <team>/cdn-cgi/access/certs, kept in memory and fetched again when a token names a key we don't have),
// the issuer (the team address), the audience (the Access application's AUD tag) and the expiry.
// Nothing else about the request is trusted: never an email header on its own.
const crypto = require('node:crypto');

class AccessError extends Error {
  constructor(code, message) { super(message || code); this.code = code; }
}

const MAX_TOKEN = 16 * 1024;
const SKEW = 60; // seconds of clock difference allowed for "not before" and "issued at"
const REFRESH_EVERY = 3600e3; // the key list is fetched again at least once an hour
const MIN_REFETCH = 30e3; // ...and at most every 30 seconds for an unknown key id

function b64json(part) {
  try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { return null; }
}

function createAccess({ team, aud, fetchFn = fetch, now = () => Date.now() }) {
  const certsUrl = `${team}/cdn-cgi/access/certs`;
  const audiences = new Set(aud);
  let keys = new Map();
  let fetchedAt = 0;
  let lastTry = 0;
  let inflight = null;

  async function loadKeys() {
    lastTry = now();
    const res = await fetchFn(certsUrl, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10e3) });
    if (!res.ok) throw new AccessError('certs', `Cloudflare Access keys: HTTP ${res.status}`);
    const body = await res.json();
    const next = new Map();
    for (const jwk of Array.isArray(body && body.keys) ? body.keys : []) {
      if (!jwk || jwk.kty !== 'RSA' || typeof jwk.kid !== 'string' || (jwk.use && jwk.use !== 'sig')) continue;
      try { next.set(jwk.kid, crypto.createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' })); } catch { /* a key we can't read */ }
    }
    if (!next.size) throw new AccessError('certs', 'Cloudflare Access keys: none in the answer');
    keys = next;
    fetchedAt = now();
  }
  function refresh() {
    if (!inflight) inflight = loadKeys().finally(() => { inflight = null; });
    return inflight;
  }
  // A key id we don't have is looked up again at most every MIN_REFETCH (each id on its own, so a key
  // Access has just started using works at once; a flood of made-up ids can't hammer the endpoint).
  const tried = new Map(); // unknown key id -> when we last fetched the list for it
  function mayFetch(kid) {
    if (inflight) return true;
    if (!keys.size) return now() - lastTry > 5e3;
    if (now() - fetchedAt > REFRESH_EVERY) return now() - lastTry > 5e3;
    const last = tried.get(kid);
    if (last !== undefined && now() - last < MIN_REFETCH) return false;
    if (tried.size >= 100) { // too many made-up ids: one look-up per MIN_REFETCH for all of them
      if (now() - lastTry < MIN_REFETCH) return false;
      tried.clear();
    }
    tried.set(kid, now());
    return true;
  }
  async function keyFor(kid) {
    if ((!keys.has(kid) || now() - fetchedAt > REFRESH_EVERY) && mayFetch(kid)) {
      try { await refresh(); } catch (e) { if (!keys.size) throw e; } // keep using the keys we have
    }
    return keys.get(kid) || null;
  }

  // -> the token's claims ({ email, ... }), or throws AccessError
  async function verify(token) {
    if (typeof token !== 'string' || !token) throw new AccessError('missing', 'No Access token');
    if (token.length > MAX_TOKEN) throw new AccessError('invalid', 'Access token too long');
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some((p) => !/^[A-Za-z0-9_-]+$/.test(p))) throw new AccessError('invalid', 'Not a token');
    const header = b64json(parts[0]);
    const claims = b64json(parts[1]);
    if (!header || !claims || typeof claims !== 'object') throw new AccessError('invalid', 'Not a token');
    if (header.alg !== 'RS256') throw new AccessError('invalid', `Unexpected algorithm ${String(header.alg).slice(0, 20)}`);
    if (typeof header.kid !== 'string' || header.kid.length > 200) throw new AccessError('invalid', 'No key id');
    const key = await keyFor(header.kid);
    if (!key) throw new AccessError('signature', 'Unknown signing key');
    const ok = crypto.verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'));
    if (!ok) throw new AccessError('signature', 'Bad signature');
    const t = Math.floor(now() / 1000);
    if (claims.iss !== team) throw new AccessError('issuer', 'Wrong issuer');
    const tokenAud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!tokenAud.some((a) => audiences.has(a))) throw new AccessError('audience', 'Wrong audience');
    if (typeof claims.exp !== 'number' || claims.exp <= t) throw new AccessError('expired', 'Expired');
    if (typeof claims.nbf === 'number' && claims.nbf > t + SKEW) throw new AccessError('invalid', 'Not valid yet');
    if (typeof claims.iat === 'number' && claims.iat > t + SKEW) throw new AccessError('invalid', 'Issued in the future');
    if (typeof claims.email !== 'string' || !/^[^\s@]+@[^\s@]+$/.test(claims.email) || claims.email.length > 254) {
      throw new AccessError('email', 'No email in the token (a service token?)');
    }
    return claims;
  }

  return { verify, certsUrl, refresh };
}

module.exports = { createAccess, AccessError };
