// The last step of a sign-in the phone app started (see authCallback in src/app.js): Google's answer arrives
// after the "#" of this page's address, and goes on to the app (mhstoday://) only when the person taps the button.
(function () {
  const params = new URLSearchParams(location.hash.slice(1));
  const state = params.get('state') || '';
  const code = params.get('code') || '';
  // the answer isn't left in the address bar or the browser's history
  try { history.replaceState(null, '', location.pathname); } catch (e) { /* still works without */ }
  const ok = /^app\.[A-Za-z0-9_-]{16,64}$/.test(state) && code.length > 0 && code.length <= 2048;
  if (!ok) { document.getElementById('handoff-bad').hidden = false; return; }
  document.getElementById('handoff-open').href = 'mhstoday://auth/google/callback?' + new URLSearchParams({ state, code });
  document.getElementById('handoff').hidden = false;
})();
