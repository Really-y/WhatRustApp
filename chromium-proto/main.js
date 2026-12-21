// WaLite: WhatsApp Web (with calls) on the system Chromium runtime (Electron),
// fast while visible, memory reclaimed while hidden. Run: electron chromium-proto
const {
  app, BrowserWindow, Menu, Notification, Tray, clipboard, desktopCapturer, ipcMain, nativeImage, screen, session, shell,
} = require('electron');
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const {
  isWhatsApp, isCallPopout, wantsGpu, isSafeExternal, uniquePath, restoreBounds, unreadFromTitle, nextCrashDelay,
} = require('./util');

const HOME_URL = 'https://web.whatsapp.com/';
const env = (name) => ['1', 'true', 'yes'].includes(String(process.env[name] || '').toLowerCase());

const PROFILE = path.join(app.getPath('home'), '.local/share/walite-chromium');
app.setPath('userData', PROFILE);

// Window size/position/zoom and screen size, restored on the next start.
const STATE_FILE = path.join(PROFILE, 'window-state.json');
function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return s && typeof s === 'object' ? s : {};
  } catch (_) {
    return {};
  }
}
const state = loadState();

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
// Speed while visible: full JIT and a roomy heap cap (a tight cap caused GC
// stalls). RAM is reclaimed only while hidden (see preload.js); --expose-gc lets
// preload run that one background GC.
sw('js-flags', '--max-old-space-size=1024 --expose-gc');
// Software rendering unless the screen is too large for it (see wantsGpu): the GPU
// process then holds no GL or driver state. Switches must be set before Chromium
// starts, so this goes by the screen size saved by the previous run.
if (!wantsGpu(process.env, state.displayPixels)) {
  sw('disable-gpu');
  // Without this Chromium still loads SwiftShader (software WebGL) into the GPU process.
  sw('disable-software-rasterizer');
}

// The UA string Chrome itself sends (only the major version is real). As the
// app-wide fallback it also covers what the CDP override below can't reach: the
// call window and the service worker, which used to say "WaLite/... Electron/...".
const UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  `Chrome/${process.versions.chrome.split('.')[0]}.0.0.0 Safari/537.36`;
app.userAgentFallback = UA;

Menu.setApplicationMenu(null); // no default menu, and none of its shortcuts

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

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function saveState() {
  if (!win || win.isDestroyed()) return;
  const s = {
    bounds: win.getNormalBounds(),
    maximized: win.isMaximized(),
    zoom: win.webContents.getZoomLevel(),
    displayPixels: Math.max(...screen.getAllDisplays()
      .map((d) => Math.round(d.size.width * d.size.height * d.scaleFactor ** 2))),
  };
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify(s));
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

// Chromium registers a tray icon only once, when it is created, so a panel that
// starts after WaLite (autostart at login) would never show it. If no tray service
// is running yet, create the icon again as soon as one appears.
function createTray(create) {
  const SERVICE = 'org.kde.StatusNotifierWatcher';
  execFile('gdbus', ['call', '--session', '--dest', 'org.freedesktop.DBus', '--object-path', '/org/freedesktop/DBus',
    '--method', 'org.freedesktop.DBus.NameHasOwner', SERVICE], (err, out) => {
    create();
    if (err || !out.includes('false')) return; // service is up, or no gdbus to ask
    const waiting = execFile('gdbus', ['wait', '--session', '--timeout', '600', SERVICE], (e) => {
      if (!e && !quitting) create();
    });
    app.on('will-quit', () => waiting.kill());
  });
}

// Screen sharing in calls. On Wayland the desktop's own dialog has already asked
// and returns one source; on X11 the choice is a menu of screens and windows.
async function chooseSharedScreen() {
  const sources = await desktopCapturer.getSources({
    types: ['screen', 'window'], thumbnailSize: { width: 0, height: 0 },
  });
  if (sources.length < 2) return sources[0];
  return new Promise((resolve) => {
    Menu.buildFromTemplate([
      { label: 'Share your screen', enabled: false },
      { type: 'separator' },
      ...sources.map((s) => ({ label: s.name || 'Untitled window', click: () => resolve(s) })),
      { type: 'separator' },
      { label: 'Cancel', click: () => resolve(undefined) },
      // A click is delivered around the time the menu closes, so let it win.
    ]).popup({ callback: () => setTimeout(resolve, 300) });
  });
}

// WhatsApp says nothing when a file is saved (in Chrome the browser does), so tell
// where it went. Files that finish together share one notification.
const finished = [];
let finishedTimer = null;
let finishedNotice = null; // keeps the click handler alive
function downloadFinished(file, ok) {
  finished.push({ file, ok });
  clearTimeout(finishedTimer);
  finishedTimer = setTimeout(() => {
    const files = finished.splice(0);
    const failed = files.filter((f) => !f.ok).length;
    const last = files[files.length - 1].file;
    const what = files.length === 1 ? path.basename(last) : `${files.length} files`;
    finishedNotice = new Notification({
      title: failed ? `Download failed: ${failed === files.length ? what : `${failed} of ${what}`}` : `Downloaded ${what}`,
      body: path.dirname(last),
      icon: ASSETS ? path.join(ASSETS, 'logo-128.png') : undefined,
      silent: true,
    });
    finishedNotice.on('click', () => shell.showItemInFolder(last));
    finishedNotice.show();
  }, 700);
}

// Every window, the call window included: WhatsApp's call window may open, any other
// popup or link leaving WhatsApp goes to the browser.
app.on('web-contents-created', (_e, wc) => {
  wc.setWindowOpenHandler(({ url }) => {
    if (isCallPopout(url)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          title: 'WhatsApp',
          backgroundColor: '#111b21',
          icon: ASSETS ? path.join(ASSETS, 'logo-256.png') : undefined,
        },
      };
    }
    openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (event, url) => {
    if (!isWhatsApp(url)) {
      event.preventDefault();
      openExternal(url);
    }
  });
});

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', showWindow);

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

    // persistent-storage: Chromium may otherwise evict the linked session when the disk fills up.
    const ALLOWED = ['media', 'display-capture', 'speaker-selection', 'notifications', 'persistent-storage',
      'clipboard-sanitized-write', 'fullscreen'];
    ses.setPermissionRequestHandler((wc, perm, cb, details) => {
      const ok = ALLOWED.includes(perm) && isWhatsApp((details && details.requestingUrl) || wc.getURL());
      if (!ok) console.error('walite: permission denied:', perm);
      cb(ok);
    });
    ses.setPermissionCheckHandler((_wc, perm, origin) => ALLOWED.includes(perm) && isWhatsApp(origin));
    ses.setDisplayMediaRequestHandler((request, callback) => {
      (isWhatsApp(request.securityOrigin) ? chooseSharedScreen() : Promise.resolve())
        .catch((e) => console.error('walite: screen sharing:', e.message))
        .then((source) => callback(source ? { video: source } : null));
    });

    const inFlight = new Set();
    ses.on('will-download', (_event, item) => {
      const file = uniquePath(app.getPath('downloads'), item.getFilename(), (p) => inFlight.has(p) || fs.existsSync(p));
      inFlight.add(file);
      item.setSavePath(file);
      item.once('done', (_e, result) => {
        inFlight.delete(file);
        if (result !== 'cancelled') downloadFinished(file, result === 'completed');
      });
    });

    const startHidden = env('WALITE_HIDDEN');
    win = new BrowserWindow({
      ...restoreBounds(state.bounds, screen.getAllDisplays().map((d) => d.workArea)),
      title: 'WhatsApp',
      backgroundColor: '#111b21', // no white flash before WhatsApp paints
      icon: ASSETS ? path.join(ASSETS, 'logo-256.png') : undefined,
      show: false,
      // Otherwise a window that starts in the tray counts as visible until it is
      // first shown: no throttling and no memory reclaim (preload.js).
      paintWhenInitiallyHidden: !startHidden,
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
      if (startHidden) win.once('show', () => win.maximize());
      else win.maximize();
    }
    if (!startHidden) win.show();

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

    const contextMenu = Menu.buildFromTemplate([
      { label: 'Show', click: showWindow },
      {
        label: 'Quit',
        click: () => {
          quitting = true;
          app.quit();
        },
      },
    ]);

    let currentUnreadCount = 0;
    const updateTray = () => {
      if (!tray) return;
      tray.setImage(createTrayIcon(currentUnreadCount));
      tray.setToolTip(currentUnreadCount > 0 ? `WhatsApp (${currentUnreadCount})` : 'WhatsApp');
    };
    createTray(() => {
      if (tray) tray.destroy();
      tray = new Tray(createTrayIcon(currentUnreadCount));
      updateTray();
      tray.setContextMenu(contextMenu);
      tray.on('click', () => {
        if (win.isVisible() && !win.isMinimized()) win.hide();
        else showWindow();
      });
    });

    // Web notification clicked (wrapped in preload.js) → bring window up.
    ipcMain.on('walite-focus', showWindow);

    win.on('close', (event) => {
      saveState();
      if (!quitting) {
        event.preventDefault();
        win.hide();
      }
    });

    win.on('page-title-updated', (event, title) => {
      event.preventDefault();
      const unreadCount = unreadFromTitle(title);
      const newTitle = unreadCount > 0 ? `(${unreadCount}) WhatsApp` : 'WhatsApp';
      win.setTitle(newTitle);

      if (unreadCount !== currentUnreadCount) {
        currentUnreadCount = unreadCount;
        updateTray();
        app.setBadgeCount(unreadCount);
      }
    });

    const wc = win.webContents;
    const zoomBy = (d) => {
      wc.setZoomLevel(d === 0 ? 0 : Math.min(4, Math.max(-3, wc.getZoomLevel() + d)));
      saveSoon();
    };
    wc.on('zoom-changed', (_e, direction) => zoomBy(direction === 'in' ? 0.5 : -0.5)); // Ctrl+wheel
    wc.on('before-input-event', (event, input) => {
      // Ctrl+Alt+... are WhatsApp's own shortcuts.
      if (input.type !== 'keyDown' || !(input.control || input.meta) || input.alt) return;
      const key = input.key.toLowerCase();
      if (key === 'q') {
        quitting = true;
        app.quit();
      } else if (key === 'r') {
        if (isWhatsApp(wc.getURL())) wc.reload();
        else boot(); // e.g. redirected away from WhatsApp Web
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

    // The CDP override needs a live renderer, so load a blank page first. A crash
    // cancels the boot it interrupts (bootId) and starts a new one after a delay:
    // loading a page while Chromium is still handling the crash aborts the whole app.
    let bootId = 0;
    const boot = async () => {
      const id = ++bootId;
      try {
        await wc.loadURL('about:blank');
        await preparePage(wc);
        await new Promise(setImmediate);
        if (id === bootId) await wc.loadURL(HOME_URL);
      } catch (e) {
        if (id === bootId) console.error('walite: load failed:', e.message);
      }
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
        wc.loadURL(HOME_URL).catch(() => {});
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
      bootId++;
      crashes.delay = nextCrashDelay(crashes, Date.now());
      console.error(`walite: renderer gone (${details.reason}); reloading in ${crashes.delay / 1000} s`);
      setTimeout(() => { if (!win.isDestroyed()) boot(); }, crashes.delay);
    });

    boot();
  });
}
