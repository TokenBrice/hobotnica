use crate::profile::{
    WindowState, DEFAULT_WINDOW_HEIGHT, DEFAULT_WINDOW_WIDTH, MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH,
};
use crate::{show_window, LaunchRecovery, APP_TITLE};
use gtk::gdk::WindowState as GdkState;
use gtk::gio;
use gtk::glib::variant::ToVariant;
use gtk::glib::{self, Propagation};
use gtk::prelude::{GtkWindowExt, ObjectExt, WidgetExt};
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

#[cfg(test)]
fn should_hide(tray_initialized: bool, has_owner: impl Fn(&str) -> bool) -> bool {
    tray_initialized && WATCHERS.into_iter().any(has_owner)
}

fn indicator_available() -> bool {
    [c"libayatana-appindicator3.so.1", c"libappindicator3.so.1"]
        .into_iter()
        .any(|name| unsafe {
            let handle = libc::dlopen(name.as_ptr(), libc::RTLD_LAZY | libc::RTLD_LOCAL);
            !handle.is_null() && libc::dlclose(handle) == 0
        })
}

fn badged_icon(icon: &Image<'_>) -> Image<'static> {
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
                [255, 191, 77, 255]
            } else {
                [28, 24, 22, 255]
            };
        }
    }
    Image::new_owned(rgba, icon.width(), icon.height())
}

struct Tray {
    handle: TrayIcon,
    normal: Image<'static>,
    badged: Image<'static>,
}

impl Tray {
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
        let badged = badged_icon(&normal);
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
            badged,
        }))
    }
}

pub struct Geometry {
    path: PathBuf,
    state: Mutex<WindowState>,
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
            state: Mutex::new(state),
        }
    }

    pub fn flush(&self) {
        self.state.lock().unwrap().save(&self.path);
    }
}

struct Attention {
    title: String,
    badged: bool,
    urgent: bool,
}

fn attention(count: u32, focused: bool, renderer_stopped: bool) -> Attention {
    let badged = count > 0;
    let mut title = if badged {
        format!("{APP_TITLE} ({count} need you)")
    } else {
        APP_TITLE.to_string()
    };
    if renderer_stopped {
        title.push_str(" renderer stopped - press F5 to reload");
    }
    Attention {
        title,
        badged,
        urgent: badged && !focused,
    }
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
    count: Cell<u32>,
    polling: Cell<bool>,
    renderer_stopped: Cell<bool>,
    badged: Cell<bool>,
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
            count: Cell::new(0),
            polling: Cell::new(false),
            renderer_stopped: Cell::new(false),
            badged: Cell::new(false),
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
                        app.state::<Geometry>().flush();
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
            let count = tauri::async_runtime::spawn_blocking(move || {
                recovery
                    .config
                    .presence_status(&recovery.env)
                    .map_or(0, |status| status.needs_you_count)
            })
            .await
            .unwrap_or(0);
            shell.polling.set(false);
            if let Some(native) = native.upgrade() {
                shell.count.set(count);
                shell.refresh_attention(&native);
            }
        });
    }

    pub fn set_renderer_stopped(&self, native: &gtk::ApplicationWindow, stopped: bool) {
        self.renderer_stopped.set(stopped);
        self.refresh_attention(native);
    }

    fn refresh_attention(&self, native: &gtk::ApplicationWindow) {
        let view = attention(
            self.count.get(),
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
            if self.badged.get() != view.badged
                && tray
                    .handle
                    .set_icon(Some(if view.badged {
                        tray.badged.clone()
                    } else {
                        tray.normal.clone()
                    }))
                    .is_ok()
            {
                self.badged.set(view.badged);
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
            assert!(should_hide(true, |name| name == watcher));
        }
        assert!(!should_hide(true, |_| false));
        assert!(!should_hide(false, |_| panic!("tray unavailable")));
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
    fn attention_badge_title_and_urgency_follow_count_and_focus() {
        for (count, focused, title, badge, urgent) in [
            (0, false, "Hobotnica", false, false),
            (2, false, "Hobotnica (2 need you)", true, true),
            (2, true, "Hobotnica (2 need you)", true, false),
            (1, false, "Hobotnica (1 need you)", true, true),
            (0, false, "Hobotnica", false, false),
        ] {
            let view = attention(count, focused, false);
            assert_eq!(
                (view.title.as_str(), view.badged, view.urgent),
                (title, badge, urgent)
            );
        }
    }
}
