'use strict';
// Checks on the pages' own files that need no browser: the spacing scale in the stylesheet, and a few
// fixes from the visual check that are easy to undo by accident.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const read = (f) => fs.readFileSync(path.join(__dirname, '..', 'public', f), 'utf8');
const css = read('css/style.css').replace(/\/\*[\s\S]*?\*\//g, '');

test('spacing: gaps, margins and padding come from the --sp-* scale', () => {
  for (const name of ['--sp-0', '--sp-1', '--sp-2', '--sp-3', '--sp-4', '--sp-5', '--sp-6', '--sp-8']) assert.match(css, new RegExp(`${name}:\\s*\\d+px`), `${name} is defined`);
  const off = [];
  for (const m of css.matchAll(/(?:^|[;{\s])((?:margin|padding|gap|row-gap|column-gap)(?:-(?:top|right|bottom|left|inline|block))?)\s*:\s*([^;}]+)/g)) {
    const plain = m[2].replace(/var\([^)]*\)|env\([^)]*\)/g, '');
    // hairlines (up to 3px), negative pull-backs and large layout offsets (38px and up) are not spacing steps
    for (const px of plain.match(/-?\d*\.?\d+px/g) || []) { const n = parseFloat(px); if (n > 3 && n < 38) off.push(`${m[1]}: ${m[2].trim()}`); }
  }
  assert.deepStrictEqual(off, [], 'use var(--sp-*) instead of a raw px value');
});

test('layout: grid columns can shrink, and tablets get the one-day lesson plan view', () => {
  assert.match(css, /\.grid > \* \{ min-width: 0; \}/);
  assert.match(css, /\.grid-2 \{[^}]*minmax\(0, 3fr\) minmax\(0, 2fr\)/);
  assert.match(css, /@media \(max-width: 900px\) \{\s*\.pb-head/);
  assert.match(css, /\.pb-label, \.pd-label > \* \{ overflow-wrap: anywhere; \}/);
});

test('messages show above an open pop-up, and the same one is not stacked twice', () => {
  const app = read('js/app.js');
  const toast = app.slice(app.indexOf('function toast('), app.indexOf('function planParts('));
  assert.match(toast, /showPopover\(\)/);
  assert.match(toast, /textContent === message\)\) return/);
  assert.match(css, /#toasts\[popover\] \{[^}]*inset: auto/);
});

test('pages keep where you are: day buttons hold the keyboard, and the address remembers the view', () => {
  const index = read('js/pages/index.js');
  assert.ok(index.indexOf("'data-nav': 'next'") < index.indexOf("'data-nav': 'back'"), 'Back to today comes after Next, so Previous and Next never move');
  assert.match(read('js/pages/lunch.js'), /\?date=\$\{S\.viewDate\}/);
  assert.match(read('js/pages/calendar.js'), /q\.set\('month', month\)/);
  assert.match(read('js/pages/events.js'), /\?kind=/);
  const plans = read('js/pages/plans.js');
  assert.match(plans, /addEventListener\('popstate'/);
  assert.match(plans, /history\.pushState/);
  assert.match(plans, /class: 'dialog share-dialog', 'aria-labelledby': 'student-link-title'/);
});

test('the lesson plan editor does not close over a failed save without asking', () => {
  const plans = read('js/pages/plans.js');
  assert.match(plans, /S\.failed\.has\(key\(d, b\)\) && !confirm\(/);
  assert.match(plans, /addEventListener\('cancel', \(e\) => \{ e\.preventDefault\(\); done\(\); \}\)/);
});

test('admin: a reply being typed survives a redraw, and owners are not offered to other admins', () => {
  const admin = read('js/pages/admin.js');
  assert.match(admin, /drafts\.set\(x\.id, reply\.value\)/);
  assert.match(admin, /u\.owner && !me\.owner \? h\('p'/);
  assert.doesNotMatch(admin, /the calendar and backups/);
});

test('offline: the home page falls back to the saved Today page', () => {
  assert.match(read('sw.js'), /index\.html/);
});

test('a mistyped ?date= or ?day= (like 2026-02-30) is ignored, not a broken page', () => {
  for (const [file, param] of [['js/pages/index.js', 'asked'], ['js/pages/calendar.js', "q.get('day')"]]) {
    const js = read(file);
    assert.ok(js.includes(`MHSCalendar.parseDate(${param}) !== null`), `${file} checks the day is real`);
    assert.doesNotMatch(js, /isNaN\(utcDate\(/, `${file}: new Date(null) is a valid date, so isNaN never catches a bad day`);
  }
});

test('Simple mode stays on its screen when the session ends, and shows the school schedule', () => {
  const app = read('js/app.js');
  assert.match(app, /async function api\(method, url, body, opts = \{\}\)/);
  assert.match(app, /res\.status === 401 && !opts\.stay\) goToLogin\(\)/);
  assert.match(app, /function forgetMe\(\) \{ mePromise = null; \}/);
  const simple = read('js/pages/simple.js');
  assert.match(simple, /api\('GET', '\/api\/classes', undefined, \{ stay: true \}\)/);
  assert.match(simple, /e\.status === 401\) \{ forgetMe\(\); user = null; \}/);
});

test('paused sign-in explains itself instead of leading into dead ends', () => {
  const login = read('js/pages/login.js');
  assert.match(login, /signInMode === 'admins'\) \{[\s\S]*?contact@mhstoday\.com[\s\S]*?\$\('tester-line'\)\.hidden = true;/);
  const index = read('js/pages/index.js');
  assert.match(index, /const signInOff = \(\) =>/);
  assert.match(index, /for \(const id of \['menu-more', 'events-more', 'school-cal-more'\]\) \$\(id\)\.hidden = !!signInOff\(\)/);
  const html = read('index.html');
  for (const id of ['menu-more', 'events-more', 'school-cal-more']) assert.ok(html.includes(`id="${id}"`), id);
});

test('first sign-in: the name-search line keeps its place, so "I agree" never moves under a tap', () => {
  const terms = read('js/pages/terms.js');
  assert.match(terms, /\$\('search-pick'\)\.hidden = !pickRole;/);
  assert.match(terms, /classList\.toggle\('held', !student\)/);
  assert.match(terms, /\$\('search-box'\)\.disabled = !student;/);
  assert.match(css, /\.held \{ visibility: hidden; \}/);
  const html = read('terms.html');
  assert.ok(html.indexOf('id="search-pick"') < html.indexOf('id="agree-box"'));
});

test('phones: the audit log is cards, the rotation fits, the profile tabs are pills, and the logo shows on the header', () => {
  assert.match(css, /@media \(max-width: 600px\) \{\s*\.audit-table \{ min-width: 0; \}/);
  const admin = read('js/pages/admin.js');
  for (const label of ['When', 'Who', 'What', 'Details']) assert.ok(admin.includes(`'data-label': '${label}'`), label);
  assert.match(css, /\.rotation-table \{ min-width: 0; font-size: 0\.7rem; \}/);
  assert.match(css, /\.subtabs a\.active \{ background: var\(--primary\)/);
  assert.match(css, /\.nav \.brand img \{[^}]*background: #fff/);
  for (const page of ['404.html', 'offline.html']) assert.match(read(page), /<footer class="site-footer">/, `${page} has the footer`);
});
