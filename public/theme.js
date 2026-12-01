// Sets the theme before the first paint: ?theme=light|dark wins, then the saved choice, then the system.
// A file of its own (not inline in index.html) because the server's content-security-policy forbids inline scripts.
(function () {
  var theme = new URLSearchParams(location.search).get('theme');
  try { theme = theme || localStorage.getItem('t3board.theme'); } catch (e) {}
  if (theme === 'light' || theme === 'dark') document.documentElement.dataset.theme = theme;
})();
