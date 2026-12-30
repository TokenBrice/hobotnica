#[cfg(not(target_os = "linux"))]
compile_error!("hobotnica-desktop supports Linux (WebKitGTK) only.");

mod config;
mod linux_shell;
mod local_server;
mod navigation;
mod profile;
mod webview;

use config::{DesktopConfig, EnvSnapshot};
use navigation::{
    encode_uri_component, is_connecting_fallback, is_local_fallback, is_same_app_origin,
    is_same_server_origin, needs_launch, recovery_target, url_origin_root,
};
use std::fs;
use std::os::unix::ffi::OsStrExt;
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::webview::NewWindowResponse;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use url::Url;

const NIGHTRUNNER_BACKGROUND: tauri::window::Color = tauri::window::Color(6, 10, 20, 255);
const APP_TITLE: &str = "Hobotnica";
const READINESS_TIMEOUT: Duration = Duration::from_millis(300);
const MAX_CONSECUTIVE_IDLE_SKIPS: u32 = 15;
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

fn desktop_background(home: &Path) -> tauri::window::Color {
    let read = || {
        let raw = profile::read_regular_file(&home.join("theme-bg"), 7, |info| info.len() == 7)?;
        let hex = std::str::from_utf8(&raw).ok()?.strip_prefix('#')?;
        if !hex
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
        {
            return None;
        }
        let channel = |at: usize| u8::from_str_radix(&hex[at..at + 2], 16).ok();
        Some(tauri::window::Color(
            channel(0)?,
            channel(2)?,
            channel(4)?,
            255,
        ))
    };
    read().unwrap_or(NIGHTRUNNER_BACKGROUND)
}

fn ensure_private_dir(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(info) if info.is_symlink() => {
            return Err(format!("refusing symlink directory {}", path.display()));
        }
        Ok(info) if !info.is_dir() => {
            return Err(format!("expected directory at {}", path.display()));
        }
        Ok(_) => {}
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(path)
                .map_err(|err| format!("failed to create {}: {err}", path.display()))?;
        }
        Err(err) => {
            return Err(format!("failed to inspect {}: {err}", path.display()));
        }
    }
    let info = fs::symlink_metadata(path)
        .map_err(|err| format!("failed to inspect {}: {err}", path.display()))?;
    if info.is_symlink() || !info.is_dir() {
        return Err(format!("refusing non-directory {}", path.display()));
    }
    fs::set_permissions(path, fs::Permissions::from_mode(0o700))
        .map_err(|err| format!("failed to set permissions on {}: {err}", path.display()))
}

fn open_external_url(url: &Url) {
    if !navigation::is_allowed_external_url(url) {
        return;
    }
    let mut command = Command::new("xdg-open");
    command
        .arg(url.as_str())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    let _ = run_external(command);
}

fn run_external(
    mut command: Command,
) -> std::io::Result<std::thread::JoinHandle<std::io::Result<std::process::ExitStatus>>> {
    std::thread::Builder::new().spawn(move || command.status())
}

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

fn replacement_binary_for(running: &Path, home: &Path, uid: u32) -> Option<PathBuf> {
    // Canonicalize the parent dir so symlinked $HOME matches /proc/self/exe without
    // dereferencing a symlink at the hobotnica-desktop binary leaf itself.
    let bin_dir = fs::canonicalize(home.join(".local/bin")).ok()?;
    let installed = bin_dir.join("hobotnica-desktop");
    let current_path = fs::read_link(running).ok()?;
    let mut unlinked = installed.as_os_str().to_os_string();
    unlinked.push(" (deleted)");
    // Development or custom binaries should not switch to a separate user installation.
    if current_path != installed && current_path.as_os_str() != unlinked {
        return None;
    }
    installed_binary_changed(running, &installed, uid).then_some(installed)
}

fn replacement_binary(home: &Path) -> Option<PathBuf> {
    let uid = gtk::gio::Credentials::new().unix_user().ok()?;
    replacement_binary_for(Path::new("/proc/self/exe"), home, uid)
}

fn replacement_command(path: &Path, target: &Url) -> Command {
    let mut command = Command::new(path);
    command
        .arg(RESUME_ARG)
        .env("HOBOTNICA_URL", target.as_str());
    command
}

fn release_before_relaunch<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    event: tauri::RunEvent,
    replacement: &Mutex<Option<Command>>,
) {
    if matches!(event, tauri::RunEvent::Exit) && replacement.lock().unwrap().is_some() {
        tauri_plugin_single_instance::destroy(app);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ProcIdentity {
    state: char,
    starttime: u64,
}

/// Parses Linux `/proc/<pid>/stat` fields 3 (`state`) and 22 (`starttime`) after the last `')'`.
fn parse_proc_stat(stat: &str) -> Option<ProcIdentity> {
    let (_, rest) = stat.rsplit_once(')')?;
    let mut fields = rest.split_ascii_whitespace();
    let state_field = fields.next()?;
    if state_field.len() != 1 {
        return None;
    }
    let state = state_field.chars().next()?;
    // Field 3 (`state`) is consumed; field 22 (`starttime`) is 18 fields past field 4 (`ppid`).
    let starttime = fields.nth(18)?.parse::<u64>().ok()?;
    Some(ProcIdentity { state, starttime })
}

fn kill_zero_succeeds(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else {
        return false;
    };
    if pid <= 0 {
        return false;
    }
    // SAFETY: signal 0 checks process existence and same-user permission without delivering a signal.
    // Only ret == 0 counts as alive; EPERM belongs to another user or privileged process.
    unsafe { libc::kill(pid, 0) == 0 }
}

fn live_process_starttime_with(kill_zero_ok: bool, proc_stat: Option<&str>) -> Option<u64> {
    if !kill_zero_ok {
        return None;
    }
    let identity = parse_proc_stat(proc_stat?)?;
    (!matches!(identity.state, 'Z' | 'X' | 'x')).then_some(identity.starttime)
}

fn live_process_starttime(pid: u32) -> Option<u64> {
    if !kill_zero_succeeds(pid) {
        return None;
    }
    let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok();
    live_process_starttime_with(true, stat.as_deref())
}

pub(crate) fn process_is_alive(pid: u32) -> bool {
    live_process_starttime(pid).is_some()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ProbeOutcome {
    ready: bool,
    probed_http: bool,
    starttime: Option<u64>,
}

#[derive(Default)]
struct ServerRecovery {
    had_readiness: bool,
    lost_readiness: bool,
    boot: Option<(u32, String)>,
    observed_starttime: Option<u64>,
    consecutive_idle_skips: u32,
}

impl ServerRecovery {
    fn restarted(&self, boot: Option<&(u32, String)>) -> bool {
        match (&self.boot, boot) {
            (Some(old), Some(new)) => old != new,
            (Some(_), None) => false,
            (None, _) => self.lost_readiness,
        }
    }

    fn can_skip_idle_probe(
        &self,
        recovering: bool,
        manual: bool,
        direct_http_owner: bool,
        boot: Option<&(u32, String)>,
        read_starttime: impl FnOnce(u32) -> Option<u64>,
    ) -> bool {
        if recovering
            || manual
            || !direct_http_owner
            || !self.had_readiness
            || self.lost_readiness
            || self.consecutive_idle_skips >= MAX_CONSECUTIVE_IDLE_SKIPS
        {
            return false;
        }
        match (&self.boot, boot, self.observed_starttime) {
            (Some(observed), Some(current), Some(expected_start)) if observed == current => {
                read_starttime(current.0) == Some(expected_start)
            }
            _ => false,
        }
    }

    fn probe_readiness(
        &mut self,
        recovering: bool,
        manual: bool,
        direct_http_owner: bool,
        boot: Option<&(u32, String)>,
        mut read_starttime: impl FnMut(u32) -> Option<u64>,
        probe_http: impl FnOnce() -> bool,
    ) -> ProbeOutcome {
        if self.can_skip_idle_probe(
            recovering,
            manual,
            direct_http_owner,
            boot,
            &mut read_starttime,
        ) {
            self.consecutive_idle_skips += 1;
            return ProbeOutcome {
                ready: true,
                probed_http: false,
                starttime: self.observed_starttime,
            };
        }
        self.consecutive_idle_skips = 0;
        let ready = probe_http();
        let starttime = if ready {
            boot.and_then(|(pid, _)| read_starttime(*pid))
        } else {
            None
        };
        ProbeOutcome {
            ready,
            probed_http: true,
            starttime,
        }
    }

    fn observe_launch(
        &mut self,
        boot: Option<(u32, String)>,
        outcome: ProbeOutcome,
        navigated: bool,
    ) {
        self.observe(navigated, boot, outcome.starttime, outcome.probed_http);
    }

    fn observe(
        &mut self,
        ready: bool,
        boot: Option<(u32, String)>,
        starttime: Option<u64>,
        probed_http: bool,
    ) {
        self.lost_readiness = self.had_readiness && !ready;
        if ready {
            self.had_readiness = true;
            if boot.is_some() {
                self.boot = boot;
            }
            if probed_http {
                self.observed_starttime = starttime;
                self.consecutive_idle_skips = 0;
            }
        } else {
            self.observed_starttime = None;
            self.consecutive_idle_skips = 0;
        }
    }
}

struct LaunchRecovery {
    config: DesktopConfig,
    env: EnvSnapshot,
    initial_launch: Mutex<Option<Url>>,
    pending_target: Arc<Mutex<LaunchTarget>>,
    verified_origin: Mutex<Option<url::Origin>>,
    server: Mutex<ServerRecovery>,
    presence: local_server::PresenceReader,
    pending: AtomicBool,
    replacement: Arc<Mutex<Option<Command>>>,
}

#[derive(Debug, PartialEq, Eq)]
enum LaunchTarget {
    Cockpit,
    Thread(String),
    NeedsYou,
}

impl LaunchTarget {
    /// The target a server URL still carries. Cockpit removes it from the URL once it opens it.
    fn from_fragment(url: &Url) -> Self {
        let pairs = || url::form_urlencoded::parse(url.fragment().unwrap_or("").as_bytes());
        if let Some((_, thread)) =
            pairs().find(|(key, id)| key == "thread" && navigation::valid_thread_id(id))
        {
            return Self::Thread(thread.into_owned());
        }
        if pairs().any(|(key, value)| key == "attention" && value == "oldest") {
            return Self::NeedsYou;
        }
        Self::Cockpit
    }

    fn with_fragment(&self, mut url: Url, preserve_fragment: bool) -> Url {
        let (key, value) = match self {
            Self::Cockpit => return url,
            Self::Thread(thread) => ("thread", thread.as_str()),
            Self::NeedsYou => ("attention", "oldest"),
        };
        let pair = url::form_urlencoded::Serializer::new(String::new())
            .append_pair(key, value)
            .finish();
        let fragment = match url.fragment().filter(|_| preserve_fragment) {
            Some(existing) => format!("{existing}&{pair}"),
            None => pair,
        };
        url.set_fragment(Some(&fragment));
        url
    }
}

/// Parses `hobotnica://thread/<id>`, `--desktop-entry [<uri>]`, `--thread <id>`, and `--needs-you`.
/// An explicit thread wins over `--needs-you`; other arguments (including non-UTF-8) are ignored.
fn launch_target_os(
    mut args: impl Iterator<Item = std::ffi::OsString>,
) -> Result<LaunchTarget, &'static str> {
    const BAD_URI: &str = "invalid Hobotnica thread URI";
    const BAD_ID: &str = "--thread requires a single valid thread ID";
    let Some(first) = args.next() else {
        return Ok(LaunchTarget::Cockpit);
    };
    let first_str = first.to_str();
    if first_str == Some("--desktop-entry")
        || first_str.is_some_and(|value| value.starts_with("hobotnica://"))
    {
        let uri = if first_str == Some("--desktop-entry") {
            match args.next() {
                Some(uri) => uri.into_string().map_err(|_| BAD_URI)?,
                None => return Ok(LaunchTarget::Cockpit),
            }
        } else {
            first.into_string().map_err(|_| BAD_URI)?
        };
        if args.next().is_some() {
            return Err(BAD_URI);
        }
        return navigation::thread_from_uri(&uri)
            .map(LaunchTarget::Thread)
            .ok_or(BAD_URI);
    }
    let mut args = std::iter::once(first).chain(args);
    let (mut thread, mut needs_you) = (None, false);
    while let Some(arg) = args.next() {
        let Some(arg_str) = arg.to_str() else {
            continue;
        };
        if arg_str == "--desktop-entry" || arg_str.contains("hobotnica://") {
            return Err("invalid Hobotnica thread URI placement");
        }
        if arg_str == "--needs-you" {
            needs_you = true;
        } else if arg_str == "--thread" {
            if thread.is_some() {
                return Err(BAD_ID);
            }
            thread = Some(
                args.next()
                    .and_then(|id| id.into_string().ok())
                    .filter(|id| navigation::valid_thread_id(id))
                    .ok_or(BAD_ID)?,
            );
        }
    }
    Ok(match thread {
        Some(thread) => LaunchTarget::Thread(thread),
        None if needs_you => LaunchTarget::NeedsYou,
        None => LaunchTarget::Cockpit,
    })
}

fn launch_target(args: impl Iterator<Item = String>) -> Result<LaunchTarget, &'static str> {
    launch_target_os(args.map(std::ffi::OsString::from))
}

fn show_window(window: &tauri::WebviewWindow) {
    use gtk::prelude::GtkWindowExt;

    let main_window = window.clone();
    let _ = window.run_on_main_thread(move || {
        if let Ok(native) = main_window.gtk_window() {
            native.present();
        }
    });
}

fn instance_bus_id_from_parts(
    hobotnica_home: &Path,
    webview_data_dir: &Path,
    base_url: &Url,
) -> String {
    use gtk::glib::{compute_checksum_for_data, ChecksumType};

    let mut payload = Vec::new();
    for path in [hobotnica_home, webview_data_dir] {
        let resolved =
            config::canonical_with_missing(path, 40).unwrap_or_else(|_| path.to_path_buf());
        payload.extend_from_slice(resolved.as_os_str().as_bytes());
        payload.push(0);
    }
    let mut origin = url_origin_root(base_url);
    if matches!(origin.host_str(), Some("localhost" | "[::1]")) {
        origin.set_host(Some("127.0.0.1")).unwrap();
    }
    payload.extend_from_slice(origin.origin().ascii_serialization().as_bytes());
    let digest =
        compute_checksum_for_data(ChecksumType::Sha256, &payload).expect("GLib SHA-256 digest");
    format!("io.hobotnica.desktop.Profile{}", &digest[..16])
}

fn instance_bus_id(config: &DesktopConfig) -> String {
    instance_bus_id_from_parts(
        &config.hobotnica_home,
        &config.webview_data_dir,
        &config.base_url,
    )
}

fn discard_resume_nonce(config: &mut DesktopConfig, argument: Option<&std::ffi::OsStr>) {
    if argument.is_some_and(|arg| arg == RESUME_ARG) {
        config.initial_launch_url = None;
    }
}

impl LaunchRecovery {
    fn is_on_server(&self, current: Option<&Url>) -> bool {
        current.is_some_and(|url| is_same_server_origin(url, &self.config.base_url))
    }

    fn warm_target(&self, current: Url, target: &LaunchTarget) -> Option<Url> {
        (self.is_on_server(Some(&current))
            && self.verified_origin.lock().unwrap().as_ref() == Some(&current.origin())
            && navigation::launch_nonce(&current).is_none())
        .then(|| target.with_fragment(current, false))
    }

    /// Keeps a deep link whose page never opened it for the next launch. A newer one wins.
    fn keep_unopened_target(&self, url: &Url) {
        let mut pending = self.pending_target.lock().unwrap();
        if *pending == LaunchTarget::Cockpit && self.is_on_server(Some(url)) {
            *pending = LaunchTarget::from_fragment(url);
        }
    }

    fn open_needs_you(self: &Arc<Self>, window: &tauri::WebviewWindow) {
        *self.pending_target.lock().unwrap() = LaunchTarget::NeedsYou;
        self.try_launch(window, true);
    }

    fn try_launch(self: &Arc<Self>, window: &tauri::WebviewWindow, manual: bool) {
        let current = window.url().ok();
        let recovering = needs_launch(current.as_ref(), manual);
        if !(recovering || self.is_on_server(current.as_ref()))
            || self.pending.swap(true, Ordering::AcqRel)
        {
            return;
        }

        let window = window.clone();
        let recovery = Arc::clone(self);
        tauri::async_runtime::spawn_blocking(move || {
            let runtime = recovery.config.server_runtime();
            let boot = runtime.as_ref().map(local_server::LocalRuntime::boot);
            let direct_http_owner = runtime
                .as_ref()
                .is_some_and(|rt| rt.serves_base_url_directly(&recovery.config.base_url));
            let mut server = recovery.server.lock().unwrap();
            let outcome = server.probe_readiness(
                recovering,
                manual,
                direct_http_owner,
                boot.as_ref(),
                live_process_starttime,
                || recovery.config.is_server_ready(READINESS_TIMEOUT),
            );
            let ready = outcome.ready;
            let restarted = ready && server.restarted(boot.as_ref());
            if !recovering && !restarted {
                server.observe(
                    ready
                        && (!recovery.config.requires_local_auth(&recovery.env) || boot.is_some()),
                    boot,
                    outcome.starttime,
                    outcome.probed_http,
                );
                drop(server);
                if ready && *recovery.pending_target.lock().unwrap() != LaunchTarget::Cockpit {
                    let main_window = window.clone();
                    let main_recovery = Arc::clone(&recovery);
                    if window
                        .run_on_main_thread(move || {
                            main_recovery.navigate_warm_target(&main_window);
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
            drop(server);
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
                    let navigated = main_recovery.apply_launch(
                        &main_window,
                        manual,
                        restarted,
                        launch,
                        replacement,
                    );
                    main_recovery
                        .server
                        .lock()
                        .unwrap()
                        .observe_launch(boot, outcome, navigated);
                    main_recovery.pending.store(false, Ordering::Release);
                })
                .is_err()
            {
                recovery.pending.store(false, Ordering::Release);
            }
        });
    }

    fn navigate_warm_target(&self, window: &tauri::WebviewWindow) {
        let mut pending = self.pending_target.lock().unwrap();
        if let Ok(current) = window.url() {
            if let Some(target) = self.warm_target(current, &pending) {
                if window.navigate(target).is_ok() {
                    *pending = LaunchTarget::Cockpit;
                }
            }
        }
    }

    /// Main-thread half of `try_launch`: navigate to the verified launch, relaunch, or retarget.
    fn apply_launch(
        &self,
        window: &tauri::WebviewWindow,
        manual: bool,
        restarted: bool,
        launch: Option<Url>,
        replacement: Option<PathBuf>,
    ) -> bool {
        let current = window.url().ok();
        if !needs_launch(current.as_ref(), manual)
            && !(restarted && self.is_on_server(current.as_ref()))
        {
            return false;
        }
        let Some(launch) = launch else {
            if let Some(mut url) = current.filter(is_connecting_fallback) {
                let target = url_origin_root(&self.config.base_url);
                url.query_pairs_mut()
                    .clear()
                    .append_pair("target", target.as_str());
                let _ = window.navigate(url);
            }
            return false;
        };
        if let Some(url) = &current {
            self.keep_unopened_target(url);
        }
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
                &self.config.base_url
            },
            current_route,
        );
        let mut target = url_origin_root(&launch);
        target.set_path(route.path());
        target.set_query(route.query());
        target.set_fragment(route.fragment());
        if let Some(path) = replacement {
            let mut command = replacement_command(&path, &target);
            match &*self.pending_target.lock().unwrap() {
                LaunchTarget::Thread(thread) => {
                    command.args(["--thread", thread]);
                }
                LaunchTarget::NeedsYou => {
                    command.arg("--needs-you");
                }
                LaunchTarget::Cockpit => {}
            }
            *self.replacement.lock().unwrap() = Some(command);
            window.app_handle().exit(0);
            return true;
        }
        target.set_fragment(launch.fragment());
        let mut pending = self.pending_target.lock().unwrap();
        target = pending.with_fragment(target, true);
        let origin = target.origin();
        let navigation = if restarted
            && current
                .as_ref()
                .is_some_and(|url| url.scheme() == target.scheme() && url.origin() == origin)
        {
            // Fragment-only navigation skips Cockpit startup and nonce exchange.
            let href = serde_json::to_string(target.as_str()).expect("URL serializes as JSON");
            window.eval(format!(
                "history.replaceState(history.state, '', {href}); location.reload();"
            ))
        } else {
            window.navigate(target)
        };
        if navigation.is_ok() {
            *self.verified_origin.lock().unwrap() = Some(origin);
            *pending = LaunchTarget::Cockpit;
            self.initial_launch.lock().unwrap().take();
        }
        navigation.is_ok()
    }
}

fn main() {
    let target = launch_target_os(std::env::args_os().skip(1)).unwrap_or_else(|err| {
        eprintln!("Error: {err}.");
        std::process::exit(1);
    });
    let env = EnvSnapshot::capture();
    let config = DesktopConfig::from_snapshot(&env).unwrap_or_else(|err| {
        eprintln!("Error: {err}");
        std::process::exit(1);
    });

    let replacement = Arc::new(Mutex::new(None));
    let setup_replacement = Arc::clone(&replacement);
    let pending_target = Arc::new(Mutex::new(target));
    let forwarded_target = Arc::clone(&pending_target);
    // Forwarding uses the bus name bound to this profile and origin.
    let single_instance = tauri_plugin_single_instance::Builder::new()
        .callback(move |app, args, _cwd| {
            if let Ok(target @ (LaunchTarget::Thread(_) | LaunchTarget::NeedsYou)) =
                launch_target(args.into_iter().skip(1))
            {
                *forwarded_target.lock().unwrap() = target;
            }
            let Some(window) = app.get_webview_window("main") else {
                return;
            };
            show_window(&window);
            if let Some(recovery) = app.try_state::<Arc<LaunchRecovery>>() {
                recovery.try_launch(&window, true);
            }
        })
        .dbus_id(instance_bus_id(&config));

    let app = tauri::Builder::default()
        .plugin(single_instance.build())
        .setup(move |app| {
            let mut config = config;
            ensure_private_dir(&config.webview_data_dir)?;
            discard_resume_nonce(&mut config, std::env::args_os().nth(1).as_deref());
            let encoded = encode_uri_component(url_origin_root(&config.base_url).as_str());
            let initial_url =
                WebviewUrl::App(format!("index.html?reason=connecting&target={encoded}").into());
            let recovery = Arc::new(LaunchRecovery {
                initial_launch: Mutex::new(config.initial_launch_url.take()),
                pending_target,
                verified_origin: Mutex::new(None),
                server: Mutex::new(ServerRecovery::default()),
                presence: local_server::PresenceReader::default(),
                pending: AtomicBool::new(false),
                replacement: setup_replacement,
                config,
                env,
            });
            app.manage(Arc::clone(&recovery));

            let background = desktop_background(&recovery.config.hobotnica_home);
            let navigation_recovery = Arc::clone(&recovery);
            let window = WebviewWindowBuilder::new(app, "main", initial_url)
                .title(APP_TITLE)
                .inner_size(
                    f64::from(profile::DEFAULT_WINDOW_WIDTH),
                    f64::from(profile::DEFAULT_WINDOW_HEIGHT),
                )
                .min_inner_size(
                    f64::from(profile::MIN_WINDOW_WIDTH),
                    f64::from(profile::MIN_WINDOW_HEIGHT),
                )
                .background_color(background)
                .data_directory(recovery.config.webview_data_dir.clone())
                .initialization_script(INIT_SCRIPT)
                .on_navigation(move |url| {
                    is_same_app_origin(url, &navigation_recovery.config.base_url)
                })
                .on_new_window(|_, _| NewWindowResponse::Deny)
                .visible(false)
                .build()?;
            if let Ok(native) = window.gtk_window() {
                linux_shell::apply_nightrunner_chrome(&native, background);
            }
            app.manage(linux_shell::Geometry::restore(
                &window,
                recovery.config.webview_data_dir.clone(),
            ));
            app.manage(profile::Zoom::restore(
                recovery.config.webview_data_dir.clone(),
            ));
            webview::configure(&window, Arc::clone(&recovery));
            window.show()?;
            recovery.try_launch(&window, false);
            Ok(())
        })
        .build(tauri::generate_context!())
        .unwrap_or_else(|err| {
            eprintln!("Error: failed to run hobotnica-desktop: {err}");
            std::process::exit(1);
        });
    let exit_replacement = Arc::clone(&replacement);
    let exit_code = app.run_return(move |app, event| {
        if matches!(event, tauri::RunEvent::Exit) {
            app.state::<linux_shell::Geometry>().flush();
            app.state::<profile::Zoom>().flush();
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

#[cfg(test)]
mod tests {
    use super::*;
    use gtk::{gio, glib};
    use std::os::unix::fs::symlink;

    fn test_dir() -> PathBuf {
        glib::mkdtemp(std::env::temp_dir().join("hobotnica-desktop-XXXXXX")).unwrap()
    }

    fn parse(args: &[&str]) -> Result<LaunchTarget, &'static str> {
        launch_target(args.iter().map(|arg| (*arg).to_owned()))
    }

    const TEST_BOOT_PID: u32 = 4242;
    const TEST_BOOT_STARTED_AT: &str = "2026-12-14T10:00:00Z";

    fn boot_record(pid: u32, started_at: &str) -> (u32, String) {
        (pid, started_at.to_owned())
    }

    fn test_boot() -> (u32, String) {
        boot_record(TEST_BOOT_PID, TEST_BOOT_STARTED_AT)
    }

    /// Drives `ServerRecovery`'s probe -> observe poll loop and counts loopback
    /// HTTP probes across simulated ticks.
    struct ServerRecoveryFixture {
        recovery: ServerRecovery,
        boot: (u32, String),
        http_probes: u32,
    }

    impl ServerRecoveryFixture {
        fn new(boot: (u32, String)) -> Self {
            Self {
                recovery: ServerRecovery::default(),
                boot,
                http_probes: 0,
            }
        }

        fn seeded() -> Self {
            let mut fixture = Self::new(test_boot());
            let outcome = fixture.poll(true, |_| Some(1000), || true);
            assert!(outcome.ready);
            assert!(outcome.probed_http);
            assert_eq!(outcome.starttime, Some(1000));
            assert_eq!(fixture.http_probes, 1);
            fixture
        }

        fn probe(
            &mut self,
            recovering: bool,
            manual: bool,
            direct_http_owner: bool,
            boot: Option<&(u32, String)>,
            read_starttime: impl FnMut(u32) -> Option<u64>,
            probe_http: impl FnOnce() -> bool,
        ) -> ProbeOutcome {
            let Self {
                recovery,
                http_probes,
                ..
            } = self;
            recovery.probe_readiness(
                recovering,
                manual,
                direct_http_owner,
                boot,
                read_starttime,
                || {
                    *http_probes += 1;
                    probe_http()
                },
            )
        }

        fn poll(
            &mut self,
            direct_http_owner: bool,
            read_starttime: impl FnMut(u32) -> Option<u64>,
            probe_http: impl FnOnce() -> bool,
        ) -> ProbeOutcome {
            let boot = self.boot.clone();
            let outcome = self.probe(
                false,
                false,
                direct_http_owner,
                Some(&boot),
                read_starttime,
                probe_http,
            );
            self.recovery.observe(
                outcome.ready,
                Some(boot),
                outcome.starttime,
                outcome.probed_http,
            );
            outcome
        }
    }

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
            parse(&["--thread", id]),
            Ok(LaunchTarget::Thread(id.into()))
        );
        let cold = Url::parse("http://127.0.0.1:3873/?tab=active#nonce=secret").unwrap();
        let cold_target = LaunchTarget::Thread(id.into()).with_fragment(cold.clone(), true);
        assert_eq!(
            cold_target.fragment().unwrap(),
            "nonce=secret&thread=delegate%3Aparent%253Achild+%2B+detail"
        );
        let warm_target = LaunchTarget::Thread(id.into()).with_fragment(cold.clone(), false);
        assert_eq!(warm_target.origin(), cold.origin());
        assert_eq!(warm_target.query(), cold.query());
        assert_eq!(
            warm_target.fragment().unwrap(),
            "thread=delegate%3Aparent%253Achild+%2B+detail"
        );

        let id = format!("thread:delegated-task:command%3Amcp%3A{}", "d".repeat(150));
        let uri = format!("hobotnica://thread/{}", encode_uri_component(&id));
        assert_eq!(
            parse(&["--desktop-entry", &uri]),
            Ok(LaunchTarget::Thread(id.clone()))
        );
        for preserve_nonce in [true, false] {
            let target =
                LaunchTarget::Thread(id.clone()).with_fragment(cold.clone(), preserve_nonce);
            let fragment = target.fragment().unwrap();
            let decoded = url::form_urlencoded::parse(fragment.as_bytes())
                .find(|(key, _)| key == "thread")
                .unwrap()
                .1;
            assert_eq!(decoded, id);
        }
    }

    #[test]
    fn parses_needs_you_and_rejects_invalid_ids_and_misplaced_uris() {
        assert_eq!(parse(&[]), Ok(LaunchTarget::Cockpit));
        assert_eq!(parse(&["--desktop-entry"]), Ok(LaunchTarget::Cockpit));
        assert_eq!(parse(&["--flag"]), Ok(LaunchTarget::Cockpit));
        assert_eq!(parse(&["--needs-you"]), Ok(LaunchTarget::NeedsYou));
        assert_eq!(
            parse(&["--needs-you", "--thread", "demo", "--flag"]),
            Ok(LaunchTarget::Thread("demo".into()))
        );
        assert_eq!(
            parse(&[RESUME_ARG, "--thread", "demo"]),
            Ok(LaunchTarget::Thread("demo".into()))
        );
        let uri = "hobotnica://thread/demo%2B";
        assert_eq!(parse(&[uri]), Ok(LaunchTarget::Thread("demo+".into())));
        for id in [
            "",
            " ",
            "-id",
            "id\n",
            "a\0b",
            "a\u{85}b",
            &"🦑".repeat(513),
        ] {
            assert!(parse(&["--thread", id]).is_err(), "{id:?}");
        }
        for args in [
            &["--thread"][..],
            &["--thread", "a", "--thread", "b"],
            &["--flag", uri],
            &["--thread", "demo", uri],
            &["--flag", "--desktop-entry", uri],
            &["--needs-you", "--desktop-entry", uri],
            &["--desktop-entry", uri, "--flag"],
            &["--desktop-entry", "hobotnica://thread/a%2"],
            &["--desktop-entry", "https://example.test/thread/a"],
        ] {
            assert!(parse(args).is_err(), "{args:?}");
        }
    }

    #[test]
    fn failed_navigation_retries_the_same_restart_on_the_next_poll() {
        let mut fixture = ServerRecoveryFixture::seeded();
        let boot = boot_record(9999, "new");
        for navigated in [false, true] {
            let outcome = fixture.probe(false, false, true, Some(&boot), |_| Some(2000), || true);
            assert!(outcome.probed_http && outcome.ready);
            assert!(fixture.recovery.restarted(Some(&boot)));
            fixture
                .recovery
                .observe_launch(Some(boot.clone()), outcome, navigated);
        }
        assert!(!fixture.recovery.restarted(Some(&boot)));
    }

    #[test]
    fn waits_for_the_external_opener_off_the_calling_thread() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "exit 7"]);
        let waiter = run_external(command).unwrap();
        assert_eq!(waiter.join().unwrap().unwrap().code(), Some(7));
    }

    #[test]
    fn detects_restart_only_after_http_is_ready() {
        let mut recovery = ServerRecovery::default();
        let boot = |pid| Some((pid, format!("start-{pid}")));
        recovery.observe(false, None, None, true);
        assert!(!recovery.restarted(boot(1).as_ref()));
        recovery.observe(true, boot(1), Some(100), true);
        recovery.observe(false, boot(2), None, true);
        assert!(!recovery.restarted(boot(1).as_ref()));
        assert!(recovery.restarted(boot(2).as_ref()));
        recovery.observe(true, boot(2), Some(200), true);
        assert!(!recovery.restarted(boot(2).as_ref()));

        let mut no_record = ServerRecovery::default();
        no_record.observe(true, None, None, true);
        no_record.observe(false, None, None, true);
        assert!(no_record.restarted(None));
        no_record.observe(true, None, None, true);
        assert!(!no_record.restarted(None));
    }

    #[test]
    fn warm_navigation_requires_the_allowed_and_verified_origin() {
        let home = test_dir();
        let current = Url::parse("http://127.0.0.1:3873/?tab=active").unwrap();
        let env = EnvSnapshot {
            home: Some(home.as_os_str().to_owned()),
            hobotnica_url: Some(current.to_string()),
            ..EnvSnapshot::default()
        };
        let recovery = LaunchRecovery {
            config: DesktopConfig::from_snapshot(&env).unwrap(),
            env,
            initial_launch: Mutex::new(None),
            pending_target: Arc::new(Mutex::new(LaunchTarget::Cockpit)),
            verified_origin: Mutex::new(None),
            server: Mutex::new(ServerRecovery::default()),
            presence: local_server::PresenceReader::default(),
            pending: AtomicBool::new(false),
            replacement: Arc::new(Mutex::new(None)),
        };
        let thread = LaunchTarget::Thread("demo".into());
        assert!(recovery.is_on_server(Some(&current)));
        let other_port = Url::parse("http://127.0.0.1:9999/").unwrap();
        assert!(!recovery.is_on_server(Some(&other_port)));
        assert!(recovery.warm_target(current.clone(), &thread).is_none());
        *recovery.verified_origin.lock().unwrap() = Some(current.origin());
        let target = recovery.warm_target(current.clone(), &thread).unwrap();
        assert_eq!(target.origin(), current.origin());
        assert_eq!(target.query(), current.query());
        assert_eq!(target.fragment(), Some("thread=demo"));
        let attention = parse(&["--needs-you"]).unwrap();
        let warm = recovery.warm_target(target, &attention).unwrap();
        assert_eq!(warm.fragment(), Some("attention=oldest"));
        let cold = attention.with_fragment(current.join("#nonce=once").unwrap(), true);
        assert_eq!(cold.fragment(), Some("nonce=once&attention=oldest"));
        let unverified_alias = Url::parse("http://localhost:3873/").unwrap();
        assert!(recovery.warm_target(unverified_alias, &thread).is_none());
        assert!(recovery
            .warm_target(other_port, &LaunchTarget::NeedsYou)
            .is_none());
        let with_nonce = current.join(&format!("#nonce={}", "a".repeat(43))).unwrap();
        assert!(recovery
            .warm_target(with_nonce, &LaunchTarget::NeedsYou)
            .is_none());
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn keeps_a_deep_link_whose_page_never_opened_for_the_next_launch() {
        let home = test_dir();
        let base = Url::parse("http://127.0.0.1:3873/").unwrap();
        let env = EnvSnapshot {
            home: Some(home.as_os_str().to_owned()),
            hobotnica_url: Some(base.to_string()),
            ..EnvSnapshot::default()
        };
        let recovery = LaunchRecovery {
            config: DesktopConfig::from_snapshot(&env).unwrap(),
            env,
            initial_launch: Mutex::new(None),
            pending_target: Arc::new(Mutex::new(LaunchTarget::Cockpit)),
            verified_origin: Mutex::new(None),
            server: Mutex::new(ServerRecovery::default()),
            presence: local_server::PresenceReader::default(),
            pending: AtomicBool::new(false),
            replacement: Arc::new(Mutex::new(None)),
        };
        let keep = |url: Url| {
            recovery.keep_unopened_target(&url);
            std::mem::replace(
                &mut *recovery.pending_target.lock().unwrap(),
                LaunchTarget::Cockpit,
            )
        };
        let launch = |target: &LaunchTarget| {
            target.with_fragment(base.join("#nonce=once&section").unwrap(), true)
        };
        for target in [
            LaunchTarget::Thread("delegate:parent%3Achild + detail".into()),
            LaunchTarget::NeedsYou,
            LaunchTarget::Cockpit,
        ] {
            assert_eq!(keep(launch(&target)), target);
        }
        // The resume route still drops the target, so it opens once.
        let demo = launch(&LaunchTarget::Thread("demo".into()));
        assert_eq!(
            recovery_target(&base, Some(&demo)).fragment(),
            Some("section")
        );
        for ignored in [
            base.join("#thread=-bad").unwrap(),
            Url::parse("http://127.0.0.1:9999/#thread=demo").unwrap(),
        ] {
            assert_eq!(keep(ignored), LaunchTarget::Cockpit);
        }
        *recovery.pending_target.lock().unwrap() = LaunchTarget::NeedsYou;
        assert_eq!(keep(demo), LaunchTarget::NeedsYou);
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
        env.webview_data_dir = Some(profile_link.join("webview").to_string_lossy().into_owned());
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
        assert_rgb((6, 10, 20, 255));

        fs::write(&file, "#123abc").unwrap();
        assert_rgb((18, 58, 188, 255));
        for invalid in ["", "#12ABcd", "#123abg", "#123abc\n", "#0000", "#ffffffff"] {
            fs::write(&file, invalid).unwrap();
            assert_rgb((6, 10, 20, 255));
        }

        let other = home.join("other");
        fs::write(&other, "#123abc").unwrap();
        fs::remove_file(&file).unwrap();
        symlink(other, &file).unwrap();
        assert_rgb((6, 10, 20, 255));
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn idle_probe_short_circuits_for_same_live_runtime_and_falls_back_on_changes() {
        let boot_a = test_boot();
        let boot_same_pid_new_start = boot_record(4242, "2026-12-14T10:05:00Z");
        let boot_new_pid = boot_record(9999, "2026-12-14T10:00:00Z");

        // Initial check before readiness is observed must probe HTTP.
        let mut fixture = ServerRecoveryFixture::new(boot_a.clone());
        let outcome = fixture.poll(true, |pid| (pid == 4242).then_some(1000), || true);
        assert!(outcome.ready);
        assert!(outcome.probed_http);
        assert_eq!(outcome.starttime, Some(1000));
        assert_eq!(fixture.http_probes, 1);

        // Idle poll with the same live (pid, started_at, starttime) skips the loopback HTTP probe.
        let outcome = fixture.probe(
            false,
            false,
            true,
            Some(&boot_a),
            |pid| (pid == 4242).then_some(1000),
            || {
                panic!(
                    "idle poll should not hit HTTP when same runtime PID and starttime are alive"
                );
            },
        );
        assert!(outcome.ready);
        assert!(!outcome.probed_http);
        assert!(!fixture.recovery.restarted(Some(&boot_a)));
        assert_eq!(fixture.http_probes, 1);

        // Manual or recovering polls always perform full HTTP readiness checks.
        for (recovering, manual) in [(true, false), (false, true), (true, true)] {
            let before = fixture.http_probes;
            let outcome = fixture.probe(
                recovering,
                manual,
                true,
                Some(&boot_a),
                |_| Some(1000),
                || true,
            );
            assert!(outcome.ready);
            assert!(outcome.probed_http);
            assert_eq!(fixture.http_probes, before + 1);
        }

        // Changed started_at or changed PID falls back to HTTP probe and reports restart.
        for changed in [&boot_same_pid_new_start, &boot_new_pid] {
            let before = fixture.http_probes;
            let outcome = fixture.probe(false, false, true, Some(changed), |_| Some(1000), || true);
            assert!(outcome.ready);
            assert!(outcome.probed_http);
            assert_eq!(fixture.http_probes, before + 1);
            assert!(fixture.recovery.restarted(Some(changed)));
        }

        // Missing runtime record falls back to HTTP probe.
        let before = fixture.http_probes;
        let outcome = fixture.probe(false, false, true, None, |_| Some(1000), || true);
        assert!(outcome.ready);
        assert!(outcome.probed_http);
        assert_eq!(fixture.http_probes, before + 1);

        // Dead PID with the same runtime record falls back to HTTP probe and loses readiness.
        let before = fixture.http_probes;
        let outcome = fixture.poll(true, |_| None, || false);
        assert!(!outcome.ready);
        assert!(outcome.probed_http);
        assert_eq!(fixture.http_probes, before + 1);
        assert!(fixture.recovery.lost_readiness);

        // After readiness is lost, the next poll cannot skip HTTP even if PID looks alive.
        let before = fixture.http_probes;
        let outcome = fixture.probe(false, false, true, Some(&boot_a), |_| Some(1000), || true);
        assert!(outcome.ready);
        assert!(outcome.probed_http);
        assert_eq!(fixture.http_probes, before + 1);
    }

    #[test]
    fn process_is_alive_rejects_eperm_dead_and_zombie_processes() {
        let make_stat = |comm: &str, state: char, starttime: u64| {
            format!(
                "4242 ({comm}) {state} 1 4242 4242 0 -1 4194304 10 0 0 0 1 2 0 0 20 0 1 0 {starttime} 100 20"
            )
        };

        // Live process identity handles spaces and nested parentheses inside comm.
        let live_stat = make_stat("node (main worker)", 'S', 987_654);
        assert_eq!(
            parse_proc_stat(&live_stat),
            Some(ProcIdentity {
                state: 'S',
                starttime: 987_654
            })
        );
        assert_eq!(
            live_process_starttime_with(true, Some(&live_stat)),
            Some(987_654)
        );
        // EPERM / ESRCH (kill(pid, 0) != 0) is always rejected even if /proc/<pid>/stat is readable.
        assert_eq!(live_process_starttime_with(false, Some(&live_stat)), None);
        // Zombie and dead states are rejected even when kill(pid, 0) == 0.
        for bad_state in ['Z', 'X', 'x'] {
            let stat = make_stat("node", bad_state, 987_654);
            assert_eq!(
                live_process_starttime_with(true, Some(&stat)),
                None,
                "state {bad_state}"
            );
        }
        assert_eq!(live_process_starttime_with(true, None), None);
        assert_eq!(parse_proc_stat("4242 (truncated) S 1 2"), None);

        assert!(process_is_alive(std::process::id()));
        assert!(live_process_starttime(std::process::id()).is_some());
        assert!(!process_is_alive(0));
        assert!(!process_is_alive(u32::MAX));
        // PID 1 is owned by root; non-root kill(1, 0) returns EPERM and must not count as alive.
        if unsafe { libc::geteuid() } != 0 {
            assert!(!process_is_alive(1));
        }
    }

    #[test]
    fn idle_probe_detects_pid_reuse_via_starttime_mismatch() {
        let mut fixture = ServerRecoveryFixture::seeded();

        // Same PID with a different kernel starttime (PID reuse) must force an HTTP probe.
        let reused = fixture.poll(true, |_| Some(2500), || false);
        assert!(!reused.ready);
        assert!(reused.probed_http);
        assert_eq!(fixture.http_probes, 2);
        assert!(fixture.recovery.lost_readiness);
    }

    #[test]
    fn idle_probe_forces_periodic_http_check_after_skip_limit() {
        let mut fixture = ServerRecoveryFixture::seeded();

        for _ in 0..MAX_CONSECUTIVE_IDLE_SKIPS {
            let skipped = fixture.poll(true, |_| Some(1000), || true);
            assert!(skipped.ready);
            assert!(!skipped.probed_http);
        }
        assert_eq!(fixture.http_probes, 1);

        // The next idle tick hits the bound and runs a real HTTP probe to catch wedged listeners.
        let periodic = fixture.poll(true, |_| Some(1000), || false);
        assert!(!periodic.ready);
        assert!(periodic.probed_http);
        assert_eq!(fixture.http_probes, 2);
        assert!(fixture.recovery.lost_readiness);
    }

    #[test]
    fn idle_probe_never_skips_when_dev_url_differs_from_backend_origin() {
        let mut fixture = ServerRecoveryFixture::new(test_boot());

        for tick in 0..3 {
            let outcome = fixture.poll(false, |_| Some(1000), || true);
            assert!(outcome.ready);
            assert!(outcome.probed_http);
            assert_eq!(fixture.http_probes, tick + 1);
        }
    }

    #[test]
    fn resume_after_upgrade_discards_old_nonce_and_requires_server_verification() {
        let home = test_dir();
        let stale = "b".repeat(43);
        let env = EnvSnapshot {
            home: Some(home.as_os_str().to_owned()),
            hobotnica_url: Some(format!(
                "http://localhost:5833/thread/123?foo=1&token=old#nonce={stale}"
            )),
            ..EnvSnapshot::default()
        };
        let mut config = DesktopConfig::from_snapshot(&env).unwrap();
        assert!(config.initial_launch_url.is_some());
        discard_resume_nonce(&mut config, Some(std::ffi::OsStr::new(RESUME_ARG)));
        assert!(config.initial_launch_url.is_none());
        assert!(config.verified_launch(&env, None, None, false).is_none());
        assert!(config.verified_launch(&env, None, None, true).is_none());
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
                    "tests::releases_private_bus_name_before_fixed_path_relaunch",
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

    #[test]
    fn instance_bus_id_uses_deterministic_sha256_vector() {
        let home = Path::new("/hobotnica-test-nonexistent-home");
        let webview = Path::new("/hobotnica-test-nonexistent-home/desktop-webview");
        let url = Url::parse("http://localhost:3873/").unwrap();
        let expected_digest = glib::compute_checksum_for_data(
            glib::ChecksumType::Sha256,
            b"/hobotnica-test-nonexistent-home\0/hobotnica-test-nonexistent-home/desktop-webview\0http://127.0.0.1:3873",
        )
        .unwrap();
        assert_eq!(
            instance_bus_id_from_parts(home, webview, &url),
            format!("io.hobotnica.desktop.Profile{}", &expected_digest[..16])
        );
    }

    #[test]
    fn ensure_private_dir_creates_0700_and_rejects_symlinks() {
        let root = test_dir();
        let nested = root.join("nested/private");
        ensure_private_dir(&nested).unwrap();
        assert_eq!(fs::symlink_metadata(&nested).unwrap().mode() & 0o777, 0o700);
        assert_eq!(
            fs::symlink_metadata(nested.parent().unwrap())
                .unwrap()
                .mode()
                & 0o777,
            0o700
        );

        let target = root.join("target");
        fs::create_dir(&target).unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).unwrap();
        let link = root.join("link");
        symlink(&target, &link).unwrap();
        assert!(ensure_private_dir(&link).is_err());
        assert_eq!(fs::symlink_metadata(&target).unwrap().mode() & 0o777, 0o755);

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn replacement_binary_resolves_symlinked_home_and_args_os_handles_non_utf8() {
        use std::ffi::OsString;
        use std::os::unix::ffi::OsStringExt;

        let root = test_dir();
        let real_home = root.join("real-home");
        let linked_home = root.join("linked-home");
        let bin_dir = real_home.join(".local/bin");
        fs::create_dir_all(&bin_dir).unwrap();
        symlink(&real_home, &linked_home).unwrap();

        let installed = bin_dir.join("hobotnica-desktop");
        let canonical_bin_dir = fs::canonicalize(&bin_dir).unwrap();
        let canonical_installed = canonical_bin_dir.join("hobotnica-desktop");
        let deleted_binary = canonical_bin_dir.join("hobotnica-desktop (deleted)");
        let running_link = root.join("proc-self-exe");
        fs::write(&deleted_binary, "old").unwrap();
        fs::set_permissions(&deleted_binary, fs::Permissions::from_mode(0o755)).unwrap();
        fs::write(&installed, "new").unwrap();
        fs::set_permissions(&installed, fs::Permissions::from_mode(0o755)).unwrap();
        symlink(&deleted_binary, &running_link).unwrap();

        let uid = gio::Credentials::new().unix_user().unwrap();
        // Symlinked $HOME matches canonical /proc/self/exe and returns the replacement binary.
        assert_eq!(
            replacement_binary_for(&running_link, &linked_home, uid),
            Some(canonical_installed.clone())
        );

        // Same inode as running binary -> no replacement.
        fs::remove_file(&running_link).unwrap();
        symlink(&canonical_installed, &running_link).unwrap();
        assert_eq!(
            replacement_binary_for(&running_link, &linked_home, uid),
            None
        );
        // Missing home / replacement binary returns None without panicking.
        assert_eq!(
            replacement_binary_for(&running_link, &root.join("missing-home"), uid),
            None
        );

        // Non-UTF-8 unrelated arg must not panic; non-UTF-8 --thread value returns Err.
        let non_utf8 = OsString::from_vec(vec![b'-', b'-', 0xff, b'x']);
        assert_eq!(
            launch_target_os([non_utf8.clone(), OsString::from("--needs-you")].into_iter()),
            Ok(LaunchTarget::NeedsYou)
        );
        assert!(launch_target_os([OsString::from("--thread"), non_utf8].into_iter()).is_err());

        fs::remove_dir_all(root).unwrap();
    }
}
