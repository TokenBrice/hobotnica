mod config;

use config::{
    encode_uri_component, is_allowed_external_url, is_same_app_origin, is_server_reachable,
    DesktopConfig,
};
use std::fs;
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;
use tauri::webview::NewWindowResponse;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use url::Url;

const APP_TITLE: &str = "Hobotnica";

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

fn open_external_url(url: &Url) {
    if !is_allowed_external_url(url) {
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
fn reload_webview(webview: &webkit2gtk::WebView, base_url: &Url, action: config::ReloadAction) {
    use webkit2gtk::WebViewExt;

    if webview.uri().is_none_or(|uri| uri.starts_with("tauri://")) {
        webview.load_uri(base_url.as_str());
    } else {
        match action {
            config::ReloadAction::Normal => webview.reload(),
            config::ReloadAction::BypassCache => webview.reload_bypass_cache(),
        }
    }
}

#[cfg(target_os = "linux")]
fn configure_linux_webview(window: &tauri::WebviewWindow, config: &DesktopConfig) {
    use config::{
        classify_reload_shortcut, load_persisted_zoom, next_zoom_in, next_zoom_out,
        save_persisted_zoom, CrashRecoveryAction, CrashRecoveryTracker, ReloadAction,
        SmoothScrollAccumulator, WebviewHwAccel, DEFAULT_ZOOM_LEVEL,
    };
    use gtk::gdk::{keys, ModifierType, ScrollDirection};
    use gtk::glib::{self, Propagation};
    use gtk::prelude::{GtkWindowExt, ObjectExt, WidgetExt};
    use std::cell::{Cell, RefCell};
    use std::rc::Rc;
    use std::time::Instant;
    use webkit2gtk::{
        HardwareAccelerationPolicy, LoadEvent, NetworkError, PluginError, PolicyError, SettingsExt,
        WebProcessTerminationReason, WebViewExt,
    };

    const CRASH_FALLBACK_PREFIX: &str = "tauri://localhost/index.html?reason=crashed";

    let toggle_window = window.clone();
    let base_url = config.base_url.clone();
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

        let crash_fallback = format!(
            "{CRASH_FALLBACK_PREFIX}&target={}",
            encode_uri_component(base_url.as_str())
        );
        let crashes = Rc::new(RefCell::new(CrashRecoveryTracker::default()));
        let pending_recovery = Rc::new(RefCell::new(None::<glib::SourceId>));
        let gtk_window = toggle_window.gtk_window().ok();
        let native_window = gtk_window.as_ref().map(|window| window.downgrade());

        let crash_tracker = crashes.clone();
        let crash_pending = pending_recovery.clone();
        let crash_base = base_url.clone();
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
            let base = crash_base.clone();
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
                    reload_webview(&wv, &base, ReloadAction::Normal);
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
            let target = Url::parse(failing_uri).ok().filter(|url| {
                config::is_same_server_origin(url, &failure_base, allow_non_loopback)
            });
            let encoded_target =
                encode_uri_component(target.as_ref().unwrap_or(&failure_base).as_str());
            wv.load_uri(&format!(
                "tauri://localhost/index.html?target={encoded_target}"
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
                    reload_webview(&key_webview, &base_url, action);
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
    let config = match DesktopConfig::from_env() {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("Error: {err}");
            std::process::exit(1);
        }
    };

    if let Err(err) = ensure_private_dir(&config.webview_data_dir) {
        eprintln!("Error: {err}");
        std::process::exit(1);
    }

    let app_result = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .setup(move |app| {
            let initial_url = if is_server_reachable(&config.base_url, Duration::from_millis(300)) {
                WebviewUrl::External(config.launch_url.clone())
            } else {
                let encoded = encode_uri_component(config.base_url.as_str());
                WebviewUrl::App(format!("index.html?target={encoded}").into())
            };

            let nav_base = config.base_url.clone();
            let nav_allow_non_loopback = config.allow_non_loopback;
            let popup_base = config.base_url.clone();
            let popup_allow_non_loopback = config.allow_non_loopback;

            let window = WebviewWindowBuilder::new(app, "main", initial_url)
                .title(APP_TITLE)
                .inner_size(1440.0, 920.0)
                .min_inner_size(480.0, 420.0)
                .background_color(tauri::window::Color(6, 6, 7, 255))
                .data_directory(config.webview_data_dir.clone())
                .initialization_script(INIT_SCRIPT)
                .on_navigation(move |url| {
                    if is_same_app_origin(url, &nav_base, nav_allow_non_loopback) {
                        return true;
                    }
                    if is_allowed_external_url(url) {
                        open_external_url(url);
                    }
                    false
                })
                .on_new_window(move |url, _features| {
                    if is_same_app_origin(&url, &popup_base, popup_allow_non_loopback) {
                        return NewWindowResponse::Allow;
                    }
                    if is_allowed_external_url(&url) {
                        open_external_url(&url);
                    }
                    NewWindowResponse::Deny
                })
                .build()?;

            #[cfg(target_os = "linux")]
            configure_linux_webview(&window, &config);

            Ok(())
        })
        .run(tauri::generate_context!());

    if let Err(err) = app_result {
        eprintln!("Error: failed to run hobotnica-desktop: {err}");
        std::process::exit(1);
    }
}
