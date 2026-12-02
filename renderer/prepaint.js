'use strict';

// Loaded synchronously in <head> so saved UI state is applied before the
// first paint: no white flash in dark mode, no sidebar flicker when hidden.
// renderer.js wires the toggle buttons and uses the same storage keys.
(() => {
  const read = (key) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  };
  const root = document.documentElement;

  // Theme: an explicit choice from the toggle wins. Otherwise the web version
  // is dark, and the desktop app follows the OS preference. Electron's preload
  // defines window.api before any page script runs; in a browser api.js
  // defines it later.
  const theme = read('theme.v1'); // THEME_KEY in renderer.js
  const web = !window.api;
  const dark = theme ? theme === 'dark' : web || window.matchMedia('(prefers-color-scheme: dark)').matches;
  root.dataset.theme = dark ? 'dark' : 'light';

  // Left sidebar, hidden via the top-bar toggle.
  root.classList.toggle('sidebar-hidden', read('sidebarHidden.v1') === '1'); // SIDEBAR_KEY in renderer.js
})();
