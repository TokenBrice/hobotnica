//! Native WebKitGTK policy, crash recovery, zoom, and shortcuts for the main window.
use crate::config::WebviewHwAccel;
use crate::linux_shell::{self, Shell};
use crate::navigation::{
    encode_uri_component, is_allowed_external_url, is_fallback_retry, is_same_app_origin,
    is_same_server_origin, needs_launch, recovery_target, url_origin_root,
};
use crate::profile::{next_zoom_in, next_zoom_out, Zoom, DEFAULT_ZOOM_LEVEL};
use crate::{open_external_url, LaunchRecovery};
use gtk::gdk::{keys, ModifierType, ScrollDirection};
use gtk::glib::{self, subclass::SignalId, translate::IntoGlib, ObjectType, Propagation};
use gtk::prelude::{Cast, ObjectExt, WidgetExt};
use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::Manager;
use url::Url;
use webkit2gtk::{
    HardwareAccelerationPolicy, LoadEvent, NavigationPolicyDecision, NavigationPolicyDecisionExt,
    NavigationType, NetworkError, PluginError, PolicyDecisionExt, PolicyDecisionType, PolicyError,
    SettingsExt, URIRequestExt, UserContentInjectedFrames, UserContentManagerExt, UserScript,
    UserScriptInjectionTime, WebProcessTerminationReason, WebView, WebViewExt,
};

const CRASH_FALLBACK_PREFIX: &str = "tauri://localhost/index.html?reason=crashed";
const SMOOTH_SCROLL_STEP_THRESHOLD: f64 = 0.8;
const SMOOTH_SCROLL_RESET_GAP: Duration = Duration::from_millis(300);
const EXTERNAL_LINK_WORLD: &str = "hobotnica-desktop-external-links";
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

#[derive(Debug, Default)]
pub struct SmoothScrollAccumulator {
    accumulated: f64,
    last_at: Option<Instant>,
}

impl SmoothScrollAccumulator {
    pub fn push(&mut self, delta_y: f64, now: Instant) -> i32 {
        if !delta_y.is_finite() || delta_y == 0.0 {
            return 0;
        }
        let stale = self
            .last_at
            .map(|prev| now.saturating_duration_since(prev) > SMOOTH_SCROLL_RESET_GAP)
            .unwrap_or(true);
        let reversed = self.accumulated != 0.0 && self.accumulated.signum() != delta_y.signum();
        if stale || reversed {
            self.accumulated = 0.0;
        }
        self.last_at = Some(now);
        self.accumulated += delta_y;

        if self.accumulated <= -SMOOTH_SCROLL_STEP_THRESHOLD {
            self.accumulated = 0.0;
            1
        } else if self.accumulated >= SMOOTH_SCROLL_STEP_THRESHOLD {
            self.accumulated = 0.0;
            -1
        } else {
            0
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum CrashRecoveryAction {
    Reload,
    ReloadWithoutAcceleration,
    ShowFallback,
    Stop,
}

#[derive(Default)]
pub struct CrashRecoveryTracker {
    crashes: Vec<Instant>,
    session_crashes: usize,
    tripped: bool,
}

impl CrashRecoveryTracker {
    pub fn record(&mut self, now: Instant) -> CrashRecoveryAction {
        if self.tripped {
            return CrashRecoveryAction::Stop;
        }
        self.crashes
            .retain(|at| now.saturating_duration_since(*at) < Duration::from_secs(30));
        if self.crashes.len() == 3 {
            self.tripped = true;
            return CrashRecoveryAction::ShowFallback;
        }
        self.crashes.push(now);
        self.session_crashes += 1;
        if self.session_crashes == 1 {
            CrashRecoveryAction::Reload
        } else {
            CrashRecoveryAction::ReloadWithoutAcceleration
        }
    }

    pub fn is_tripped(&self) -> bool {
        self.tripped
    }

    pub fn reset(&mut self) {
        self.crashes.clear();
        self.tripped = false;
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum ReloadAction {
    Normal,
    BypassCache,
}

pub fn classify_reload_shortcut(key: keys::Key, modifiers: ModifierType) -> Option<ReloadAction> {
    use gtk::gdk::{keys::constants as key, ModifierType as Mod};

    if modifiers.intersects(Mod::MOD1_MASK | Mod::SUPER_MASK | Mod::META_MASK) {
        return None;
    }
    let ctrl = modifiers.contains(Mod::CONTROL_MASK);
    let shift = modifiers.contains(Mod::SHIFT_MASK);
    match (key, ctrl, shift) {
        (key::R | key::r, true, true) | (key::F5, true, false) => Some(ReloadAction::BypassCache),
        (key::F5, false, _) => Some(ReloadAction::Normal),
        _ => None,
    }
}

fn reload_webview(webview: &WebView, action: ReloadAction) {
    match action {
        ReloadAction::Normal => webview.reload(),
        ReloadAction::BypassCache => webview.reload_bypass_cache(),
    }
}

fn zoom_modifiers(state: ModifierType) -> bool {
    state.contains(ModifierType::CONTROL_MASK)
        && !state.intersects(
            ModifierType::MOD1_MASK | ModifierType::SUPER_MASK | ModifierType::META_MASK,
        )
}

/// Crash tracker plus the queued recovery reload, shared by the crash, load, and key handlers.
#[derive(Default)]
struct CrashState {
    tracker: RefCell<CrashRecoveryTracker>,
    pending: RefCell<Option<glib::SourceId>>,
}

impl CrashState {
    fn cancel_pending(&self) {
        if let Some(source) = self.pending.borrow_mut().take() {
            source.remove();
        }
    }
}

/// Shared handles every native handler needs; `shell` and `native` are absent without a GTK window.
#[derive(Clone)]
struct Handles {
    window: tauri::WebviewWindow,
    recovery: Arc<LaunchRecovery>,
    native: Option<glib::WeakRef<gtk::ApplicationWindow>>,
    shell: Option<Rc<Shell>>,
    crashes: Rc<CrashState>,
    zoom_save: Rc<Cell<Option<glib::SourceId>>>,
}

impl Handles {
    fn with_native(&self, apply: impl FnOnce(&Shell, &gtk::ApplicationWindow)) {
        if let (Some(shell), Some(native)) = (
            self.shell.as_deref(),
            self.native.as_ref().and_then(glib::WeakRef::upgrade),
        ) {
            apply(shell, &native);
        }
    }
}

pub fn configure(window: &tauri::WebviewWindow, recovery: Arc<LaunchRecovery>) {
    let config = &recovery.config;
    let devtools_enabled = config.devtools_enabled;
    let media_enabled = config.webview_media_enabled;
    let acceleration_policy = match config.webview_hw_accel {
        WebviewHwAccel::Auto => HardwareAccelerationPolicy::OnDemand,
        WebviewHwAccel::On => HardwareAccelerationPolicy::Always,
        WebviewHwAccel::Never => HardwareAccelerationPolicy::Never,
    };
    let initial_zoom = window.state::<Zoom>().level();
    let window = window.clone();

    let _ = window.clone().with_webview(move |platform_webview| {
        let webview = platform_webview.inner();
        if let Some(settings) = WebViewExt::settings(&webview) {
            settings.set_enable_developer_extras(devtools_enabled);
            settings.set_hardware_acceleration_policy(acceleration_policy);
            // Disabled by default: WebKitGTK aborts on HTMLMediaElement without optional GStreamer plugins.
            settings.set_enable_media(media_enabled);
        }
        webview.set_zoom_level(initial_zoom);
        install_navigation_policy(&webview, &window, &recovery);

        let native = window.gtk_window().ok();
        let handles = Handles {
            shell: native.as_ref().map(|native| Shell::attach(&window, native)),
            native: native.as_ref().map(|native| native.downgrade()),
            window,
            recovery,
            crashes: Rc::default(),
            zoom_save: Rc::default(),
        };
        poll_presence_and_launch(&webview, handles.clone());
        install_crash_recovery(&webview, handles.clone());
        install_load_tracking(&webview, handles.clone());
        install_scroll_zoom(&webview, handles.clone());
        if let Some(native) = native {
            install_shortcuts(&native, &webview, handles, devtools_enabled);
        }
    });
}

fn open_verified_external_link(webview: &WebView, action: &webkit2gtk::NavigationAction, url: Url) {
    if action.is_user_gesture()
        && !action.clone().is_redirect()
        && action.navigation_type() == NavigationType::LinkClicked
        && is_allowed_external_url(&url)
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

/// Keeps top-level navigation on the loopback cockpit and hands verified link clicks to `xdg-open`.
fn install_navigation_policy(
    webview: &WebView,
    window: &tauri::WebviewWindow,
    recovery: &Arc<LaunchRecovery>,
) {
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

    let signal = SignalId::lookup("decide-policy", webview.type_()).expect("WebKit policy signal");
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

    let policy_base = recovery.config.base_url.clone();
    let retry_window = window.clone();
    let retry_recovery = Arc::clone(recovery);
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
        let internal = is_same_app_origin(&url, &policy_base);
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
    let popup_base = recovery.config.base_url.clone();
    webview.connect_create(move |wv, action| {
        if let Some(url) = action
            .request()
            .and_then(|request| request.uri())
            .and_then(|uri| Url::parse(uri.as_str()).ok())
            .filter(|url| !is_same_app_origin(url, &popup_base))
        {
            open_verified_external_link(wv, action, url);
        }
        None
    });
}

fn poll_presence_and_launch(webview: &WebView, handles: Handles) {
    let weak_webview = webview.downgrade();
    glib::timeout_add_local(Duration::from_secs(2), move || {
        if weak_webview.upgrade().is_none() {
            return glib::ControlFlow::Break;
        }
        if let (Some(shell), Some(native)) = (
            handles.shell.as_ref(),
            handles.native.as_ref().and_then(glib::WeakRef::upgrade),
        ) {
            shell.poll_presence(&native, &handles.recovery);
        }
        handles.recovery.try_launch(&handles.window, false);
        glib::ControlFlow::Continue
    });
}

fn fallback_target(handles: &Handles) -> String {
    encode_uri_component(url_origin_root(&handles.recovery.config.base_url).as_str())
}

fn install_crash_recovery(webview: &WebView, handles: Handles) {
    let crash_fallback = format!(
        "{CRASH_FALLBACK_PREFIX}&target={}",
        fallback_target(&handles)
    );
    webview.connect_web_process_terminated(move |wv, reason| {
        if reason == WebProcessTerminationReason::TerminatedByApi {
            return;
        }
        eprintln!("hobotnica-desktop: WebKit web process terminated: {reason:?}");
        let action = handles.crashes.tracker.borrow_mut().record(Instant::now());
        handles.crashes.cancel_pending();
        if action == CrashRecoveryAction::Stop {
            handles.with_native(|shell, native| shell.set_renderer_stopped(native, true));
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
        let crashes = Rc::clone(&handles.crashes);
        let app = handles.window.app_handle().clone();
        let fallback = crash_fallback.clone();
        let source = glib::timeout_add_local_once(Duration::from_millis(150), move || {
            crashes.pending.borrow_mut().take();
            let Some(wv) = wv.upgrade() else {
                return;
            };
            wv.set_zoom_level(app.state::<Zoom>().level());
            if action == CrashRecoveryAction::ShowFallback {
                wv.load_uri(&fallback);
            } else {
                reload_webview(&wv, ReloadAction::Normal);
            }
        });
        *handles.crashes.pending.borrow_mut() = Some(source);
    });
}

/// Routes server load failures to the offline page and clears crash state on fresh navigation.
fn install_load_tracking(webview: &WebView, handles: Handles) {
    let fallback_target = fallback_target(&handles);
    let failure = handles.clone();
    webview.connect_load_failed(move |wv, _, failing_uri, error| {
        if failure.crashes.tracker.borrow().is_tripped()
            || failure.crashes.pending.borrow().is_some()
            || failing_uri.starts_with("tauri://")
            || error.matches(NetworkError::Cancelled)
            || error.matches(PolicyError::FrameLoadInterruptedByPolicyChange)
            || error.matches(PolicyError::CannotShowMimeType)
            || error.matches(PolicyError::CannotShowUri)
            || error.matches(PluginError::WillHandleLoad)
        {
            return false;
        }
        let base = &failure.recovery.config.base_url;
        let Some(failed) = Url::parse(failing_uri)
            .ok()
            .filter(|failed| is_same_server_origin(failed, base))
        else {
            return false;
        };
        failure.recovery.keep_unopened_target(&failed);
        let resume = encode_uri_component(recovery_target(base, Some(&failed)).as_str());
        wv.load_uri(&format!(
            "tauri://localhost/index.html?target={fallback_target}&resume={resume}"
        ));
        true
    });

    let on_crash_page = Cell::new(false);
    webview.connect_load_changed(move |wv, event| match event {
        LoadEvent::Committed => {
            on_crash_page.set(
                wv.uri()
                    .as_deref()
                    .is_some_and(|uri| uri.starts_with(CRASH_FALLBACK_PREFIX)),
            );
            if let Some(native) = handles.native.as_ref().and_then(glib::WeakRef::upgrade) {
                if let Some(shell) = &handles.shell {
                    shell.set_renderer_stopped(&native, false);
                }
                linux_shell::publish_visibility(
                    &handles.window,
                    linux_shell::native_hidden(&native),
                );
            }
        }
        LoadEvent::Started if on_crash_page.replace(false) => {
            // The crash page only reconnects when the user asks it to.
            handles.crashes.tracker.borrow_mut().reset();
        }
        _ => {}
    });
}

fn set_zoom(webview: &WebView, handles: &Handles, level: f64) {
    if !handles.window.state::<Zoom>().set(level) {
        return;
    }
    webview.set_zoom_level(level);
    if let Some(source) = handles.zoom_save.take() {
        source.remove();
    }
    let pending = Rc::clone(&handles.zoom_save);
    let app = handles.window.app_handle().clone();
    let source = glib::timeout_add_local_once(Duration::from_millis(350), move || {
        pending.take();
        tauri::async_runtime::spawn_blocking(move || app.state::<Zoom>().flush());
    });
    handles.zoom_save.set(Some(source));
}

fn install_scroll_zoom(webview: &WebView, handles: Handles) {
    let accumulator = RefCell::new(SmoothScrollAccumulator::default());
    webview.connect_scroll_event(move |wv, scroll_event| {
        if !zoom_modifiers(scroll_event.state()) {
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
                accumulator.borrow_mut().push(dy, Instant::now())
            }
            _ => return Propagation::Proceed,
        };
        if step > 0 {
            set_zoom(wv, &handles, next_zoom_in(wv.zoom_level()));
        } else if step < 0 {
            set_zoom(wv, &handles, next_zoom_out(wv.zoom_level()));
        }
        Propagation::Stop
    });
}

/// Reload (F5, Ctrl+F5, Ctrl+Shift+R), devtools (F12, Ctrl+Shift+I), and Ctrl zoom keys.
fn install_shortcuts(
    native: &gtk::ApplicationWindow,
    webview: &WebView,
    handles: Handles,
    devtools_enabled: bool,
) {
    let webview = webview.clone();
    native.connect_key_press_event(move |native, key_event| {
        let keyval = key_event.keyval();
        let state = key_event.state();

        if let Some(action) = classify_reload_shortcut(keyval, state) {
            handles.crashes.cancel_pending();
            handles.crashes.tracker.borrow_mut().reset();
            if let Some(shell) = &handles.shell {
                shell.set_renderer_stopped(native, false);
            }
            let current = webview.uri().and_then(|uri| Url::parse(uri.as_str()).ok());
            if needs_launch(current.as_ref(), true) {
                handles.recovery.try_launch(&handles.window, true);
            } else {
                reload_webview(&webview, action);
            }
            return Propagation::Stop;
        }

        let devtools_key = keyval == keys::constants::F12
            || state.contains(ModifierType::CONTROL_MASK | ModifierType::SHIFT_MASK)
                && matches!(keyval, keys::constants::I | keys::constants::i);
        if devtools_enabled && devtools_key {
            if handles.window.is_devtools_open() {
                handles.window.close_devtools();
            } else {
                handles.window.open_devtools();
            }
            return Propagation::Stop;
        }

        if zoom_modifiers(state) {
            let target_zoom = match keyval {
                keys::constants::plus | keys::constants::equal | keys::constants::KP_Add => {
                    Some(next_zoom_in(webview.zoom_level()))
                }
                keys::constants::minus | keys::constants::KP_Subtract => {
                    Some(next_zoom_out(webview.zoom_level()))
                }
                keys::constants::_0 | keys::constants::KP_0 => Some(DEFAULT_ZOOM_LEVEL),
                _ => None,
            };
            if let Some(next) = target_zoom {
                set_zoom(&webview, &handles, next);
                return Propagation::Stop;
            }
        }

        Propagation::Proceed
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trips_crash_recovery_and_stays_open_until_manual_reset() {
        let mut tracker = CrashRecoveryTracker::default();
        let start = Instant::now();
        assert!(!tracker.is_tripped());
        for (seconds, expected) in [
            (0, CrashRecoveryAction::Reload),
            (1, CrashRecoveryAction::ReloadWithoutAcceleration),
            (2, CrashRecoveryAction::ReloadWithoutAcceleration),
            (3, CrashRecoveryAction::ShowFallback),
            (4, CrashRecoveryAction::Stop),
        ] {
            assert_eq!(
                tracker.record(start + Duration::from_secs(seconds)),
                expected
            );
            assert_eq!(tracker.is_tripped(), seconds >= 3);
        }
        tracker.reset();
        assert!(!tracker.is_tripped());
        assert_eq!(
            tracker.record(start + Duration::from_secs(5)),
            CrashRecoveryAction::ReloadWithoutAcceleration
        );
        tracker.record(start + Duration::from_secs(6));
        tracker.record(start + Duration::from_secs(7));
        assert_eq!(
            tracker.record(start + Duration::from_secs(8)),
            CrashRecoveryAction::ShowFallback
        );
        assert_eq!(
            tracker.record(start + Duration::from_secs(40)),
            CrashRecoveryAction::Stop
        );
        assert!(tracker.is_tripped());
    }

    #[test]
    fn expires_crashes_individually_at_the_window_boundary() {
        let mut tracker = CrashRecoveryTracker::default();
        let start = Instant::now();
        tracker.record(start);
        tracker.record(start + Duration::from_secs(1));
        tracker.record(start + Duration::from_secs(2));
        assert_eq!(
            tracker.record(start + Duration::from_secs(30)),
            CrashRecoveryAction::ReloadWithoutAcceleration
        );
        assert_eq!(
            tracker.record(start + Duration::from_secs(60)),
            CrashRecoveryAction::ReloadWithoutAcceleration
        );
    }

    #[test]
    fn downgrades_acceleration_after_two_crashes_outside_the_window() {
        let mut tracker = CrashRecoveryTracker::default();
        let start = Instant::now();
        assert_eq!(tracker.record(start), CrashRecoveryAction::Reload);
        for seconds in [45, 90, 135, 180] {
            assert_eq!(
                tracker.record(start + Duration::from_secs(seconds)),
                CrashRecoveryAction::ReloadWithoutAcceleration
            );
            assert!(!tracker.is_tripped());
        }
    }

    #[test]
    fn classifies_reload_shortcuts() {
        use gtk::gdk::{keys::constants as key, ModifierType as Mod};

        let ctrl = Mod::CONTROL_MASK;
        let shift = Mod::SHIFT_MASK;
        let none = Mod::empty();
        for (key, modifiers, expected) in [
            (key::R, ctrl | shift, Some(ReloadAction::BypassCache)),
            (
                key::r,
                ctrl | shift | Mod::LOCK_MASK,
                Some(ReloadAction::BypassCache),
            ),
            (key::F5, ctrl, Some(ReloadAction::BypassCache)),
            (key::F5, none, Some(ReloadAction::Normal)),
            (key::F5, shift, Some(ReloadAction::Normal)),
            (key::r, ctrl, None),
            (key::R, shift, None),
            (key::F5, ctrl | shift, None),
            (key::F5, Mod::MOD1_MASK, None),
            (key::R, ctrl | shift | Mod::SUPER_MASK, None),
            (key::F5, ctrl | Mod::META_MASK, None),
            (key::F6, none, None),
        ] {
            assert_eq!(classify_reload_shortcut(key, modifiers), expected);
        }
    }

    #[test]
    fn smooth_scroll_accumulator_handles_discrete_and_fractional_events() {
        let mut acc = SmoothScrollAccumulator::default();
        let t0 = Instant::now();

        // Standard discrete Wayland wheel click (dy = -1.0 -> zoom in, +1.0 -> zoom out).
        assert_eq!(acc.push(-1.0, t0), 1);
        assert_eq!(acc.push(1.0, t0 + Duration::from_millis(20)), -1);

        // Fractional high-res/touchpad deltas accumulate until threshold.
        assert_eq!(acc.push(-0.25, t0 + Duration::from_millis(40)), 0);
        assert_eq!(acc.push(-0.25, t0 + Duration::from_millis(60)), 0);
        assert_eq!(acc.push(-0.25, t0 + Duration::from_millis(80)), 0);
        assert_eq!(acc.push(-0.25, t0 + Duration::from_millis(100)), 1);

        // Direction reversal or stale gap clears partial accumulation.
        assert_eq!(acc.push(-0.5, t0 + Duration::from_millis(120)), 0);
        assert_eq!(acc.push(0.5, t0 + Duration::from_millis(140)), 0);
        assert_eq!(acc.push(0.5, t0 + Duration::from_millis(160)), -1);
        assert_eq!(acc.push(-0.6, t0 + Duration::from_millis(200)), 0);
        assert_eq!(acc.push(-0.5, t0 + Duration::from_millis(600)), 0);
    }
}
