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
  // 0 action buttons is deliberate: with 2 or more WhatsApp shows incoming calls
  // through its service worker (registration.showNotification), which Electron
  // never displays, and the call would be missed.
  Object.defineProperty(W, 'maxActions', { get: () => 0 });
  W.__walite = true;
  window.Notification = W;
})()`);

// While hidden, reclaim memory 15 s after hiding and then every 30 minutes: a
// full V8 GC (needs --expose-gc) plus webFrame.clearCache(), which also signals
// critical memory pressure (another full GC). This used to run every minute,
// which freed nothing more (V8 shrinks a hidden page's heap on its own within a
// few minutes) but cost 3-5 % of a core with a 100 MB heap. Both timers are
// cancelled as soon as the window is shown, so this never runs while visible.
const FIRST_MS = 15000;
const EVERY_MS = 30 * 60000;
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
  // The call window shares this renderer; only the main page decides.
  if (window.opener) return;
  document.addEventListener('visibilitychange', onVis);
  onVis();
});
