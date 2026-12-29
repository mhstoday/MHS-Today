'use strict';
// Email alerts for the owners (src/mail.js): the SMTP client against a fake server, and which alerts go out.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { startApp, closeAll, user } = require('./helpers');
const { startMockGoogle } = require('./mock-google');
const { loadConfig } = require('../src/config');
const { sendMail } = require('../src/mail');

let mock;
test.before(async () => { mock = await startMockGoogle(); });
test.after(async () => { await mock.close(); });
test.afterEach(closeAll);

const SMTP_ENV = { SMTP_HOST: '127.0.0.1', SMTP_PORT: '2525', SMTP_TLS: 'off', SMTP_USER: 'alerts@example.com', SMTP_PASS: 'abcd efgh ijkl mnop' };

// A fake SMTP server: records the conversation; `refuse` makes it turn the sign-in down.
function fakeSmtp({ refuse = false } = {}) {
  const seen = { lines: [], data: '' };
  const server = net.createServer((s) => {
    let inData = false, buf = '';
    s.write('220 fake ESMTP\r\n');
    s.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (inData) {
          if (line === '.') { inData = false; s.write('250 2.0.0 queued\r\n'); } else seen.data += `${line}\n`;
          continue;
        }
        seen.lines.push(line);
        if (/^EHLO /.test(line)) s.write('250-fake\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n');
        else if (/^AUTH /.test(line)) s.write(refuse ? '535 5.7.8 Username and Password not accepted\r\n' : '235 2.7.0 Accepted\r\n');
        else if (line === 'DATA') { inData = true; s.write('354 go ahead\r\n'); }
        else if (line === 'QUIT') { s.write('221 bye\r\n'); s.end(); }
        else s.write('250 ok\r\n');
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ seen, port: server.address().port, close: () => new Promise((ok) => server.close(ok)) })));
}
const smtpFor = (port, extra = {}) => loadConfig({ ...SMTP_ENV, SMTP_PORT: String(port), PUBLIC_URL: 'https://today.example.com', ...extra }).smtp;
const body = (data) => Buffer.from(data.split('\n\n').slice(1).join('').replace(/\n/g, ''), 'base64').toString('utf8');

test('config: alerts are off without SMTP_HOST; settings are checked', () => {
  assert.equal(loadConfig({}).smtp, null);
  const smtp = smtpFor(465, { SMTP_HOST: 'smtp.gmail.com', SMTP_TLS: 'off' });
  assert.deepEqual([smtp.implicitTls, smtp.tls, smtp.pass, smtp.fromAddress, smtp.fromName, smtp.helo], [true, true, 'abcdefghijklmnop', 'alerts@example.com', 'MHS Today', 'today.example.com'],
    'port 465 is TLS from the start; TLS can only be turned off for this machine; spaces in an app password are dropped');
  assert.equal(smtpFor(587).implicitTls, false);
  assert.equal(smtpFor(587).tls, false);
  assert.equal(smtpFor(587, { SMTP_FROM: 'Alerts <a@b.example>' }).fromName, 'Alerts');
  assert.throws(() => loadConfig({ SMTP_HOST: 'https://smtp.gmail.com' }), /SMTP_HOST/);
  assert.throws(() => loadConfig({ SMTP_HOST: 'smtp.gmail.com', SMTP_PORT: 'x' }), /SMTP_PORT/);
  assert.throws(() => loadConfig({ SMTP_HOST: 'smtp.gmail.com' }), /SMTP_FROM/, 'needs an address to send from');
});

test('sendMail: signs in, sends to each address, and reports a refused sign-in', async () => {
  const srv = await fakeSmtp();
  try {
    await sendMail(smtpFor(srv.port), { to: ['a@example.com', 'b@example.com', 'a@example.com'], subject: 'Hi ✓', text: 'Line one\n.starts with a dot' });
    assert.deepEqual(srv.seen.lines.filter((l) => !/^AUTH /.test(l)), ['EHLO today.example.com', 'MAIL FROM:<alerts@example.com>', 'RCPT TO:<a@example.com>', 'RCPT TO:<b@example.com>', 'DATA', 'QUIT']);
    const auth = srv.seen.lines.find((l) => /^AUTH PLAIN /.test(l)).slice(11);
    assert.equal(Buffer.from(auth, 'base64').toString(), '\0alerts@example.com\0abcdefghijklmnop');
    assert.match(srv.seen.data, /^From: MHS Today <alerts@example.com>$/m);
    assert.match(srv.seen.data, /^To: a@example.com, b@example.com$/m);
    assert.match(srv.seen.data, /^Subject: =\?UTF-8\?B\?/m);
    assert.equal(body(srv.seen.data), 'Line one\r\n.starts with a dot');
  } finally { await srv.close(); }

  const bad = await fakeSmtp({ refuse: true });
  try {
    await assert.rejects(sendMail(smtpFor(bad.port), { to: ['a@example.com'], subject: 's', text: 't' }), /refused the sign-in.*535/);
  } finally { await bad.close(); }
  await assert.rejects(sendMail(smtpFor(1), { to: ['a@example.com'], subject: 's', text: 't' }), /ECONNREFUSED/);
});

test('alerts: one email per batch of new admin to-dos, counts only, nothing twice', async () => {
  const sent = [];
  let fail = false;
  const ctx = await startApp({ mock, env: { ...SMTP_ENV, ALERT_EMAILS: 'Boss@School.test' }, sendMail: async (smtp, msg) => { if (fail) throw new Error('relay down'); sent.push(msg); } });
  await ctx.app.runAlerts();
  assert.equal(sent.length, 0, 'nothing waiting, nothing sent');

  const kid = ctx.client();
  await kid.signIn(mock, user(1));
  assert.equal((await kid.post('/api/feedback', { type: 'idea', message: 'Secret idea about Ms. Smith' })).status, 200);
  const teacher = ctx.client();
  await teacher.signIn(mock, user(2), undefined, { role: 'teacher' });
  await ctx.app.runAlerts();
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].to, ['boss@school.test']);
  assert.equal(sent[0].subject, 'MHS Today: 2 new items waiting for approval or review');
  assert.match(sent[0].text, /- 1 teacher sign-up to approve\n- 1 new feedback message/);
  assert.match(sent[0].text, new RegExp(`${ctx.base}/admin.html`));
  assert.doesNotMatch(sent[0].text, /Secret|Smith|User1|User2|school\.test/, 'no names, emails or what anyone wrote');

  await ctx.app.runAlerts();
  assert.equal(sent.length, 1, 'the same things are not emailed again');

  // a failed send is tried again on the next run, and logged once
  await kid.post('/api/feedback', { type: 'bug', message: 'Another one' });
  fail = true;
  await ctx.app.runAlerts();
  await ctx.app.runAlerts();
  assert.equal(ctx.logs.filter((l) => /Alert failed: email: relay down/.test(l)).length, 1);
  fail = false;
  await ctx.app.runAlerts();
  assert.equal(sent.length, 2);
  assert.match(sent[1].text, /- 1 new feedback message \(2 waiting in all\)/);
  assert.equal(ctx.app.state.mailAlerts.sent.length, 3);
});

test('alerts: a new release is announced once; nothing is sent when email is off', async () => {
  const sent = [];
  const ctx = await startApp({ mock, env: SMTP_ENV, sendMail: async (smtp, msg) => { sent.push(msg); } });
  await ctx.app.announceVersion();
  assert.equal(sent.length, 0, 'the first start only remembers the version');
  const version = ctx.app.state.mailAlerts.version;
  assert.match(version, /^\d+\.\d+\.\d+/);
  ctx.app.state.mailAlerts.version = '0.0.1';
  await ctx.app.announceVersion();
  await ctx.app.announceVersion();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].subject, `MHS Today updated to ${version}`);
  assert.deepEqual(sent[0].to, ['admin@school.test'], 'goes to ADMIN_EMAILS when ALERT_EMAILS is empty');

  const quiet = [];
  const off = await startApp({ mock, sendMail: async (smtp, msg) => { quiet.push(msg); } });
  const kid = off.client();
  await kid.signIn(mock, user(1));
  await kid.post('/api/feedback', { type: 'idea', message: 'Hello there' });
  await off.app.runAlerts();
  await off.app.announceVersion();
  assert.equal(quiet.length, 0);
  const boss = off.client();
  await boss.signIn(mock, user(99, { email: 'admin@school.test' }));
  assert.equal((await boss.get('/api/admin/status')).data.emailAlerts, false);
});

test('webhook: the same alerts go to ALERT_WEBHOOK_URL as a Discord embed, a Slack text or JSON, with what to do next', async () => {
  const http = require('node:http');
  const { webhookBody } = require('../src/mail');
  const alert = { event: 'admin_queue', level: 'warning', title: 'T', description: 'D', fields: [['Waiting in all', '2']], next: 'Open it', link: 'https://x.example/admin.html', time: Date.now() };
  const d = webhookBody('https://discord.com/api/webhooks/1/abc', alert, 'MHS Today');
  assert.equal(d.embeds[0].title, 'T');
  assert.ok(d.embeds[0].fields.some((f) => f.name === 'What to do next' && f.value === 'Open it'));
  assert.deepEqual(d.allowed_mentions, { parse: [] });
  assert.match(webhookBody('https://hooks.slack.com/services/x', alert, 'MHS Today').text, /What to do next: Open it/);
  assert.equal(webhookBody('https://example.com/h', alert, 'MHS Today').next, 'Open it');
  assert.throws(() => loadConfig({ ALERT_WEBHOOK_URL: 'http://example.com/x' }), /https/);

  const got = [];
  const srv = http.createServer((req, res) => { let b = ''; req.on('data', (c) => { b += c; }); req.on('end', () => { got.push(JSON.parse(b)); res.end('ok'); }); });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  try {
    const ctx = await startApp({ mock, env: { ALERT_WEBHOOK_URL: `http://127.0.0.1:${srv.address().port}/hook`, ADMIN_EMAILS: 'boss@school.test' } });
    const kid = ctx.client();
    await kid.signIn(mock, user(1));
    await kid.post('/api/feedback', { type: 'idea', message: 'Secret idea about Ms. Smith' });
    await ctx.app.runAlerts();
    assert.equal(got.length, 1, 'webhook alone is enough, no SMTP needed');
    assert.equal(got[0].event, 'admin_queue');
    assert.match(got[0].next, /Open the admin page/);
    assert.doesNotMatch(JSON.stringify(got[0]), /Secret|Smith/);
  } finally { srv.close(); }
});
