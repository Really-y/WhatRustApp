<div align="center">

<img src="assets/banner-v2.svg" alt="WhatRustApp: lean, fast WhatsApp desktop client for Linux" width="100%"/>

**WhatsApp Web, minus the bloat.** Voice & video calls, lower RAM, no Python, no bundled browser, and no unofficial protocol hacks.

[![License](https://img.shields.io/badge/license-AGPL--3.0%20%2B%20Commons%20Clause-0B1220?style=for-the-badge&labelColor=1B2433)](LICENSE)
![Platform](https://img.shields.io/badge/platform-Linux-10B981?style=for-the-badge&logo=linux&logoColor=white&labelColor=1B2433)
![Rust](https://img.shields.io/badge/Rust-WebKitGTK-D98552?style=for-the-badge&logo=rust&logoColor=white&labelColor=1B2433)
![Calls](https://img.shields.io/badge/calls-voice%20%26%20video-10B981?style=for-the-badge&logo=googlechrome&logoColor=white&labelColor=1B2433)

Built by **[Yusif Ezizov · Azedev](https://azedev.com)**

</div>

---

## ✨ Why WhatRustApp?

Most Linux WhatsApp wrappers ship a full browser engine plus a scripting runtime and grow past **1 GB** of RAM. WhatRustApp keeps the official WhatsApp Web experience and cuts the overhead:

- 🧠 **About half the RAM** of a typical wrapper while you use it
- 📞 **Voice & video calls** work in the main app
- 🛡️ **No ban risk from unofficial clients.** It loads the official `web.whatsapp.com`; there is no reverse-engineered protocol and no automation
- ⚡ **Fast while visible, frugal while hidden.** Full JIT when you use it; memory is reclaimed only while it sits in the tray
- 🔔 Native desktop notifications, also when a file has been downloaded. Clicking one brings the window up
- 🖥️ Separate call window and screen sharing (main app)
- 🔁 Self-healing: retries with backoff when started offline, reloads after a renderer crash (backing off 1 s → 60 s if it keeps crashing, so a broken driver can't spin the CPU)
- 🪟 Remembers window size, maximized state and zoom
- 🔴 Unread counter on the tray icon and as a badge
- 🪶 Tiny footprint: the main app is a few KB of JavaScript on your distro's shared Chromium runtime, and the lite app is a ~1.7 MB Rust binary

## 📊 Measured memory

Same account, 16 GB machine, PSS from `/proc/*/smaps_rollup`:

| Client | Calls | RAM, window in use | Long-running total (RAM + swap) |
|---|:---:|---|---|
| **WhatRustApp** `walite` (Chromium) | ✅ | **~680 MB** | not yet measured |
| **WhatRustApp Lite** `walite-lite` (Rust + WebKitGTK) | ❌ | **~470–700 MB** | not yet measured |
| ZapZap (Python + QtWebEngine) | ✅ | ~1250 MB average, 1740 MB peak | ~4.7 GB after 2 days (3.5 GB of it swapped) |

> Measurements are from one machine over a short period, with versions before 0.5.0. Your numbers will vary with account size and chat history.

**0.4.0 → 0.5.1**, measured with `bench/` (below) on the QR login page under Xvfb, one app at a time, median of two runs, total PSS of all the app's processes:

| | visible | hidden 1 min | hidden 5 min | shown again | CPU while hidden |
|---|---|---|---|---|---|
| `walite` 0.4.0 | 458 MB | 430 MB | 410 MB | 424 MB | 1.56 % of one core |
| `walite` 0.5.1 | **420 MB** | **392 MB** | **377 MB** | **390 MB** | **0.60 %** |
| `walite-lite` 0.4.0 | 382 MB | 373 MB | 370 MB | 372 MB | 0.45 % |
| `walite-lite` 0.5.1 | **372 MB** | **352 MB** | **350 MB** | **352 MB** | **0.37 %** |

**0.6.0**, same page and method with shorter waits (45 s visible, 45 s hidden), median of two runs that differed by at most 4 MB:

| `walite` | visible | hidden 45 s | started hidden (autostart), after 80 s |
|---|---|---|---|
| 0.5.1 on Electron 41 | 426 MB | 396 MB | 423 MB |
| 0.6.0 on Electron 41 | 426 MB | 396 MB | **370 MB** |
| 0.6.0 on Electron 44 | **404 MB** | **373 MB** | not measured |
| 0.6.0 on Electron 45 | **402 MB** | **374 MB** | **361 MB** (one run) |

Before 0.6.0, a window that started in the tray (`--autostart`) counted as visible for the page until it was first opened, so its memory was never reclaimed.

`walite`'s GPU process drops from 66 to 20 MB with software rendering, and `walite-lite`'s UI process from about 85 to 62 MB without the DMA-BUF renderer. The hidden CPU comes from the background clean-up schedule: with a 100 MB JavaScript heap injected into the page to stand in for a logged-in account, `walite` went from 6.2 % to 1.3 % of a core while hidden, and `walite-lite` (400 MB heap) from 1.05 % to 0.48 %, with the same memory. Logged in, both apps use more RAM; the savings should stay about the same in MB, because they come from processes that don't hold chat data.

### Software or GPU rendering

`walite` draws in software on normal screens and on the GPU when your largest screen has more than 6 million pixels. Software drawing keeps driver state out of memory, and this is what it costs (chat-like test page, Electron 41, 4-core virtual machine, CPU in % of one core):

| Window | Scrolling | Video, 40 % of the width | Video, whole window |
|---|---|---|---|
| 1100×760 | 60 fps, 20 % | 60 fps, 12 % | 60 fps, 25 % |
| 1920×1080 | 60 fps, 30 % | 60 fps, 16 % | 60 fps, 46 % |
| 2560×1440 | 60 fps, 47 % | 60 fps, 21 % | 60 fps, 68 % |
| 3840×2160 | **43 fps**, 108 % | 60 fps, 40 % | **17 fps**, 101 % |

Without a mouse or video moving, both use no CPU. The screen size is saved on exit, so on a 4K screen the GPU is used from the second start on. `WALITE_GPU=1` or `WALITE_GPU=0` decides it yourself; long video calls on a laptop are a good reason for `1`. The 33–38 MB saving was measured on a machine without a graphics card, where Chromium's GPU process ran a software OpenGL driver. With a real driver it will be a different number.

<details>
<summary>Tried and dropped (no gain, or a risk not worth it)</summary>

| Idea | Result |
|---|---|
| CDP `Memory.simulatePressureNotification` while hidden | same PSS as without it |
| V8 `--max-semi-space-size=4` / `--heap-growing-percent=30` | ±20 MB noise while hidden, +15 MB once shown again |
| `--in-process-gpu` | +13 MB |
| Disabling site isolation | still two renderers: the second one is WhatsApp's service worker |
| Booting from a `data:` or `file:` page so the page can join the service worker's process | still two renderers, no change |
| Network service inside the main process (`NetworkServiceInProcess2`) | −10 MB, but a network-stack crash would then take the whole app down instead of being restarted |
| `--enable-low-end-device-mode` | −10…15 MB, with smaller rendering caches and unknown cost to scrolling and calls |
| V8 `--optimize-for-size` | no change |
| Bypassing the service worker | −55…75 MB, but WhatsApp's offline and push handling run in it, so not safe |
| `MALLOC_ARENA_MAX=2`, `JSC_smallHeapGrowthFactor=1.3` (lite) | +17…24 MB |
| No EGL vendor for WebKit (lite) | WebKitGTK 2.52 aborts without EGL |
| Calling `WTF::releaseFastMallocFreeMemory` while hidden (lite) | no change: WebKit's allocator already returns freed pages |

</details>

## 🧩 Two flavours

| | `walite` (main) | `walite-lite` |
|---|---|---|
| Engine | System Chromium (Electron 41 or newer) | System WebKitGTK 4.1, written in Rust |
| Voice / video calls | ✅ | ❌ (Arch's WebKitGTK is built without WebRTC) |
| Voice notes, media, notifications | ✅ | ✅ (voice notes and video need GStreamer plugins, see *Install*) |
| Best for | Everyday use, calls | Messaging only, smallest footprint |

## 🚀 Install (Arch / CachyOS / Manjaro)

```bash
# main app runtime (always the current version; walite picks the newest one installed)
sudo pacman -S electron
# only needed for walite-lite; the GStreamer plugins play voice notes and video
sudo pacman -S webkit2gtk-4.1 gtk3 rust gst-plugins-base gst-plugins-good gst-libav

git clone https://github.com/Really-y/WhatRustApp.git
cd WhatRustApp
./install.sh                # installs walite + walite-lite into ~/.local
./install.sh --lite-only    # only walite-lite (no Electron needed)
./install.sh --main-only    # only walite (no Rust toolchain needed)
./install.sh --autostart    # also start hidden in the tray at login
./install.sh --uninstall
```

`walite` looks for the newest `electronNN` (or `electron`) on every start, so it keeps working when your distro replaces one version with the next. Electron 41, which earlier versions of WhatRustApp asked for, no longer gets security fixes: install `electron` and WaLite switches to it by itself. Tested with Electron 41, 44 and 45.

Other distros: point the installer at any Electron 41 or newer with `ELECTRON=/path/to/electron ./install.sh --main-only`; it then always uses that one. `walite-lite` needs the WebKitGTK 4.1 and GTK3 development packages (Debian/Ubuntu: `libwebkit2gtk-4.1-dev libgtk-3-dev`; Fedora: `webkit2gtk4.1-devel gtk3-devel`).

Launch **WaLite** from your app menu, or run `walite`. Scan the QR code once with your phone (**WhatsApp → Linked devices → Link a device**).

## ⌨️ Usage

| Action | How |
|---|---|
| Hide to tray | Close the window. Messages keep arriving |
| Show / hide | Left-click the tray icon |
| Quit | Tray → **Quit**, or `Ctrl+Q` |
| Reload | `Ctrl+R` |
| Zoom in / out / reset | `Ctrl` + `+` / `-` / `0`, or `Ctrl` + mouse wheel |
| Copy, paste, open link | Right-click (main app) |
| Start hidden | `WALITE_HIDDEN=1 walite` |

### Environment variables

**`walite` (main)**
- `WALITE_HIDDEN=1`: start in the tray
- `WALITE_GPU=1` / `WALITE_GPU=0`: always or never render on the GPU. By default WaLite renders in software, which uses less memory, unless your largest screen has more than 6 million pixels (4K); see *Software or GPU rendering*
- `ELECTRON=<binary>`: use this Electron instead of the newest installed one
- `WALITE_NO_CALL_FLAG=1`: don't force-enable web calling (see *How it works*); you get calls only if WhatsApp has enabled them for your account
- `WALITE_NO_UA_HINTS=1`: don't override Client Hints (`navigator.userAgentData`) to report Google Chrome
- `WALITE_SPELLCHECK=1`: enable spell checking with suggestions in the right-click menu (off by default: hunspell in the renderer costs RAM)

**`walite-lite`**
- `WALITE_MEM_LIMIT=<MB>`: web-process memory pressure limit (default `1200`, accepted range 400–16384)
- `WALITE_GPU=1`: enable GPU acceleration (about +200 MB). Without it the WebKit DMA-BUF renderer is also turned off (`WEBKIT_DISABLE_DMABUF_RENDERER=1`, about 20 MB less), unless you set that variable yourself
- `WALITE_WEBGL=1`: enable WebGL (off by default; WhatsApp does not need it)
- `WALITE_NO_CALLS=1`: disable WebRTC
- `WALITE_NO_BG_GC=1`: disable background reclaim (the JS GC and the memory-cache clearing while hidden)
- `WALITE_USER_AGENT=<string>`: report another browser to WhatsApp. By default the page sees what WebKitGTK itself reports to WhatsApp, Safari on a Mac, which is why it may offer you the Mac app
- `WALITE_HIDDEN=1`, `WALITE_DEVTOOLS=1`, `WALITE_DEBUG=1`
- `JSC_useJIT=0`: lower background RAM (~440 MB) at the cost of UI speed

Data lives in `~/.local/share/walite-chromium` (main) and `~/.local/share/walite` / `~/.cache/walite` (lite).

## 🏗️ How it works

```mermaid
flowchart LR
    U([You]) --> W[walite window]
    W -- visible --> F[Full JIT<br/>software rendering, GPU on 4K]
    W -- hidden in tray --> G[Full GC + cache clear<br/>after hiding, then every 5–30 min]
    W --> T[Tray icon<br/>unread dot + badge]
    W --> N[Desktop notifications]
    W --> WA[(web.whatsapp.com<br/>official client)]
```

- **Main app** (`chromium-proto/`): a single page renderer with site-isolation extras and spare renderers turned off, software rendering, unused Chromium features (media keys, translate, background networking, …) disabled, spell checking off, and a roomy V8 heap so the UI doesn't stall on GC. A preload script runs a full GC and drops the renderer's memory cache 15 s after the window is hidden and then every 30 minutes; nothing runs while the window is shown. (It used to do this every minute; that freed nothing more, since V8 shrinks a hidden page's heap by itself, and cost 3–5 % of a core with a large heap.) Only `web.whatsapp.com` may use the microphone, camera, screen and notifications; any other link opens in your browser (`http(s)`, `mailto`, `tel` only).
- **Calls**: WhatsApp Web shows the call buttons only when the server-sent experiment flag `enable_web_calling` is on, and it is still rolling out per account (the official Windows app is always enabled). `walite` reports that one flag as `true` on the client side. It does not touch the protocol or any other setting, but it is a local change to WhatsApp Web's behaviour: calls may break if WhatsApp changes its code, and you use it at your own risk. Set `WALITE_NO_CALL_FLAG=1` to turn it off.
- **Lite app** (`src/`, `ext/`): GTK3 + WebKitGTK in Rust, with a document-viewer cache model, tuned memory-pressure thresholds and a pure-Rust StatusNotifier tray (`ksni`). A tiny WebKit web-process extension (`libwalite_ext.so`) forces a full JavaScriptCore GC right after the window is hidden and then every 5 minutes while it stays hidden (JavaScriptCore doesn't shrink a hidden page's heap on its own, but a GC every minute tripled the idle CPU use), and the app clears WebKit's in-memory resource cache every minute while hidden (the disk cache is kept, so nothing is downloaded again). WebGL and WebKit's DMA-BUF renderer are off unless `WALITE_GPU=1`.
- **Crash recovery**: both apps reload WhatsApp when the page's process dies, after 1 s the first time and twice as long after each crash that follows within a minute (up to 60 s), so a driver or engine bug that crashes on every load costs a reload a minute instead of a busy loop.

## 📏 Measure it yourself

```bash
python3 bench/mem.py                  # PSS, heap and CPU time of every walite / walite-lite process
python3 bench/mem.py --json           # the same as one JSON line, for scripts
```

`bench/scenario.sh` runs one flavour on a private headless display (Xvfb + openbox + a tray watcher), hides and shows it through the real tray click, and appends a JSON line per sample; `bench/summarize.py` turns those lines into medians and the CPU used while hidden. Run one app at a time: shared library pages are split between every process that maps them, so two copies of Electron or WebKit running side by side each look smaller than they are.

```bash
# PROFILE becomes $HOME for the run: an empty directory measures the QR login page,
# a copy of your ~/.local/share/walite* data measures your own account
PROFILE=/tmp/wa-bench bench/scenario.sh lite results.jsonl my-change
PROFILE=/tmp/wa-bench ELECTRON=electron bench/scenario.sh electron results.jsonl my-change
python3 bench/summarize.py results.jsonl --procs
```

## 🛠️ Build from source

```bash
cargo build --release --workspace     # walite-lite + its WebKit extension
cargo test --workspace                # Rust unit tests
node --test tests/js/*.test.js        # JavaScript unit tests
# run the real apps headless and check hidden start, tray, call window, downloads, ...
ELECTRON=electron LITE_BIN=target/release/walite tests/smoke.sh
chromium-proto/launch.sh              # run the main app straight from the repo
```

## ⚠️ Disclaimer

WhatRustApp is an independent project. It is **not affiliated with, endorsed by, or sponsored by WhatsApp or Meta**. "WhatsApp" is a trademark of its respective owner. The app only displays the official WhatsApp Web site, and you are responsible for following WhatsApp's Terms of Service.

## 📜 License

**[GNU AGPL-3.0](https://www.gnu.org/licenses/agpl-3.0.html) with the [Commons Clause](https://commonsclause.com/) License Condition v1.0** © 2026 Yusif Ezizov · Azedev

- ✅ Use, study, share and modify it freely, keeping the copyright and **attribution** to Yusif Ezizov · Azedev
- 🔁 Modified versions, including ones offered over a network, must be released under the **same license, with source code**
- 🚫 **No selling.** You may not sell the software, or a paid product, hosting or support service whose value comes substantially from it

Because of the Commons Clause this is a *source-available* license, not an OSI "open source" one. See [LICENSE](LICENSE) for the full legal text. For commercial licensing, contact [Azedev](https://azedev.com).

---

<div align="center">

Made with 🦀 and ☕ by **[Azedev](https://azedev.com)**

</div>
