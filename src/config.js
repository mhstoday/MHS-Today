'use strict';
// Reads settings from environment variables (WebManager sets PORT, HOST,
// DATA_DIR, PUBLIC_URL and TRUST_PROXY itself; the rest come from the app's
// Variables page, see webmanager.json).
const path = require('node:path');

const list = (v) => String(v || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

function webhookUrl(value) {
  const v = String(value || '').trim();
  if (!v) return '';
  let u;
  try { u = new URL(v); } catch { throw new Error('ALERT_WEBHOOK_URL must be a web address like https://discord.com/api/webhooks/...'); }
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(u.hostname))) throw new Error('ALERT_WEBHOOK_URL must start with https://');
  return u.toString();
}

function loadConfig(env = process.env) {
  const port = Number(env.PORT) || 8080;
  const publicUrl = String(env.PUBLIC_URL || `http://localhost:${port}`).trim().replace(/\/+$/, '');
  let url;
  try { url = new URL(publicUrl); } catch { throw new Error(`PUBLIC_URL is not a valid URL: ${publicUrl}`); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`PUBLIC_URL must start with http:// or https://: ${publicUrl}`);

  let proxy = String(env.TRUST_PROXY || '').trim().toLowerCase();
  if (['false', '0', 'off', 'no'].includes(proxy)) proxy = '';
  if (!['', 'true', 'cloudflare'].includes(proxy)) throw new Error(`TRUST_PROXY must be true, cloudflare or empty: ${env.TRUST_PROXY}`);

  const tz = env.SCHOOL_TZ || 'America/Chicago';
  try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); } catch { throw new Error(`SCHOOL_TZ is not a valid time zone: ${tz}`); }

  // The admin panel's own address (ADMIN_HOST, a host name like admin.example.com): when set, the admin
  // page and every /api/admin route work only there, with their own sign-in and session (src/app.js).
  const adminHost = String(env.ADMIN_HOST || '').trim().toLowerCase().replace(/\/+$/, '');
  if (adminHost && !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*(:\d{1,5})?$/.test(adminHost)) {
    throw new Error(`ADMIN_HOST must be a host name like admin.example.com (no https:// or path): ${env.ADMIN_HOST}`);
  }
  if (adminHost && adminHost === url.host.toLowerCase()) throw new Error('ADMIN_HOST must be a different host from PUBLIC_URL');

  // The admin panel's sign-in (src/access.js): Cloudflare Access in front of ADMIN_HOST signs people in,
  // and the app checks Access's signed token on every request. CF_ACCESS_TEAM is the team name or its
  // address (your-team, your-team.cloudflareaccess.com or https://your-team.cloudflareaccess.com); CF_ACCESS_AUD is
  // the Access application's audience (AUD) tag, or several separated by commas.
  const teamRaw = String(env.CF_ACCESS_TEAM || '').trim().toLowerCase().replace(/\/+$/, '');
  const accessAud = String(env.CF_ACCESS_AUD || '').split(',').map((s) => s.trim()).filter(Boolean);
  let cfAccess = null;
  if (teamRaw || accessAud.length) {
    if (!teamRaw || !accessAud.length) throw new Error('Set both CF_ACCESS_TEAM and CF_ACCESS_AUD (or neither)');
    let team = teamRaw;
    if (/^[a-z0-9-]+$/.test(team)) team = `https://${team}.cloudflareaccess.com`;
    else if (!/^https?:\/\//.test(team)) team = `https://${team}`;
    let t;
    try { t = new URL(team); } catch { throw new Error(`CF_ACCESS_TEAM is not a team name or address: ${env.CF_ACCESS_TEAM}`); }
    // plain http only for a test server on this machine
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(t.hostname);
    if ((t.protocol !== 'https:' && !(t.protocol === 'http:' && loopback)) || t.pathname !== '/' || t.search || t.hash) {
      throw new Error(`CF_ACCESS_TEAM is not a team name or address: ${env.CF_ACCESS_TEAM}`);
    }
    for (const a of accessAud) if (!/^[A-Za-z0-9_-]{8,200}$/.test(a)) throw new Error(`CF_ACCESS_AUD is not an Access audience tag: ${a}`);
    cfAccess = { team: t.origin, aud: accessAud };
  }
  // District staff who may open the admin panel (DISTRICT_ADMINS, emails), and what they may do there
  // (DISTRICT_ROLE): reviewer = look only (the default), admin = what the site's own admins can do.
  const districtRole = String(env.DISTRICT_ROLE || 'reviewer').trim().toLowerCase();
  if (!['reviewer', 'admin'].includes(districtRole)) throw new Error(`DISTRICT_ROLE must be reviewer or admin: ${env.DISTRICT_ROLE}`);

  // Email alerts for the owners (src/mail.js): off unless SMTP_HOST is set. Sent through a relay such as
  // smtp.gmail.com (port 465 or 587) with SMTP_USER and an app password in SMTP_PASS.
  let smtp = null;
  const smtpHost = String(env.SMTP_HOST || '').trim().toLowerCase();
  if (smtpHost) {
    if (!/^[a-z0-9.-]+$/.test(smtpHost)) throw new Error(`SMTP_HOST must be a host name like smtp.gmail.com: ${env.SMTP_HOST}`);
    const smtpPort = String(env.SMTP_PORT || '').trim() ? Number(env.SMTP_PORT) : 587;
    if (!Number.isInteger(smtpPort) || smtpPort < 1 || smtpPort > 65535) throw new Error(`SMTP_PORT is not a port number: ${env.SMTP_PORT}`);
    const user = String(env.SMTP_USER || '').trim();
    const from = String(env.SMTP_FROM || user).trim();
    const m = /^(?:(.*?)\s*<([^<>\s]+@[^<>\s]+)>|([^<>\s]+@[^<>\s]+))$/.exec(from);
    if (!m) throw new Error('SMTP_FROM (or SMTP_USER) must be an email address, like MHS Today <you@example.com>');
    // Plain SMTP (no TLS) only to this machine, for tests and a local relay.
    const local = ['127.0.0.1', 'localhost', '::1'].includes(smtpHost);
    smtp = {
      host: smtpHost, port: smtpPort, implicitTls: smtpPort === 465,
      tls: !(local && env.SMTP_TLS === 'off'),
      user, pass: String(env.SMTP_PASS || '').replace(/\s+/g, ''), // Google shows app passwords in groups of four
      fromName: (m[1] || 'MHS Today').replace(/["\r\n]/g, '').trim(), fromAddress: m[2] || m[3],
      helo: url.hostname
    };
  }

  return {
    port,
    smtp,
    // Who gets the alert emails (ALERT_EMAILS; default: the owners in ADMIN_EMAILS).
    alertEmails: new Set(list(env.ALERT_EMAILS)),
    // A chat webhook for the same alerts (src/mail.js): a Discord, Slack or ntfy address, or any URL that takes JSON.
    // It is a secret (anyone with it can post), so it lives in the environment, never in the repo.
    alertWebhook: webhookUrl(env.ALERT_WEBHOOK_URL),
    adminHost,
    cfAccess,
    districtAdmins: new Set(list(env.DISTRICT_ADMINS)),
    districtRole,
    adminUrl: adminHost ? `${url.protocol}//${adminHost}` : '',
    host: env.HOST || '0.0.0.0',
    dataDir: env.DATA_DIR || path.join(__dirname, '..', 'data'),
    publicUrl,
    publicHost: url.host.toLowerCase(),
    secure: url.protocol === 'https:',
    // Who is in front of the app, and so which header holds the visitor's address:
    //   TRUST_PROXY=true        a reverse proxy that overwrites X-Real-IP (WebManager's Nginx)
    //   TRUST_PROXY=cloudflare  Cloudflare (a tunnel, with or without a plain proxy behind it): Cloudflare
    //                           overwrites CF-Connecting-IP, and plain http is sent on to https
    // Only set it when nothing else can reach the app: anyone who can could send the header themselves.
    trustProxy: proxy === 'true' || proxy === 'cloudflare',
    clientIpHeader: proxy === 'cloudflare' ? 'cf-connecting-ip' : proxy === 'true' ? 'x-real-ip' : '',
    behindCloudflare: proxy === 'cloudflare',
    tz,
    google: {
      clientId: String(env.GOOGLE_CLIENT_ID || '').trim(),
      clientSecret: String(env.GOOGLE_CLIENT_SECRET || '').trim(),
      authUrl: 'https://accounts.google.com/o/oauth2/v2/auth',
      tokenUrl: 'https://oauth2.googleapis.com/token',
      jwksUrl: 'https://www.googleapis.com/oauth2/v3/certs',
      revokeUrl: 'https://oauth2.googleapis.com/revoke',
      tasksApi: 'https://tasks.googleapis.com/tasks/v1',
      issuers: ['https://accounts.google.com', 'accounts.google.com']
    },
    adminEmails: new Set(list(env.ADMIN_EMAILS)),
    allowedDomains: list(env.ALLOWED_DOMAINS).map((d) => d.replace(/^@/, '')),
    // verified (default): admins and people an admin has verified; everyone: any signed-in student; admins: admins only.
    eventPosting: ['everyone', 'admins'].includes(env.EVENT_POSTING) ? env.EVENT_POSTING : 'verified',
    // Lunch menu on Health-e Pro / My School Menus (the ids are in the menu page's address:
    // menus.healthepro.com/organizations/<district>/sites/<site>/menus/<id>). The site is only for
    // the "see the full menu" link. Defaults: Mukwonago Area School District, Mukwonago High School
    // Lunch Menu. MENU_ID=off turns it off.
    menu: (() => {
      const district = /^\d{1,9}$/.test(env.MENU_DISTRICT || '') ? env.MENU_DISTRICT : '2534';
      const id = env.MENU_ID === 'off' ? '' : /^\d{1,9}$/.test(env.MENU_ID || '') ? env.MENU_ID : '133305';
      const site = /^\d{1,9}$/.test(env.MENU_SITE || '') ? env.MENU_SITE : district === '2534' && id === '133305' ? '15466' : '';
      return { district, id, site };
    })(),
    // Assignments from Google Tasks: off ("coming soon") until the district allows the Tasks API.
    // GOOGLE_TASKS=on turns it on.
    googleTasks: env.GOOGLE_TASKS === 'on',
    // Connected apps, two-way Google Calendar (students, teachers) and Google Tasks (teachers) (src/integrations/): off until the
    // district approves them. INTEGRATIONS_GOOGLE=on turns them on; off asks Google for nothing.
    integrationsGoogle: env.INTEGRATIONS_GOOGLE === 'on',
    // The built-in school calendars (src/schoolcals.js): the server reads the public Google Calendars an
    // admin lists (the high school's, guidance, the PAC and the district by default) every few hours.
    // SCHOOL_CALENDARS=off asks Google for nothing.
    schoolCalendars: env.SCHOOL_CALENDARS !== 'off',
    // Audit log entries about an account that has been deleted are removed this many days after they
    // happened (AUDIT_KEEP_DELETED_DAYS; default 365, 0 = keep them forever).
    // The activity log's encryption key: a file outside DATA_DIR, readable only by the app (src/audit.js).
    // Made on first start if it doesn't exist. Unset: the log is kept unencrypted (a warning is logged).
    auditKeyFile: String(env.AUDIT_KEY_FILE || '').trim(),
    auditKeepDeletedDays: /^\d{1,5}$/.test(String(env.AUDIT_KEEP_DELETED_DAYS || '').trim()) ? Number(String(env.AUDIT_KEEP_DELETED_DAYS).trim()) : 365,
    sessionDays: 60,
    maxUsers: 5000,
    maxEvents: 3000
  };
}

module.exports = { loadConfig };
