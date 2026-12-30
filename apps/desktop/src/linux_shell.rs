use crate::profile::{
    WindowState, DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH,
};
use crate::{show_window, LaunchRecovery, APP_TITLE};
use gtk::gdk::WindowState as GdkState;
use gtk::gio;
use gtk::glib::variant::ToVariant;
use gtk::glib::{self, Propagation};
use gtk::prelude::{
    CssProviderExt, GtkSettingsExt, GtkWindowExt, ObjectExt, StyleContextExt, WidgetExt,
};
use std::cell::{Cell, RefCell};
use std::path::PathBuf;
use std::rc::Rc;
use std::sync::atomic::{AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{Manager, WebviewWindow, WindowEvent};

const WATCHERS: [&str; 2] = [
    "org.kde.StatusNotifierWatcher",
    "org.freedesktop.StatusNotifierWatcher",
];

const ATTENTION_BADGE_FILL: [u8; 4] = [255, 191, 77, 255];
const FAULT_BADGE_FILL: [u8; 4] = [255, 59, 107, 255];
const BADGE_RING_COLOR: [u8; 4] = [10, 14, 24, 255];

pub(crate) fn format_rgb_hex(color: tauri::window::Color) -> String {
    format!("#{:02x}{:02x}{:02x}", color.0, color.1, color.2)
}

fn chrome_surface_color(color: tauri::window::Color) -> tauri::window::Color {
    // Maps Nightrunner canvas #060a14 to deep void #03060c while keeping custom dark themes deeper.
    let scale = |channel: u8| ((u16::from(channel) * 3) / 5) as u8;
    tauri::window::Color(scale(color.0), scale(color.1), scale(color.2), 255)
}

pub(crate) fn nightrunner_chrome_css(background: tauri::window::Color) -> String {
    let surface = format_rgb_hex(background);
    let chrome = format_rgb_hex(chrome_surface_color(background));
    format!(
        "window {{\n\
           background-color: {surface};\n\
           color: #edf3ff;\n\
         }}\n\
         headerbar,\n\
         headerbar.titlebar {{\n\
           background-color: {chrome};\n\
           background-image: none;\n\
           color: #edf3ff;\n\
           border-bottom: 1px solid #1a2538;\n\
           box-shadow: none;\n\
         }}\n\
         headerbar:backdrop,\n\
         headerbar.titlebar:backdrop {{\n\
           background-color: {chrome};\n\
           background-image: none;\n\
           color: #9ab0cf;\n\
           border-bottom-color: #1a2538;\n\
           box-shadow: none;\n\
         }}\n"
    )
}

pub fn apply_nightrunner_chrome(native: &gtk::ApplicationWindow, background: tauri::window::Color) {
    if let Some(settings) = gtk::Settings::default() {
        settings.set_gtk_application_prefer_dark_theme(true);
    }
    let provider = gtk::CssProvider::new();
    let css = nightrunner_chrome_css(background);
    if let Err(err) = provider.load_from_data(css.as_bytes()) {
        eprintln!("Hobotnica desktop GTK chrome CSS failed to load: {err}");
        return;
    }
    if let Some(screen) = WidgetExt::screen(native) {
        gtk::StyleContext::add_provider_for_screen(
            &screen,
            &provider,
            gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
        );
    } else {
        native
            .style_context()
            .add_provider(&provider, gtk::STYLE_PROVIDER_PRIORITY_APPLICATION);
    }
}

pub(super) fn name_has_owner(bus: &gio::DBusConnection, name: &str) -> bool {
    bus.call_sync(
        Some("org.freedesktop.DBus"),
        "/org/freedesktop/DBus",
        "org.freedesktop.DBus",
        "NameHasOwner",
        Some(&(name,).to_variant()),
        None,
        gio::DBusCallFlags::NONE,
        250,
        gio::Cancellable::NONE,
    )
    .ok()
    .and_then(|reply| reply.get::<(bool,)>())
    .is_some_and(|(owned,)| owned)
}

const WATCHER_UNRESOLVED: u8 = 0;
const WATCHER_ABSENT: u8 = 1;
const WATCHER_PRESENT: u8 = 2;

struct WatcherPresence {
    states: [AtomicU8; WATCHERS.len()],
}

impl WatcherPresence {
    fn new() -> Self {
        Self {
            states: std::array::from_fn(|_| AtomicU8::new(WATCHER_UNRESOLVED)),
        }
    }

    fn set(&self, index: usize, available: bool) {
        if let Some(slot) = self.states.get(index) {
            let next = if available {
                WATCHER_PRESENT
            } else {
                WATCHER_ABSENT
            };
            slot.store(next, Ordering::Release);
        }
    }

    fn any_owner(&self, mut fallback_has_owner: impl FnMut(&str) -> bool) -> bool {
        let mut unresolved = Vec::new();
        for (index, name) in WATCHERS.into_iter().enumerate() {
            match self.states[index].load(Ordering::Acquire) {
                WATCHER_PRESENT => return true,
                WATCHER_ABSENT => {}
                _ => unresolved.push((index, name)),
            }
        }
        for (index, name) in unresolved {
            let owned = fallback_has_owner(name);
            let next = if owned {
                WATCHER_PRESENT
            } else {
                WATCHER_ABSENT
            };
            // Only seed slots that have not yet received an async D-Bus watch callback.
            let _ = self.states[index].compare_exchange(
                WATCHER_UNRESOLVED,
                next,
                Ordering::AcqRel,
                Ordering::Acquire,
            );
            if owned {
                return true;
            }
        }
        false
    }
}

fn should_hide_with_presence(
    tray_initialized: bool,
    presence: &WatcherPresence,
    fallback_has_owner: impl FnMut(&str) -> bool,
) -> bool {
    tray_initialized && presence.any_owner(fallback_has_owner)
}

fn indicator_available() -> bool {
    [c"libayatana-appindicator3.so.1", c"libappindicator3.so.1"]
        .into_iter()
        .any(|name| unsafe {
            let handle = libc::dlopen(name.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL);
            !handle.is_null() && libc::dlclose(handle) == 0
        })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TrayBadge {
    None,
    Attention,
    Fault,
}

fn badged_icon(icon: &Image<'_>, fill_color: [u8; 4]) -> Image<'static> {
    let mut rgba = icon.rgba().to_vec();
    let width = i32::from(u16::try_from(icon.width()).expect("app icon width fits u16"));
    let height = i32::from(u16::try_from(icon.height()).expect("app icon height fits u16"));
    let radius = width.min(height) / 5;
    for (index, pixel) in rgba.as_chunks_mut::<4>().0.iter_mut().enumerate() {
        let x = index as i32 % width - (width - radius);
        let y = index as i32 / width - (height - radius);
        let distance = x * x + y * y;
        if distance < radius * radius {
            let fill = radius * 3 / 4;
            *pixel = if distance < fill * fill {
                fill_color
            } else {
                BADGE_RING_COLOR
            };
        }
    }
    Image::new_owned(rgba, icon.width(), icon.height())
}

struct Tray {
    handle: TrayIcon,
    normal: Image<'static>,
    attention: Image<'static>,
    fault: Image<'static>,
}

impl Tray {
    fn icon_for(&self, badge: TrayBadge) -> &Image<'static> {
        match badge {
            TrayBadge::None => &self.normal,
            TrayBadge::Attention => &self.attention,
            TrayBadge::Fault => &self.fault,
        }
    }

    fn build(window: &WebviewWindow) -> tauri::Result<Option<Self>> {
        // libappindicator's loader panics when neither implementation is installed.
        if !indicator_available() {
            eprintln!("Hobotnica tray unavailable. Install libayatana-appindicator or libappindicator-gtk3.");
            return Ok(None);
        }
        let app = window.app_handle();
        let Some(normal) = app.default_window_icon().cloned().map(Image::to_owned) else {
            return Ok(None);
        };
        let attention = badged_icon(&normal, ATTENTION_BADGE_FILL);
        let fault = badged_icon(&normal, FAULT_BADGE_FILL);
        let show = MenuItem::with_id(app, "show", "Show Hobotnica", true, None::<&str>)?;
        let needs_you = MenuItem::with_id(
            app,
            "needs-you",
            "Open oldest Needs You",
            true,
            None::<&str>,
        )?;
        let quit = MenuItem::with_id(app, "quit", "Quit", true, None::<&str>)?;
        let menu = Menu::with_items(app, &[&show, &needs_you, &quit])?;
        let handle = TrayIconBuilder::new()
            .icon(normal.clone())
            .menu(&menu)
            .on_menu_event(|app, event| match event.id().as_ref() {
                "quit" => app.exit(0),
                "show" | "needs-you" => {
                    if let Some(window) = app.get_webview_window("main") {
                        let recovery = app.state::<Arc<LaunchRecovery>>();
                        show_window(&window);
                        if event.id().as_ref() == "needs-you" {
                            recovery.open_needs_you(&window);
                        } else {
                            recovery.try_launch(&window, true);
                        }
                    }
                }
                _ => {}
            })
            .build(app)?;
        Ok(Some(Self {
            handle,
            normal,
            attention,
            fault,
        }))
    }
}

pub struct Geometry {
    path: PathBuf,
    state: Arc<Mutex<WindowState>>,
    save_lock: Arc<Mutex<()>>,
}

impl Geometry {
    pub fn restore(window: &WebviewWindow, path: PathBuf) -> Self {
        let mut state = WindowState::load(&path);
        let current = window.current_monitor().ok().flatten();
        let monitors = window.available_monitors().unwrap_or_default();
        let monitor = current.as_ref().or_else(|| monitors.first());
        let (width, height) =
            monitor.map_or((DEFAULT_WINDOW_WIDTH, DEFAULT_WINDOW_HEIGHT), |monitor| {
                let size = monitor.size().to_logical::<f64>(monitor.scale_factor());
                (size.width as u32, size.height as u32)
            });
        state.clamp_to_monitor(width, height);
        let _ = window.set_size(tauri::LogicalSize::new(state.width, state.height));
        if state.maximized {
            let _ = window.maximize();
        }
        Self {
            path,
            state: Arc::new(Mutex::new(state)),
            save_lock: Arc::new(Mutex::new(())),
        }
    }

    pub fn flush(&self) {
        let _guard = self.save_lock.lock().unwrap();
        let state = *self.state.lock().unwrap();
        state.save(&self.path);
    }

    pub fn flush_async(&self) {
        let path = self.path.clone();
        let state = Arc::clone(&self.state);
        let save_lock = Arc::clone(&self.save_lock);
        tauri::async_runtime::spawn_blocking(move || {
            let _guard = save_lock.lock().unwrap();
            let snapshot = *state.lock().unwrap();
            snapshot.save(&path);
        });
    }
}

struct Attention {
    title: String,
    badge: TrayBadge,
    urgent: bool,
}

fn attention(
    needs_you_count: u32,
    failed_count: u32,
    status_class: &str,
    focused: bool,
    renderer_stopped: bool,
) -> Attention {
    let fault_status = failed_count > 0 || status_class == "failed";
    let badge = if fault_status || renderer_stopped {
        TrayBadge::Fault
    } else if needs_you_count > 0 {
        TrayBadge::Attention
    } else {
        TrayBadge::None
    };
    let mut title = match (failed_count, status_class == "failed", needs_you_count) {
        (failed, _, needs_you) if failed > 0 && needs_you > 0 => {
            format!("{APP_TITLE} ({failed} failed, {needs_you} need you)")
        }
        (failed, _, 0) if failed > 0 => format!("{APP_TITLE} ({failed} failed)"),
        (0, true, needs_you) if needs_you > 0 => {
            format!("{APP_TITLE} (failed, {needs_you} need you)")
        }
        (0, true, 0) => format!("{APP_TITLE} (failed)"),
        (0, false, needs_you) if needs_you > 0 => format!("{APP_TITLE} ({needs_you} need you)"),
        _ => APP_TITLE.to_string(),
    };
    if renderer_stopped {
        title.push_str(" renderer stopped - press F5 to reload");
    }
    Attention {
        title,
        badge,
        urgent: badge != TrayBadge::None && !focused,
    }
}

#[derive(Default, Clone, Copy, PartialEq, Eq)]
struct PresenceSummary {
    needs_you_count: u32,
    failed_count: u32,
    failed_status: bool,
}

// gio 0.18 shadows bus_watch_name's WatcherId with dbus_connection::WatcherId; erase it via RAII.
struct WatcherGuard(Option<Box<dyn FnOnce()>>);

impl Drop for WatcherGuard {
    fn drop(&mut self) {
        if let Some(unwatch) = self.0.take() {
            unwatch();
        }
    }
}

pub struct Shell {
    tray: Option<Tray>,
    _watcher_guards: Vec<WatcherGuard>,
    presence: Cell<PresenceSummary>,
    polling: Cell<bool>,
    renderer_stopped: Cell<bool>,
    badge: Cell<TrayBadge>,
}

impl Shell {
    pub fn attach(window: &WebviewWindow, native: &gtk::ApplicationWindow) -> Rc<Self> {
        let tray = Tray::build(window).unwrap_or_else(|err| {
            eprintln!("Hobotnica tray unavailable: {err}");
            None
        });
        let tray_initialized = tray.is_some();
        // Watch StatusNotifierWatcher owners asynchronously on the GLib main loop so CloseRequested
        // avoids synchronous D-Bus calls after the initial reply arrives.
        let watcher_presence = Arc::new(WatcherPresence::new());
        let mut watcher_guards = Vec::new();
        if tray_initialized {
            for (index, name) in WATCHERS.into_iter().enumerate() {
                let appeared = Arc::clone(&watcher_presence);
                let vanished = Arc::clone(&watcher_presence);
                let id = gio::bus_watch_name(
                    gio::BusType::Session,
                    name,
                    gio::BusNameWatcherFlags::NONE,
                    move |_, _, _| appeared.set(index, true),
                    move |_, _| vanished.set(index, false),
                );
                watcher_guards.push(WatcherGuard(Some(Box::new(move || {
                    gio::bus_unwatch_name(id);
                }))));
            }
        }
        let shell = Rc::new(Self {
            tray,
            _watcher_guards: watcher_guards,
            presence: Cell::new(PresenceSummary::default()),
            polling: Cell::new(false),
            renderer_stopped: Cell::new(false),
            badge: Cell::new(TrayBadge::None),
        });
        let closing_window = window.clone();
        let close_watchers = Arc::clone(&watcher_presence);
        window.on_window_event(move |event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                closing_window.state::<Geometry>().flush();
                let mut session_bus: Option<Option<gio::DBusConnection>> = None;
                let hide = should_hide_with_presence(tray_initialized, &close_watchers, |name| {
                    let bus = session_bus.get_or_insert_with(|| {
                        gio::bus_get_sync(gio::BusType::Session, gio::Cancellable::NONE).ok()
                    });
                    bus.as_ref().is_some_and(|bus| name_has_owner(bus, name))
                });
                if hide && closing_window.hide().is_ok() {
                    api.prevent_close();
                }
            }
        });

        let pending_save = Rc::new(RefCell::new(None::<glib::SourceId>));
        let debounce_save = {
            let window = window.clone();
            move || {
                if let Some(source) = pending_save.borrow_mut().take() {
                    source.remove();
                }
                let app = window.app_handle().clone();
                let source = glib::timeout_add_local_once(Duration::from_millis(350), {
                    let pending_save = Rc::clone(&pending_save);
                    move || {
                        pending_save.borrow_mut().take();
                        app.state::<Geometry>().flush_async();
                    }
                });
                *pending_save.borrow_mut() = Some(source);
            }
        };
        let resize_window = window.clone();
        let resize_save = debounce_save.clone();
        native.connect_size_allocate(move |native, _| {
            if native.is_maximized() || native_hidden(native) {
                return;
            }
            let (width, height) = native.size();
            if width < MIN_WINDOW_WIDTH as i32 || height < MIN_WINDOW_HEIGHT as i32 {
                return;
            }
            let geometry = resize_window.state::<Geometry>();
            let mut state = geometry.state.lock().unwrap();
            let size = (width as u32, height as u32);
            if (state.width, state.height) != size {
                (state.width, state.height) = size;
                resize_save();
            }
        });
        let state_window = window.clone();
        native.connect_window_state_event(move |native, event| {
            let flags = event.new_window_state();
            if event.changed_mask().contains(GdkState::MAXIMIZED) {
                state_window
                    .state::<Geometry>()
                    .state
                    .lock()
                    .unwrap()
                    .maximized = flags.contains(GdkState::MAXIMIZED);
                debounce_save();
            }
            if event.changed_mask().contains(GdkState::ICONIFIED) {
                publish_visibility(
                    &state_window,
                    !native.is_mapped() || flags.contains(GdkState::ICONIFIED),
                );
            }
            Propagation::Proceed
        });

        let map_window = window.clone();
        native.connect_map(move |native| publish_visibility(&map_window, native_hidden(native)));
        let unmap_window = window.clone();
        native.connect_unmap(move |_| publish_visibility(&unmap_window, true));
        let focus_window = window.clone();
        let focus_shell = Rc::clone(&shell);
        native.connect_is_active_notify(move |native| {
            focus_shell.refresh_attention(native);
            publish_visibility(&focus_window, native_hidden(native));
        });
        shell
    }

    pub fn poll_presence(
        self: &Rc<Self>,
        native: &gtk::ApplicationWindow,
        recovery: &Arc<LaunchRecovery>,
    ) {
        if self.polling.replace(true) {
            return;
        }
        let shell = Rc::clone(self);
        let native = native.downgrade();
        let recovery = Arc::clone(recovery);
        glib::MainContext::default().spawn_local(async move {
            let summary = tauri::async_runtime::spawn_blocking(move || {
                recovery
                    .config
                    .presence_status(&recovery.env, &recovery.presence)
                    .map(|status| PresenceSummary {
                        needs_you_count: status.needs_you_count,
                        failed_count: status.failed_count,
                        failed_status: status.status_class == "failed",
                    })
                    .unwrap_or_default()
            })
            .await
            .unwrap_or_default();
            shell.polling.set(false);
            if let Some(native) = native.upgrade() {
                shell.presence.set(summary);
                shell.refresh_attention(&native);
            }
        });
    }

    pub fn set_renderer_stopped(&self, native: &gtk::ApplicationWindow, stopped: bool) {
        self.renderer_stopped.set(stopped);
        self.refresh_attention(native);
    }

    fn refresh_attention(&self, native: &gtk::ApplicationWindow) {
        let presence = self.presence.get();
        let view = attention(
            presence.needs_you_count,
            presence.failed_count,
            if presence.failed_status { "failed" } else { "" },
            native.is_active(),
            self.renderer_stopped.get(),
        );
        if native.title().as_deref() != Some(&view.title) {
            native.set_title(&view.title);
        }
        if native.is_urgency_hint() != view.urgent {
            native.set_urgency_hint(view.urgent);
        }
        if let Some(tray) = &self.tray {
            if self.badge.get() != view.badge
                && tray
                    .handle
                    .set_icon(Some(tray.icon_for(view.badge).clone()))
                    .is_ok()
            {
                self.badge.set(view.badge);
            }
        }
    }
}

pub fn native_hidden(native: &gtk::ApplicationWindow) -> bool {
    !native.is_mapped()
        || native
            .window()
            .is_some_and(|window| window.state().contains(GdkState::ICONIFIED))
}

pub fn publish_visibility(window: &WebviewWindow, hidden: bool) {
    let override_visibility = if hidden {
        "Object.defineProperties(document, { visibilityState: { value: 'hidden', configurable: true }, hidden: { value: true, configurable: true } });"
    } else {
        "delete document.visibilityState; delete document.hidden;"
    };
    let _ = window.eval(format!(
        "{override_visibility} document.dispatchEvent(new Event('visibilitychange'));"
    ));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn close_only_hides_with_a_tray_and_a_current_watcher_owner() {
        for watcher in WATCHERS {
            assert!(should_hide_with_presence(
                true,
                &WatcherPresence::new(),
                |name| { name == watcher }
            ));
        }
        assert!(!should_hide_with_presence(
            true,
            &WatcherPresence::new(),
            |_| false
        ));
        assert!(!should_hide_with_presence(
            false,
            &WatcherPresence::new(),
            |_| { panic!("tray unavailable") }
        ));
    }

    #[test]
    fn cached_watcher_presence_tracks_each_status_notifier_owner_without_blocking() {
        let presence = WatcherPresence::new();
        presence.set(0, false);
        presence.set(1, false);
        assert!(!should_hide_with_presence(true, &presence, |_| {
            panic!("resolved watchers must not invoke synchronous D-Bus fallback")
        }));

        presence.set(0, true);
        assert!(should_hide_with_presence(true, &presence, |_| {
            panic!("resolved watcher must not invoke synchronous D-Bus fallback")
        }));
        assert!(!should_hide_with_presence(false, &presence, |_| {
            panic!("tray unavailable")
        }));

        presence.set(1, true);
        presence.set(0, false);
        assert!(should_hide_with_presence(true, &presence, |_| {
            panic!("resolved watcher must not invoke synchronous D-Bus fallback")
        }));

        presence.set(1, false);
        assert!(!should_hide_with_presence(true, &presence, |_| {
            panic!("resolved watchers must not invoke synchronous D-Bus fallback")
        }));
    }

    #[test]
    fn early_close_before_first_dbus_callback_uses_one_shot_fallback_and_caches_result() {
        let presence = WatcherPresence::new();
        let mut queried = Vec::new();
        assert!(should_hide_with_presence(true, &presence, |name| {
            queried.push(name.to_string());
            name == WATCHERS[1]
        }));
        assert_eq!(queried, vec![WATCHERS[0], WATCHERS[1]]);

        // Subsequent closes use the cached result without touching synchronous D-Bus again.
        assert!(should_hide_with_presence(true, &presence, |_| {
            panic!("fallback should not run once watcher presence is seeded")
        }));

        // When one watcher already resolved present, an unresolved sibling skips the fallback.
        let partial_present = WatcherPresence::new();
        partial_present.set(0, true);
        assert!(should_hide_with_presence(true, &partial_present, |_| {
            panic!("already-present watcher should hide without fallback")
        }));

        // When one watcher resolved absent, only the unresolved watcher is queried on early close.
        let partial_absent = WatcherPresence::new();
        partial_absent.set(0, false);
        let mut partial_queries = Vec::new();
        assert!(!should_hide_with_presence(true, &partial_absent, |name| {
            partial_queries.push(name.to_string());
            false
        }));
        assert_eq!(partial_queries, vec![WATCHERS[1]]);
        assert!(!should_hide_with_presence(true, &partial_absent, |_| {
            panic!("absent watcher should stay cached")
        }));

        // Without an initialized tray, early close never queries D-Bus.
        let no_tray = WatcherPresence::new();
        assert!(!should_hide_with_presence(false, &no_tray, |_| {
            panic!("tray unavailable")
        }));
    }

    #[test]
    fn attention_badge_title_and_urgency_follow_priority_and_focus() {
        for (needs_you, failed, status_class, focused, renderer_stopped, title, badge, urgent) in [
            (
                0,
                0,
                "idle",
                false,
                false,
                "Hobotnica",
                TrayBadge::None,
                false,
            ),
            (
                2,
                0,
                "needs-you",
                false,
                false,
                "Hobotnica (2 need you)",
                TrayBadge::Attention,
                true,
            ),
            (
                2,
                0,
                "needs-you",
                true,
                false,
                "Hobotnica (2 need you)",
                TrayBadge::Attention,
                false,
            ),
            (
                1,
                0,
                "",
                false,
                false,
                "Hobotnica (1 need you)",
                TrayBadge::Attention,
                true,
            ),
            (
                0,
                2,
                "failed",
                false,
                false,
                "Hobotnica (2 failed)",
                TrayBadge::Fault,
                true,
            ),
            (
                0,
                2,
                "failed",
                true,
                false,
                "Hobotnica (2 failed)",
                TrayBadge::Fault,
                false,
            ),
            (
                3,
                1,
                "failed",
                false,
                false,
                "Hobotnica (1 failed, 3 need you)",
                TrayBadge::Fault,
                true,
            ),
            (
                0,
                0,
                "failed",
                false,
                false,
                "Hobotnica (failed)",
                TrayBadge::Fault,
                true,
            ),
            (
                2,
                0,
                "failed",
                false,
                false,
                "Hobotnica (failed, 2 need you)",
                TrayBadge::Fault,
                true,
            ),
            (
                0,
                0,
                "idle",
                false,
                true,
                "Hobotnica renderer stopped - press F5 to reload",
                TrayBadge::Fault,
                true,
            ),
            (
                2,
                1,
                "failed",
                true,
                true,
                "Hobotnica (1 failed, 2 need you) renderer stopped - press F5 to reload",
                TrayBadge::Fault,
                false,
            ),
        ] {
            let view = attention(needs_you, failed, status_class, focused, renderer_stopped);
            assert_eq!(
                (view.title.as_str(), view.badge, view.urgent),
                (title, badge, urgent)
            );
        }
    }

    #[test]
    fn badged_icon_paints_distinct_crimson_fault_and_amber_attention_pixels() {
        let size = 40u32;
        let base = Image::new_owned(vec![0u8; (size * size * 4) as usize], size, size);
        let amber = badged_icon(&base, ATTENTION_BADGE_FILL);
        let crimson = badged_icon(&base, FAULT_BADGE_FILL);

        let width = size as usize;
        let radius = (size / 5) as usize;
        let center = (width - radius, width - radius);
        let ring = (width - radius, width - 2 * radius + 1);
        let pixel_at = |image: &Image<'_>, (x, y): (usize, usize)| -> [u8; 4] {
            let offset = (y * width + x) * 4;
            image.rgba()[offset..offset + 4].try_into().unwrap()
        };

        assert_eq!(pixel_at(&amber, center), ATTENTION_BADGE_FILL);
        assert_eq!(pixel_at(&crimson, center), FAULT_BADGE_FILL);
        assert_ne!(pixel_at(&amber, center), pixel_at(&crimson, center));
        assert_eq!(pixel_at(&amber, ring), BADGE_RING_COLOR);
        assert_eq!(pixel_at(&crimson, ring), BADGE_RING_COLOR);
        assert_eq!(pixel_at(&amber, (0, 0)), [0, 0, 0, 0]);
        assert_eq!(pixel_at(&crimson, (0, 0)), [0, 0, 0, 0]);
    }

    #[test]
    fn nightrunner_chrome_css_formats_validated_rgb_and_nightrunner_tokens() {
        let default_bg = tauri::window::Color(6, 10, 20, 255);
        assert_eq!(format_rgb_hex(default_bg), "#060a14");
        let css = nightrunner_chrome_css(default_bg);
        assert!(css.contains("window {"));
        assert!(css.contains("background-color: #060a14;"));
        assert!(css.contains("headerbar,\nheaderbar.titlebar {"));
        assert!(css.contains("background-color: #03060c;"));
        assert!(css.contains("border-bottom: 1px solid #1a2538;"));
        assert!(css.contains("color: #edf3ff;"));

        let custom_bg = tauri::window::Color(18, 58, 188, 255);
        assert_eq!(format_rgb_hex(custom_bg), "#123abc");
        let custom_css = nightrunner_chrome_css(custom_bg);
        assert!(custom_css.contains("background-color: #123abc;"));
        assert!(custom_css.contains("background-color: #0a2270;"));
    }
}
