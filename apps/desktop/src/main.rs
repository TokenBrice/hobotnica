mod config;
#[cfg(target_os = "linux")]
mod linux_shell;

use config::{
    encode_uri_component, is_local_fallback, is_loopback_host, is_same_app_origin, needs_launch,
    recovery_target, url_origin_root, with_thread_fragment, DesktopConfig, EnvSnapshot,
};
use std::fs;
use std::io::Read;
#[cfg(target_os = "linux")]
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::path::Path;
#[cfg(target_os = "linux")]
use std::path::PathBuf;
#[cfg(target_os = "linux")]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::webview::NewWindowResponse;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use url::Url;

const OBSIDIAN_BACKGROUND: tauri::window::Color = tauri::window::Color(6, 6, 7, 255);

#[cfg(target_os = "linux")]
fn desktop_background(home: &Path) -> tauri::window::Color {
    let read = || {
        let file = fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
            .open(home.join("theme-bg"))
            .ok()?;
        let metadata = file.metadata().ok()?;
        if !metadata.is_file() || metadata.len() != 7 {
            return None;
        }
        let mut value = String::new();
        file.take(8).read_to_string(&mut value).ok()?;
        let hex = value.strip_prefix('#')?;
        if hex.len() != 6
            || !hex
                .bytes()
                .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return None;
        }
        Some(tauri::window::Color(
            u8::from_str_radix(&hex[..2], 16).ok()?,
            u8::from_str_radix(&hex[2..4], 16).ok()?,
            u8::from_str_radix(&hex[4..], 16).ok()?,
            255,
        ))
    };
    read().unwrap_or(OBSIDIAN_BACKGROUND)
}

#[cfg(not(target_os = "linux"))]
fn desktop_background(_home: &Path) -> tauri::window::Color {
    OBSIDIAN_BACKGROUND
}

const APP_TITLE: &str = "Hobotnica";
const READINESS_TIMEOUT: Duration = Duration::from_millis(300);
#[cfg(target_os = "linux")]
const RESUME_ARG: &str = "--resume-after-upgrade";

const INIT_SCRIPT: &str = r#"
(() => {
  if (window.__hobotnicaDesktopGuardInstalled) return;
  window.__hobotnicaDesktopGuardInstalled = true;

  window.addEventListener(
    "keydown",
    (event) => {
      const key = (event.key || "").toLowerCase();
      // Block accidental browser tab-close and reload shortcuts while keeping Ctrl+Shift+R.
      if (event.ctrlKey && !event.altKey && !event.metaKey) {
        if (!event.shiftKey && (key === "w" || key === "r")) {
          event.preventDefault();
          return;
        }
      }
      // Block browser Back/Forward history navigation.
      if (
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        (event.key === "ArrowLeft" || event.key === "ArrowRight")
      ) {
        event.preventDefault();
      }
    },
    true,
  );
})();
"#;

fn ensure_private_dir(path: &Path) -> Result<(), String> {
    fs::create_dir_all(path)
        .map_err(|err| format!("failed to create {}: {err}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .map_err(|err| format!("failed to set permissions on {}: {err}", path.display()))?;
    }
    Ok(())
}

#[cfg(target_os = "linux")]
fn open_external_url(url: &Url) {
    if !config::is_allowed_external_url(url) {
        return;
    }
    let _ = Command::new("xdg-open")
        .arg(url.as_str())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn();
}

#[cfg(target_os = "linux")]
fn installed_binary_changed(running: &Path, installed: &Path, uid: u32) -> bool {
    let (Ok(running), Ok(file)) = (fs::metadata(running), fs::symlink_metadata(installed)) else {
        return false;
    };
    if !installed.is_absolute()
        || !file.is_file()
        || file.uid() != uid
        || file.mode() & 0o100 == 0
        || file.mode() & 0o022 != 0
        || (file.dev(), file.ino()) == (running.dev(), running.ino())
    {
        return false;
    }
    installed.ancestors().skip(1).all(|parent| {
        fs::symlink_metadata(parent).is_ok_and(|dir| {
            dir.is_dir()
                && (dir.uid() == 0 || dir.uid() == uid)
                // Trusted sticky directories (such as /tmp) protect their owned entries.
                && (dir.mode() & 0o022 == 0 || dir.mode() & 0o1000 != 0)
        })
    })
}

#[cfg(target_os = "linux")]
fn replacement_binary(home: &Path) -> Option<PathBuf> {
    let running = Path::new("/proc/self/exe");
    let installed = home.join(".local/bin/hobotnica-desktop");
    let current_path = fs::read_link(running).ok()?;
    let mut unlinked = installed.as_os_str().to_os_string();
    unlinked.push(" (deleted)");
    // Development or custom binaries should not switch to a separate user installation.
    if current_path != installed && current_path.as_os_str() != unlinked {
        return None;
    }
    let uid = gtk::gio::Credentials::new().unix_user().ok()?;
    installed_binary_changed(running, &installed, uid).then_some(installed)
}

#[cfg(target_os = "linux")]
fn replacement_command(path: &Path, target: &Url) -> Command {
    let mut command = Command::new(path);
    command
        .arg(RESUME_ARG)
        .env("HOBOTNICA_URL", target.as_str());
    command
}

#[cfg(target_os = "linux")]
fn release_before_relaunch<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    event: tauri::RunEvent,
    replacement: &Mutex<Option<Command>>,
) {
    if matches!(event, tauri::RunEvent::Exit) && replacement.lock().unwrap().is_some() {
        tauri_plugin_single_instance::destroy(app);
    }
}

#[derive(Default)]
struct ServerRecovery {
    had_readiness: bool,
    lost_readiness: bool,
    boot: Option<(u32, String)>,
    last_probe_boot: Option<(u32, String)>,
}

impl ServerRecovery {
    fn probe(
        &mut self,
        https: bool,
        force: bool,
        boot: Option<&(u32, String)>,
        check: impl FnOnce() -> bool,
    ) -> bool {
        if https
            && !force
            && self.had_readiness
            && !self.lost_readiness
            && (self.boot.is_none() || boot.is_some())
            && self.last_probe_boot.as_ref() == boot
        {
            return true;
        }
        self.last_probe_boot = boot.cloned();
        check()
    }

    fn restarted(&self, boot: Option<&(u32, String)>) -> bool {
        match (&self.boot, boot) {
            (Some(old), Some(new)) => old != new,
            (Some(_), None) => false,
            (None, _) => self.lost_readiness,
        }
    }

    fn observe(&mut self, ready: bool, boot: Option<(u32, String)>) {
        self.lost_readiness = self.had_readiness && !ready;
        if ready {
            self.had_readiness = true;
            if boot.is_some() {
                self.boot = boot;
            }
        }
    }
}

struct LaunchRecovery {
    config: DesktopConfig,
    env: EnvSnapshot,
    initial_launch: Mutex<Option<Url>>,
    pending_thread: Arc<Mutex<Option<String>>>,
    verified_origin: Mutex<Option<url::Origin>>,
    server: Mutex<ServerRecovery>,
    pending: AtomicBool,
    #[cfg(target_os = "linux")]
    replacement: Arc<Mutex<Option<Command>>>,
}

fn thread_argument(mut args: impl Iterator<Item = String>) -> Option<String> {
    let first = args.next()?;
    if first == "--desktop-entry" || first.starts_with("hobotnica://") {
        let uri = if first == "--desktop-entry" {
            args.next()?
        } else {
            first
        };
        return if args.next().is_none() {
            config::thread_from_uri(&uri)
        } else {
            None
        };
    }
    let mut args = std::iter::once(first).chain(args);
    let mut thread = None;
    while let Some(arg) = args.next() {
        if arg == "--desktop-entry" || arg.contains("hobotnica://") {
            return None;
        }
        if arg == "--thread" {
            if thread.is_some() {
                return None;
            }
            thread = Some(args.next().filter(|id| config::valid_thread_id(id))?);
        }
    }
    thread
}

fn show_window(window: &tauri::WebviewWindow) {
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::GtkWindowExt;

        let main_window = window.clone();
        let _ = window.run_on_main_thread(move || {
            if let Ok(native) = main_window.gtk_window() {
                native.present();
            }
        });
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg(target_os = "linux")]
fn instance_bus_id(config: &DesktopConfig) -> String {
    use std::hash::{DefaultHasher, Hash, Hasher};

    let mut hash = DefaultHasher::new();
    for path in [&config.hobotnica_home, &config.webview_data_dir] {
        config::canonical_with_missing(path, 40)
            .unwrap_or_else(|_| path.clone())
            .hash(&mut hash);
    }
    let mut origin = url_origin_root(&config.base_url);
    if matches!(origin.host_str(), Some("localhost" | "[::1]")) {
        origin.set_host(Some("127.0.0.1")).unwrap();
    }
    origin.origin().hash(&mut hash);
    format!("io.hobotnica.desktop.Profile{:016x}", hash.finish())
}

fn monitors_server_restart(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https") && is_loopback_host(url)
}

#[cfg(target_os = "linux")]
fn discard_resume_nonce(config: &mut DesktopConfig, argument: Option<&std::ffi::OsStr>) {
    if argument.is_some_and(|arg| arg == RESUME_ARG) {
        config.initial_launch_url = None;
    }
}

impl LaunchRecovery {
    fn is_on_server(&self, current: Option<&Url>) -> bool {
        current.is_some_and(|url| {
            config::is_same_server_origin(
                url,
                &self.config.base_url,
                self.config.allow_non_loopback,
            )
        })
    }

    fn warm_thread_target(&self, current: Url, thread: &str) -> Option<Url> {
        (self.is_on_server(Some(&current))
            && self.verified_origin.lock().unwrap().as_ref() == Some(&current.origin())
            && config::launch_nonce(&current).is_none())
        .then(|| with_thread_fragment(current, thread, false))
    }

    fn should_try_launch(&self, current: Option<&Url>, recovering: bool, monitor: bool) -> bool {
        recovering
            || (monitor || self.pending_thread.lock().unwrap().is_some())
                && self.is_on_server(current)
    }

    fn try_launch(self: &Arc<Self>, window: &tauri::WebviewWindow, manual: bool) {
        let current = window.url().ok();
        let recovering = needs_launch(current.as_ref(), manual);
        let local = is_loopback_host(&self.config.base_url);
        let monitor = monitors_server_restart(&self.config.base_url);
        if !self.should_try_launch(current.as_ref(), recovering, monitor)
            || self.pending.swap(true, Ordering::AcqRel)
        {
            return;
        }

        let window = window.clone();
        let recovery = Arc::clone(self);
        tauri::async_runtime::spawn_blocking(move || {
            let https = recovery.config.base_url.scheme() == "https";
            let runtime = monitor.then(|| recovery.config.server_runtime()).flatten();
            let boot = runtime.as_ref().map(config::LocalRuntime::boot);
            let mut server = recovery.server.lock().unwrap();
            let ready = if !recovering && !monitor {
                true
            } else if local || https {
                server.probe(https, recovering || manual, boot.as_ref(), || {
                    recovery
                        .config
                        .is_server_ready(&recovery.env, READINESS_TIMEOUT)
                })
            } else {
                manual || current.as_ref().is_none_or(is_connecting_fallback)
            };
            let restarted = monitor && ready && server.restarted(boot.as_ref());
            if !recovering && !restarted {
                if monitor {
                    server.observe(
                        ready
                            && (https
                                || !recovery.config.requires_local_auth(&recovery.env)
                                || boot.is_some()),
                        boot,
                    );
                }
                drop(server);
                if ready && recovery.pending_thread.lock().unwrap().is_some() {
                    let main_window = window.clone();
                    let main_recovery = Arc::clone(&recovery);
                    if window
                        .run_on_main_thread(move || {
                            let mut pending = main_recovery.pending_thread.lock().unwrap();
                            if let (Some(thread), Ok(current)) =
                                (pending.as_ref(), main_window.url())
                            {
                                if let Some(target) =
                                    main_recovery.warm_thread_target(current, thread)
                                {
                                    if main_window.navigate(target).is_ok() {
                                        pending.take();
                                    }
                                }
                            }
                            main_recovery.pending.store(false, Ordering::Release);
                        })
                        .is_ok()
                    {
                        return;
                    }
                }
                recovery.pending.store(false, Ordering::Release);
                return;
            }
            let launch = {
                let mut initial_launch = recovery.initial_launch.lock().unwrap();
                if restarted {
                    initial_launch.take();
                }
                recovery.config.verified_launch(
                    &recovery.env,
                    runtime.as_ref(),
                    initial_launch.as_ref(),
                    ready,
                )
            };
            if monitor {
                server.observe(launch.is_some(), boot);
            }
            drop(server);
            #[cfg(target_os = "linux")]
            let replacement = if restarted && launch.is_some() {
                recovery
                    .env
                    .home
                    .as_deref()
                    .map(Path::new)
                    .and_then(replacement_binary)
            } else {
                None
            };
            let main_window = window.clone();
            let main_recovery = Arc::clone(&recovery);
            if window
                .run_on_main_thread(move || {
                    let current = main_window.url().ok();
                    if needs_launch(current.as_ref(), manual)
                        || restarted && main_recovery.is_on_server(current.as_ref())
                    {
                        if let Some(launch) = launch {
                            let resume = current
                                .as_ref()
                                .filter(|url| is_local_fallback(url))
                                .and_then(|url| {
                                    url.query_pairs()
                                        .find(|(key, _)| key == "resume")
                                        .and_then(|(_, value)| Url::parse(&value).ok())
                                });
                            let current_route = resume.as_ref().or(current.as_ref());
                            let route = recovery_target(
                                if current_route.is_some_and(|url| url.origin() == launch.origin()) {
                                    &launch
                                } else {
                                    &main_recovery.config.base_url
                                },
                                current_route,
                            );
                            let mut target = url_origin_root(&launch);
                            target.set_path(route.path());
                            target.set_query(route.query());
                            target.set_fragment(route.fragment());
                            #[cfg(target_os = "linux")]
                            if let Some(path) = replacement {
                                let mut command = replacement_command(&path, &target);
                                if let Some(thread) = main_recovery.pending_thread.lock().unwrap().as_ref() {
                                    command.args(["--thread", thread]);
                                }
                                *main_recovery.replacement.lock().unwrap() = Some(command);
                                main_window.app_handle().exit(0);
                                return;
                            }
                            target.set_fragment(launch.fragment());
                            let mut pending = main_recovery.pending_thread.lock().unwrap();
                            if let Some(thread) = pending.as_ref() {
                                target = with_thread_fragment(target, thread, true);
                            }
                            let origin = target.origin();
                            let navigation = if restarted
                                && current.as_ref().is_some_and(|url| {
                                    url.scheme() == target.scheme() && url.origin() == target.origin()
                                })
                            {
                                // Fragment-only navigation skips Cockpit startup and nonce exchange.
                                let href = serde_json::to_string(target.as_str())
                                    .expect("URL serializes as JSON");
                                main_window.eval(format!(
                                    "history.replaceState(history.state, '', {href}); location.reload();"
                                ))
                            } else {
                                main_window.navigate(target)
                            };
                            if navigation.is_ok() {
                                *main_recovery.verified_origin.lock().unwrap() = Some(origin);
                                pending.take();
                                main_recovery.initial_launch.lock().unwrap().take();
                            }
                        } else if let Some(mut url) = current.filter(is_connecting_fallback) {
                            let target = url_origin_root(&main_recovery.config.base_url);
                            url.query_pairs_mut()
                                .clear()
                                .append_pair("target", target.as_str());
                            let _ = main_window.navigate(url);
                        }
                    }
                    main_recovery.pending.store(false, Ordering::Release);
                })
                .is_err()
            {
                recovery.pending.store(false, Ordering::Release);
            }
        });
    }
}

fn is_fallback_retry(url: &Url) -> bool {
    is_local_fallback(url)
        && url
            .query_pairs()
            .any(|(key, value)| key == "retry" && value == "1")
}

fn is_connecting_fallback(url: &Url) -> bool {
    is_local_fallback(url)
        && url
            .query_pairs()
            .any(|(key, value)| key == "reason" && value == "connecting")
}

#[cfg(target_os = "linux")]
fn reload_webview(webview: &webkit2gtk::WebView, action: config::ReloadAction) {
    use webkit2gtk::WebViewExt;

    match action {
        config::ReloadAction::Normal => webview.reload(),
        config::ReloadAction::BypassCache => webview.reload_bypass_cache(),
    }
}

#[cfg(target_os = "linux")]
const EXTERNAL_LINK_WORLD: &str = "hobotnica-desktop-external-links";

#[cfg(target_os = "linux")]
const EXTERNAL_LINK_SCRIPT: &str = r#"
(() => {
  let clicked;
  for (const name of ["click", "auxclick"]) {
    window.addEventListener(name, event => {
      if (!event.isTrusted) return;
      clicked = undefined;
      if (event.button !== 0 && event.button !== 1) return;
      const link = event.composedPath().find(node =>
        (node instanceof HTMLAnchorElement || node instanceof HTMLAreaElement)
        && node.hasAttribute("href"));
      if (!link) return;
      const target = (link.target || document.querySelector("base[target]")?.target || "").toLowerCase();
      if (target && !["_self", "_parent", "_top", "_blank"].includes(target)) return;
      clicked = { href: link.href, time: performance.now(), event };
    }, true);
  }
  globalThis.takeExternalLink = () => {
    const link = clicked;
    clicked = undefined;
    return link && !link.event.defaultPrevented && performance.now() - link.time < 1000
      ? link.href : "";
  };
})();
"#;

#[cfg(target_os = "linux")]
fn open_verified_external_link(
    webview: &webkit2gtk::WebView,
    action: &webkit2gtk::NavigationAction,
    url: Url,
) {
    use webkit2gtk::{NavigationType, WebViewExt};

    if action.is_user_gesture()
        && !action.clone().is_redirect()
        && action.navigation_type() == NavigationType::LinkClicked
        && config::is_allowed_external_url(&url)
    {
        // WebKitGTK policy actions omit frame identity. Read a single trusted click from
        // the isolated top-frame script before handing off the blocked navigation.
        webview.evaluate_javascript(
            "globalThis.takeExternalLink?.() ?? ''",
            Some(EXTERNAL_LINK_WORLD),
            None,
            None::<&webkit2gtk::gio::Cancellable>,
            move |result| {
                if result
                    .ok()
                    .and_then(|value| Url::parse(&value.to_string()).ok())
                    == Some(url.clone())
                {
                    open_external_url(&url);
                }
            },
        );
    }
}

#[cfg(target_os = "linux")]
fn configure_linux_webview(window: &tauri::WebviewWindow, recovery: Arc<LaunchRecovery>) {
    use config::{
        classify_reload_shortcut, load_persisted_zoom, next_zoom_in, next_zoom_out,
        save_persisted_zoom, CrashRecoveryAction, CrashRecoveryTracker, ReloadAction,
        SmoothScrollAccumulator, WebviewHwAccel, DEFAULT_ZOOM_LEVEL,
    };
    use gtk::gdk::{keys, ModifierType, ScrollDirection};
    use gtk::glib::{self, subclass::SignalId, translate::IntoGlib, ObjectType, Propagation};
    use gtk::prelude::{Cast, ObjectExt, WidgetExt};
    use std::cell::{Cell, RefCell};
    use std::rc::Rc;
    use std::time::Instant;
    use webkit2gtk::{
        HardwareAccelerationPolicy, LoadEvent, NavigationPolicyDecision,
        NavigationPolicyDecisionExt, NetworkError, PluginError, PolicyDecisionExt,
        PolicyDecisionType, PolicyError, SettingsExt, URIRequestExt, UserContentInjectedFrames,
        UserContentManagerExt, UserScript, UserScriptInjectionTime, WebProcessTerminationReason,
        WebViewExt,
    };

    const CRASH_FALLBACK_PREFIX: &str = "tauri://localhost/index.html?reason=crashed";

    let config = &recovery.config;
    let toggle_window = window.clone();
    let base_url = config.base_url.clone();
    let fallback_target = encode_uri_component(url_origin_root(&base_url).as_str());
    let allow_non_loopback = config.allow_non_loopback;
    let webview_data_dir = config.webview_data_dir.clone();
    let devtools_enabled = config.devtools_enabled;
    let acceleration_policy = match config.webview_hw_accel {
        WebviewHwAccel::Auto => HardwareAccelerationPolicy::OnDemand,
        WebviewHwAccel::On => HardwareAccelerationPolicy::Always,
        WebviewHwAccel::Never => HardwareAccelerationPolicy::Never,
    };
    let initial_zoom = load_persisted_zoom(&webview_data_dir);

    let _ = window.with_webview(move |platform_webview| {
        let webview = platform_webview.inner();
        if let Some(settings) = WebViewExt::settings(&webview) {
            settings.set_enable_developer_extras(devtools_enabled);
            settings.set_hardware_acceleration_policy(acceleration_policy);
        }
        webview.set_zoom_level(initial_zoom);

        if let Some(manager) = webview.user_content_manager() {
            manager.add_script(&UserScript::for_world(
                EXTERNAL_LINK_SCRIPT,
                UserContentInjectedFrames::TopFrame,
                UserScriptInjectionTime::Start,
                EXTERNAL_LINK_WORLD,
                &[],
                &[],
            ));
        }

        let policy_base = base_url.clone();
        let popup_base = base_url.clone();
        let retry_window = toggle_window.clone();
        let retry_recovery = Arc::clone(&recovery);
        let signal =
            SignalId::lookup("decide-policy", webview.type_()).expect("WebKit policy signal");
        // Wry installs its URL-only handler first and stops the signal before our handler runs.
        // Block existing handlers on this view so the native policy can inspect the navigation action.
        unsafe {
            use glib::gobject_ffi as ffi;
            let object = webview.as_ptr().cast();
            let mut blocked = 0;
            loop {
                let handler = ffi::g_signal_handler_find(
                    object,
                    ffi::G_SIGNAL_MATCH_ID | ffi::G_SIGNAL_MATCH_UNBLOCKED,
                    signal.into_glib(),
                    0,
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                    std::ptr::null_mut(),
                );
                if handler == 0 {
                    break;
                }
                ffi::g_signal_handler_block(object, handler);
                blocked += 1;
            }
            if blocked == 0 {
                eprintln!("No existing WebKit decide-policy handlers were found to block.");
            }
        }
        webview.connect_decide_policy(move |wv, decision, kind| {
            if !matches!(
                kind,
                PolicyDecisionType::NavigationAction | PolicyDecisionType::NewWindowAction
            ) {
                return false;
            }
            let Some(action) = decision
                .downcast_ref::<NavigationPolicyDecision>()
                .and_then(|decision| decision.navigation_action())
            else {
                decision.ignore();
                return true;
            };
            let Some(url) = action
                .request()
                .and_then(|request| request.uri())
                .and_then(|uri| Url::parse(uri.as_str()).ok())
            else {
                decision.ignore();
                return true;
            };
            let internal = is_same_app_origin(&url, &policy_base, allow_non_loopback);
            if kind == PolicyDecisionType::NavigationAction && internal {
                if is_fallback_retry(&url) {
                    decision.ignore();
                    if action.is_user_gesture() {
                        retry_recovery.try_launch(&retry_window, true);
                    }
                    return true;
                }
                return false;
            }

            decision.ignore();
            if !internal {
                open_verified_external_link(wv, &action, url);
            }
            true
        });

        // Some WebKitGTK popup requests go straight to the create signal.
        webview.connect_create(move |wv, action| {
            if let Some(url) = action
                .request()
                .and_then(|request| request.uri())
                .and_then(|uri| Url::parse(uri.as_str()).ok())
                .filter(|url| !is_same_app_origin(url, &popup_base, allow_non_loopback))
            {
                open_verified_external_link(wv, action, url);
            }
            None
        });

        let gtk_window = toggle_window.gtk_window().ok();
        let native_window = gtk_window.as_ref().map(|window| window.downgrade());
        let shell = gtk_window
            .as_ref()
            .map(|native| linux_shell::Shell::attach(&toggle_window, native));
        let poll_shell = shell.clone();
        let poll_native = native_window.clone();
        let poll_window = toggle_window.clone();
        let poll_recovery = Arc::clone(&recovery);
        let weak_webview = webview.downgrade();
        glib::timeout_add_local(Duration::from_secs(2), move || {
            if weak_webview.upgrade().is_none() {
                return glib::ControlFlow::Break;
            }
            if let (Some(shell), Some(native)) = (
                poll_shell.as_ref(),
                poll_native.as_ref().and_then(glib::WeakRef::upgrade),
            ) {
                shell.poll_presence(&native, &poll_recovery);
            }
            poll_recovery.try_launch(&poll_window, false);
            glib::ControlFlow::Continue
        });

        let crash_fallback = format!("{CRASH_FALLBACK_PREFIX}&target={fallback_target}");
        let crashes = Rc::new(RefCell::new(CrashRecoveryTracker::default()));
        let pending_recovery = Rc::new(RefCell::new(None::<glib::SourceId>));

        let crash_tracker = crashes.clone();
        let crash_pending = pending_recovery.clone();
        let crash_data_dir = webview_data_dir.clone();
        let crash_window = native_window.clone();
        let crash_shell = shell.clone();
        webview.connect_web_process_terminated(move |wv, reason| {
            if reason == WebProcessTerminationReason::TerminatedByApi {
                return;
            }
            eprintln!("hobotnica-desktop: WebKit web process terminated: {reason:?}");
            let action = crash_tracker.borrow_mut().record(Instant::now());
            if let Some(source) = crash_pending.borrow_mut().take() {
                source.remove();
            }
            if action == CrashRecoveryAction::Stop {
                if let (Some(shell), Some(window)) = (
                    crash_shell.as_ref(),
                    crash_window.as_ref().and_then(glib::WeakRef::upgrade),
                ) {
                    shell.set_renderer_stopped(&window, true);
                }
                return;
            }
            if matches!(
                action,
                CrashRecoveryAction::ReloadWithoutAcceleration | CrashRecoveryAction::ShowFallback
            ) {
                if let Some(settings) = WebViewExt::settings(wv).filter(|settings| {
                    settings.hardware_acceleration_policy() != HardwareAccelerationPolicy::Never
                }) {
                    settings.set_hardware_acceleration_policy(HardwareAccelerationPolicy::Never);
                }
            }
            let wv = wv.downgrade();
            let pending = crash_pending.clone();
            let data_dir = crash_data_dir.clone();
            let fallback = crash_fallback.clone();
            let source = glib::timeout_add_local_once(Duration::from_millis(150), move || {
                pending.borrow_mut().take();
                let Some(wv) = wv.upgrade() else {
                    return;
                };
                wv.set_zoom_level(load_persisted_zoom(&data_dir));
                if action == CrashRecoveryAction::ShowFallback {
                    wv.load_uri(&fallback);
                } else {
                    reload_webview(&wv, ReloadAction::Normal);
                }
            });
            *crash_pending.borrow_mut() = Some(source);
        });

        let failure_tracker = crashes.clone();
        let failure_pending = pending_recovery.clone();
        let failure_base = base_url.clone();
        webview.connect_load_failed(move |wv, _, failing_uri, error| {
            if failure_tracker.borrow().is_tripped()
                || failure_pending.borrow().is_some()
                || failing_uri.starts_with("tauri://")
                || error.matches(NetworkError::Cancelled)
                || error.matches(PolicyError::FrameLoadInterruptedByPolicyChange)
                || error.matches(PolicyError::CannotShowMimeType)
                || error.matches(PolicyError::CannotShowUri)
                || error.matches(PluginError::WillHandleLoad)
            {
                return false;
            }
            let Ok(failed) = Url::parse(failing_uri) else {
                return false;
            };
            if !config::is_same_server_origin(&failed, &failure_base, allow_non_loopback) {
                return false;
            }
            let resume =
                encode_uri_component(recovery_target(&failure_base, Some(&failed)).as_str());
            wv.load_uri(&format!(
                "tauri://localhost/index.html?target={fallback_target}&resume={resume}"
            ));
            true
        });

        let navigation_tracker = crashes.clone();
        let navigation_shell = shell.clone();
        let navigation_window = toggle_window.clone();
        let on_crash_page = Cell::new(false);
        webview.connect_load_changed(move |wv, event| match event {
            LoadEvent::Committed => {
                on_crash_page.set(
                    wv.uri()
                        .as_deref()
                        .is_some_and(|uri| uri.starts_with(CRASH_FALLBACK_PREFIX)),
                );
                if let Some(window) = native_window.as_ref().and_then(glib::WeakRef::upgrade) {
                    if let Some(shell) = &navigation_shell {
                        shell.set_renderer_stopped(&window, false);
                    }
                    linux_shell::publish_visibility(
                        &navigation_window,
                        linux_shell::native_hidden(&window),
                    );
                }
            }
            LoadEvent::Started if on_crash_page.replace(false) => {
                // The crash page only reconnects when the user asks it to.
                navigation_tracker.borrow_mut().reset();
            }
            _ => {}
        });

        let scroll_data_dir = webview_data_dir.clone();
        let scroll_acc = Rc::new(RefCell::new(SmoothScrollAccumulator::default()));
        webview.connect_scroll_event(move |wv, scroll_event| {
            let state = scroll_event.state();
            let disallowed =
                ModifierType::MOD1_MASK | ModifierType::SUPER_MASK | ModifierType::META_MASK;
            if !state.contains(ModifierType::CONTROL_MASK) || state.intersects(disallowed) {
                return Propagation::Proceed;
            }

            let step = match scroll_event.direction() {
                ScrollDirection::Up => 1,
                ScrollDirection::Down => -1,
                ScrollDirection::Smooth => {
                    let (_, dy) = scroll_event.delta();
                    if dy == 0.0 {
                        return Propagation::Proceed;
                    }
                    scroll_acc.borrow_mut().push(dy, Instant::now())
                }
                _ => return Propagation::Proceed,
            };

            if step != 0 {
                let next = if step > 0 {
                    next_zoom_in(wv.zoom_level())
                } else {
                    next_zoom_out(wv.zoom_level())
                };
                wv.set_zoom_level(next);
                save_persisted_zoom(&scroll_data_dir, next);
            }
            Propagation::Stop
        });

        if let Some(gtk_window) = gtk_window {
            let key_webview = webview.clone();
            let key_data_dir = webview_data_dir;
            gtk_window.connect_key_press_event(move |window, key_event| {
                let keyval = key_event.keyval();
                let state = key_event.state();

                if let Some(action) = classify_reload_shortcut(keyval, state) {
                    if let Some(source) = pending_recovery.borrow_mut().take() {
                        source.remove();
                    }
                    crashes.borrow_mut().reset();
                    if let Some(shell) = &shell {
                        shell.set_renderer_stopped(window, false);
                    }
                    let current = key_webview
                        .uri()
                        .and_then(|uri| Url::parse(uri.as_str()).ok());
                    if needs_launch(current.as_ref(), true) {
                        recovery.try_launch(&toggle_window, true);
                    } else {
                        reload_webview(&key_webview, action);
                    }
                    return Propagation::Stop;
                }

                if devtools_enabled {
                    let is_f12 = keyval == keys::constants::F12;
                    let is_ctrl_shift_i = state
                        .contains(ModifierType::CONTROL_MASK | ModifierType::SHIFT_MASK)
                        && matches!(keyval, keys::constants::I | keys::constants::i);

                    if is_f12 || is_ctrl_shift_i {
                        if toggle_window.is_devtools_open() {
                            toggle_window.close_devtools();
                        } else {
                            toggle_window.open_devtools();
                        }
                        return Propagation::Stop;
                    }
                }

                let disallowed =
                    ModifierType::MOD1_MASK | ModifierType::SUPER_MASK | ModifierType::META_MASK;
                if state.contains(ModifierType::CONTROL_MASK) && !state.intersects(disallowed) {
                    let target_zoom = match keyval {
                        keys::constants::plus
                        | keys::constants::equal
                        | keys::constants::KP_Add => Some(next_zoom_in(key_webview.zoom_level())),
                        keys::constants::minus | keys::constants::KP_Subtract => {
                            Some(next_zoom_out(key_webview.zoom_level()))
                        }
                        keys::constants::_0 | keys::constants::KP_0 => Some(DEFAULT_ZOOM_LEVEL),
                        _ => None,
                    };
                    if let Some(next) = target_zoom {
                        key_webview.set_zoom_level(next);
                        save_persisted_zoom(&key_data_dir, next);
                        return Propagation::Stop;
                    }
                }

                Propagation::Proceed
            });
        }
    });
}

fn main() {
    let env = EnvSnapshot::capture();
    let config = match DesktopConfig::from_snapshot(&env) {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("Error: {err}");
            std::process::exit(1);
        }
    };

    #[cfg(target_os = "linux")]
    let replacement = Arc::new(Mutex::new(None));
    #[cfg(target_os = "linux")]
    let setup_replacement = Arc::clone(&replacement);

    let pending_thread = Arc::new(Mutex::new(thread_argument(std::env::args().skip(1))));
    #[cfg(target_os = "linux")]
    let forwarded_thread = Arc::clone(&pending_thread);
    let single_instance =
        tauri_plugin_single_instance::Builder::new().callback(move |app, _args, _cwd| {
            // Linux forwards on the bus name bound to this profile and origin.
            #[cfg(target_os = "linux")]
            if let Some(thread) = thread_argument(_args.into_iter().skip(1)) {
                *forwarded_thread.lock().unwrap() = Some(thread);
            }
            if let Some(window) = app.get_webview_window("main") {
                show_window(&window);
                if let Some(recovery) = app.try_state::<Arc<LaunchRecovery>>() {
                    recovery.inner().try_launch(&window, true);
                }
            }
        });
    #[cfg(target_os = "linux")]
    let single_instance = single_instance.dbus_id(instance_bus_id(&config));

    let app_result = tauri::Builder::default()
        .plugin(single_instance.build())
        .setup(move |app| {
            let mut config = config;
            ensure_private_dir(&config.webview_data_dir)?;

            #[cfg(target_os = "linux")]
            discard_resume_nonce(&mut config, std::env::args_os().nth(1).as_deref());
            let encoded = encode_uri_component(url_origin_root(&config.base_url).as_str());
            let initial_url =
                WebviewUrl::App(format!("index.html?reason=connecting&target={encoded}").into());
            let recovery = Arc::new(LaunchRecovery {
                initial_launch: Mutex::new(config.initial_launch_url.take()),
                pending_thread,
                verified_origin: Mutex::new(None),
                server: Mutex::new(ServerRecovery::default()),
                pending: AtomicBool::new(false),
                #[cfg(target_os = "linux")]
                replacement: setup_replacement,
                config,
                env,
            });
            app.manage(Arc::clone(&recovery));

            let builder = WebviewWindowBuilder::new(app, "main", initial_url)
                .title(APP_TITLE)
                .inner_size(
                    f64::from(config::DEFAULT_WINDOW_WIDTH),
                    f64::from(config::DEFAULT_WINDOW_HEIGHT),
                )
                .min_inner_size(
                    f64::from(config::MIN_WINDOW_WIDTH),
                    f64::from(config::MIN_WINDOW_HEIGHT),
                )
                .background_color(desktop_background(&recovery.config.hobotnica_home))
                .data_directory(recovery.config.webview_data_dir.clone())
                .initialization_script(INIT_SCRIPT)
                .on_navigation({
                    let recovery = Arc::clone(&recovery);
                    move |url| {
                        is_same_app_origin(
                            url,
                            &recovery.config.base_url,
                            recovery.config.allow_non_loopback,
                        )
                    }
                })
                .on_new_window(|_, _| NewWindowResponse::Deny);
            #[cfg(not(target_os = "linux"))]
            let builder = {
                let retry_recovery = Arc::clone(&recovery);
                builder.on_page_load(move |window, payload| {
                    if payload.event() == tauri::webview::PageLoadEvent::Finished
                        && is_local_fallback(payload.url())
                    {
                        let manual = is_fallback_retry(payload.url());
                        if manual || is_connecting_fallback(payload.url()) {
                            retry_recovery.try_launch(&window, manual);
                        }
                    }
                })
            };
            #[cfg(target_os = "linux")]
            {
                let window = builder.visible(false).build()?;
                app.manage(linux_shell::Geometry::restore(
                    &window,
                    recovery.config.webview_data_dir.clone(),
                ));
                configure_linux_webview(&window, Arc::clone(&recovery));
                window.show()?;
                recovery.try_launch(&window, false);
            }
            #[cfg(not(target_os = "linux"))]
            builder.build()?;

            Ok(())
        })
        .build(tauri::generate_context!());

    let app = app_result.unwrap_or_else(|err| {
        eprintln!("Error: failed to run hobotnica-desktop: {err}");
        std::process::exit(1);
    });
    #[cfg(target_os = "linux")]
    {
        let exit_replacement = Arc::clone(&replacement);
        let exit_code = app.run_return(move |app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                app.state::<linux_shell::Geometry>().flush();
            }
            release_before_relaunch(app, event, &exit_replacement);
        });
        if let Some(mut command) = replacement.lock().unwrap().take() {
            if let Err(err) = command.spawn() {
                eprintln!("Error: failed to relaunch hobotnica-desktop: {err}");
                std::process::exit(1);
            }
        }
        std::process::exit(exit_code);
    }
    #[cfg(not(target_os = "linux"))]
    app.run(|_, _| {});
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn desktop_capability_grants_no_js_ipc_permissions() {
        let capability: serde_json::Value =
            serde_json::from_str(include_str!("../capabilities/default.json")).unwrap();
        assert_eq!(capability["permissions"], serde_json::json!([]));
        let config: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(config["app"]["withGlobalTauri"], false);
    }

    #[test]
    fn cold_and_warm_thread_launches_encode_the_same_id() {
        let id = "delegate:parent%3Achild + detail";
        assert_eq!(
            thread_argument(["--thread".to_string(), id.to_string()].into_iter()).as_deref(),
            Some(id)
        );
        assert!(thread_argument(["--thread".to_string()].into_iter()).is_none());
        let cold = Url::parse("http://127.0.0.1:3873/?tab=active#nonce=secret").unwrap();
        let cold_target = with_thread_fragment(cold.clone(), id, true);
        assert_eq!(
            cold_target.fragment().unwrap(),
            "nonce=secret&thread=delegate%3Aparent%253Achild+%2B+detail"
        );
        let warm_target = with_thread_fragment(cold.clone(), id, false);
        assert_eq!(warm_target.origin(), cold.origin());
        assert_eq!(warm_target.query(), cold.query());
        assert_eq!(
            warm_target.fragment().unwrap(),
            "thread=delegate%3Aparent%253Achild+%2B+detail"
        );

        let id = format!("thread:delegated-task:command%3Amcp%3A{}", "d".repeat(150));
        let uri = format!("hobotnica://thread/{}", encode_uri_component(&id));
        let parsed = thread_argument(["--desktop-entry".to_string(), uri].into_iter()).unwrap();
        assert_eq!(parsed, id);
        assert_eq!(
            thread_argument(["--thread".to_string(), id.clone()].into_iter()).as_deref(),
            Some(id.as_str()),
        );
        for preserve_nonce in [true, false] {
            let target = with_thread_fragment(cold.clone(), &parsed, preserve_nonce);
            let fragment = target.fragment().unwrap();
            let decoded = url::form_urlencoded::parse(fragment.as_bytes())
                .find(|(key, _)| key == "thread")
                .unwrap()
                .1;
            assert_eq!(decoded, id);
        }
    }

    #[test]
    fn rejects_malformed_thread_uris_before_decoding_an_id() {
        for segment in [
            "", "a/b", "a?b", "a#b", "a b", "a\n", "a%", "%z0", "%FF", "%00", "a%0A", "a%C2%85",
            "%20", "-id", "%2Did",
        ] {
            assert_eq!(
                config::thread_from_uri(&format!("hobotnica://thread/{segment}")),
                None,
                "{segment:?}"
            );
        }
        let max_id = "🦑".repeat(512);
        assert_eq!(
            config::thread_from_uri(&format!(
                "hobotnica://thread/{}",
                encode_uri_component(&max_id)
            )),
            Some(max_id),
        );
        assert!(
            config::thread_from_uri(&format!("hobotnica://thread/{}", "a".repeat(513))).is_none()
        );
        assert_eq!(
            config::thread_from_uri("hobotnica://thread/a%2Fb%3Fc%23d%2B"),
            Some("a/b?c#d+".into())
        );
    }

    #[test]
    fn rejects_invalid_direct_ids_and_misplaced_uris() {
        let parse = |args: &[&str]| thread_argument(args.iter().map(|arg| (*arg).to_owned()));
        for id in [
            "",
            " ",
            "-id",
            "id\n",
            "a\0b",
            "a\u{85}b",
            &"🦑".repeat(513),
        ] {
            assert_eq!(parse(&["--thread", id]), None, "{id:?}");
        }
        let uri = "hobotnica://thread/demo%2B";
        assert_eq!(parse(&[uri]).as_deref(), Some("demo+"));
        assert_eq!(parse(&["--flag", uri]), None);
        assert_eq!(parse(&["--thread", "demo", uri]), None);
        assert_eq!(parse(&["--flag", "--desktop-entry", uri]), None);
        assert_eq!(parse(&["--desktop-entry", uri, "--flag"]), None);
    }

    #[test]
    fn detects_restart_only_after_http_is_ready() {
        let mut recovery = ServerRecovery::default();
        let boot = |pid| Some((pid, format!("start-{pid}")));
        recovery.observe(false, None);
        assert!(!recovery.restarted(boot(1).as_ref()));
        recovery.observe(true, boot(1));
        recovery.observe(false, boot(2));
        assert!(!recovery.restarted(boot(1).as_ref()));
        assert!(recovery.restarted(boot(2).as_ref()));
        recovery.observe(true, boot(2));
        assert!(!recovery.restarted(boot(2).as_ref()));

        let mut no_record = ServerRecovery::default();
        no_record.observe(true, None);
        no_record.observe(false, None);
        assert!(no_record.restarted(None));
        no_record.observe(true, None);
        assert!(!no_record.restarted(None));
    }

    #[test]
    fn connected_https_probes_changed_boot_disappearance_and_recovery() {
        use std::cell::Cell;

        let mut recovery = ServerRecovery::default();
        let probes = Cell::new(0);
        let first = Some((1, "first".to_string()));
        let second = Some((2, "second".to_string()));
        let mut tick = |boot: Option<(u32, String)>, force, ready| {
            let ready = recovery.probe(true, force, boot.as_ref(), || {
                probes.set(probes.get() + 1);
                ready
            });
            recovery.observe(ready, boot);
        };
        tick(first.clone(), true, true);
        for _ in 0..4 {
            tick(first.clone(), false, true);
        }
        assert_eq!(probes.get(), 1);
        tick(second.clone(), false, true);
        tick(None, false, false);
        tick(None, false, false);
        tick(second.clone(), false, true);
        tick(second, true, true);
        assert_eq!(probes.get(), 6);
    }

    #[test]
    fn monitors_restart_on_supported_loopback_https_origins() {
        for origin in [
            "https://localhost:7443",
            "https://[::1]:7443",
            "http://127.0.0.1:3873",
        ] {
            assert!(monitors_server_restart(&Url::parse(origin).unwrap()));
        }
        assert!(!monitors_server_restart(
            &Url::parse("https://example.invalid").unwrap()
        ));
    }

    #[cfg(target_os = "linux")]
    mod linux {
        use super::*;
        use gtk::{gio, glib};
        use std::os::unix::fs::{symlink, PermissionsExt};

        fn test_dir() -> PathBuf {
            glib::mkdtemp(std::env::temp_dir().join("hobotnica-desktop-XXXXXX")).unwrap()
        }

        #[test]
        fn warm_thread_navigation_requires_the_allowed_and_verified_origin() {
            let home = test_dir();
            let current = Url::parse("http://cockpit.invalid:3873/?tab=active").unwrap();
            let env = EnvSnapshot {
                home: Some(home.as_os_str().to_owned()),
                hobotnica_url: Some(current.to_string()),
                allow_non_loopback: Some("1".into()),
                ..EnvSnapshot::default()
            };
            let mut recovery = LaunchRecovery {
                config: DesktopConfig::from_snapshot(&env).unwrap(),
                env,
                initial_launch: Mutex::new(None),
                pending_thread: Arc::new(Mutex::new(None)),
                verified_origin: Mutex::new(None),
                server: Mutex::new(ServerRecovery::default()),
                pending: AtomicBool::new(false),
                replacement: Arc::new(Mutex::new(None)),
            };
            let should_try = |recovery: &LaunchRecovery| {
                recovery.should_try_launch(Some(&current), false, monitors_server_restart(&current))
            };
            assert!(!should_try(&recovery));
            *recovery.pending_thread.lock().unwrap() = Some("demo".into());
            assert!(should_try(&recovery));
            assert!(recovery
                .warm_thread_target(current.clone(), "demo")
                .is_none());
            *recovery.verified_origin.lock().unwrap() = Some(current.origin());
            let target = recovery
                .warm_thread_target(current.clone(), "demo")
                .unwrap();
            assert_eq!(target.origin(), current.origin());
            assert_eq!(target.query(), current.query());
            assert_eq!(target.fragment(), Some("thread=demo"));
            let unverified = Url::parse("http://other.invalid:3873/").unwrap();
            assert!(recovery.warm_thread_target(unverified, "demo").is_none());
            recovery.config.allow_non_loopback = false;
            assert!(!should_try(&recovery));
            assert!(recovery.warm_thread_target(current, "demo").is_none());
            fs::remove_dir_all(home).unwrap();
        }

        #[test]
        fn single_instance_bus_is_bound_to_profile_and_origin() {
            let home = test_dir();
            let mut env = EnvSnapshot {
                home: Some(home.as_os_str().to_owned()),
                hobotnica_url: Some("http://127.0.0.1:3873/".into()),
                ..EnvSnapshot::default()
            };
            let installed = instance_bus_id(&DesktopConfig::from_snapshot(&env).unwrap());
            env.hobotnica_url = Some("http://localhost:3873/?tab=active".into());
            assert_eq!(
                installed,
                instance_bus_id(&DesktopConfig::from_snapshot(&env).unwrap())
            );
            env.hobotnica_url = Some("http://127.0.0.1:5833/".into());
            assert_ne!(
                installed,
                instance_bus_id(&DesktopConfig::from_snapshot(&env).unwrap())
            );
            env.hobotnica_url = Some("http://127.0.0.1:3873/".into());
            env.hobotnica_home = Some(home.join("dev").to_string_lossy().into_owned());
            assert_ne!(
                installed,
                instance_bus_id(&DesktopConfig::from_snapshot(&env).unwrap())
            );
            let profile_link = home.join("profile-link");
            symlink(&home, &profile_link).unwrap();
            env.webview_data_dir =
                Some(profile_link.join("webview").to_string_lossy().into_owned());
            let config = DesktopConfig::from_snapshot(&env).unwrap();
            let before_first_run = instance_bus_id(&config);
            ensure_private_dir(&config.webview_data_dir).unwrap();
            assert_eq!(before_first_run, instance_bus_id(&config));
            fs::remove_dir_all(home).unwrap();
        }

        #[test]
        fn desktop_background_accepts_only_a_regular_lowercase_rgb_file() {
            let home = test_dir();
            let file = home.join("theme-bg");
            let assert_rgb = |expected| {
                let tauri::window::Color(r, g, b, a) = desktop_background(&home);
                assert_eq!((r, g, b, a), expected);
            };
            assert_rgb((6, 6, 7, 255));

            fs::write(&file, "#123abc").unwrap();
            assert_rgb((18, 58, 188, 255));
            for invalid in ["", "#12ABcd", "#123abg", "#123abc\n", "#0000", "#ffffffff"] {
                fs::write(&file, invalid).unwrap();
                assert_rgb((6, 6, 7, 255));
            }

            let other = home.join("other");
            fs::write(&other, "#123abc").unwrap();
            fs::remove_file(&file).unwrap();
            symlink(other, &file).unwrap();
            assert_rgb((6, 6, 7, 255));
            fs::remove_dir_all(home).unwrap();
        }

        #[test]
        fn resume_after_upgrade_discards_old_nonce_and_requires_server_verification() {
            let home = test_dir();
            let reader = home.join("mint");
            let stale = "b".repeat(43);
            let env = EnvSnapshot {
                home: Some(home.as_os_str().to_owned()),
                hobotnica_url: Some(format!(
                    "https://localhost:7443/thread/123?foo=1&token=old#nonce={stale}"
                )),
                hobotnica_node_bin: Some(reader.to_string_lossy().into_owned()),
                ..EnvSnapshot::default()
            };
            let mut config = DesktopConfig::from_snapshot(&env).unwrap();
            assert!(config.initial_launch_url.is_some());
            discard_resume_nonce(&mut config, Some(std::ffi::OsStr::new(RESUME_ARG)));
            assert!(config.initial_launch_url.is_none());
            assert!(config.verified_launch(&env, None, None, false).is_none());
            fs::remove_dir_all(home).unwrap();
        }

        #[test]
        fn detects_an_atomic_install_and_rejects_unsafe_replacements() {
            let home = test_dir();
            let bin = home.join(".local/bin");
            fs::create_dir_all(&bin).unwrap();
            let installed = bin.join("hobotnica-desktop");
            let running = home.join("running");
            let staged = bin.join("staged");
            fs::write(&installed, "old").unwrap();
            fs::set_permissions(&installed, fs::Permissions::from_mode(0o755)).unwrap();
            fs::hard_link(&installed, &running).unwrap();
            let uid = gtk::gio::Credentials::new().unix_user().unwrap();
            assert!(!installed_binary_changed(&running, &installed, uid));

            fs::write(&staged, "new").unwrap();
            fs::set_permissions(&staged, fs::Permissions::from_mode(0o755)).unwrap();
            fs::rename(staged, &installed).unwrap();
            assert!(installed_binary_changed(&running, &installed, uid));
            assert!(!installed_binary_changed(&running, &installed, uid ^ 1));

            for mode in [0o644, 0o757] {
                fs::set_permissions(&installed, fs::Permissions::from_mode(mode)).unwrap();
                assert!(!installed_binary_changed(&running, &installed, uid));
            }
            fs::set_permissions(&installed, fs::Permissions::from_mode(0o755)).unwrap();
            fs::set_permissions(&bin, fs::Permissions::from_mode(0o777)).unwrap();
            assert!(!installed_binary_changed(&running, &installed, uid));
            fs::set_permissions(&bin, fs::Permissions::from_mode(0o755)).unwrap();

            fs::rename(&installed, home.join("new")).unwrap();
            symlink(home.join("new"), &installed).unwrap();
            assert!(!installed_binary_changed(&running, &installed, uid));
            fs::remove_file(&installed).unwrap();
            fs::create_dir(&installed).unwrap();
            assert!(!installed_binary_changed(&running, &installed, uid));
            fs::remove_dir_all(home).unwrap();
        }

        #[test]
        fn releases_private_bus_name_before_fixed_path_relaunch() {
            use tauri::test::{mock_builder, mock_context, noop_assets};

            const PRIVATE_BUS: &str = "HOBOTNICA_DESKTOP_TEST_PRIVATE_BUS";
            if std::env::var_os(PRIVATE_BUS).is_none() {
                let output = Command::new("dbus-run-session")
                    .arg("--")
                    .arg(std::env::current_exe().unwrap())
                    .args([
                        "--exact",
                        "tests::linux::releases_private_bus_name_before_fixed_path_relaunch",
                    ])
                    .env(PRIVATE_BUS, "1")
                    .output();
                let output = match output {
                    Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                        eprintln!("dbus-run-session is unavailable");
                        return;
                    }
                    result => result.unwrap(),
                };
                assert!(
                    output.status.success(),
                    "{}\n{}",
                    String::from_utf8_lossy(&output.stdout),
                    String::from_utf8_lossy(&output.stderr)
                );
                return;
            }

            let mut context = mock_context(noop_assets());
            context.config_mut().identifier = "dev.hobotnica.desktop".into();
            let app = mock_builder()
                .plugin(tauri_plugin_single_instance::init(|_, _, _| {}))
                .build(context)
                .unwrap();
            let bus = gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE).unwrap();
            let has_owner =
                || linux_shell::name_has_owner(&bus, "dev.hobotnica.desktop.SingleInstance");

            assert!(has_owner());
            let home = test_dir();
            let installed = home.join(".local/bin/hobotnica-desktop");
            fs::create_dir_all(installed.parent().unwrap()).unwrap();
            fs::write(
                &installed,
                "#!/bin/sh\nprintf '%s\\n' \"$0\" \"$1\" \"$HOBOTNICA_URL\"",
            )
            .unwrap();
            fs::set_permissions(&installed, fs::Permissions::from_mode(0o700)).unwrap();
            let base = Url::parse("http://127.0.0.1:5833/").unwrap();
            let current = base.join("thread/123?foo=1#nonce=old").unwrap();
            let target = recovery_target(&base, Some(&current));
            let replacement = Mutex::new(Some(replacement_command(&installed, &target)));

            release_before_relaunch(app.handle(), tauri::RunEvent::Exit, &replacement);
            assert!(!has_owner());
            let output = replacement.into_inner().unwrap().unwrap().output().unwrap();
            assert!(output.status.success());
            assert_eq!(
                String::from_utf8(output.stdout).unwrap(),
                format!(
                    "{}\n{RESUME_ARG}\nhttp://127.0.0.1:5833/thread/123?foo=1\n",
                    installed.display()
                )
            );
            fs::remove_dir_all(home).unwrap();
        }
    }
}
