// Pure helpers for main.js, kept free of Electron so they can be unit-tested
// with plain Node (tests/js/util.test.js).
const fs = require('fs');
const path = require('path');

// Only WhatsApp Web itself may be loaded in the window or ask for permissions.
// Other WhatsApp sites (faq., www., ...) open in the browser: the window has no
// back button to return from them.
function isWhatsApp(url) {
  try {
    return new URL(url).origin === 'https://web.whatsapp.com';
  } catch (_) {
    return false;
  }
}

// The separate call window WhatsApp opens ("pop out"). It loads /call/popout, or
// location.hostname as a relative URL while its service worker isn't running yet
// (WAWebVoipUiManager.getPopoutWindowUrl).
function isCallPopout(url) {
  return isWhatsApp(url) && /^\/(call\/popout|web\.whatsapp\.com)\/?$/.test(new URL(url).pathname);
}

// Whether to render on the GPU. Software rendering uses less memory and measured
// 60 fps up to 2560x1440, but only 43 fps scrolling and 17 fps full-screen video
// at 3840x2160. So screens above 6 million pixels get the GPU, and WALITE_GPU=1/0
// (or WALITE_NO_GPU=1) decides otherwise.
function wantsGpu(env, displayPixels) {
  const on = (v) => ['1', 'true', 'yes'].includes(String(v || '').toLowerCase());
  if (on(env.WALITE_NO_GPU)) return false;
  if (env.WALITE_GPU) return on(env.WALITE_GPU);
  return Number(displayPixels) > 6e6;
}

// Chat content is untrusted: only these schemes may be handed to xdg-open,
// never file:, javascript: or custom app schemes.
function isSafeExternal(url) {
  return typeof url === 'string' && /^(https?:\/\/|mailto:|tel:)/i.test(url);
}

// A download path in `dir` that never overwrites a file ("a.pdf" -> "a (1).pdf")
// and never leaves `dir`, whatever name the page suggests.
function uniquePath(dir, name, exists = fs.existsSync) {
  let base = path.basename(String(name || ''));
  if (!base || base === '.' || base === '..') base = 'whatsapp-download';
  const ext = path.extname(base);
  const stem = base.slice(0, base.length - ext.length);
  let p = path.join(dir, base);
  for (let i = 1; exists(p); i++) p = path.join(dir, `${stem} (${i})${ext}`);
  return p;
}

// BrowserWindow size/position from saved bounds: defaults for missing or tiny
// sizes, and no position when it would be off every display (monitor removed).
function restoreBounds(bounds, workAreas, defaults = { width: 1100, height: 760 }) {
  const b = bounds || {};
  const ok = ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(b[k])) && b.width >= 300 && b.height >= 300;
  if (!ok) return { ...defaults };
  const onScreen = workAreas.some((a) =>
    b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y);
  return onScreen ? { width: b.width, height: b.height, x: b.x, y: b.y } : { width: b.width, height: b.height };
}

// Unread count from WhatsApp's page title, e.g. "(3) WhatsApp" -> 3.
function unreadFromTitle(title) {
  const m = /^\s*\((\d+)\)/.exec(String(title || ''));
  return m ? parseInt(m[1], 10) : 0;
}

// Reload delay after a renderer crash: doubles (1 s .. 60 s) while crashes are
// less than a minute apart, back to 1 s after a quiet minute. Updates `state`.
function nextCrashDelay(state, now) {
  const recent = state.last && now - state.last < 60000;
  state.last = now;
  return recent ? Math.min(Math.max(state.delay * 2, 1000), 60000) : 1000;
}

module.exports = {
  isWhatsApp, isCallPopout, wantsGpu, isSafeExternal, uniquePath, restoreBounds, unreadFromTitle, nextCrashDelay,
};
