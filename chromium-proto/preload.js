const { contextBridge, ipcRenderer, webFrame } = require('electron');

// Clicking a WhatsApp notification brings the window back.
contextBridge.exposeInMainWorld('__walite', { focus: () => ipcRenderer.send('walite-focus') });
webFrame.executeJavaScript(`(() => {
  const N = window.Notification;
  if (!N || N.__walite) return;
  const W = function (title, opts) {
    const n = new N(title, opts);
    n.addEventListener('click', () => window.__walite.focus());
    return n;
  };
  W.prototype = N.prototype;
  W.requestPermission = N.requestPermission.bind(N);
  Object.defineProperty(W, 'permission', { get: () => N.permission });
  W.__walite = true;
  window.Notification = W;
})()`);

// While hidden, force a full V8 GC and drop the renderer's resource cache:
// first 15 s after hiding, then every 60 s (needs --expose-gc). Both timers are
// cancelled as soon as the window is shown, so a GC never runs while visible.
const FIRST_MS = 15000;
const EVERY_MS = 60000;
let first = null;
let every = null;

function reclaim() {
  if (!document.hidden) return;
  try {
    if (typeof globalThis.gc === 'function') globalThis.gc();
    webFrame.clearCache();
  } catch (_) {}
}

function stop() {
  clearTimeout(first);
  clearInterval(every);
  first = every = null;
}

function onVis() {
  if (!document.hidden) {
    stop();
  } else if (!first && !every) {
    first = setTimeout(() => {
      first = null;
      reclaim();
      every = setInterval(reclaim, EVERY_MS);
    }, FIRST_MS);
  }
}

window.addEventListener('DOMContentLoaded', () => {
  document.addEventListener('visibilitychange', onVis);
  onVis();
});
