// Sign-in page: one button, friendly messages for everything that can go wrong.
(async function () {
  renderNav('login');
  const params = new URLSearchParams(location.search);
  const wanted = params.get('next') || '';
  const next = /^[a-z]+\.html(\?[A-Za-z0-9_=&.-]{0,100})?(#[a-z-]{1,20})?$/.test(wanted) ? wanted : 'index.html';
  const MESSAGES = {
    denied: 'Sign-in was cancelled.',
    state: 'That sign-in attempt expired. Please try again.',
    domain: "That Google account can't be used here.",
    unverified: "Google says that account's email address isn't verified.",
    failed: 'Something went wrong while talking to Google. Please try again.',
    config: 'Sign-in has not been set up yet. Ask the site owner.',
    busy: 'Too many people are signing in right now. Wait a minute and try again.',
    full: 'This site has reached its account limit.',
    archived: 'Your class has graduated, so your account was archived. Congratulations! If this is a mistake, ask an admin.',
    inactive: 'Your account was archived because nobody signed in to it for a year. Ask an admin to restore it.',
    left: 'Your account was archived because you left the school. If this is a mistake, ask an admin.',
    paused: 'Sign-in is paused right now: only MHS Today admins can sign in. Please try again later.',
    locked: 'Sign-in to MHS Today is turned off right now. Please try again later.'
  };

  let me;
  try { me = await getMe(); } catch (e) {
    const box = $('login-error');
    box.hidden = false;
    box.textContent = e.message;
    return;
  }
  if (me.user) { location.replace(next); return; }
  // The admin panel's address: Cloudflare Access signs people in there (no Google button of our own).
  // Landing here means the account Access signed in isn't an admin, or the sign-in has ended.
  if (me.config.adminHost) {
    document.title = 'Admin sign-in - MHS Today';
    $('google-btn').parentElement.hidden = true;
    for (const card of document.querySelectorAll('main .card')) if (!card.contains($('login-error'))) card.hidden = true;
    const box = $('login-error');
    box.hidden = false;
    box.textContent = me.config.signInMode === 'locked'
      ? 'Sign-in to MHS Today is locked, for admins too. Only the site owner can unlock it, on the server.'
      : me.config.accessSignIn
      ? 'This account can\'t open the MHS Today admin panel. It is only for MHS Today admins and the district staff they have added.'
      : 'The admin panel\'s sign-in (Cloudflare Access) has not been set up yet. Ask the site owner.';
    const hint = $('login-hint');
    hint.textContent = 'The admin panel signs you in with your school account through Cloudflare Access, every time you open it. ';
    if (me.config.accessSignIn) hint.append(h('a', { href: '/cdn-cgi/access/logout' }, 'Sign in with another account'));
    return;
  }

  const button = $('google-btn');
  button.href = '/auth/google?next=' + encodeURIComponent(next);
  const domains = me.config.allowedDomains;
  if (me.config.testers && me.config.signIn && domains.length) { $('tester-line').hidden = false; $('tester-link').href = '/auth/google?tester=1&next=' + encodeURIComponent(next); }
  if (domains.length) $('login-hint').textContent = `Use your school Google account (${domains.map((d) => '@' + d).join(' or ')}).`;
  if (!me.config.signIn || me.config.signInMode === 'locked') {
    $('login-setup').hidden = false;
    if (me.config.signIn) {
      fill($('login-setup'), MESSAGES.locked, ' Today and Simple mode still work without signing in. Questions? Email ', h('a', { href: 'mailto:contact@mhstoday.com' }, 'contact@mhstoday.com'), '.');
      $('tester-line').hidden = true;
    }
    button.removeAttribute('href');
    button.setAttribute('aria-disabled', 'true');
  } else if (me.config.signInMode === 'admins') {
    // paused: say what still works and whom to ask; the button stays for the admins
    $('login-setup').hidden = false;
    fill($('login-setup'), 'Sign-in is paused right now: only MHS Today admins can sign in. Everyone else can still use ',
      h('a', { href: 'index.html' }, 'Today'), ' (the bell schedule, day letter and lunch menu) and ', h('a', { href: 'simple.html' }, 'Simple mode'),
      ' without signing in. Questions? Email ', h('a', { href: 'mailto:contact@mhstoday.com' }, 'contact@mhstoday.com'), '.');
    $('login-hint').textContent = 'Admins: sign in with your school Google account.';
    $('tester-line').hidden = true;
  }
  const code = params.get('error');
  if (code) {
    const box = $('login-error');
    box.hidden = false;
    box.textContent = MESSAGES[code] || MESSAGES.failed;
    if (code === 'domain' && domains.length) box.textContent += ` Use an account that ends in ${domains.map((d) => '@' + d).join(' or ')}.`;
    // refused because sign-in is paused or locked: the notice above already says it, and what still works (not twice)
    if (me.config.signIn && me.config.signInMode === { paused: 'admins', locked: 'locked' }[code]) box.hidden = true;
  }
})();
