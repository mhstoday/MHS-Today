'use strict';
// The offline copy (public/sw.js and api() in public/js/app.js) when the server ends a session by itself
// (sign-in paused or locked, an expired session, an archived or removed account): the kept API answers
// (schedule, friends, to-dos) are removed, so a shared device doesn't keep showing them offline.
// Both scripts run in a sandbox with a fake Cache API and fetch.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const ORIGIN = 'https://mhs.test';

// a Cache API holding one cache with the given paths
function fakeCaches(paths) {
  const stores = new Map([['mhs-today-v2', new Map(paths.map((p) => [ORIGIN + p, new Response('{}')]))]]);
  const open = async (name) => {
    if (!stores.has(name)) stores.set(name, new Map());
    const m = stores.get(name);
    return {
      keys: async () => [...m.keys()].map((u) => new Request(u)),
      delete: async (req) => m.delete(typeof req === 'string' ? req : req.url),
      put: async (req, res) => { m.set(typeof req === 'string' ? req : req.url, res); },
      addAll: async () => {}
    };
  };
  return {
    api: { keys: async () => [...stores.keys()], open, delete: async (n) => stores.delete(n), match: async () => undefined },
    paths: () => [...stores.values()].flatMap((m) => [...m.keys()]).map((u) => u.slice(ORIGIN.length)).sort()
  };
}
const KEPT = ['/api/classes', '/api/friends', '/api/me', '/api/todos', '/css/style.css', '/index.html'];

function loadWorker(caches, answer) {
  const listeners = {};
  const self = { addEventListener: (t, fn) => { listeners[t] = fn; }, skipWaiting() {}, clients: { claim() {} }, registration: {} };
  const ctx = vm.createContext({ self, caches, location: { origin: ORIGIN }, URL, Request, Response, fetch: async () => Object.defineProperty(answer(), 'type', { value: 'basic' }), console }); // same-origin answers are 'basic'
  vm.runInContext(read('sw.js'), ctx);
  // a GET the page makes; resolves with what the worker answered
  return (p) => new Promise((resolve, reject) => {
    let replied = false;
    listeners.fetch({ request: new Request(ORIGIN + p), respondWith: (pr) => { replied = true; Promise.resolve(pr).then(resolve, reject); } });
    if (!replied) resolve(null);
  });
}
const settle = () => new Promise((r) => setTimeout(r, 20));

test('service worker: a 401 from a kept API answer removes every kept API answer, not the pages', async () => {
  const c = fakeCaches(KEPT);
  const get = loadWorker(c.api, () => new Response('{"error":"Sign in first"}', { status: 401 }));
  const res = await get('/api/classes');
  assert.equal(res.status, 401, 'the page still gets the 401 (and goes to sign in)');
  await settle();
  assert.deepEqual(c.paths(), ['/css/style.css', '/index.html']);
});

test('service worker: /api/me saying nobody is signed in removes the kept answers too', async () => {
  const c = fakeCaches(KEPT);
  const get = loadWorker(c.api, () => new Response('{"user":null,"config":{}}', { status: 200, headers: { 'content-type': 'application/json' } }));
  assert.equal((await get('/api/me')).status, 200);
  await settle();
  assert.deepEqual(c.paths(), ['/css/style.css', '/index.html']);
});

test('service worker: a signed-in answer is kept as before', async () => {
  const c = fakeCaches(['/index.html']);
  const get = loadWorker(c.api, () => new Response('{"user":{"id":"u1"},"config":{}}', { status: 200 }));
  await get('/api/me');
  await settle();
  assert.deepEqual(c.paths(), ['/api/me', '/index.html']);
});

test('api(): a 401 drops the offline copy of API answers and goes to sign in', async () => {
  const c = fakeCaches(KEPT);
  const location = { pathname: '/friends.html', search: '', hash: '', protocol: 'https:', href: '' };
  const ctx = {
    console, URL, Request, Response, setTimeout, clearTimeout, location, caches: c.api, navigator: { userAgent: '' },
    fetch: async () => new Response('{"error":"Sign in first"}', { status: 401 }),
    document: { addEventListener() {}, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    matchMedia: () => ({ matches: false, addEventListener() {} })
  };
  ctx.window = ctx;
  ctx.addEventListener = () => {};
  vm.createContext(ctx);
  vm.runInContext(read('js/app.js'), ctx);
  await assert.rejects(ctx.api('GET', '/api/friends'), (e) => e.status === 401);
  await settle();
  assert.equal(location.href, 'login.html?next=friends.html');
  assert.deepEqual(c.paths(), ['/css/style.css', '/index.html']);
});
