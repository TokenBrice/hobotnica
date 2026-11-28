mod config;

use config::{
    encode_uri_component, is_local_fallback, is_same_app_origin, is_server_reachable, needs_launch,
    url_origin_root, DesktopConfig, EnvSnapshot,
};
use std::fs;
use std::path::Path;
#[cfg(target_os = "linux")]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::webview::NewWindowResponse;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use url::Url;

const APP_TITLE: &str = "Hobotnica";
const NONCE_RETRY_DELAY: Duration = Duration::from_secs(30);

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

struct LaunchRecovery {
    config: DesktopConfig,
    env: EnvSnapshot,
    initial_launch: Mutex<Option<Url>>,
    next_mint: Mutex<Option<Instant>>,
    pending: AtomicBool,
}

impl LaunchRecovery {
    fn try_launch(self: &Arc<Self>, window: &tauri::WebviewWindow, manual: bool) {
        let current = window.url().ok();
        if !needs_launch(current.as_ref(), manual) || self.pending.swap(true, Ordering::AcqRel) {
            return;
        }

        let window = window.clone();
        let recovery = Arc::clone(self);
        tauri::async_runtime::spawn_blocking(move || {
            let reachable =
                is_server_reachable(&recovery.config.base_url, Duration::from_millis(300));
            let minted = if reachable && recovery.initial_launch.lock().unwrap().is_none() {
                let mut next_mint = recovery.next_mint.lock().unwrap();
                if next_mint.is_none_or(|deadline| Instant::now() >= deadline) {
                    let url = recovery.config.mint_launch_url(&recovery.env);
                    if url.fragment().is_none() {
                        *next_mint = Some(Instant::now() + NONCE_RETRY_DELAY);
                    }
                    Some(url)
                } else {
                    None
                }
            } else {
                None
            };
            let main_window = window.clone();
            let main_recovery = Arc::clone(&recovery);
            if window
                .run_on_main_thread(move || {
                    let current = main_window.url().ok();
                    if needs_launch(current.as_ref(), manual) {
                        if reachable {
                            let mut initial_launch = main_recovery.initial_launch.lock().unwrap();
                            let url = initial_launch
                                .as_ref()
                                .cloned()
                                .or(minted)
                                .unwrap_or_else(|| main_recovery.config.base_url.clone());
                            if main_window.navigate(url).is_ok() {
                                initial_launch.take();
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
    use gtk::prelude::{Cast, GtkWindowExt, ObjectExt, WidgetExt};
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

        let poll_window = toggle_window.clone();
        let poll_recovery = Arc::clone(&recovery);
        let weak_webview = webview.downgrade();
        glib::timeout_add_local(Duration::from_secs(2), move || {
            if weak_webview.upgrade().is_none() {
                return glib::ControlFlow::Break;
            }
            poll_recovery.try_launch(&poll_window, false);
            glib::ControlFlow::Continue
        });

        let crash_fallback = format!("{CRASH_FALLBACK_PREFIX}&target={fallback_target}");
        let crashes = Rc::new(RefCell::new(CrashRecoveryTracker::default()));
        let pending_recovery = Rc::new(RefCell::new(None::<glib::SourceId>));
        let gtk_window = toggle_window.gtk_window().ok();
        let native_window = gtk_window.as_ref().map(|window| window.downgrade());

        let crash_tracker = crashes.clone();
        let crash_pending = pending_recovery.clone();
        let crash_data_dir = webview_data_dir.clone();
        let crash_window = native_window.clone();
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
                if let Some(window) = crash_window.as_ref().and_then(glib::WeakRef::upgrade) {
                    window.set_title("Hobotnica renderer stopped - press F5 to reload");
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
            if !Url::parse(failing_uri).is_ok_and(|url| {
                config::is_same_server_origin(&url, &failure_base, allow_non_loopback)
            }) {
                return false;
            }
            wv.load_uri(&format!(
                "tauri://localhost/index.html?target={fallback_target}"
            ));
            true
        });

        let navigation_tracker = crashes.clone();
        let on_crash_page = Cell::new(false);
        webview.connect_load_changed(move |wv, event| match event {
            LoadEvent::Committed => {
                on_crash_page.set(
                    wv.uri()
                        .as_deref()
                        .is_some_and(|uri| uri.starts_with(CRASH_FALLBACK_PREFIX)),
                );
                if let Some(window) = native_window.as_ref().and_then(glib::WeakRef::upgrade) {
                    window.set_title(APP_TITLE);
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
                    window.set_title(APP_TITLE);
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

    let app_result = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
                if let Some(recovery) = app.try_state::<Arc<LaunchRecovery>>() {
                    recovery.inner().try_launch(&window, true);
                }
            }
        }))
        .setup(move |app| {
            let mut config = config;
            ensure_private_dir(&config.webview_data_dir)?;

            let encoded = encode_uri_component(url_origin_root(&config.base_url).as_str());
            let initial_url =
                WebviewUrl::App(format!("index.html?reason=connecting&target={encoded}").into());
            let recovery = Arc::new(LaunchRecovery {
                initial_launch: Mutex::new(config.initial_launch_url.take()),
                next_mint: Mutex::new(None),
                pending: AtomicBool::new(false),
                config,
                env,
            });
            app.manage(Arc::clone(&recovery));

            let builder = WebviewWindowBuilder::new(app, "main", initial_url)
                .title(APP_TITLE)
                .inner_size(1440.0, 920.0)
                .min_inner_size(480.0, 420.0)
                .background_color(tauri::window::Color(6, 6, 7, 255))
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
                let window = builder.build()?;
                configure_linux_webview(&window, Arc::clone(&recovery));
                recovery.try_launch(&window, false);
            }
            #[cfg(not(target_os = "linux"))]
            builder.build()?;

            Ok(())
        })
        .run(tauri::generate_context!());

    if let Err(err) = app_result {
        eprintln!("Error: failed to run hobotnica-desktop: {err}");
        std::process::exit(1);
    }
}
