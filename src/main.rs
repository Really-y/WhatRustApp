//! WaLite — lightweight WhatsApp Web wrapper (GTK3 + WebKitGTK).
//!
//! Uses the official web.whatsapp.com (no unofficial protocol → no ban risk),
//! with WebKitGTK tuned for low memory instead of a bundled Chromium.

mod tray;

use std::cell::{Cell, RefCell};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use gtk::prelude::*;
use gtk::{gdk, gio, glib};
use webkit2gtk::{
    CacheModel, CookieManagerExt, CookiePersistentStorage, DeviceInfoPermissionRequest, DownloadExt,
    HardwareAccelerationPolicy, LoadEvent, MemoryPressureSettings, NavigationPolicyDecision,
    NavigationPolicyDecisionExt, NavigationType, NetworkError, NotificationExt,
    NotificationPermissionRequest, PermissionRequestExt, PolicyDecisionExt, PolicyDecisionType,
    PolicyError, ResponsePolicyDecision, ResponsePolicyDecisionExt, SecurityOrigin, SettingsExt,
    URIRequestExt,
    UserMediaPermissionRequest, WebContext, WebContextExt, WebProcessTerminationReason, WebView,
    WebViewExt, WebsiteDataManager, WebsiteDataManagerExt, WebsiteDataManagerExtManual,
    WebsiteDataTypes,
};

const APP_ID: &str = "az.walite.WaLite";
const HOME_URL: &str = "https://web.whatsapp.com/";

/// Web-process memory limit in MB (WebKit starts releasing caches and running
/// GC well below this). Override with WALITE_MEM_LIMIT=<MB>.
/// Measured: WhatsApp needs ~500 MB live; a lower limit keeps WebKit in
/// permanent "critical" mode (cache purge + GC every poll) and makes the UI janky.
const DEFAULT_MEM_LIMIT_MB: u32 = 1200;

/// While the window is hidden, drop WebKit's in-memory resource cache (decoded
/// images, scripts) this often. The disk cache is kept, so nothing is re-downloaded.
const HIDDEN_CACHE_CLEAR_SECS: u32 = 60;
/// Started in the tray (WALITE_HIDDEN) but no panel shows the icon after this long:
/// show the window, or nothing on the desktop could.
const TRAY_WAIT_SECS: u32 = 60;
const DEFAULT_SIZE: (i32, i32) = (1100, 760);
const ZOOM_RANGE: (f64, f64) = (0.5, 3.0);

pub enum Cmd {
    Toggle,
    Show,
    Quit,
}

fn env_u32(name: &str) -> Option<u32> {
    std::env::var(name).ok()?.trim().parse().ok()
}

fn env_flag(name: &str) -> bool {
    matches!(std::env::var(name).as_deref(), Ok("1") | Ok("true") | Ok("yes"))
}

fn dirs() -> (PathBuf, PathBuf) {
    let data = glib::user_data_dir().join("walite");
    let cache = glib::user_cache_dir().join("walite");
    let _ = std::fs::create_dir_all(&data);
    let _ = std::fs::create_dir_all(&cache);
    (data, cache)
}

fn memory_settings(limit_mb: u32) -> MemoryPressureSettings {
    let mut s = MemoryPressureSettings::new();
    s.set_memory_limit(limit_mb);
    // Release caches from ~1/3 of the limit (≈400 MB), get aggressive at 80%,
    // never kill the process. Order matters: WebKit rejects a conservative
    // threshold >= the current strict one (default 0.5), so set strict first.
    // (Earlier builds asked for 0.6 conservative before raising strict; the call
    // was rejected and WebKit's default 0.33 applied, which is what the README
    // numbers were measured with, so that value is kept explicitly.)
    s.set_strict_threshold(0.8);
    s.set_conservative_threshold(0.33);
    s.set_kill_threshold(0.0);
    s.set_poll_interval(30.0);
    s
}

fn build_context() -> WebContext {
    let (data, cache) = dirs();
    // Below ~400 MB WebKit would sit in permanent "critical" mode (see above).
    let limit = env_u32("WALITE_MEM_LIMIT")
        .unwrap_or(DEFAULT_MEM_LIMIT_MB)
        .clamp(400, 16384);

    // Network process limit (static, must be set before the manager exists).
    WebsiteDataManager::set_memory_pressure_settings(&mut memory_settings(limit.min(256)));

    let manager = WebsiteDataManager::builder()
        .base_data_directory(data.to_string_lossy().to_string())
        .base_cache_directory(cache.to_string_lossy().to_string())
        .build();
    if let Some(cookies) = manager.cookie_manager() {
        cookies.set_persistent_storage(
            &data.join("cookies.sqlite").to_string_lossy(),
            CookiePersistentStorage::Sqlite,
        );
    }

    let ctx = WebContext::builder()
        .website_data_manager(&manager)
        .memory_pressure_settings(&memory_settings(limit))
        .build();
    // Single-page app: no back/forward or page caching needed.
    ctx.set_cache_model(CacheModel::DocumentViewer);
    ctx.set_spell_checking_enabled(false);

    // Background-GC extension (libwalite_ext.so), see ext/src/lib.rs.
    ctx.connect_initialize_web_extensions(|ctx| match extension_dir() {
        Some(dir) => ctx.set_web_extensions_directory(&dir.to_string_lossy()),
        None => eprintln!("walite: libwalite_ext.so not found; background GC disabled"),
    });

    // Re-grant notification permission on every start so Notification.permission
    // is "granted" without a prompt.
    ctx.connect_initialize_notification_permissions(|ctx| {
        let origin = SecurityOrigin::new("https", "web.whatsapp.com", 0);
        ctx.initialize_notification_permissions(&[&origin], &[]);
    });

    // Names handed out in this run: two downloads that start together must not both
    // find the same name free.
    let taken = Rc::new(RefCell::new(HashSet::<PathBuf>::new()));
    ctx.connect_download_started(move |_, download| {
        let saved = Rc::new(RefCell::new(None::<PathBuf>));
        download.connect_decide_destination({
            let (saved, taken) = (saved.clone(), taken.clone());
            move |d, suggested| {
                let dir = glib::user_special_dir(glib::UserDirectory::Downloads)
                    .unwrap_or_else(glib::home_dir);
                let mut taken = taken.borrow_mut();
                let path = unique_path(&dir, suggested, |p| taken.contains(p) || p.exists());
                taken.insert(path.clone());
                d.set_destination(&path.to_string_lossy());
                saved.replace(Some(path));
                true
            }
        });
        // Emitted after "failed" too, but then the destination is already gone.
        let taken = taken.clone();
        download.connect_finished(move |_| {
            let Some(path) = saved.take() else { return };
            taken.borrow_mut().remove(&path);
            if path.exists() {
                notify_downloaded(&path);
            }
        });
    });
    ctx
}

/// WhatsApp says nothing when a file is saved (in a browser, the browser does), so
/// tell where it went. The fixed id makes a newer notification replace the last one.
fn notify_downloaded(path: &Path) {
    let Some(app) = gio::Application::default() else { return };
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    let n = gio::Notification::new(&format!("Downloaded {name}"));
    n.set_body(path.parent().map(|d| d.to_string_lossy()).as_deref());
    app.send_notification(Some("download"), &n);
}

/// A path in `dir` for `suggested` that is not taken yet: "a.pdf", then
/// "a (1).pdf", "a (2).pdf", ... Only the file name is used, so a suggested name
/// cannot escape `dir`.
fn unique_path(dir: &Path, suggested: &str, taken: impl Fn(&Path) -> bool) -> PathBuf {
    let name = Path::new(suggested)
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty() && *n != "." && *n != "..")
        .unwrap_or("whatsapp-download");
    let (stem, ext) = match name.rfind('.') {
        Some(i) if i > 0 => name.split_at(i),
        _ => (name, ""),
    };
    let mut path = dir.join(name);
    let mut i = 1;
    while taken(&path) {
        path = dir.join(format!("{stem} ({i}){ext}"));
        i += 1;
    }
    path
}

/// Directory holding libwalite_ext.so: next to the binary (cargo builds) or
/// in ../lib/walite (installed layout).
fn extension_dir() -> Option<PathBuf> {
    const LIB: &str = "libwalite_ext.so";
    let exe_dir = std::env::current_exe().ok()?.parent()?.to_path_buf();
    [exe_dir.join("../lib/walite"), exe_dir]
        .into_iter()
        .find(|d| d.join(LIB).is_file())
}

/// Only WhatsApp Web itself: other WhatsApp sites (faq., www., ...) open in the
/// browser, because the window has no back button to return from them.
fn is_whatsapp(uri: &str) -> bool {
    uri.strip_prefix("https://web.whatsapp.com")
        .is_some_and(|rest| rest.is_empty() || rest.starts_with(['/', '?', '#']))
}

/// Links the page may follow by itself (blob: and data: are its own files).
fn stays_in_window(uri: &str) -> bool {
    is_whatsapp(uri) || ["blob:", "about:", "data:"].iter().any(|s| uri.starts_with(s))
}

/// Schemes that may be handed to the desktop. Chat content is untrusted, so
/// file:, custom and app schemes are never passed to xdg-open.
fn is_safe_external(uri: &str) -> bool {
    let lower = uri.get(..8).unwrap_or(uri).to_ascii_lowercase();
    ["https://", "http://", "mailto:", "tel:"].iter().any(|p| lower.starts_with(p))
}

fn open_external(uri: &str) {
    if !is_safe_external(uri) {
        eprintln!("walite: refusing to open {uri}");
        return;
    }
    if let Err(e) = gio::AppInfo::launch_default_for_uri(uri, None::<&gio::AppLaunchContext>) {
        eprintln!("walite: cannot open {uri}: {e}");
    }
}

fn build_webview(ctx: &WebContext) -> WebView {
    let webview = WebView::with_context(ctx);
    if let Some(s) = WebViewExt::settings(&webview) {
        // WebKit has a built-in quirk for whatsapp.com that reports Safari on a Mac
        // and overrides any user agent set here. Keep it: WhatsApp then uses the
        // code it tests on WebKit. Without the quirk the page sees Safari on Linux,
        // which WhatsApp accepts but has a broken shortcut table for: a plain "N"
        // typed in a message would open a new chat.
        if let Ok(ua) = std::env::var("WALITE_USER_AGENT") {
            s.set_enable_site_specific_quirks(false);
            s.set_user_agent(Some(&ua));
        }
        s.set_enable_page_cache(false);
        s.set_enable_back_forward_navigation_gestures(false);
        s.set_enable_html5_local_storage(true);
        s.set_enable_html5_database(true);
        s.set_enable_media_stream(true); // voice notes, calls (mic/camera)
        // WhatsApp does not need WebGL; without GPU it would be a software
        // (llvmpipe) context in the web process. WALITE_WEBGL=1 re-enables it.
        s.set_enable_webgl(env_flag("WALITE_WEBGL"));
        // Voice/video calls need WebRTC. WALITE_NO_CALLS=1 turns it off.
        s.set_enable_webrtc(!env_flag("WALITE_NO_CALLS"));
        s.set_enable_developer_extras(env_flag("WALITE_DEVTOOLS"));
        s.set_hardware_acceleration_policy(if env_flag("WALITE_GPU") {
            HardwareAccelerationPolicy::Always
        } else {
            HardwareAccelerationPolicy::Never
        });
    }

    webview.connect_permission_request(|wv, req| {
        // Microphone, camera and notifications, for WhatsApp Web only.
        if wv.uri().is_some_and(|u| is_whatsapp(&u))
            && (req.is::<NotificationPermissionRequest>()
                || req.is::<UserMediaPermissionRequest>()
                || req.is::<DeviceInfoPermissionRequest>())
        {
            req.allow();
        } else {
            req.deny();
        }
        true
    });

    webview.connect_decide_policy(|_, decision, kind| match kind {
        PolicyDecisionType::NavigationAction | PolicyDecisionType::NewWindowAction => {
            let Some(nav) = decision.downcast_ref::<NavigationPolicyDecision>() else {
                return false;
            };
            let Some(action) = nav.navigation_action() else { return false };
            let Some(uri) = action.request().and_then(|r| r.uri()) else { return false };
            // A file dropped outside the chat would replace WhatsApp with the file.
            if uri.starts_with("file:") {
                decision.ignore();
                return true;
            }
            let user_link = action.navigation_type() == NavigationType::LinkClicked;
            if kind == PolicyDecisionType::NewWindowAction || (user_link && !stays_in_window(&uri)) {
                if !uri.starts_with("blob:") {
                    open_external(&uri);
                }
                decision.ignore();
                return true;
            }
            false
        }
        PolicyDecisionType::Response => {
            if let Some(r) = decision.downcast_ref::<ResponsePolicyDecision>() {
                if !r.is_mime_type_supported() {
                    decision.download();
                    return true;
                }
            }
            false
        }
        _ => false,
    });

    webview
}

fn unread_from_title(title: &str) -> u32 {
    title
        .strip_prefix('(')
        .and_then(|t| t.split_once(')'))
        .and_then(|(n, _)| n.trim().parse().ok())
        .unwrap_or(0)
}

fn present(window: &gtk::ApplicationWindow) {
    window.show_all();
    window.present();
}

/// Window size, maximized flag and zoom, kept in a one-line text file.
#[derive(Clone, Copy, Debug, PartialEq)]
struct WinState {
    width: i32,
    height: i32,
    maximized: bool,
    zoom: f64,
}

impl Default for WinState {
    fn default() -> Self {
        WinState { width: DEFAULT_SIZE.0, height: DEFAULT_SIZE.1, maximized: false, zoom: 1.0 }
    }
}

impl WinState {
    fn parse(s: &str) -> Option<Self> {
        let mut it = s.split_whitespace();
        let st = WinState {
            width: it.next()?.parse().ok()?,
            height: it.next()?.parse().ok()?,
            maximized: it.next()? == "1",
            zoom: it.next()?.parse().ok()?,
        };
        let sane = st.width >= 300 && st.height >= 300 && st.zoom.is_finite();
        sane.then(|| WinState { zoom: st.zoom.clamp(ZOOM_RANGE.0, ZOOM_RANGE.1), ..st })
    }

    fn serialize(&self) -> String {
        format!("{} {} {} {}\n", self.width, self.height, u8::from(self.maximized), self.zoom)
    }

    fn file() -> PathBuf {
        dirs().0.join("window-state")
    }

    fn load() -> Self {
        std::fs::read_to_string(Self::file())
            .ok()
            .and_then(|s| Self::parse(&s))
            .unwrap_or_default()
    }

    fn save(&self) {
        if let Err(e) = std::fs::write(Self::file(), self.serialize()) {
            eprintln!("walite: cannot save window state: {e}");
        }
    }
}

fn build_ui(app: &gtk::Application) {
    let ctx = build_context();
    let webview = build_webview(&ctx);
    let state = WinState::load();

    let window = gtk::ApplicationWindow::new(app);
    window.set_title("WhatsApp");
    window.set_default_size(state.width, state.height);
    if state.maximized {
        window.maximize();
    }
    webview.set_zoom_level(state.zoom);
    window.set_icon(Some(&tray::app_pixbuf(0)));
    window.add(&webview);

    // Track the un-maximized size so a maximized window restores to it.
    let normal_size = Rc::new(Cell::new((state.width, state.height)));
    {
        let normal_size = normal_size.clone();
        window.connect_configure_event(move |w, _| {
            if !w.is_maximized() {
                normal_size.set(w.size());
            }
            false
        });
    }
    let save_state = {
        let window = window.clone();
        let webview = webview.clone();
        move || {
            let (width, height) = normal_size.get();
            WinState { width, height, maximized: window.is_maximized(), zoom: webview.zoom_level() }
                .save();
        }
    };
    app.connect_shutdown({
        let save_state = save_state.clone();
        move |_| save_state()
    });

    install_recovery(&webview);
    if !env_flag("WALITE_NO_BG_GC") {
        install_hidden_cache_clear(&ctx, &window);
    }

    let (tx, rx) = async_channel::unbounded::<Cmd>();
    let tray = tray::spawn(tx);
    // Keep the app alive while the window is hidden in the tray.
    std::mem::forget(app.hold());

    // Unread counter from the page title "(3) WhatsApp".
    {
        let tray = tray.clone();
        let window = window.clone();
        let last = Rc::new(Cell::new(u32::MAX));
        webview.connect_title_notify(move |wv| {
            let title = wv.title().map(|t| t.to_string()).unwrap_or_default();
            let n = unread_from_title(&title);
            if n != last.get() {
                last.set(n);
                window.set_title(if n > 0 { &title } else { "WhatsApp" });
                window.set_icon(Some(&tray::app_pixbuf(n)));
                tray.set_unread(n);
            }
        });
    }

    {
        let window = window.clone();
        webview.connect_show_notification(move |_, n| {
            let window = window.clone();
            n.connect_clicked(move |_| present(&window));
            false // let WebKit show the desktop notification
        });
    }

    // Close → hide to tray (keeps receiving messages). Without a tray, quit.
    window.connect_delete_event({
        let (app, tray) = (app.clone(), tray.clone());
        move |w, _| {
            save_state();
            if tray.is_shown() {
                w.hide();
            } else {
                app.quit();
            }
            glib::Propagation::Stop
        }
    });

    // Ctrl+Q quits, Ctrl+R reloads, Ctrl +/-/0 and Ctrl+wheel zoom.
    webview.add_events(gdk::EventMask::SCROLL_MASK | gdk::EventMask::SMOOTH_SCROLL_MASK);
    webview.connect_scroll_event(|wv, ev| {
        if !ev.state().contains(gdk::ModifierType::CONTROL_MASK) {
            return glib::Propagation::Proceed;
        }
        let steps = match ev.direction() {
            gdk::ScrollDirection::Up => 1.0,
            gdk::ScrollDirection::Down => -1.0,
            _ => -ev.delta().1,
        };
        wv.set_zoom_level((wv.zoom_level() + 0.1 * steps).clamp(ZOOM_RANGE.0, ZOOM_RANGE.1));
        glib::Propagation::Stop
    });
    {
        let app = app.clone();
        let webview = webview.clone();
        window.connect_key_press_event(move |_, ev| {
            use gdk::keys::constants as k;
            // Ctrl+Alt+... are WhatsApp's own shortcuts.
            let mods = ev.state() & (gdk::ModifierType::CONTROL_MASK | gdk::ModifierType::MOD1_MASK);
            if mods != gdk::ModifierType::CONTROL_MASK {
                return glib::Propagation::Proceed;
            }
            let key = ev.keyval();
            let zoom = |z: f64| webview.set_zoom_level(z.clamp(ZOOM_RANGE.0, ZOOM_RANGE.1));
            if key == k::q || key == k::Q {
                app.quit();
            } else if key == k::r || key == k::R {
                if webview.uri().is_some_and(|u| is_whatsapp(&u)) {
                    webview.reload();
                } else {
                    webview.load_uri(HOME_URL); // e.g. redirected away from WhatsApp Web
                }
            } else if key == k::plus || key == k::equal || key == k::KP_Add {
                zoom(webview.zoom_level() + 0.1);
            } else if key == k::minus || key == k::KP_Subtract {
                zoom(webview.zoom_level() - 0.1);
            } else if key == k::_0 || key == k::KP_0 {
                zoom(1.0);
            } else {
                return glib::Propagation::Proceed;
            }
            glib::Propagation::Stop
        });
    }

    {
        let app = app.clone();
        let window = window.clone();
        glib::MainContext::default().spawn_local(async move {
            while let Ok(cmd) = rx.recv().await {
                match cmd {
                    Cmd::Toggle if window.is_visible() && window.is_active() => window.hide(),
                    Cmd::Toggle | Cmd::Show => present(&window),
                    Cmd::Quit => app.quit(),
                }
            }
        });
    }

    webview.load_uri(HOME_URL);
    if env_flag("WALITE_HIDDEN") {
        webview.show();
        let window = window.clone();
        glib::timeout_add_seconds_local_once(TRAY_WAIT_SECS, move || {
            if !tray.is_shown() && !window.is_visible() {
                present(&window);
            }
        });
    } else {
        window.show_all();
    }
}

/// Keeps WhatsApp loaded without user action:
/// - started offline (e.g. at login before Wi-Fi is up): retry with backoff,
///   2 s doubling to 60 s, instead of leaving an error page until Ctrl+R;
/// - web process crashed or was killed for exceeding the memory limit: reload.
fn install_recovery(webview: &WebView) {
    const FIRST_RETRY_SECS: u32 = 2;
    let delay = Rc::new(Cell::new(FIRST_RETRY_SECS));
    let pending = Rc::new(Cell::new(false));
    let failed = Rc::new(Cell::new(false));
    {
        let (delay, pending, failed) = (delay.clone(), pending.clone(), failed.clone());
        webview.connect_load_failed(move |wv, _, uri, err| {
            failed.set(true);
            // Offline errors come from GIO/libsoup (e.g. "Network is unreachable"),
            // not WebKit's NetworkError domain, so retry on anything except a load
            // we cancelled or that a policy decision (e.g. a download) replaced.
            let cancelled = err.kind::<NetworkError>() == Some(NetworkError::Cancelled)
                || err.kind::<PolicyError>().is_some();
            if !cancelled && is_whatsapp(uri) && !pending.get() {
                let secs = delay.get();
                eprintln!("walite: {err}; retrying in {secs} s");
                pending.set(true);
                delay.set((secs * 2).min(60));
                let (wv, pending, failed) = (wv.clone(), pending.clone(), failed.clone());
                glib::timeout_add_seconds_local_once(secs, move || {
                    pending.set(false);
                    failed.set(false);
                    wv.load_uri(HOME_URL);
                });
            }
            false // still show WebKit's error page meanwhile
        });
    }
    // Reset the backoff only after a load that really succeeded. `failed` is
    // cleared only when a retry starts, because WebKit then loads its error page
    // under the failed URL as a second, successful load.
    webview.connect_load_changed(move |wv, ev| {
        if ev == LoadEvent::Finished && !failed.get() && wv.uri().is_some_and(|u| is_whatsapp(&u)) {
            delay.set(FIRST_RETRY_SECS);
        }
    });
    let crash_backoff = RefCell::new(CrashBackoff::default());
    webview.connect_web_process_terminated(move |wv, reason| {
        if reason == WebProcessTerminationReason::TerminatedByApi {
            return;
        }
        let secs = crash_backoff.borrow_mut().next_delay(std::time::Instant::now());
        eprintln!("walite: web process terminated ({reason:?}); reloading in {secs} s");
        let wv = wv.clone();
        glib::timeout_add_seconds_local_once(secs, move || wv.load_uri(HOME_URL));
    });
}

/// Delay before reloading after a crash. A crash that keeps coming back right
/// after each reload (e.g. a WebKit bug hit by the page) must not turn into a
/// busy crash/reload loop: crashes less than a minute apart double the delay,
/// 1 s up to 60 s; a quiet minute resets it.
#[derive(Default)]
struct CrashBackoff {
    last: Option<std::time::Instant>,
    delay: u32,
}

impl CrashBackoff {
    fn next_delay(&mut self, now: std::time::Instant) -> u32 {
        let recent = self.last.is_some_and(|t| now.duration_since(t).as_secs() < 60);
        self.delay = if recent { (self.delay * 2).clamp(1, 60) } else { 1 };
        self.last = Some(now);
        self.delay
    }
}

/// While the window is hidden, periodically drop the web process's in-memory
/// resource cache (the Chromium build does the same with webFrame.clearCache()).
fn install_hidden_cache_clear(ctx: &WebContext, window: &gtk::ApplicationWindow) {
    let Some(manager) = ctx.website_data_manager() else { return };
    let window = window.downgrade();
    glib::timeout_add_seconds_local(HIDDEN_CACHE_CLEAR_SECS, move || {
        let Some(window) = window.upgrade() else { return glib::ControlFlow::Break };
        if !window.is_visible() {
            manager.clear(
                WebsiteDataTypes::MEMORY_CACHE,
                glib::TimeSpan(0), // 0 = everything, regardless of age
                None::<&gio::Cancellable>,
                |r| {
                    if let Err(e) = r {
                        eprintln!("walite: memory cache clear failed: {e}");
                    }
                },
            );
        }
        glib::ControlFlow::Continue
    });
}

/// Memory tuning that WebKit reads from the environment. It is set before GTK
/// or WebKit start any thread or child process (the web and network processes
/// inherit it). A value the user already exported always wins.
fn tune_environment() {
    fn set_default(key: &str, value: &str) {
        if std::env::var_os(key).is_none() {
            std::env::set_var(key, value);
        }
    }
    if !env_flag("WALITE_GPU") {
        // The DMA-BUF renderer only serves accelerated compositing, which is off
        // without WALITE_GPU. Skipping it keeps GBM/EGL buffer state out of the
        // UI process (measured: about -20 MB).
        set_default("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
}

fn main() -> glib::ExitCode {
    tune_environment();
    let app = gtk::Application::new(Some(APP_ID), gio::ApplicationFlags::empty());
    app.connect_activate(|app| match app.windows().first() {
        Some(w) => {
            w.show_all();
            w.present();
        }
        None => build_ui(app),
    });
    app.run()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unread_count_from_title() {
        assert_eq!(unread_from_title("(3) WhatsApp"), 3);
        assert_eq!(unread_from_title("( 12 ) WhatsApp"), 12);
        assert_eq!(unread_from_title("WhatsApp"), 0);
        assert_eq!(unread_from_title("(x) WhatsApp"), 0);
        assert_eq!(unread_from_title(""), 0);
    }

    #[test]
    fn whatsapp_hosts() {
        assert!(is_whatsapp("https://web.whatsapp.com"));
        assert!(is_whatsapp("https://web.whatsapp.com/"));
        assert!(is_whatsapp("https://web.whatsapp.com/?x=1#y"));
        assert!(!is_whatsapp("https://faq.whatsapp.com/"));
        assert!(!is_whatsapp("https://web.whatsapp.com:8443/"));
        assert!(!is_whatsapp("https://web.whatsapp.com@evil.org/"));
        assert!(!is_whatsapp("blob:https://web.whatsapp.com/1234"));
        assert!(stays_in_window("https://web.whatsapp.com/"));
        assert!(stays_in_window("blob:https://web.whatsapp.com/1234"));
        assert!(!stays_in_window("https://faq.whatsapp.com/"));
        assert!(!stays_in_window("file:///etc/passwd"));
        assert!(!is_whatsapp("http://web.whatsapp.com/"));
        assert!(!is_whatsapp("https://evilwhatsapp.com/"));
        assert!(!is_whatsapp("https://web.whatsapp.com.evil.org/"));
        assert!(!is_whatsapp("https://example.com/?u=web.whatsapp.com"));
    }

    #[test]
    fn external_scheme_allowlist() {
        assert!(is_safe_external("https://example.com"));
        assert!(is_safe_external("HTTP://example.com"));
        assert!(is_safe_external("mailto:a@b.c"));
        assert!(is_safe_external("tel:+994"));
        assert!(!is_safe_external("file:///etc/passwd"));
        assert!(!is_safe_external("javascript:alert(1)"));
        assert!(!is_safe_external("steam://run/1"));
        assert!(!is_safe_external(""));
    }

    #[test]
    fn downloads_never_overwrite_or_escape() {
        let dir = std::env::temp_dir().join(format!("walite-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let unique = |dir: &Path, name: &str| unique_path(dir, name, Path::exists);
        assert_eq!(unique(&dir, "a.pdf"), dir.join("a.pdf"));
        std::fs::write(dir.join("a.pdf"), b"").unwrap();
        assert_eq!(unique(&dir, "a.pdf"), dir.join("a (1).pdf"));
        std::fs::write(dir.join("a (1).pdf"), b"").unwrap();
        assert_eq!(unique(&dir, "a.pdf"), dir.join("a (2).pdf"));
        assert_eq!(unique(&dir, "../../etc/passwd"), dir.join("passwd"));
        assert_eq!(unique(&dir, ".."), dir.join("whatsapp-download"));
        assert_eq!(unique(&dir, ".bashrc"), dir.join(".bashrc"));
        // a name given to a download that is still running counts as taken
        let running = dir.join("b.jpg");
        assert_eq!(unique_path(&dir, "b.jpg", |p| p == running), dir.join("b (1).jpg"));
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn crash_backoff_doubles_then_resets() {
        use std::time::{Duration, Instant};
        let mut b = CrashBackoff::default();
        let t0 = Instant::now();
        let delays: Vec<u32> =
            (0..9).map(|i| b.next_delay(t0 + Duration::from_secs(i * 10))).collect();
        assert_eq!(delays, [1, 2, 4, 8, 16, 32, 60, 60, 60]);
        // a crash after a quiet minute starts over
        assert_eq!(b.next_delay(t0 + Duration::from_secs(80 + 61)), 1);
    }

    #[test]
    fn window_state_roundtrip() {
        let st = WinState { width: 1280, height: 900, maximized: true, zoom: 1.2 };
        assert_eq!(WinState::parse(&st.serialize()), Some(st));
        assert_eq!(WinState::parse("10 10 0 1"), None);
        assert_eq!(WinState::parse("garbage"), None);
        assert_eq!(WinState::parse("800 600 0 9").map(|s| s.zoom), Some(ZOOM_RANGE.1));
    }
}
