'use strict';
// deploy/update.sh, run for real with bash against stand-ins for curl, systemctl and sleep:
// GitHub's "latest release", the release archives and /api/health are faked, so nothing leaves the machine.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = path.join(__dirname, '..', 'deploy', 'update.sh');
const has = (cmd) => spawnSync('bash', ['-c', `command -v ${cmd}`]).status === 0;
const skip = process.platform !== 'linux' || !['bash', 'flock', 'tar', 'sort'].every(has) ? 'needs Linux with bash, flock and tar' : false;

// curl: the latest tag comes from $FAKE/latest, archives from $FAKE/tars, and /api/health reports the
// release `current` points at, unless that release is listed in $FAKE/bad (it never comes up).
const CURL = `#!/bin/bash
url="\${@: -1}"
case "$url" in
  *api.github.com*) echo "{\\"tag_name\\": \\"$(cat "$FAKE/latest")\\"}";;
  *archive/refs/tags/*) t=\${url##*/}; echo "download \${t%.tar.gz}" >> "$FAKE/log"; cat "$FAKE/tars/\${t%.tar.gz}.tar.gz";;
  *api/health*)
    v=$(basename "$(readlink -f "$MHS_ROOT/current")")
    [ "$(systemctl is-active x)" = active ] || exit 7
    grep -qxF "$v" "$FAKE/bad" 2>/dev/null && exit 7
    echo "{\\"ok\\":true,\\"version\\":\\"\${v#v}\\"}";;
  *) exit 2;;
esac
`;
// systemctl: the service runs while $FAKE/active exists (and is starting while $FAKE/activating does; a
// restart gets it going); every restart is logged
const SYSTEMCTL = `#!/bin/bash
case "$1" in
  is-active)
    if [ -e "$FAKE/active" ]; then s=active; elif [ -e "$FAKE/activating" ]; then s=activating; else s=inactive; fi
    [ "$2" = --quiet ] || echo "$s"
    [ "$s" = active ];;
  restart) echo "restart $(basename "$(readlink -f "$MHS_ROOT/current")")" >> "$FAKE/log"; if [ -e "$FAKE/activating" ]; then mv "$FAKE/activating" "$FAKE/active"; fi;;
esac
`;

function setup({ active = true, installed = ['v3.4.1'], current = 'v3.4.1', good } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mhs-update-'));
  const fake = path.join(dir, 'fake'), bin = path.join(dir, 'bin'), root = path.join(dir, 'opt'), conf = path.join(dir, 'etc');
  for (const d of [fake, bin, root, conf, path.join(fake, 'tars')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(bin, 'curl'), CURL, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'systemctl'), SYSTEMCTL, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/sh\n', { mode: 0o755 });
  fs.writeFileSync(path.join(conf, 'repo'), 'owner/MHS-Today\n');
  fs.writeFileSync(path.join(conf, 'env'), 'PORT=8080\n');
  for (const t of installed) {
    fs.mkdirSync(path.join(root, 'releases', t), { recursive: true });
    fs.writeFileSync(path.join(root, 'releases', t, 'server.js'), `// ${t}\n`);
  }
  if (current) fs.symlinkSync(path.join(root, 'releases', current), path.join(root, 'current'));
  if (good) fs.writeFileSync(path.join(root, 'good'), `${good}\n`);
  if (active) fs.writeFileSync(path.join(fake, 'active'), '');
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE: fake, MHS_ROOT: root, MHS_CONF: conf };
  const h = {
    dir, root,
    // a release on "GitHub"; `bad` ones never pass the health check
    release(tag, { bad = false } = {}) {
      const src = path.join(dir, 'src', `MHS-Today-${tag.slice(1)}`);
      fs.mkdirSync(src, { recursive: true });
      fs.writeFileSync(path.join(src, 'server.js'), `// ${tag}\n`);
      assert.equal(spawnSync('tar', ['-czf', path.join(fake, 'tars', `${tag}.tar.gz`), '-C', path.dirname(src), path.basename(src)]).status, 0);
      fs.writeFileSync(path.join(fake, 'latest'), tag);
      if (bad) fs.appendFileSync(path.join(fake, 'bad'), `${tag}\n`);
    },
    run(args = []) {
      fs.rmSync(path.join(fake, 'log'), { force: true });
      const r = spawnSync(args.length ? args[0] : 'bash', args.length ? args.slice(1) : [SCRIPT], { env, encoding: 'utf8', timeout: 30e3 });
      const log = fs.existsSync(path.join(fake, 'log')) ? fs.readFileSync(path.join(fake, 'log'), 'utf8').trim().split('\n') : [];
      return { code: r.status, out: r.stdout + r.stderr, log };
    },
    current: () => path.basename(fs.realpathSync(path.join(root, 'current'))),
    marker: (name) => (fs.existsSync(path.join(root, name)) ? fs.readFileSync(path.join(root, name), 'utf8').trim() : null),
    releases: () => fs.readdirSync(path.join(root, 'releases')).sort(),
    setActive(on) { if (on) fs.writeFileSync(path.join(fake, 'active'), ''); else fs.rmSync(path.join(fake, 'active'), { force: true }); }
  };
  return h;
}
const cleanups = [];
test.afterEach(() => { while (cleanups.length) fs.rmSync(cleanups.pop(), { recursive: true, force: true }); });
const make = (o) => { const h = setup(o); cleanups.push(h.dir); return h; };

test('update.sh: a healthy release is installed, checked and remembered as good', { skip }, () => {
  const h = make();
  h.release('v3.5.0');
  const r = h.run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /updated v3\.4\.1 -> v3\.5\.0/);
  assert.equal(h.current(), 'v3.5.0');
  assert.equal(h.marker('good'), 'v3.5.0');
  assert.deepEqual(r.log, ['download v3.5.0', 'restart v3.5.0']);
  // nothing new: nothing happens
  const again = h.run();
  assert.equal(again.code, 0);
  assert.deepEqual(again.log, []);
});

test('update.sh: a release that fails its health check is rolled back, checked, and not tried again until a newer one', { skip }, () => {
  const h = make({ good: 'v3.4.1' });
  h.release('v3.5.0', { bad: true });
  const r = h.run();
  assert.equal(r.code, 1);
  assert.match(r.out, /v3\.5\.0 did not come up healthy; going back to v3\.4\.1/);
  assert.match(r.out, /v3\.4\.1 is running and healthy again/);
  assert.equal(h.current(), 'v3.4.1');
  assert.equal(h.marker('failed'), 'v3.5.0');
  assert.deepEqual(r.log, ['download v3.5.0', 'restart v3.5.0', 'restart v3.4.1']);

  // the next timer run leaves the live service alone (it used to reinstall and restart it every 10 minutes)
  const next = h.run();
  assert.equal(next.code, 0);
  assert.match(next.out, /v3\.5\.0 failed its health check here; staying on v3\.4\.1/);
  assert.deepEqual(next.log, []);
  assert.equal(h.current(), 'v3.4.1');

  // a newer release is installed as usual
  h.release('v3.5.1');
  const fixed = h.run();
  assert.equal(fixed.code, 0, fixed.out);
  assert.equal(h.current(), 'v3.5.1');
  assert.equal(h.marker('good'), 'v3.5.1');
  assert.equal(h.marker('failed'), null);
});

test('update.sh: a rollback that does not come up healthy either says so', { skip }, () => {
  const h = make({ good: 'v3.4.1' });
  h.release('v3.5.0', { bad: true });
  fs.appendFileSync(path.join(h.dir, 'fake', 'bad'), 'v3.4.1\n');
  const r = h.run();
  assert.equal(r.code, 1);
  assert.match(r.out, /v3\.4\.1 did not come up healthy either/);
});

test('update.sh: a stopped standby only downloads; once it runs, the release is checked before it stays', { skip }, () => {
  const h = make({ active: false, good: 'v3.4.1' });
  h.release('v3.5.0', { bad: true }); // the release the active server rejected
  const r = h.run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /downloaded v3\.5\.0; mhs-today is not running, so it stays on v3\.4\.1/);
  assert.equal(h.current(), 'v3.4.1', 'the standby keeps the release it had');
  assert.deepEqual(r.log, ['download v3.5.0']);
  assert.ok(h.releases().includes('v3.5.0'));
  assert.deepEqual(h.run().log, [], 'downloaded once');

  // promoted: it starts on v3.4.1; the next run tries v3.5.0 with the health check, and goes back
  h.setActive(true);
  const promoted = h.run();
  assert.equal(promoted.code, 1);
  assert.deepEqual(promoted.log, ['restart v3.5.0', 'restart v3.4.1'], 'the downloaded copy is used');
  assert.equal(h.current(), 'v3.4.1');
  assert.equal(h.marker('failed'), 'v3.5.0');
});

test('update.sh: a promoted standby on a release it never saw pass is checked, and rolled back if broken', { skip }, () => {
  // what an older update.sh left behind: the standby switched to v3.5.0 without any check
  const h = make({ installed: ['v3.4.1', 'v3.5.0'], current: 'v3.5.0' });
  h.release('v3.5.0', { bad: true });
  const r = h.run();
  assert.equal(r.code, 1);
  assert.match(r.out, /v3\.5\.0 did not come up healthy; going back to v3\.4\.1/);
  assert.equal(h.current(), 'v3.4.1');
  // and a healthy one is just marked good, without a restart
  const ok = make({ installed: ['v3.5.0'], current: 'v3.5.0' });
  ok.release('v3.5.0');
  const r2 = ok.run();
  assert.equal(r2.code, 0, r2.out);
  assert.deepEqual(r2.log, []);
  assert.equal(ok.marker('good'), 'v3.5.0');
});

test('update.sh: the first install on a stopped server puts the release in place', { skip }, () => {
  const h = make({ active: false, installed: [], current: null });
  h.release('v3.5.0');
  const r = h.run();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /installed v3\.5\.0 \(mhs-today is not running\)/);
  assert.equal(h.current(), 'v3.5.0');
});

test('update.sh: a second run while one is going does nothing', { skip }, () => {
  const h = make();
  h.release('v3.5.0');
  // hold the lock the way a running update does, and start another run inside it
  const r = h.run(['flock', path.join(h.root, '.update.lock'), 'bash', SCRIPT]);
  assert.equal(r.code, 0);
  assert.match(r.out, /another update is already running/);
  assert.deepEqual(r.log, []);
  assert.equal(h.current(), 'v3.4.1');
});

test('update.sh: old releases are pruned, but never the live or the last good one', { skip }, () => {
  const h = make({ installed: ['v3.1.0', 'v3.2.0', 'v3.3.0', 'v3.4.1'], current: 'v3.4.1' });
  h.release('v3.5.0');
  assert.equal(h.run().code, 0);
  assert.deepEqual(h.releases(), ['v3.3.0', 'v3.4.1', 'v3.5.0']);
  // a standby that stays on an old release keeps it while newer ones come and go
  const s = make({ active: false, installed: ['v3.1.0'], current: 'v3.1.0', good: 'v3.1.0' });
  for (const t of ['v3.2.0', 'v3.3.0', 'v3.4.0', 'v3.5.0']) { s.release(t); assert.equal(s.run().code, 0); }
  assert.deepEqual(s.releases(), ['v3.1.0', 'v3.3.0', 'v3.4.0', 'v3.5.0']);
  assert.equal(s.current(), 'v3.1.0');
});

test('update.sh: a service that is (re)starting counts as running, not as a standby', { skip }, () => {
  // e.g. a promoted standby whose old release can't read the newer data and keeps restarting
  const h = make({ active: false, good: 'v3.4.1' });
  fs.writeFileSync(path.join(h.dir, 'fake', 'activating'), '');
  h.release('v3.5.0');
  const r = h.run();
  assert.deepEqual(r.log, ['download v3.5.0', 'restart v3.5.0']);
});
