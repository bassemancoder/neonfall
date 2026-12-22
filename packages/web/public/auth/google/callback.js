// Google's redirect target. It only relays the result to the Neonfall tab that opened this window,
// which sends it to the app that started the sign-in; this page holds no credentials.
(() => {
  const query = new URLSearchParams(location.search);
  history.replaceState(null, '', location.pathname);
  const status = document.getElementById('status');
  const opener = window.opener;
  if (!opener || opener.closed) {
    if (status) status.textContent = 'Sign-in could not finish here. Close this window and try again from Neonfall.';
    return;
  }
  const state = query.get('state');
  const code = query.get('error') === null ? query.get('code') : null;
  opener.postMessage({ type: 'neonfall-google-callback', state, code }, location.origin);
  if (status) status.textContent = 'Signing in… You can close this window.';
})();
