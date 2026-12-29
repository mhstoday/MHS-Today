'use strict';
// Email alerts for the owners: when something new is waiting on the admin page (a teacher sign-up or a
// group to approve, a profile photo, a report, feedback, a tool idea) and when a new release of
// MHS Today starts. Email is off unless SMTP_HOST is set; the same alerts also go to a chat webhook when
// ALERT_WEBHOOK_URL is set (Discord, Slack, ntfy or generic JSON). Both are configured in src/config.js.
//
// Privacy: an alert says only how many things of each kind are waiting and links to the admin page.
// It never names a student or quotes what they wrote; that stays behind the admin sign-in.
//
// Sent through an SMTP relay (for example smtp.gmail.com with an app password), because mail sent
// straight from a home or school connection is refused or lands in spam. No dependencies: a small
// SMTP client below (implicit TLS on port 465, STARTTLS on any other port).
const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');

const TIMEOUT = 30e3;
const KINDS = [
  ['teacher', 'teacher sign-up to approve', 'teacher sign-ups to approve'],
  ['group', 'new group to approve', 'new groups to approve'],
  ['photo', 'profile photo to approve', 'profile photos to approve'],
  ['report', 'reported thing to review', 'reported things to review'],
  ['feedback', 'new feedback message', 'new feedback messages'],
  ['tool', 'tool idea', 'tool ideas']
];

// One SMTP conversation. Resolves when the server has accepted the message; rejects with the
// server's answer otherwise. `smtp` is config.smtp.
function sendMail(smtp, { to, subject, text }) {
  const recipients = [...new Set(to)].filter(Boolean);
  if (!recipients.length) return Promise.reject(new Error('No one to send to'));
  return new Promise((resolve, reject) => {
    let socket;
    let buffer = '';
    let waiting = null; // { resolve, reject } for the next full reply
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.end(); } catch { /* already closed */ }
      if (err) reject(err); else resolve();
    };
    const timer = setTimeout(() => finish(new Error(`${smtp.host} did not answer in time`)), TIMEOUT);
    timer.unref();

    const onData = (chunk) => {
      buffer += chunk.toString('utf8');
      // A reply is complete at a line "NNN text" (lines "NNN-text" continue it).
      if (!buffer.endsWith('\r\n') || !waiting) return;
      const last = buffer.slice(0, -2).split('\r\n').pop();
      const m = /^(\d{3})(?: |$)/.exec(last);
      if (!m) return;
      const reply = { code: Number(m[1]), text: buffer.trim() };
      buffer = '';
      const w = waiting;
      waiting = null;
      w.resolve(reply);
    };
    const attach = (s) => {
      s.on('data', onData);
      s.on('error', (e) => finish(e));
      s.on('close', () => { if (waiting) { const w = waiting; waiting = null; w.reject(new Error(`${smtp.host} closed the connection`)); } });
    };
    const read = () => new Promise((ok, no) => { waiting = { resolve: ok, reject: no }; });
    const cmd = async (line, expect, label = line.split(' ')[0]) => {
      const answer = read();
      socket.write(`${line}\r\n`);
      const r = await answer;
      if (!expect.includes(r.code)) throw new Error(`${smtp.host} refused ${label}: ${r.text.replace(/\s+/g, ' ').slice(0, 300)}`);
      return r;
    };

    const run = async () => {
      let r = await read();
      if (r.code !== 220) throw new Error(`${smtp.host} said: ${r.text.slice(0, 200)}`);
      r = await cmd(`EHLO ${smtp.helo}`, [250]);
      if (!smtp.implicitTls && smtp.tls) {
        if (!/STARTTLS/i.test(r.text)) throw new Error(`${smtp.host} does not offer STARTTLS`);
        await cmd('STARTTLS', [220]);
        await new Promise((ok, no) => {
          const plain = socket;
          plain.removeAllListeners('data');
          socket = tls.connect({ socket: plain, servername: smtp.host }, ok);
          socket.once('error', no);
          attach(socket);
        });
        r = await cmd(`EHLO ${smtp.helo}`, [250]);
      }
      if (smtp.user) {
        const token = Buffer.from(`\0${smtp.user}\0${smtp.pass}`).toString('base64');
        await cmd(`AUTH PLAIN ${token}`, [235], 'the sign-in (check SMTP_USER and SMTP_PASS)');
      }
      await cmd(`MAIL FROM:<${smtp.fromAddress}>`, [250]);
      for (const rcpt of recipients) await cmd(`RCPT TO:<${rcpt}>`, [250, 251], `the address ${rcpt}`);
      await cmd('DATA', [354]);
      await cmd(`${message(smtp, recipients, subject, text)}\r\n.`, [250], 'the message');
      try { await cmd('QUIT', [221]); } catch { /* sent already */ }
    };

    const start = () => run().then(() => finish(), finish);
    if (smtp.implicitTls) {
      socket = tls.connect({ host: smtp.host, port: smtp.port, servername: smtp.host });
      attach(socket);
      socket.once('secureConnect', start);
    } else {
      socket = net.connect({ host: smtp.host, port: smtp.port });
      attach(socket);
      socket.once('connect', start);
    }
  });
}

// Header values are plain text; anything outside ASCII is MIME-encoded.
const header = (v) => (/^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${Buffer.from(v, 'utf8').toString('base64')}?=`);
function message(smtp, to, subject, text) {
  const domain = smtp.fromAddress.split('@')[1] || 'localhost';
  const body = Buffer.from(String(text).replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').replace(/.{76}/g, '$&\r\n');
  return [
    `From: ${smtp.fromName ? `${header(smtp.fromName)} <${smtp.fromAddress}>` : smtp.fromAddress}`,
    `To: ${to.join(', ')}`,
    `Subject: ${header(subject)}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${crypto.randomUUID()}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    'Auto-Submitted: auto-generated',
    '',
    body
  ].join('\r\n');
}

// One alert as plain text for email: what happened, details, what to do next, and when.
function alertText(a, site) {
  const lines = [a.description, ''];
  for (const [k, v] of a.fields || []) lines.push(`${k}: ${v}`);
  if (a.fields && a.fields.length) lines.push('');
  if (a.next) lines.push(`What to do next: ${a.next}`, '');
  if (a.link) lines.push(`Open: ${a.link}`, '');
  lines.push(`${site} · ${new Date(a.time).toUTCString()}`);
  return lines.join('\n');
}

// The webhook body for each service. Alerts never carry a student's name or anything they wrote.
function webhookBody(url, a, site) {
  const colour = { error: 0xe5484d, warning: 0xf5a524, ok: 0x30a46c, info: 0x5865f2 }[a.level] || 0x5865f2;
  if (/discord(app)?\.com\/api\/webhooks/i.test(url)) {
    const fields = (a.fields || []).map(([name, value]) => ({ name: String(name).slice(0, 250), value: String(value).slice(0, 1000), inline: String(value).length < 30 }));
    if (a.next) fields.push({ name: 'What to do next', value: String(a.next).slice(0, 1000) });
    return { username: site, allowed_mentions: { parse: [] }, embeds: [{ title: a.title.slice(0, 250), description: String(a.description).slice(0, 3500), color: colour, fields: fields.slice(0, 24), url: a.link || undefined, footer: { text: `${site} · ${a.event}` }, timestamp: new Date(a.time).toISOString() }] };
  }
  const text = `${a.title}\n${alertText(a, site)}`;
  if (/hooks\.slack\.com/i.test(url)) return { text };
  return { event: a.event, level: a.level, title: a.title, text, description: a.description, fields: Object.fromEntries(a.fields || []), next: a.next || null, link: a.link || null, time: new Date(a.time).toISOString() };
}

async function postWebhook(url, a, site) {
  let res;
  if (/ntfy/i.test(url)) {
    const title = /^[\x20-\x7e]*$/.test(a.title) ? a.title : `=?UTF-8?B?${Buffer.from(a.title).toString('base64')}?=`;
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'text/plain; charset=utf-8', Title: title, Priority: a.level === 'error' ? 'high' : 'default', ...(a.link ? { Click: a.link } : {}) }, body: alertText(a, site), signal: AbortSignal.timeout(10e3) });
  } else {
    res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(webhookBody(url, a, site)), signal: AbortSignal.timeout(10e3) });
  }
  if (!res.ok) throw new Error(`the webhook answered HTTP ${res.status}`);
}

// The admin-queue alerts. `shared` is the app's shared toolbox (src/app.js); `version` the running release.
module.exports = function mail(shared, { version, send = sendMail, post = postWebhook } = {}) {
  const { state, db, log, config, isPlainObject } = shared;
  const smtp = config.smtp;
  const hook = config.alertWebhook || '';
  const SITE = 'MHS Today';
  const on = () => !!(smtp || hook);
  const to = () => [...(config.alertEmails.size ? config.alertEmails : config.adminEmails)];
  if (!isPlainObject(state.mailAlerts)) state.mailAlerts = {};
  const memo = state.mailAlerts;
  if (!Array.isArray(memo.sent)) memo.sent = [];
  let running = null;
  let lastError = '';

  // Everything on the admin page's to-do list right now, as "kind:id" keys.
  function waiting() {
    const keys = [];
    for (const u of Object.values(state.users)) {
      if (u.archived) continue;
      if (u.role === 'teacher' && u.teacherApproved === false) keys.push(`teacher:${u.id}`);
      if (isPlainObject(u.photo) && u.photo.pending) keys.push(`photo:${u.id}:${u.photo.pending}`);
    }
    for (const g of state.groups || []) if (!g.approved) keys.push(`group:${g.id}`);
    for (const r of state.reports || []) if (!r.resolved) keys.push(`report:${r.id}`);
    for (const f of state.feedback || []) if (f.status === 'new') keys.push(`feedback:${f.id}`);
    for (const t of state.toolSuggestions || []) keys.push(`tool:${t.id}`);
    return keys;
  }
  const countByKind = (keys) => Object.fromEntries(KINDS.map(([k]) => [k, keys.filter((x) => x.startsWith(`${k}:`)).length]));
  const linkTo = () => (config.adminUrl ? `${config.adminUrl}/admin.html` : `${config.publicUrl}/admin.html`);

  // Sends one alert to the owners' email and to the chat webhook; true when at least one got it.
  // alert: { event, level, title, description, fields: [[name, value]], next, link }
  async function deliver(alert) {
    const a = { level: 'info', fields: [], time: Date.now(), ...alert };
    let ok = false;
    const failures = [];
    if (smtp) {
      try { await send(smtp, { to: to(), subject: a.title, text: alertText(a, SITE) }); ok = true; } catch (e) { failures.push(`email: ${e.message}`); }
    }
    if (hook) {
      try { await post(hook, a, SITE); ok = true; } catch (e) { failures.push(`webhook: ${String(e.message).replace(hook, '[webhook]')}`); }
    }
    const err = failures.join('; ');
    // Log a failure once, not every few minutes while it lasts.
    if (err && err !== lastError) log(`Alert failed: ${err}`);
    lastError = err;
    return ok;
  }

  // Emails the owners about anything that has come in since the last alert. Run every few minutes.
  async function check() {
    if (!on() || running) return running;
    running = (async () => {
      const now = waiting();
      const known = new Set(memo.sent);
      const fresh = now.filter((k) => !known.has(k));
      if (fresh.length) {
        const added = countByKind(fresh), total = countByKind(now);
        const lines = KINDS.filter(([k]) => added[k]).map(([k, one, many]) => `- ${added[k]} ${added[k] === 1 ? one : many}${total[k] > added[k] ? ` (${total[k]} waiting in all)` : ''}`);
        const n = fresh.length;
        const waitingAll = now.length;
        const ok = await deliver({
          event: 'admin_queue', level: 'warning',
          title: `MHS Today: ${n} new ${n === 1 ? 'item' : 'items'} waiting for approval or review`,
          description: `${n === 1 ? 'Something new has' : 'Some new things have'} arrived on the MHS Today admin page and nothing happens with ${n === 1 ? 'it' : 'them'} until an admin acts.\n${lines.join('\n')}`,
          fields: [['Waiting in all', String(waitingAll)]],
          next: 'Open the admin page and approve or reject each item. Teacher sign-ups and groups stay blocked until approved.',
          link: linkTo()
        });
        if (!ok) return;
      }
      // Forget what has been dealt with, so it can alert again if it ever comes back.
      if (fresh.length || memo.sent.length !== now.length) { memo.sent = now; db.save(); }
    })().finally(() => { running = null; });
    return running;
  }

  // Once per release: say a new version of MHS Today is running.
  async function announceVersion() {
    if (!on() || !version || memo.version === version) return;
    const before = memo.version;
    if (before) {
      const ok = await deliver({
        event: 'release_installed', level: 'ok', title: `MHS Today updated to ${version}`,
        description: `The server installed a new release and restarted. It is running now.`,
        fields: [['Was', before], ['Now', version]],
        next: 'Nothing, unless something looks wrong: then check the release notes on GitHub and the health page.',
        link: `${config.publicUrl}/api/health`
      });
      if (!ok) return;
    }
    memo.version = version;
    db.save();
  }

  return {
    check, announceVersion, waiting,
    // A one-off email to the owners (the sign-in switches); resolves false when email isn't set up or fails.
    notice: (alert) => (on() ? deliver(alert) : Promise.resolve(false)),
    status: () => ({ emailAlerts: !!smtp, emailAlertsTo: smtp ? to().length : 0, webhookAlerts: !!hook }),
    // Nothing of anyone's goes in a backup; a deleted account's ids are dropped from the memo.
    exportData: () => ({}),
    importData: () => ({}),
    forgetUser(id) {
      const before = memo.sent.length;
      memo.sent = memo.sent.filter((k) => k !== `teacher:${id}` && !k.startsWith(`photo:${id}:`));
      if (memo.sent.length !== before) db.save();
    },
    maintain() {}
  };
};
module.exports.sendMail = sendMail;
module.exports.postWebhook = postWebhook;
module.exports.webhookBody = webhookBody;
