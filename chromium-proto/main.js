// WaLite: WhatsApp Web (with calls) on the system Chromium runtime (electron41),
// fast while visible, memory reclaimed while hidden. Run: electron41 chromium-proto
const { app, BrowserWindow, Menu, Tray, clipboard, ipcMain, nativeImage, screen, session, shell } = require('electron');
const fs = require('fs');
const path = require('path');
const { isWhatsApp, isSafeExternal, uniquePath, restoreBounds, unreadFromTitle, nextCrashDelay } = require('./util');

const HOME_URL = 'https://web.whatsapp.com/';
const env = (name) => ['1', 'true', 'yes'].includes(String(process.env[name] || '').toLowerCase());

const PROFILE = path.join(app.getPath('home'), '.local/share/walite-chromium');
app.setPath('userData', PROFILE);

// --- memory tuning ---------------------------------------------------------
const sw = app.commandLine.appendSwitch.bind(app.commandLine);
sw('renderer-process-limit', '1');
sw('process-per-site');
sw('disable-site-isolation-trials');
sw('disable-features', [
  'SpareRendererForSitePerProcess',
  'BackForwardCache',
  'MediaRouter',
  'OptimizationHints',
  'Translate',
  // MPRIS media-key service (voice notes would register a desktop media player).
  'HardwareMediaKeyHandling',
].join(','));
// No component updater, variations fetches or other background traffic.
sw('disable-background-networking');
// Speed while visible: full JIT, GPU compositing, roomy heap cap (a tight cap
// caused GC stalls). RAM is reclaimed only while hidden (see preload.js).
// --expose-gc lets preload trigger that background GC.
sw('js-flags', '--max-old-space-size=1024 --expose-gc');
// Software rendering by default, like walite-lite: measured ~45 MB less (GPU
// process without GL/driver state). WALITE_GPU=1 turns GPU acceleration on.
if (!env('WALITE_GPU') || env('WALITE_NO_GPU')) {
  sw('disable-gpu');
  // Without this Chromium still loads SwiftShader (software WebGL) into the GPU process.
  sw('disable-software-rasterizer');
}

const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  `Chrome/${process.versions.chrome} Safari/537.36`;

// WhatsApp Web shows the call buttons only when WAWebVoipGatingUtils.isCallingEnabled()
// is true. Outside the official Windows app that is the server-sent AB prop
// `enable_web_calling`, which is still being rolled out per account. This hook
// runs before any page script, wraps the module loader (`__d`) and, once the
// WAWebABProps module is defined, reports `enable_web_calling` as true. Only
// that one flag changes; everything else still comes from WhatsApp.
// WALITE_NO_CALL_FLAG=1 turns this off.
const ENABLE_CALLING_HOOK = `(() => {
  const FLAG = 'enable_web_calling';
  const patch = (ex) => {
    const orig = ex && ex.getABPropConfigValue;
    if (typeof orig !== 'function' || orig.__walite) return;
    const p = function (name) { return name === FLAG ? true : orig.apply(this, arguments); };
    p.__walite = true;
    ex.getABPropConfigValue = p;
  };
  const wrapDefine = (real) => function (name, deps, factory, flags) {
    if (name === 'WAWebABProps' && typeof factory === 'function') {
      const f = factory;
      // Keep arity 7: the loader passes arguments based on factory.length.
      factory = function (a, b, c, d, e, g, exportsObj) {
        const r = f.apply(this, arguments);
        patch(exportsObj);
        return r;
      };
    }
    return real.apply(this, arguments);
  };
  let current;
  Object.defineProperty(window, '__d', {
    configurable: true,
    get() { return current; },
    set(v) { current = typeof v === 'function' ? wrapDefine(v) : v; },
  });
})();`;

// Attaches the Chrome DevTools Protocol to the page once, before WhatsApp loads:
// - Client Hints (navigator.userAgentData, Sec-CH-UA) report "Google Chrome" to
//   match the UA string (Electron says "Chromium"). WALITE_NO_UA_HINTS=1 skips it.
// - injects ENABLE_CALLING_HOOK into every new document.
async function preparePage(wc) {
  const hints = !env('WALITE_NO_UA_HINTS');
  const calls = !env('WALITE_NO_CALL_FLAG');
  if (!hints && !calls) return;
  // The debugger must stay attached: CDP drops both the injected script and the
  // UA override when the session detaches. After a renderer crash it is gone
  // already, so detach any stale session before attaching again.
  try {
    if (wc.debugger.isAttached()) wc.debugger.detach();
    wc.debugger.attach('1.3');
  } catch (e) {
    console.error('walite: cannot attach debugger:', e.message);
    return;
  }
  if (calls) {
    try {
      await wc.debugger.sendCommand('Page.enable');
      await wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', { source: ENABLE_CALLING_HOOK });
    } catch (e) {
      console.error('walite: call flag hook failed:', e.message);
    }
  }
  if (!hints) return;
  const full = process.versions.chrome;
  const major = full.split('.')[0];
  const brands = (v, filler) => [
    { brand: 'Google Chrome', version: v },
    { brand: 'Chromium', version: v },
    { brand: 'Not-A.Brand', version: filler },
  ];
  try {
    await wc.debugger.sendCommand('Emulation.setUserAgentOverride', {
      userAgent: UA,
      userAgentMetadata: {
        brands: brands(major, '24'),
        fullVersionList: brands(full, '24.0.0.0'),
        fullVersion: full,
        platform: 'Linux',
        platformVersion: '',
        architecture: 'x86',
        bitness: '64',
        model: '',
        mobile: false,
        wow64: false,
      },
    });
  } catch (e) {
    console.error('walite: Client Hints override failed:', e.message);
  }
}

let tray = null;
let quitting = false;
let win = null;

function openExternal(url) {
  if (isSafeExternal(url)) {
    shell.openExternal(url).catch((e) => console.error('walite: cannot open', url, e.message));
  } else {
    console.error('walite: refusing to open', url);
  }
}

// Window size/position/zoom, restored on the next start.
const STATE_FILE = path.join(PROFILE, 'window-state.json');
function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return s && typeof s === 'object' ? s : {};
  } catch (_) {
    return {};
  }
}
function saveState() {
  if (!win || win.isDestroyed()) return;
  const state = {
    bounds: win.getNormalBounds(),
    maximized: win.isMaximized(),
    zoom: win.webContents.getZoomLevel(),
  };
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(state));
  } catch (e) {
    console.error('walite: cannot save window state:', e.message);
  }
}

// Logo assets: ./assets when installed, ../assets when run from the repo.
const ASSETS = [path.join(__dirname, 'assets'), path.join(__dirname, '..', 'assets')]
  .find((d) => fs.existsSync(path.join(d, 'logo-32.png')));

// Tray icon = logo, plus a red dot (top-right) when there are unread messages.
function createTrayIcon(unread) {
  const base = ASSETS ? nativeImage.createFromPath(path.join(ASSETS, 'logo-32.png')) : null;
  if (!base || base.isEmpty()) return nativeImage.createEmpty();
  if (unread <= 0) return base;
  const { width, height } = base.getSize();
  const buf = Buffer.from(base.toBitmap()); // BGRA on Linux
  const cx = width * 0.78, cy = height * 0.22, r = width * 0.2;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d > r + 1) continue;
      const i = (y * width + x) * 4;
      // white ring around a red dot for contrast
      const [b, g, rr] = d > r - 1.5 ? [255, 255, 255] : [40, 40, 230];
      buf[i] = b; buf[i + 1] = g; buf[i + 2] = rr; buf[i + 3] = 255;
    }
  }
  return nativeImage.createFromBitmap(buf, { width, height });
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) {
      if (!win.isVisible()) win.show();
      if (win.isMinimized()) win.restore();
      win.focus();
    }
  });

  app.on('before-quit', () => {
    quitting = true;
    saveState();
  });

  app.whenReady().then(() => {
    // Benchmarking aid (bench/mem.py --metrics FILE): every 5 s write each
    // process's pid and type, so zygote-forked children can be told apart.
    if (process.env.WALITE_METRICS) {
      const out = process.env.WALITE_METRICS;
      setInterval(() => {
        const pagePid = win && !win.isDestroyed() ? win.webContents.getOSProcessId() : 0;
        const workers = Object.keys(session.defaultSession.serviceWorkers.getAllRunning()).length;
        const m = app.getAppMetrics().map(({ pid, type, serviceName, name }) => ({
          pid, type, serviceName, name,
          role: pid === pagePid ? 'page' : type === 'Tab' ? `other (${workers} service workers running)` : undefined,
        }));
        fs.writeFile(out, JSON.stringify(m), () => {});
      }, 5000).unref();
    }

    const ses = session.defaultSession;
    const spellcheck = env('WALITE_SPELLCHECK');
    // Off by default: the hunspell dictionaries cost RAM and are downloaded on start.
    ses.setSpellCheckerEnabled(spellcheck);

    const ALLOWED = ['media', 'notifications', 'clipboard-sanitized-write', 'fullscreen'];
    ses.setPermissionRequestHandler((wc, perm, cb, details) => {
      cb(ALLOWED.includes(perm) && isWhatsApp((details && details.requestingUrl) || wc.getURL()));
    });

    ses.on('will-download', (event, item) => {
      item.setSavePath(uniquePath(app.getPath('downloads'), item.getFilename()));
    });

    const state = loadState();
    win = new BrowserWindow({
      ...restoreBounds(state.bounds, screen.getAllDisplays().map((d) => d.workArea)),
      title: 'WhatsApp',
      backgroundColor: '#111b21', // no white flash before WhatsApp paints
      icon: ASSETS ? path.join(ASSETS, 'logo-256.png') : undefined,
      show: false,
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        backgroundThrottling: true,
        spellcheck,
        contextIsolation: true,
        sandbox: true,
      },
    });
    // maximize() also shows the window, so with WALITE_HIDDEN defer it to the first show.
    if (state.maximized) {
      if (env('WALITE_HIDDEN')) win.once('show', () => win.maximize());
      else win.maximize();
    }
    if (!env('WALITE_HIDDEN')) win.show();
    win.setMenu(null);
    win.webContents.setUserAgent(UA);
    win.webContents.setWindowOpenHandler(({ url }) => {
      openExternal(url);
      return { action: 'deny' };
    });
    // Links that would navigate the window away from WhatsApp open in the browser instead.
    win.webContents.on('will-navigate', (event, url) => {
      if (!isWhatsApp(url)) {
        event.preventDefault();
        openExternal(url);
      }
    });

    // Electron has no default context menu: copy/paste, links, spelling.
    win.webContents.on('context-menu', (_e, p) => {
      const items = [];
      if (p.misspelledWord) {
        for (const s of p.dictionarySuggestions.slice(0, 5)) {
          items.push({ label: s, click: () => win.webContents.replaceMisspelling(s) });
        }
        items.push({ label: 'Add to dictionary', click: () => ses.addWordToSpellCheckerDictionary(p.misspelledWord) });
        items.push({ type: 'separator' });
      }
      if (p.linkURL && isSafeExternal(p.linkURL)) {
        items.push({ label: 'Open link in browser', click: () => openExternal(p.linkURL) });
        items.push({ label: 'Copy link', click: () => clipboard.writeText(p.linkURL) });
        items.push({ type: 'separator' });
      }
      const f = p.editFlags;
      if (p.isEditable) items.push({ role: 'cut', enabled: f.canCut });
      if (p.isEditable || p.selectionText) items.push({ role: 'copy', enabled: f.canCopy });
      if (p.isEditable) items.push({ role: 'paste', enabled: f.canPaste });
      if (p.isEditable) items.push({ role: 'selectAll' });
      while (items.length && items[items.length - 1].type === 'separator') items.pop();
      if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
    });

    // Remember size/position: debounced while moving, and on hide/quit.
    let saveTimer = null;
    const saveSoon = () => {
      clearTimeout(saveTimer);
      saveTimer = setTimeout(saveState, 1000);
    };
    for (const ev of ['resize', 'move', 'maximize', 'unmaximize']) win.on(ev, saveSoon);
    win.webContents.on('zoom-changed', saveSoon);

    const contextMenu = Menu.buildFromTemplate([
      {
        label: 'Show',
        click: () => {
          if (win) {
            if (win.isMinimized()) win.restore();
            win.show();
            win.focus();
          }
        },
      },
      {
        label: 'Quit',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]);

    tray = new Tray(createTrayIcon(0));
    tray.setToolTip('WhatsApp');
    tray.setContextMenu(contextMenu);

    tray.on('click', () => {
      if (!win) return;
      if (win.isVisible() && !win.isMinimized()) {
        win.hide();
      } else {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      }
    });

    // Web notification clicked (wrapped in preload.js) → bring window up.
    ipcMain.on('walite-focus', () => {
      if (!win) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    });

    win.on('close', (event) => {
      saveState();
      if (!quitting) {
        event.preventDefault();
        win.hide();
      }
    });

    let currentUnreadCount = 0;
    win.on('page-title-updated', (event, title) => {
      event.preventDefault();
      const unreadCount = unreadFromTitle(title);
      const newTitle = unreadCount > 0 ? `(${unreadCount}) WhatsApp` : 'WhatsApp';
      win.setTitle(newTitle);

      if (unreadCount !== currentUnreadCount) {
        currentUnreadCount = unreadCount;
        if (tray) {
          tray.setImage(createTrayIcon(unreadCount));
          tray.setToolTip(unreadCount > 0 ? `WhatsApp (${unreadCount})` : 'WhatsApp');
        }
        app.setBadgeCount(unreadCount);
      }
    });

    const wc = win.webContents;
    const zoomBy = (d) => {
      wc.setZoomLevel(d === 0 ? 0 : Math.min(4, Math.max(-3, wc.getZoomLevel() + d)));
      saveSoon();
    };
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown' || !(input.control || input.meta)) return;
      const key = input.key.toLowerCase();
      if (key === 'q') {
        quitting = true;
        app.quit();
      } else if (key === 'r') {
        wc.reload();
      } else if (key === '+' || key === '=') {
        zoomBy(0.5);
      } else if (key === '-') {
        zoomBy(-0.5);
      } else if (key === '0') {
        zoomBy(0);
      } else {
        return;
      }
      event.preventDefault();
    });
    // Zoom is per origin, so restore it once WhatsApp (not about:blank) has loaded;
    // Chromium then keeps it across reloads.
    let zoomRestored = !Number.isFinite(state.zoom);
    wc.on('did-finish-load', () => {
      if (!zoomRestored && isWhatsApp(wc.getURL())) {
        zoomRestored = true;
        wc.setZoomLevel(state.zoom);
      }
    });

    // The CDP override needs a live renderer, so load a blank page first.
    let booting = null;
    const boot = () => {
      if (!booting) {
        booting = wc.loadURL('about:blank')
          .then(() => preparePage(wc))
          .then(() => wc.loadURL(HOME_URL, { userAgent: UA }))
          .catch((e) => console.error('walite: load failed:', e.message))
          .finally(() => { booting = null; });
      }
      return booting;
    };

    // Offline at login (e.g. Wi-Fi not up yet): retry with backoff instead of
    // leaving a blank window until the user presses Ctrl+R.
    let retryDelay = 2000;
    let retryTimer = null;
    let loadFailed = false; // cleared only when a retry starts, not by error pages
    wc.on('did-fail-load', (_e, code, desc, url, isMainFrame) => {
      if (!isMainFrame || code === -3 /* ERR_ABORTED */ || !isWhatsApp(url)) return;
      loadFailed = true;
      if (retryTimer) return;
      console.error(`walite: ${desc} (${code}); retrying in ${retryDelay / 1000} s`);
      retryTimer = setTimeout(() => {
        retryTimer = null;
        loadFailed = false;
        wc.loadURL(HOME_URL, { userAgent: UA }).catch(() => {});
      }, retryDelay);
      retryDelay = Math.min(retryDelay * 2, 60000);
    });
    // Reset the backoff only after a load that really succeeded.
    wc.on('did-stop-loading', () => {
      if (!loadFailed && isWhatsApp(wc.getURL())) retryDelay = 2000;
    });

    // Renderer crashed or was OOM-killed: start over (re-injects the CDP hooks).
    // Crashes less than a minute apart double the delay (1 s up to 60 s), so a
    // crash that comes back right after each reload is not a busy loop.
    const crashes = { last: 0, delay: 0 };
    wc.on('render-process-gone', (_e, details) => {
      if (details.reason === 'clean-exit') return;
      crashes.delay = nextCrashDelay(crashes, Date.now());
      console.error(`walite: renderer gone (${details.reason}); reloading in ${crashes.delay / 1000} s`);
      setTimeout(boot, crashes.delay);
    });

    boot();
  });
}
