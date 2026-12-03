// Sets the theme before the first paint: ?theme=light|dark wins, then the saved choice, then the system.
// A file of its own (not inline in index.html) because the server's content-security-policy forbids inline scripts.
(function () {
  var theme = new URLSearchParams(location.search).get('theme');
  try { theme = theme || localStorage.getItem('t3board.theme'); } catch (e) {}
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
  // The phone layout, also before the first paint, so a phone never shows the desktop page first.
  // A copy of PHONE_QUERY in lib/phone.js (this is a classic script, not a module); a test keeps them the same.
  var q = '(hover: none) and (pointer: coarse) and (max-width: 640px), (hover: none) and (pointer: coarse) and (max-height: 500px)';
  var f = new URLSearchParams(location.search).get('phone');
  if (f === '1' || (f !== '0' && window.matchMedia && matchMedia(q).matches)) document.documentElement.classList.add('is-phone');
})();
