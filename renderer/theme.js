'use strict';

// Loaded synchronously in <head> so the theme is set before the first paint
// (no white flash in dark mode). An explicit choice from the toggle wins;
// otherwise the OS preference applies. renderer.js wires the toggle button.
(() => {
  let saved = null;
  try {
    saved = localStorage.getItem('theme.v1'); // same key as THEME_KEY in renderer.js
  } catch {}
  const dark = saved ? saved === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches;
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
})();
