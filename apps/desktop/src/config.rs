use std::env;
use std::ffi::OsString;
use std::fs::{self, Metadata, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
#[cfg(unix)]
use std::os::unix::fs::OpenOptionsExt;
#[cfg(target_os = "linux")]
use std::os::unix::{
    ffi::OsStringExt,
    fs::{FileTypeExt, MetadataExt},
    net::UnixStream,
};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};
use url::{Host, Url};

pub const DEFAULT_HOST: &str = "127.0.0.1";
pub const DEFAULT_PORT: u16 = 3873;
pub const DEFAULT_ZOOM_LEVEL: f64 = 1.0;
pub const ZOOM_STEPS: &[f64] = &[
    0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0, 2.5, 3.0,
];
const ZOOM_EPSILON: f64 = 0.005;
const ZOOM_STATE_FILE: &str = "zoom.txt";
#[cfg(target_os = "linux")]
const WINDOW_STATE_FILE: &str = "window-state.json";
const SMOOTH_SCROLL_STEP_THRESHOLD: f64 = 0.8;
const SMOOTH_SCROLL_RESET_GAP: Duration = Duration::from_millis(300);

pub fn clamp_zoom_level(level: f64) -> f64 {
    if !level.is_finite() {
        return DEFAULT_ZOOM_LEVEL;
    }
    let min = ZOOM_STEPS[0];
    let max = ZOOM_STEPS[ZOOM_STEPS.len() - 1];
    level.clamp(min, max)
}

pub fn next_zoom_in(current: f64) -> f64 {
    let clamped = clamp_zoom_level(current);
    ZOOM_STEPS
        .iter()
        .copied()
        .find(|step| *step > clamped + ZOOM_EPSILON)
        .unwrap_or(ZOOM_STEPS[ZOOM_STEPS.len() - 1])
}

pub fn next_zoom_out(current: f64) -> f64 {
    let clamped = clamp_zoom_level(current);
    ZOOM_STEPS
        .iter()
        .rev()
        .copied()
        .find(|step| *step < clamped - ZOOM_EPSILON)
        .unwrap_or(ZOOM_STEPS[0])
}

fn read_regular_file(
    path: &Path,
    limit: usize,
    accepts: impl FnOnce(&Metadata) -> bool,
) -> Option<Vec<u8>> {
    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(target_os = "linux")]
    options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    #[cfg(not(target_os = "linux"))]
    if !fs::symlink_metadata(path).ok()?.is_file() {
        return None;
    }
    let file = options.open(path).ok()?;
    let info = file.metadata().ok()?;
    if !info.is_file() || info.len() > limit as u64 || !accepts(&info) {
        return None;
    }
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1).read_to_end(&mut bytes).ok()?;
    (bytes.len() <= limit).then_some(bytes)
}

pub fn load_persisted_zoom(webview_data_dir: &Path) -> f64 {
    let path = webview_data_dir.join(ZOOM_STATE_FILE);
    read_regular_file(&path, 64, |_| true)
        .and_then(|raw| std::str::from_utf8(&raw).ok()?.trim().parse::<f64>().ok())
        .map(clamp_zoom_level)
        .unwrap_or(DEFAULT_ZOOM_LEVEL)
}

pub fn save_persisted_zoom(webview_data_dir: &Path, level: f64) {
    write_profile_file(
        webview_data_dir,
        ZOOM_STATE_FILE,
        format!("{:.2}\n", clamp_zoom_level(level)).as_bytes(),
    );
}

fn write_profile_file(directory: &Path, name: &str, bytes: &[u8]) {
    static NEXT_TEMP: AtomicU64 = AtomicU64::new(0);
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    options.mode(0o600);
    for _ in 0..16 {
        let id = NEXT_TEMP.fetch_add(1, Ordering::Relaxed);
        let tmp = directory.join(format!("{name}.{}.{id}.tmp", std::process::id()));
        let mut file = match options.open(&tmp) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::AlreadyExists => continue,
            Err(_) => return,
        };
        let written = file.write_all(bytes).and_then(|()| file.sync_all());
        drop(file);
        if written
            .and_then(|()| fs::rename(&tmp, directory.join(name)))
            .is_err()
        {
            let _ = fs::remove_file(&tmp);
        }
        return;
    }
}

pub const MIN_WINDOW_WIDTH: u32 = 480;
pub const MIN_WINDOW_HEIGHT: u32 = 420;
pub const DEFAULT_WINDOW_WIDTH: u32 = 1440;
pub const DEFAULT_WINDOW_HEIGHT: u32 = 920;

#[cfg(target_os = "linux")]
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Deserialize, serde::Serialize)]
pub struct WindowState {
    version: u8,
    pub width: u32,
    pub height: u32,
    pub maximized: bool,
}

#[cfg(target_os = "linux")]
impl Default for WindowState {
    fn default() -> Self {
        Self {
            version: 1,
            width: DEFAULT_WINDOW_WIDTH,
            height: DEFAULT_WINDOW_HEIGHT,
            maximized: false,
        }
    }
}

#[cfg(target_os = "linux")]
impl WindowState {
    pub fn load(directory: &Path) -> Self {
        read_regular_file(&directory.join(WINDOW_STATE_FILE), 1024, |info| {
            is_private_file(info, unsafe { libc::geteuid() })
        })
        .and_then(|raw| serde_json::from_slice::<Self>(&raw).ok())
        .filter(|state| state.version == 1)
        .unwrap_or_default()
    }

    pub fn save(self, directory: &Path) {
        if let Ok(bytes) = serde_json::to_vec(&self) {
            write_profile_file(directory, WINDOW_STATE_FILE, &bytes);
        }
    }

    pub fn clamp_to_monitor(&mut self, width: u32, height: u32) {
        self.width = self
            .width
            .clamp(MIN_WINDOW_WIDTH, width.max(MIN_WINDOW_WIDTH));
        self.height = self
            .height
            .clamp(MIN_WINDOW_HEIGHT, height.max(MIN_WINDOW_HEIGHT));
    }
}

pub fn valid_thread_id(id: &str) -> bool {
    !id.starts_with('-')
        && !id.trim().is_empty()
        && id.chars().count() <= 512
        && !id.chars().any(char::is_control)
}

pub fn thread_from_uri(uri: &str) -> Option<String> {
    let segment = uri.strip_prefix("hobotnica://thread/")?;
    if segment.len() > 6144
        || !segment
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-._~!$&'()*+,;=:@%".contains(&byte))
        || !segment.split('%').skip(1).all(|escape| {
            escape
                .as_bytes()
                .get(..2)
                .is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
        })
    {
        return None;
    }
    let thread = percent_encoding::percent_decode_str(segment)
        .decode_utf8()
        .ok()?;
    valid_thread_id(&thread).then(|| thread.into_owned())
}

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

#[cfg(target_os = "linux")]
#[derive(Debug, PartialEq, Eq)]
pub enum CrashRecoveryAction {
    Reload,
    ReloadWithoutAcceleration,
    ShowFallback,
    Stop,
}

#[cfg(target_os = "linux")]
#[derive(Default)]
pub struct CrashRecoveryTracker {
    crashes: Vec<Instant>,
    session_crashes: usize,
    tripped: bool,
}

#[cfg(target_os = "linux")]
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

    pub(crate) fn is_tripped(&self) -> bool {
        self.tripped
    }

    pub fn reset(&mut self) {
        self.crashes.clear();
        self.tripped = false;
    }
}

#[cfg(target_os = "linux")]
#[derive(Debug, PartialEq, Eq)]
pub enum ReloadAction {
    Normal,
    BypassCache,
}

#[cfg(target_os = "linux")]
pub fn classify_reload_shortcut(
    key: gtk::gdk::keys::Key,
    modifiers: gtk::gdk::ModifierType,
) -> Option<ReloadAction> {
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebviewHwAccel {
    Auto,
    On,
    Never,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopConfig {
    pub base_url: Url,
    pub initial_launch_url: Option<Url>,
    pub hobotnica_home: PathBuf,
    pub webview_data_dir: PathBuf,
    pub devtools_enabled: bool,
    pub allow_non_loopback: bool,
    pub webview_hw_accel: WebviewHwAccel,
    stock_homes: [PathBuf; 2],
}

#[derive(Debug, Clone, Default)]
pub struct EnvSnapshot {
    pub home: Option<OsString>,
    pub hobotnica_home: Option<String>,
    pub webview_data_dir: Option<String>,
    pub hobotnica_url: Option<String>,
    pub hobotnica_host: Option<String>,
    pub hobotnica_port: Option<String>,
    pub hobotnica_node_bin: Option<String>,
    pub no_mint: Option<String>,
    pub devtools: Option<String>,
    pub allow_non_loopback: Option<String>,
    pub webview_hw_accel: Option<String>,
    #[cfg(target_os = "linux")]
    pub runtime_dir: Option<PathBuf>,
}

impl EnvSnapshot {
    pub fn capture() -> Self {
        Self {
            home: env::var_os("HOME").filter(|value| !value.is_empty()),
            hobotnica_home: non_empty_env("HOBOTNICA_HOME"),
            webview_data_dir: non_empty_env("HOBOTNICA_WEBVIEW_DATA_DIR"),
            hobotnica_url: non_empty_env("HOBOTNICA_URL"),
            hobotnica_host: non_empty_env("HOBOTNICA_HOST"),
            hobotnica_port: non_empty_env("HOBOTNICA_PORT"),
            hobotnica_node_bin: non_empty_env("HOBOTNICA_NODE_BIN"),
            no_mint: non_empty_env("HOBOTNICA_NO_MINT"),
            devtools: non_empty_env("HOBOTNICA_DESKTOP_DEVTOOLS"),
            allow_non_loopback: non_empty_env("HOBOTNICA_ALLOW_NON_LOOPBACK"),
            webview_hw_accel: non_empty_env("HOBOTNICA_WEBKIT_HW_ACCEL"),
            #[cfg(target_os = "linux")]
            runtime_dir: env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from),
        }
    }
}

fn non_empty_env(name: &str) -> Option<String> {
    env::var(name).ok().and_then(|value| {
        let trimmed = value.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

fn parse_bool_flag(raw: Option<&str>, default: bool) -> bool {
    match raw
        .map(|value| value.trim().to_ascii_lowercase())
        .as_deref()
    {
        Some("1" | "true" | "yes" | "on") => true,
        Some("0" | "false" | "no" | "off") => false,
        _ => default,
    }
}

pub fn expand_tilde(raw: &str, home_dir: &Path) -> PathBuf {
    if raw == "~" {
        home_dir.to_path_buf()
    } else if let Some(rest) = raw.strip_prefix("~/") {
        home_dir.join(rest)
    } else {
        PathBuf::from(raw)
    }
}

pub(super) fn canonical_with_missing(path: &Path, remaining: u8) -> std::io::Result<PathBuf> {
    if remaining == 0 {
        return Err(std::io::Error::other("too many symlinks"));
    }
    let absolute = env::current_dir()?.join(path);
    let mut resolved = PathBuf::new();
    for component in absolute.components() {
        match component {
            Component::Normal(name) => {
                let next = resolved.join(name);
                match fs::symlink_metadata(&next) {
                    Ok(info) if info.is_symlink() => {
                        resolved = canonical_with_missing(
                            &resolved.join(fs::read_link(next)?),
                            remaining - 1,
                        )?;
                    }
                    Ok(_) => resolved = next,
                    Err(error) if error.kind() == ErrorKind::NotFound => resolved = next,
                    Err(error) => return Err(error),
                }
            }
            Component::ParentDir => {
                resolved.pop();
            }
            Component::CurDir => {}
            other => resolved.push(other.as_os_str()),
        }
    }
    Ok(resolved)
}

#[cfg(target_os = "linux")]
fn account_home() -> Option<PathBuf> {
    use std::ffi::CStr;
    let uid = unsafe { libc::geteuid() };
    for size in [4096, 16_384, 65_536, 262_144, 1_048_576] {
        let mut buffer = vec![0u8; size];
        let mut entry = std::mem::MaybeUninit::<libc::passwd>::uninit();
        let mut found = std::ptr::null_mut();
        let result = unsafe {
            libc::getpwuid_r(
                uid,
                entry.as_mut_ptr(),
                buffer.as_mut_ptr().cast(),
                size,
                &mut found,
            )
        };
        if result == libc::ERANGE {
            continue;
        }
        if result != 0 || found.is_null() {
            return None;
        }
        let home = unsafe { entry.assume_init() }.pw_dir;
        if home.is_null() {
            return None;
        }
        let bytes = unsafe { CStr::from_ptr(home) }.to_bytes();
        let home = PathBuf::from(OsString::from_vec(bytes.to_vec()));
        return home.is_absolute().then_some(home);
    }
    None
}

fn normalize_lexical(path: &Path) -> PathBuf {
    let mut normalized = PathBuf::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

fn reject_stock_t3_path(label: &str, candidate: &Path, homes: &[PathBuf; 2]) -> Result<(), String> {
    let resolve = |path: &Path| {
        canonical_with_missing(path, 40)
            .map_err(|error| format!("cannot resolve {}: {error}", path.display()))
    };
    let absolute = env::current_dir()
        .map_err(|error| format!("cannot resolve working directory: {error}"))?
        .join(candidate);
    let lexical_candidate = normalize_lexical(&absolute);
    let canonical_candidate = resolve(&absolute)?;
    for home in homes {
        let raw_stock = normalize_lexical(&home.join(".t3"));
        let canonical_stock = resolve(&home.join(".t3"))?;
        if [&lexical_candidate, &canonical_candidate]
            .iter()
            .any(|path| path.starts_with(&raw_stock) || path.starts_with(&canonical_stock))
        {
            return Err(format!(
                "refusing {label}={} (resolves to {}); Hobotnica must not share {}.",
                candidate.display(),
                canonical_candidate.display(),
                raw_stock.display()
            ));
        }
    }
    Ok(())
}

pub fn is_loopback_host(url: &Url) -> bool {
    match url.host() {
        Some(Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(addr)) => addr.is_loopback(),
        Some(Host::Ipv6(addr)) => addr.is_loopback(),
        None => false,
    }
}

pub fn resolve_base_url(env: &EnvSnapshot, allow_non_loopback: bool) -> Result<Url, String> {
    if let Some(raw_url) = env.hobotnica_url.as_deref() {
        let parsed =
            Url::parse(raw_url).map_err(|err| format!("invalid HOBOTNICA_URL={raw_url}: {err}"))?;
        let scheme = parsed.scheme();
        if scheme != "http" && scheme != "https" {
            return Err(format!(
                "invalid HOBOTNICA_URL={raw_url}: expected http:// or https:// scheme."
            ));
        }
        if !allow_non_loopback && !is_loopback_host(&parsed) {
            return Err(format!(
                "refusing non-loopback HOBOTNICA_URL={raw_url} (set HOBOTNICA_ALLOW_NON_LOOPBACK=1 to override)."
            ));
        }
        if parsed.port_or_known_default().is_none() {
            return Err(format!("invalid HOBOTNICA_URL={raw_url}: missing port."));
        }
        return Ok(parsed);
    }

    let host = env.hobotnica_host.as_deref().unwrap_or(DEFAULT_HOST);
    let port: u16 = match env.hobotnica_port.as_deref() {
        Some(raw) => {
            if !raw.bytes().all(|byte| byte.is_ascii_digit()) || raw.starts_with('0') {
                return Err(format!("invalid HOBOTNICA_PORT={raw} (expected 1-65535)."));
            }
            raw.parse::<u16>()
                .ok()
                .filter(|value| *value >= 1)
                .ok_or_else(|| format!("invalid HOBOTNICA_PORT={raw} (expected 1-65535)."))?
        }
        None => DEFAULT_PORT,
    };

    let formatted_host = if host.contains(':') && !(host.starts_with('[') && host.ends_with(']')) {
        format!("[{host}]")
    } else {
        host.to_string()
    };

    let raw = format!("http://{formatted_host}:{port}/");
    let parsed = Url::parse(&raw)
        .map_err(|err| format!("invalid HOBOTNICA_HOST={host} / HOBOTNICA_PORT={port}: {err}"))?;
    if !allow_non_loopback && !is_loopback_host(&parsed) {
        return Err(format!(
            "refusing non-loopback HOBOTNICA_HOST={host} (set HOBOTNICA_ALLOW_NON_LOOPBACK=1 to override)."
        ));
    }
    Ok(parsed)
}

pub(crate) fn launch_nonce(url: &Url) -> Option<String> {
    url.fragment()
        .and_then(|fragment| {
            url::form_urlencoded::parse(fragment.as_bytes()).find(|(key, _)| key == "nonce")
        })
        .map(|(_, value)| value.into_owned())
        .filter(|nonce| !nonce.is_empty())
}

fn with_fresh_nonce(target: &Url, nonce: &str) -> Option<Url> {
    if nonce.len() != 43
        || !nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return None;
    }
    let mut launch = target.clone();
    let fragment = target.fragment().map_or_else(
        || format!("nonce={nonce}"),
        |fragment| format!("nonce={nonce}&{fragment}"),
    );
    launch.set_fragment(Some(&fragment));
    Some(launch)
}

pub fn url_origin_root(url: &Url) -> Url {
    Url::parse(&url.origin().ascii_serialization()).expect("configured HTTP(S) origin")
}

pub fn with_thread_fragment(mut url: Url, thread: &str, preserve_fragment: bool) -> Url {
    let thread = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("thread", thread)
        .finish();
    let fragment = url
        .fragment()
        .filter(|_| preserve_fragment)
        .map_or_else(|| thread.clone(), |existing| format!("{existing}&{thread}"));
    url.set_fragment(Some(&fragment));
    url
}

fn sanitize_launch_target(mut url: Url) -> Url {
    let _ = url.set_username("");
    let _ = url.set_password(None);
    if let Some(fragment) = url.fragment() {
        let fragment = fragment
            .split('&')
            .filter(|part| {
                !url::form_urlencoded::parse(part.as_bytes())
                    .any(|(key, _)| matches!(key.as_ref(), "nonce" | "token" | "thread"))
            })
            .collect::<Vec<_>>()
            .join("&");
        url.set_fragment((!fragment.is_empty()).then_some(fragment.as_str()));
    }
    let query: Vec<_> = url
        .query_pairs()
        .filter(|(key, _)| key != "nonce" && key != "token")
        .map(|(key, value)| (key.into_owned(), value.into_owned()))
        .collect();
    url.set_query(None);
    if !query.is_empty() {
        url.query_pairs_mut().extend_pairs(query);
    }
    url
}

pub fn recovery_target(base: &Url, current: Option<&Url>) -> Url {
    current
        .filter(|url| url.scheme() == base.scheme() && url.origin() == base.origin())
        .cloned()
        .map(sanitize_launch_target)
        .unwrap_or_else(|| base.clone())
}

pub fn is_local_fallback(candidate: &Url) -> bool {
    let is_custom_protocol =
        candidate.scheme() == "tauri" && candidate.host_str() == Some("localhost");
    #[cfg(target_os = "linux")]
    let is_platform_protocol = false;
    #[cfg(not(target_os = "linux"))]
    let is_platform_protocol = matches!(candidate.scheme(), "http" | "https")
        && candidate.host_str() == Some("tauri.localhost");
    (is_custom_protocol || is_platform_protocol)
        && candidate.port().is_none()
        && candidate.username().is_empty()
        && candidate.password().is_none()
}

pub fn needs_launch(current: Option<&Url>, manual: bool) -> bool {
    current.is_none_or(|url| {
        url.as_str() == "about:blank"
            || (is_local_fallback(url)
                && (manual
                    || !url
                        .query_pairs()
                        .any(|(key, value)| key == "reason" && value == "crashed")))
    })
}

/// Allow the configured server, Tauri's local fallback, and internal browser frames.
pub fn is_same_app_origin(candidate: &Url, allowed_base: &Url, allow_non_loopback: bool) -> bool {
    let inner;
    let candidate = if candidate.scheme() == "blob" {
        let Ok(parsed) = Url::parse(candidate.path()) else {
            return false;
        };
        if !matches!(parsed.scheme(), "http" | "https" | "tauri") {
            return false;
        }
        inner = parsed;
        &inner
    } else {
        candidate
    };

    if is_local_fallback(candidate) {
        return candidate
            .query_pairs()
            .filter(|(key, _)| key == "target")
            .all(|(_, target)| {
                Url::parse(&target)
                    .is_ok_and(|url| is_same_server_origin(&url, allowed_base, allow_non_loopback))
            });
    }

    match candidate.scheme() {
        "about" => matches!(candidate.as_str(), "about:blank" | "about:srcdoc"),
        "http" | "https" if candidate.host_str() != Some("tauri.localhost") => {
            is_same_server_origin(candidate, allowed_base, allow_non_loopback)
        }
        _ => false,
    }
}

pub(crate) fn is_same_server_origin(
    candidate: &Url,
    allowed_base: &Url,
    allow_non_loopback: bool,
) -> bool {
    if candidate.scheme() != allowed_base.scheme() {
        return false;
    }
    if candidate.port_or_known_default() != allowed_base.port_or_known_default() {
        return false;
    }
    if is_loopback_host(allowed_base) {
        return candidate.host() == allowed_base.host()
            || matches!(
                candidate.host_str(),
                Some("127.0.0.1" | "localhost" | "[::1]")
            );
    }
    allow_non_loopback && candidate.host() == allowed_base.host()
}

pub fn is_allowed_external_url(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https" | "mailto")
}

pub fn is_server_reachable(base_url: &Url, timeout: Duration) -> bool {
    if base_url.scheme() != "http" || !is_loopback_host(base_url) {
        return false;
    }
    let addrs = match base_url.host() {
        Some(Host::Ipv4(addr)) => [Some(addr.into()), None],
        Some(Host::Ipv6(addr)) => [Some(addr.into()), None],
        Some(Host::Domain("localhost")) => [
            Some(Ipv4Addr::LOCALHOST.into()),
            Some(Ipv6Addr::LOCALHOST.into()),
        ],
        _ => return false,
    };
    let port = base_url.port_or_known_default().expect("HTTP port");
    let host = base_url.host_str().expect("HTTP host");
    let request = format!("GET / HTTP/1.1\r\nHost: {host}:{port}\r\nConnection: close\r\n\r\n");
    addrs
        .into_iter()
        .flatten()
        .any(|ip| probe_http(SocketAddr::new(ip, port), &request, timeout).unwrap_or(false))
}

fn probe_http(addr: SocketAddr, request: &str, timeout: Duration) -> Option<bool> {
    let deadline = Instant::now() + timeout;
    let mut stream = TcpStream::connect_timeout(&addr, timeout).ok()?;
    stream.set_write_timeout(Some(timeout)).ok()?;
    stream.write_all(request.as_bytes()).ok()?;

    let mut line = [0u8; 512];
    let mut len = 0;
    while len < line.len() {
        let remaining = deadline.checked_duration_since(Instant::now())?;
        stream.set_read_timeout(Some(remaining)).ok()?;
        let read = stream.read(&mut line[len..]).ok()?;
        if read == 0 {
            break;
        }
        len += read;
        if let Some(end) = line[..len].iter().position(|byte| *byte == b'\n') {
            let line = line[..end].strip_suffix(b"\r")?;
            let mut parts = line.splitn(3, |byte| *byte == b' ');
            return Some(
                matches!(parts.next(), Some(b"HTTP/1.0" | b"HTTP/1.1"))
                    && matches!(parts.next(), Some([b'2' | b'3', b'0'..=b'9', b'0'..=b'9']))
                    && parts.next().is_some(),
            );
        }
    }
    None
}

fn run_command_with_timeout(mut command: Command, timeout: Duration) -> Option<String> {
    command
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    let mut child = command.spawn().ok()?;
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                let output = child.wait_with_output().ok()?;
                return String::from_utf8(output.stdout).ok();
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerRuntimeRecord {
    version: u8,
    pid: u32,
    started_at: String,
    owner_id: Option<String>,
    port: u16,
    origin: String,
    dev_url: Option<String>,
    control_socket_path: Option<PathBuf>,
}

pub struct LocalRuntime {
    state_dir: PathBuf,
    record: ServerRuntimeRecord,
}

impl LocalRuntime {
    pub fn boot(&self) -> (u32, String) {
        (self.record.pid, self.record.started_at.clone())
    }
}

#[cfg(target_os = "linux")]
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceStatus {
    version: u8,
    instance_id: String,
    pub needs_you_count: u32,
    pub needs_you_thread_id: Option<String>,
}

#[cfg(target_os = "linux")]
fn is_private_file(info: &Metadata, uid: u32) -> bool {
    info.uid() == uid && info.nlink() == 1 && info.mode() & 0o7777 == 0o600
}

#[cfg(target_os = "linux")]
fn is_private_directory(path: &Path, uid: u32) -> bool {
    fs::symlink_metadata(path)
        .is_ok_and(|info| info.is_dir() && info.uid() == uid && info.mode() & 0o7777 == 0o700)
}

#[cfg(target_os = "linux")]
fn presence_instance_id(canonical_state_dir: &Path) -> Option<String> {
    use gtk::glib::{compute_checksum_for_data, ChecksumType};

    let state_dir = canonical_state_dir.to_str()?;
    let digest = compute_checksum_for_data(ChecksumType::Sha256, state_dir.as_bytes())?;
    Some(digest[..24].to_string())
}

#[cfg(target_os = "linux")]
fn read_presence_status(directory: &Path, instance_id: &str, uid: u32) -> Option<PresenceStatus> {
    let path = directory.join(format!("status-{instance_id}.json"));
    let raw = read_regular_file(&path, 64 * 1024, |info| is_private_file(info, uid))?;
    let mut status: PresenceStatus = serde_json::from_slice(&raw).ok()?;
    if status.version != 1 || status.instance_id != instance_id {
        return None;
    }
    status.needs_you_thread_id = status
        .needs_you_thread_id
        .filter(|id| status.needs_you_count > 0 && valid_thread_id(id));
    Some(status)
}

#[cfg(target_os = "linux")]
fn read_owner_token(path: &Path) -> Option<[u8; 32]> {
    read_regular_file(path, 32, |info| {
        info.uid() == unsafe { libc::geteuid() }
            && info.nlink() == 1
            && info.mode() & 0o777 == 0o600
            && info.len() == 32
    })?
    .try_into()
    .ok()
}

#[cfg(target_os = "linux")]
fn encode_token(bytes: &[u8; 32]) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut output = String::with_capacity(43);
    for chunk in bytes.chunks(3) {
        let first = chunk[0];
        let second = chunk[1];
        let third = chunk.get(2).copied().unwrap_or(0);
        output.push(ALPHABET[(first >> 2) as usize] as char);
        output.push(ALPHABET[(((first & 3) << 4) | (second >> 4)) as usize] as char);
        output.push(ALPHABET[(((second & 15) << 2) | (third >> 6)) as usize] as char);
        if chunk.len() == 3 {
            output.push(ALPHABET[(third & 63) as usize] as char);
        }
    }
    output
}

#[cfg(target_os = "linux")]
fn request_launch_nonce(mut stream: UnixStream, port: u16, token: &[u8; 32]) -> Option<String> {
    const LIMIT: usize = 4096;
    let timeout = Duration::from_secs(3);
    let deadline = Instant::now() + timeout;
    stream.set_write_timeout(Some(timeout)).ok()?;
    write!(stream,
        "POST /api/auth/launch-nonce HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
        encode_token(token),
    ).ok()?;
    let mut response = [0u8; LIMIT + 1];
    let mut len = 0;
    loop {
        if len > LIMIT {
            return None;
        }
        let remaining = deadline.checked_duration_since(Instant::now())?;
        stream.set_read_timeout(Some(remaining)).ok()?;
        let received = stream.read(&mut response[len..]).ok()?;
        if received == 0 {
            break;
        }
        len += received;
    }
    let split = response[..len]
        .windows(4)
        .position(|part| part == b"\r\n\r\n")?;
    let headers = std::str::from_utf8(&response[..split]).ok()?;
    let mut headers = headers.split("\r\n");
    let mut status = headers.next()?.splitn(3, ' ');
    if !matches!(status.next(), Some("HTTP/1.0" | "HTTP/1.1")) || status.next() != Some("200") {
        return None;
    }
    let body = &response[split + 4..len];
    let mut length_seen = false;
    for header in headers {
        let (name, value) = header.split_once(':')?;
        if name.eq_ignore_ascii_case("transfer-encoding") {
            return None;
        }
        if name.eq_ignore_ascii_case("content-length") {
            if length_seen || value.trim().parse::<usize>().ok()? != body.len() {
                return None;
            }
            length_seen = true;
        }
    }
    #[derive(serde::Deserialize)]
    struct NonceResponse {
        nonce: String,
    }
    Some(serde_json::from_slice::<NonceResponse>(body).ok()?.nonce)
}

impl DesktopConfig {
    pub fn is_server_ready(&self, env: &EnvSnapshot, timeout: Duration) -> bool {
        if self.base_url.scheme() != "https" {
            return is_server_reachable(&self.base_url, timeout);
        }
        let mut cmd = Command::new(env.hobotnica_node_bin.as_deref().unwrap_or("node"));
        cmd.args([
            "-e",
            r#"
const addresses = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];
const lookup = process.argv[2] === 'local' ? (_host, options, callback) => {
  const matches = addresses.filter(({ family }) => !options.family || family === options.family);
  if (options.all) callback(null, matches);
  else if (matches.length) callback(null, matches[0].address, matches[0].family);
  else callback(new Error('No loopback address for readiness target'));
} : undefined;
require('node:https').get(process.argv[1], { agent: false, rejectUnauthorized: true, lookup }, (response) => {
  if (response.statusCode >= 200 && response.statusCode < 400) process.stdout.write('ready');
  response.destroy();
}).on('error', () => process.exit(1));
"#,
        ])
        .arg(url_origin_root(&self.base_url).as_str())
        .arg(if is_loopback_host(&self.base_url) { "local" } else { "remote" });
        run_command_with_timeout(cmd, timeout).as_deref() == Some("ready")
    }

    pub fn requires_local_auth(&self, env: &EnvSnapshot) -> bool {
        is_loopback_host(&self.base_url) && !parse_bool_flag(env.no_mint.as_deref(), false)
    }

    pub fn server_runtime(&self) -> Option<LocalRuntime> {
        ["userdata", "dev"].iter().find_map(|dir| {
            let state_dir = self.hobotnica_home.join(dir);
            let path = state_dir.join("server-runtime.json");
            reject_stock_t3_path("server runtime record", &path, &self.stock_homes).ok()?;
            let raw = read_regular_file(&path, 64 * 1024, |_| true)?;
            let record: ServerRuntimeRecord = serde_json::from_slice(&raw).ok()?;
            if record.version != 1
                || record.pid == 0
                || record.started_at.is_empty()
                || record.port == 0
            {
                return None;
            }
            #[cfg(target_os = "linux")]
            {
                let pid = libc::pid_t::try_from(record.pid).ok()?;
                if unsafe { libc::kill(pid, 0) } != 0 {
                    return None;
                }
            }
            let origin = Url::parse(&record.origin).ok()?;
            if origin.port_or_known_default() != Some(record.port) {
                return None;
            }
            let target = record
                .dev_url
                .as_deref()
                .map_or(Some(origin), |url| Url::parse(url).ok())?;
            is_same_server_origin(&target, &self.base_url, self.allow_non_loopback)
                .then_some(LocalRuntime { state_dir, record })
        })
    }

    pub fn verified_launch(
        &self,
        env: &EnvSnapshot,
        runtime: Option<&LocalRuntime>,
        supplied: Option<&Url>,
        ready: bool,
    ) -> Option<Url> {
        if !ready {
            return None;
        }
        if self.base_url.scheme() == "https"
            && is_loopback_host(&self.base_url)
            && runtime.is_none()
        {
            return Some(self.base_url.clone());
        }
        if !self.requires_local_auth(env) {
            return Some(supplied.unwrap_or(&self.base_url).clone());
        }
        #[cfg(target_os = "linux")]
        return self.socket_launch(runtime?, supplied, read_owner_token);
        #[cfg(not(target_os = "linux"))]
        {
            let _ = runtime;
            None
        }
    }

    #[cfg(target_os = "linux")]
    fn verified_control_stream(&self, runtime: &LocalRuntime) -> Option<UnixStream> {
        let LocalRuntime { state_dir, record } = runtime;
        record.owner_id.as_deref().filter(|id| !id.is_empty())?;
        let socket = record.control_socket_path.as_ref()?;
        reject_stock_t3_path("control socket", socket, &self.stock_homes).ok()?;
        let parent = socket.parent()?;
        let uid = unsafe { libc::geteuid() };
        if socket != &fs::canonicalize(socket).ok()?
            || parent != fs::canonicalize(state_dir).ok()?
            || !socket.starts_with(fs::canonicalize(&self.hobotnica_home).ok()?)
        {
            return None;
        }
        let dir = fs::symlink_metadata(parent).ok()?;
        let info = fs::symlink_metadata(socket).ok()?;
        if !dir.is_dir()
            || dir.uid() != uid
            || dir.mode() & 0o077 != 0
            || !info.file_type().is_socket()
            || info.uid() != uid
            || info.mode() & 0o077 != 0
        {
            return None;
        }
        let stream = UnixStream::connect(socket).ok()?;
        hobotnica_focus_peer::matches_socket_peer(&stream, record.pid, uid).then_some(stream)
    }

    #[cfg(target_os = "linux")]
    pub fn presence_status(&self, env: &EnvSnapshot) -> Option<PresenceStatus> {
        let runtime_dir = env
            .runtime_dir
            .as_deref()
            .filter(|path| path.is_absolute())?;
        let directory = runtime_dir.join("hobotnica");
        let uid = unsafe { libc::geteuid() };
        if !is_private_directory(runtime_dir, uid) || !is_private_directory(&directory, uid) {
            return None;
        }
        reject_stock_t3_path("presence directory", &directory, &self.stock_homes).ok()?;
        let runtime = self.server_runtime()?;
        let state_dir = fs::canonicalize(&runtime.state_dir).ok()?;
        let instance_id = presence_instance_id(&state_dir)?;
        let status = read_presence_status(&directory, &instance_id, uid)?;
        self.verified_control_stream(&runtime)?;
        Some(status)
    }

    #[cfg(target_os = "linux")]
    fn socket_launch(
        &self,
        runtime: &LocalRuntime,
        supplied: Option<&Url>,
        read_token: impl FnOnce(&Path) -> Option<[u8; 32]>,
    ) -> Option<Url> {
        let stream = self.verified_control_stream(runtime)?;
        let LocalRuntime { state_dir, record } = runtime;
        // In dev the recorded Vite origin is the browser entry point.
        let advertised = Url::parse(record.dev_url.as_deref().unwrap_or(&record.origin)).ok()?;
        let mut target = url_origin_root(&advertised);
        target.set_path(self.base_url.path());
        target.set_query(self.base_url.query());
        target.set_fragment(self.base_url.fragment());
        if let Some(url) = supplied.filter(|url| url.origin() == target.origin()) {
            return Some(url.clone());
        }
        let token = state_dir.join("secrets/owner-token.bin");
        reject_stock_t3_path("owner token", &token, &self.stock_homes).ok()?;
        let nonce = request_launch_nonce(stream, record.port, &read_token(&token)?)?;
        with_fresh_nonce(&target, &nonce)
    }

    pub fn from_snapshot(env: &EnvSnapshot) -> Result<Self, String> {
        #[cfg(target_os = "linux")]
        let account = account_home();
        #[cfg(not(target_os = "linux"))]
        let account = env.home.as_ref().map(PathBuf::from);
        Self::from_snapshot_with_account(env, account)
    }

    fn from_snapshot_with_account(
        env: &EnvSnapshot,
        account: Option<PathBuf>,
    ) -> Result<Self, String> {
        let webview_hw_accel = match env.webview_hw_accel.as_deref() {
            None | Some("auto") => WebviewHwAccel::Auto,
            Some("on") => WebviewHwAccel::On,
            Some("never") => WebviewHwAccel::Never,
            Some(raw) => {
                return Err(format!(
                    "invalid HOBOTNICA_WEBKIT_HW_ACCEL={raw} (expected auto, on, or never)."
                ));
            }
        };
        let home_dir = env
            .home
            .as_deref()
            .map(PathBuf::from)
            .ok_or_else(|| "HOME environment variable is not set.".to_string())?;

        let account = account
            .filter(|path| path.is_absolute())
            .ok_or_else(|| "Cannot resolve the effective user's account home.".to_string())?;
        let home_dir = std::env::current_dir()
            .map_err(|error| format!("cannot resolve working directory: {error}"))?
            .join(home_dir);
        let stock_homes = [home_dir.clone(), account];
        let hobotnica_home = match env.hobotnica_home.as_deref() {
            Some(raw) => expand_tilde(raw, &home_dir),
            None => home_dir.join(".local/share/hobotnica"),
        };
        reject_stock_t3_path("HOBOTNICA_HOME", &hobotnica_home, &stock_homes)?;

        let webview_data_dir = match env.webview_data_dir.as_deref() {
            Some(raw) => expand_tilde(raw, &home_dir),
            None => hobotnica_home.join("desktop-webview"),
        };
        reject_stock_t3_path(
            "HOBOTNICA_WEBVIEW_DATA_DIR",
            &webview_data_dir,
            &stock_homes,
        )?;
        for dir in ["userdata", "dev"] {
            let state = hobotnica_home.join(dir);
            reject_stock_t3_path(
                "server runtime record",
                &state.join("server-runtime.json"),
                &stock_homes,
            )?;
            reject_stock_t3_path(
                "owner token",
                &state.join("secrets/owner-token.bin"),
                &stock_homes,
            )?;
        }

        let allow_non_loopback = parse_bool_flag(env.allow_non_loopback.as_deref(), false);
        let base_url = resolve_base_url(env, allow_non_loopback)?;
        let nonce = launch_nonce(&base_url);
        let base_url = sanitize_launch_target(base_url);
        let initial_launch_url = nonce.and_then(|nonce| with_fresh_nonce(&base_url, &nonce));

        let devtools_enabled = parse_bool_flag(env.devtools.as_deref(), cfg!(debug_assertions));

        Ok(Self {
            base_url,
            initial_launch_url,
            hobotnica_home,
            webview_data_dir,
            devtools_enabled,
            allow_non_loopback,
            webview_hw_accel,
            stock_homes,
        })
    }
}

pub fn encode_uri_component(input: &str) -> String {
    let mut encoded = String::with_capacity(input.len() + 16);
    for byte in input.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                encoded.push(byte as char);
            }
            other => {
                encoded.push_str(&format!("%{other:02X}"));
            }
        }
    }
    encoded
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::{symlink, PermissionsExt};

    fn base_env(home: &Path) -> EnvSnapshot {
        EnvSnapshot {
            home: Some(home.as_os_str().to_owned()),
            no_mint: Some("1".to_string()),
            ..EnvSnapshot::default()
        }
    }

    fn temp_test_dir(name: &str) -> PathBuf {
        let dir = env::temp_dir().join(format!(
            "hobotnica-desktop-test-{name}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    #[test]
    fn resolves_default_loopback_config() {
        let home = temp_test_dir("defaults");
        let cfg = DesktopConfig::from_snapshot(&base_env(&home)).expect("valid config");
        assert_eq!(cfg.base_url.as_str(), "http://127.0.0.1:3873/");
        assert!(cfg.initial_launch_url.is_none());
        assert_eq!(cfg.webview_hw_accel, WebviewHwAccel::Auto);
        assert_eq!(cfg.hobotnica_home, home.join(".local/share/hobotnica"));
        assert_eq!(
            cfg.webview_data_dir,
            home.join(".local/share/hobotnica/desktop-webview")
        );
        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn parses_webview_hardware_acceleration_policy() {
        let home = temp_test_dir("webview-hw-accel");
        let mut env = base_env(&home);
        for (raw, expected) in [
            ("auto", WebviewHwAccel::Auto),
            ("on", WebviewHwAccel::On),
            ("never", WebviewHwAccel::Never),
        ] {
            env.webview_hw_accel = Some(raw.into());
            let cfg = DesktopConfig::from_snapshot(&env).unwrap();
            assert_eq!(cfg.webview_hw_accel, expected);
        }
        env.webview_hw_accel = Some("always".into());
        assert_eq!(
            DesktopConfig::from_snapshot(&env).unwrap_err(),
            "invalid HOBOTNICA_WEBKIT_HW_ACCEL=always (expected auto, on, or never)."
        );
        let _ = fs::remove_dir_all(&home);
    }

    #[cfg(target_os = "linux")]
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

    #[cfg(target_os = "linux")]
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

    #[cfg(target_os = "linux")]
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

    #[cfg(target_os = "linux")]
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
    fn rejects_direct_nested_and_symlinked_stock_t3_paths() {
        let home = temp_test_dir("stock-t3");
        let stock_t3 = home.join(".t3");
        fs::create_dir_all(&stock_t3).expect("create fake .t3");

        let mut direct = base_env(&home);
        direct.hobotnica_home = Some("~/.t3".to_string());
        assert!(DesktopConfig::from_snapshot(&direct).is_err());

        let mut nested = base_env(&home);
        nested.hobotnica_home = Some("~/.t3/sub/dir".to_string());
        assert!(DesktopConfig::from_snapshot(&nested).is_err());

        let mut webview_t3 = base_env(&home);
        webview_t3.webview_data_dir = Some("~/.t3/desktop-webview".to_string());
        assert!(DesktopConfig::from_snapshot(&webview_t3).is_err());

        #[cfg(unix)]
        {
            let link = home.join("sneaky-link");
            symlink(&stock_t3, &link).expect("symlink to fake .t3");
            let mut via_symlink = base_env(&home);
            via_symlink.hobotnica_home = Some(link.join("child").to_string_lossy().into_owned());
            assert!(DesktopConfig::from_snapshot(&via_symlink).is_err());
        }

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn parses_host_port_ipv6_and_custom_url() {
        let home = temp_test_dir("urls");

        let mut ipv6 = base_env(&home);
        ipv6.hobotnica_host = Some("::1".to_string());
        ipv6.hobotnica_port = Some("5833".to_string());
        let cfg = DesktopConfig::from_snapshot(&ipv6).expect("valid ipv6");
        assert_eq!(cfg.base_url.as_str(), "http://[::1]:5833/");

        let mut custom = base_env(&home);
        let nonce = "a".repeat(43);
        custom.hobotnica_url = Some(format!(
            "http://localhost:5833/?foo=1&nonce=stale&token=private#nonce={nonce}"
        ));
        let cfg = DesktopConfig::from_snapshot(&custom).expect("valid custom url");
        assert_eq!(cfg.base_url.as_str(), "http://localhost:5833/?foo=1");
        assert_eq!(
            cfg.initial_launch_url.unwrap().as_str(),
            format!("http://localhost:5833/?foo=1#nonce={nonce}")
        );

        let mut bad_port = base_env(&home);
        bad_port.hobotnica_port = Some("0".to_string());
        assert!(DesktopConfig::from_snapshot(&bad_port).is_err());

        let mut non_loopback = base_env(&home);
        non_loopback.hobotnica_url = Some("https://example.com:443/".to_string());
        assert!(DesktopConfig::from_snapshot(&non_loopback).is_err());

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn builds_launch_url_on_the_configured_https_target() {
        let target = Url::parse("https://localhost:7443/thread/123?foo=1").unwrap();
        let nonce = "a".repeat(43);
        let url = with_fresh_nonce(&target, &nonce).unwrap();
        assert_eq!(url.as_str(), format!("{target}#nonce={nonce}"));
        assert_eq!(launch_nonce(&url).as_deref(), Some(nonce.as_str()));
        assert!(with_fresh_nonce(&target, "nonce&extra=bad").is_none());
        assert!(launch_nonce(&target).is_none());
    }

    #[test]
    fn resumes_only_same_origin_paths_without_launch_credentials() {
        let base = Url::parse("http://127.0.0.1:5833/").unwrap();
        let nonce = "a".repeat(43);
        let current = Url::parse(&format!(
            "http://user:pass@127.0.0.1:5833/thread/123?foo=1&nonce=stale&token=secret#nonce={nonce}&thread=parent%3Achild&section"
        ))
        .unwrap();
        assert_eq!(
            recovery_target(&base, Some(&current)).as_str(),
            "http://127.0.0.1:5833/thread/123?foo=1#section"
        );
        for url in [
            "http://localhost:5833/thread/123",
            "http://127.0.0.1:5834/thread/123",
            "blob:http://127.0.0.1:5833/thread/123",
            "tauri://localhost/index.html?resume=http://example.invalid",
        ] {
            assert_eq!(
                recovery_target(&base, Some(&Url::parse(url).unwrap())),
                base
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn non_loopback_http_and_https_never_run_the_local_token_reader() {
        let home = temp_test_dir("remote-mint");
        let mut env = base_env(&home);
        env.no_mint = None;
        env.allow_non_loopback = Some("1".into());
        let reader = home.join("reader");
        fs::write(&reader, "#!/bin/sh\ntouch \"$0.called\"\n").unwrap();
        fs::set_permissions(&reader, fs::Permissions::from_mode(0o700)).unwrap();
        env.hobotnica_node_bin = Some(reader.to_string_lossy().into_owned());
        let nonce = "a".repeat(43);
        for scheme in ["http", "https"] {
            env.hobotnica_url = Some(format!(
                "{scheme}://example.invalid/thread/123?nonce=stale&foo=1#nonce={nonce}"
            ));
            let cfg = DesktopConfig::from_snapshot(&env).unwrap();
            let secrets = cfg.hobotnica_home.join("userdata/secrets");
            fs::create_dir_all(&secrets).unwrap();
            let token = secrets.join("owner-token.bin");
            fs::write(&token, [0u8; 32]).unwrap();
            fs::set_permissions(&token, fs::Permissions::from_mode(0o600)).unwrap();

            assert_eq!(
                cfg.verified_launch(&env, None, None, true)
                    .unwrap()
                    .as_str(),
                format!("{scheme}://example.invalid/thread/123?foo=1")
            );
            assert_eq!(
                cfg.initial_launch_url.as_ref().and_then(launch_nonce),
                Some(nonce.clone())
            );
            assert!(!home.join("reader.called").exists());
        }
        fs::remove_dir_all(home).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn loopback_requires_a_valid_ready_http_status() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;

        for (response, ready) in [
            ("", false),
            ("not HTTP\r\n", false),
            ("HTTP/1.1 2000 invalid\r\n", false),
            ("HTTP/1.1 200 OK", false),
            ("HTTP/1.1 503 Service Unavailable\r\n\r\n", false),
            ("HTTP/1.1 200 OK\r\n\r\n", true),
            ("HTTP/1.0 302 Found\r\n\r\n", true),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let addr = listener.local_addr().unwrap();
            let server = std::thread::spawn(move || {
                let (mut stream, _) = listener.accept().unwrap();
                if response.is_empty() {
                    std::io::copy(&mut stream, &mut std::io::sink()).unwrap();
                    return;
                }
                let mut request = BufReader::new(stream);
                for expected in [
                    "GET / HTTP/1.1\r\n".to_string(),
                    format!("Host: {addr}\r\n"),
                    "Connection: close\r\n".to_string(),
                    "\r\n".to_string(),
                ] {
                    let mut line = String::new();
                    request.read_line(&mut line).unwrap();
                    assert_eq!(line, expected);
                }
                request.get_mut().write_all(response.as_bytes()).unwrap();
            });
            let url = Url::parse(&format!("http://{addr}/thread/123")).unwrap();
            assert_eq!(
                is_server_reachable(&url, Duration::from_millis(300)),
                ready,
                "{response:?}",
            );
            server.join().unwrap();
        }
    }

    #[cfg(target_os = "linux")]
    fn socket_fixture(name: &str) -> (PathBuf, EnvSnapshot, DesktopConfig, PathBuf) {
        let base = if env::temp_dir().as_os_str().len() > 32 {
            PathBuf::from("/tmp")
        } else {
            env::temp_dir()
        };
        let home = base.join(format!("hbt-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&home);
        fs::create_dir_all(&home).expect("create socket fixture dir");
        let mut env = base_env(&home);
        env.no_mint = None;
        env.hobotnica_url = Some("http://127.0.0.1:5833/thread/123?foo=1".into());
        let config = DesktopConfig::from_snapshot(&env).unwrap();
        let state = config.hobotnica_home.join("dev");
        fs::create_dir_all(state.join("secrets")).unwrap();
        fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).unwrap();
        let state = state.canonicalize().unwrap();
        (home, env, config, state)
    }

    #[cfg(target_os = "linux")]
    fn write_runtime(state: &Path, socket: &Path, pid: u32, port: u16, dev_url: Option<&str>) {
        fs::write(
            state.join("server-runtime.json"),
            serde_json::to_vec(&serde_json::json!({
                "version": 1,
                "pid": pid,
                "startedAt": "2026-11-30T15:00:00Z",
                "ownerId": "current-owner",
                "origin": format!("http://127.0.0.1:{port}"),
                "port": port,
                "devUrl": dev_url,
                "controlSocketPath": socket
            }))
            .unwrap(),
        )
        .unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn only_reads_the_verified_instances_private_presence_file() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::os::unix::net::UnixListener;

        assert_eq!(
            presence_instance_id(Path::new("/home/example/hobotnica/userdata")).as_deref(),
            Some("c490c8698d7cb7bbda6a7a3e"),
        );
        let (home, mut env, config, state) = socket_fixture("presence");
        let runtime = home.join("runtime");
        let directory = runtime.join("hobotnica");
        fs::create_dir_all(&directory).unwrap();
        for dir in [&runtime, &directory] {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).unwrap();
        }
        env.runtime_dir = Some(runtime.clone());
        let socket = state.join("local-control.sock");
        let _listener = UnixListener::bind(&socket).unwrap();
        fs::set_permissions(&socket, fs::Permissions::from_mode(0o600)).unwrap();
        write_runtime(
            &state,
            &socket,
            std::process::id(),
            13873,
            Some("http://localhost:5833"),
        );
        let id = presence_instance_id(&state).unwrap();
        let path = directory.join(format!("status-{id}.json"));
        let status_json = |instance_id: &str| {
            serde_json::json!({
                "version": 1, "instanceId": instance_id, "needsYouCount": 2,
                "needsYouThreadId": "thread:delegated-task:command%3Amcp%3Aabc"
            })
            .to_string()
        };
        let other = directory.join("other.json");
        write_profile_file(&directory, "other.json", status_json(&id).as_bytes());
        symlink(&other, directory.join("status.json")).unwrap();
        assert!(config.presence_status(&env).is_none());
        symlink(&other, &path).unwrap();
        assert!(config.presence_status(&env).is_none());
        fs::remove_file(&path).unwrap();
        fs::hard_link(&other, &path).unwrap();
        assert!(config.presence_status(&env).is_none());
        fs::remove_file(&path).unwrap();
        let fifo = CString::new(path.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        assert!(config.presence_status(&env).is_none());
        fs::remove_file(&path).unwrap();

        write_profile_file(
            &directory,
            path.file_name().unwrap().to_str().unwrap(),
            status_json("other-instance").as_bytes(),
        );
        assert!(config.presence_status(&env).is_none());
        fs::write(&path, status_json(&id)).unwrap();
        let uid = unsafe { libc::geteuid() };
        assert!(read_presence_status(&directory, &id, uid.wrapping_add(1)).is_none());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(config.presence_status(&env).is_none());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(config.presence_status(&env).is_none());
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700)).unwrap();

        let status = config.presence_status(&env).unwrap();
        assert_eq!(status.needs_you_count, 2);
        assert_eq!(
            status.needs_you_thread_id.as_deref(),
            Some("thread:delegated-task:command%3Amcp%3Aabc"),
        );
        fs::write(&path, " ".repeat(64 * 1024 + 1)).unwrap();
        assert!(config.presence_status(&env).is_none());
        fs::remove_dir_all(home).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn persists_window_state_and_clamps_to_logical_monitor_size() {
        let dir = temp_test_dir("geometry");
        assert_eq!(WindowState::load(&dir), WindowState::default());
        let mut state = WindowState {
            width: 3000,
            height: 200,
            maximized: true,
            ..WindowState::default()
        };
        state.clamp_to_monitor(1280, 800);
        assert_eq!((state.width, state.height), (1280, MIN_WINDOW_HEIGHT));
        state.save(&dir);
        assert_eq!(WindowState::load(&dir), state);
        let path = dir.join(WINDOW_STATE_FILE);
        assert_eq!(fs::metadata(&path).unwrap().mode() & 0o777, 0o600);
        assert_eq!(
            serde_json::from_slice::<serde_json::Value>(&fs::read(&path).unwrap()).unwrap(),
            serde_json::json!({ "version": 1, "width": 1280, "height": 420, "maximized": true }),
        );
        fs::write(
            &path,
            r#"{"version":2,"width":900,"height":800,"maximized":true}"#,
        )
        .unwrap();
        assert_eq!(WindowState::load(&dir), WindowState::default());
        fs::remove_dir_all(dir).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn verifies_private_unix_peer_before_minting_with_the_dev_token() {
        check_socket_launch(
            "http://127.0.0.1:5833",
            13873,
            Some("http://localhost:5833"),
            "http://localhost:5833",
        );
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn hands_nonce_to_the_exact_runtime_origin_even_with_an_ipv6_base_url() {
        check_socket_launch("http://[::1]:3873", 3873, None, "http://127.0.0.1:3873");
    }

    #[cfg(target_os = "linux")]
    fn check_socket_launch(base: &str, port: u16, dev_url: Option<&str>, expected: &str) {
        use std::io::{BufRead, BufReader};
        use std::os::unix::net::UnixListener;

        let (home, env, mut config, state) = socket_fixture(&format!("ctl-{port}"));
        config.base_url = Url::parse(&format!("{base}/thread/123?foo=1#section")).unwrap();
        let token = state.join("secrets/owner-token.bin");
        fs::write(&token, [255u8; 32]).unwrap();
        fs::set_permissions(&token, fs::Permissions::from_mode(0o600)).unwrap();
        let socket = state.join("local-control.sock");
        let listener = UnixListener::bind(&socket).unwrap();
        fs::set_permissions(&socket, fs::Permissions::from_mode(0o600)).unwrap();
        write_runtime(&state, &socket, std::process::id(), port, dev_url);

        let nonce = "a".repeat(43);
        let body = serde_json::json!({ "nonce": nonce }).to_string();
        let server = std::thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut stream = BufReader::new(stream);
            let mut headers = Vec::new();
            loop {
                let mut line = String::new();
                assert_ne!(stream.read_line(&mut line).unwrap(), 0);
                if line == "\r\n" {
                    break;
                }
                headers.push(line);
            }
            assert_eq!(headers[0], "POST /api/auth/launch-nonce HTTP/1.0\r\n");
            assert_eq!(headers[1], format!("Host: 127.0.0.1:{port}\r\n"));
            assert_eq!(
                headers[2],
                format!("Authorization: Bearer {}8\r\n", "_".repeat(42))
            );
            write!(
                stream.get_mut(),
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });

        let runtime = config.server_runtime().unwrap();
        assert_eq!(
            config
                .verified_launch(&env, Some(&runtime), None, true)
                .unwrap()
                .as_str(),
            format!("{expected}/thread/123?foo=1#nonce={nonce}&section")
        );
        server.join().unwrap();
        fs::remove_dir_all(home).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn ready_https_proxy_without_an_associated_runtime_uses_browser_authentication() {
        let (home, mut env, mut config, state) = socket_fixture("tls");
        config.base_url = Url::parse("https://localhost:7443").unwrap();
        write_runtime(
            &state,
            &state.join("local-control.sock"),
            std::process::id(),
            3873,
            None,
        );
        let token = state.join("secrets/owner-token.bin");
        let nonce = with_fresh_nonce(&config.base_url, &"a".repeat(43)).unwrap();
        let probe = home.join("probe");
        env.hobotnica_node_bin = Some(probe.to_string_lossy().into_owned());
        fs::write(&probe, "#!/bin/sh\n[ \"$3\" = 'https://localhost:7443/' ] && [ \"$4\" = local ] && printf ready\n").unwrap();
        fs::set_permissions(&probe, fs::Permissions::from_mode(0o700)).unwrap();

        let runtime = config.server_runtime();
        assert!(runtime.is_none());
        assert!(config
            .verified_launch(&env, runtime.as_ref(), Some(&nonce), false)
            .is_none());
        let ready = config.is_server_ready(&env, Duration::from_secs(1));
        assert_eq!(
            config.verified_launch(&env, runtime.as_ref(), Some(&nonce), ready),
            Some(config.base_url.clone())
        );
        assert!(!token.exists());
        fs::remove_dir_all(home).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn rejects_missing_stale_mismatched_and_untrusted_unix_records_before_reading_a_token() {
        use std::os::fd::AsRawFd;
        use std::os::unix::net::UnixListener;

        let (home, mut env, config, state) = socket_fixture("bad-ctl");
        let socket = state.join("local-control.sock");
        let pid = std::process::id();
        let correct_url = Some("http://localhost:5833");

        assert!(config.server_runtime().is_none());
        assert!(config.verified_launch(&env, None, None, true).is_none());
        write_runtime(&state, &socket, pid, 13873, Some("http://localhost:9000"));
        assert!(config.server_runtime().is_none());
        write_runtime(&state, &socket, u32::MAX, 13873, correct_url);
        assert!(config.server_runtime().is_none());

        write_runtime(&state, &socket, pid, 13873, correct_url);
        let runtime = config.server_runtime().unwrap();
        let no_read = |_: &Path| panic!("owner token read before server verification");
        assert!(config.socket_launch(&runtime, None, no_read).is_none());
        fs::write(&socket, "").unwrap();
        fs::set_permissions(&socket, fs::Permissions::from_mode(0o600)).unwrap();
        assert!(config.socket_launch(&runtime, None, no_read).is_none());
        fs::remove_file(&socket).unwrap();

        let listener = UnixListener::bind(&socket).unwrap();
        fs::set_permissions(&socket, fs::Permissions::from_mode(0o666)).unwrap();
        assert!(config.socket_launch(&runtime, None, no_read).is_none());
        fs::set_permissions(&socket, fs::Permissions::from_mode(0o600)).unwrap();
        fs::set_permissions(&state, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(config.socket_launch(&runtime, None, no_read).is_none());
        fs::set_permissions(&state, fs::Permissions::from_mode(0o700)).unwrap();
        write_runtime(
            &state,
            &socket,
            unsafe { libc::getppid() } as u32,
            13873,
            correct_url,
        );
        let wrong_peer = config.server_runtime().unwrap();
        assert!(config.socket_launch(&wrong_peer, None, no_read).is_none());
        let (mut rejected, _) = listener.accept().unwrap();
        assert_eq!(rejected.read(&mut [0u8; 1]).unwrap(), 0);
        // A concurrent subprocess can briefly retain the listener across fork.
        assert_eq!(
            unsafe { libc::shutdown(listener.as_raw_fd(), libc::SHUT_RDWR) },
            0
        );
        drop(listener);
        assert!(config.socket_launch(&runtime, None, no_read).is_none());
        assert!(config
            .verified_launch(&env, Some(&runtime), None, true)
            .is_none());

        env.no_mint = Some("1".into());
        assert_eq!(
            config.verified_launch(&env, None, None, true),
            Some(config.base_url.clone())
        );
        fs::remove_dir_all(home).unwrap();
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn guards_both_stock_roots_before_creating_or_restricting_any_directory() {
        let root = temp_test_dir("two-roots");
        let env_home = root.join("env");
        let account = root.join("account");
        let stock = account.join(".t3");
        fs::create_dir_all(&stock).unwrap();
        fs::create_dir_all(env_home.join(".t3")).unwrap();
        fs::set_permissions(&stock, fs::Permissions::from_mode(0o755)).unwrap();
        let alias = root.join("linked");
        symlink(&stock, &alias).unwrap();
        let mut env = base_env(&env_home);
        let original = env.clone();
        assert!(DesktopConfig::from_snapshot_with_account(&env, None).is_err());
        for path in [
            env_home.join(".t3/profile"),
            stock.join("profile"),
            alias.join("profile"),
        ] {
            env.webview_data_dir = Some(path.to_str().unwrap().into());
            assert!(
                DesktopConfig::from_snapshot_with_account(&env, Some(account.clone())).is_err()
            );
            assert!(!path.exists());
        }
        env = original;
        let state_root = root.join("custom");
        env.hobotnica_home = Some(state_root.to_str().unwrap().into());
        for dir in ["userdata", "dev"] {
            let state = state_root.join(dir);
            fs::create_dir_all(state.join("secrets")).unwrap();
            for path in [
                state.join("server-runtime.json"),
                state.join("secrets/owner-token.bin"),
            ] {
                symlink(alias.join("missing"), &path).unwrap();
                assert!(
                    DesktopConfig::from_snapshot_with_account(&env, Some(account.clone())).is_err()
                );
                fs::remove_file(path).unwrap();
            }
        }
        assert_eq!(fs::metadata(&stock).unwrap().mode() & 0o777, 0o755);
        assert!(!state_root.join("desktop-webview").exists());
        assert!(!stock.join("missing").exists());
        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn distinguishes_offline_auto_recovery_from_manual_crash_recovery() {
        for (url, auto, manual) in [
            (None, true, true),
            (Some("about:blank"), true, true),
            (Some("about:srcdoc"), false, false),
            (Some("tauri://localhost/index.html"), true, true),
            (
                Some("tauri://localhost/index.html?reason=crashed"),
                false,
                true,
            ),
            (Some("tauri://other/index.html"), false, false),
            (Some("https://localhost:7443/thread/123"), false, false),
        ] {
            let url = url.map(|value| Url::parse(value).unwrap());
            assert_eq!(needs_launch(url.as_ref(), false), auto);
            assert_eq!(needs_launch(url.as_ref(), true), manual);
        }
    }

    #[test]
    fn classifies_internal_and_external_urls_safely() {
        let allowed = Url::parse("http://127.0.0.1:3873/").unwrap();

        assert!(is_same_app_origin(
            &Url::parse("http://127.0.0.1:3873/thread/123").unwrap(),
            &allowed,
            false
        ));
        assert!(is_same_app_origin(
            &Url::parse("http://localhost:3873/").unwrap(),
            &allowed,
            false
        ));
        assert!(is_same_app_origin(
            &Url::parse("http://[::1]:3873/").unwrap(),
            &allowed,
            false
        ));
        for url in [
            "http://tauri.localhost/index.html",
            "https://tauri.localhost/index.html",
        ] {
            assert_eq!(
                is_same_app_origin(&Url::parse(url).unwrap(), &allowed, false),
                cfg!(not(target_os = "linux"))
            );
        }
        for url in [
            "tauri://other/index.html",
            "tauri://localhost:7443/index.html",
            "tauri://user@localhost/index.html",
            "blob:blob:http://127.0.0.1:3873/id",
            "blob:about:blank",
            "https://localhost:3873/",
            "http://127.0.0.2:3873/",
        ] {
            assert!(!is_same_app_origin(
                &Url::parse(url).unwrap(),
                &allowed,
                false
            ));
        }
        assert!(is_same_app_origin(
            &Url::parse("about:srcdoc").unwrap(),
            &allowed,
            false
        ));
        assert!(is_same_app_origin(
            &Url::parse("blob:http://127.0.0.1:3873/550e8400-e29b-41d4-a716-446655440000").unwrap(),
            &allowed,
            false
        ));
        assert!(!is_same_app_origin(
            &Url::parse("blob:https://evil.example/550e8400-e29b-41d4-a716-446655440000").unwrap(),
            &allowed,
            false
        ));

        assert!(!is_same_app_origin(
            &Url::parse("http://127.0.0.1:9999/").unwrap(),
            &allowed,
            false
        ));
        assert!(!is_same_app_origin(
            &Url::parse("https://github.com/org/repo").unwrap(),
            &allowed,
            false
        ));

        assert!(is_allowed_external_url(
            &Url::parse("https://github.com/org/repo").unwrap()
        ));
        assert!(is_allowed_external_url(
            &Url::parse("mailto:dev@example.com").unwrap()
        ));
        assert!(!is_allowed_external_url(
            &Url::parse("file:///etc/passwd").unwrap()
        ));
        assert!(!is_allowed_external_url(
            &Url::parse("javascript:alert(1)").unwrap()
        ));
    }

    #[test]
    fn validates_fallback_targets_against_the_configured_server() {
        let base = Url::parse("https://cockpit.example:7443/").unwrap();
        let mut fallback = Url::parse("tauri://localhost/index.html").unwrap();
        for (target, allowed) in [
            ("https://cockpit.example:7443/thread/123", true),
            ("https://cockpit.example:7444/thread/123", false),
            ("https://other.example:7443/thread/123", false),
            ("javascript:void(0)", false),
        ] {
            fallback.set_query(None);
            fallback.query_pairs_mut().append_pair("target", target);
            assert_eq!(is_same_app_origin(&fallback, &base, true), allowed);
            assert!(!is_same_app_origin(&fallback, &base, false));
        }
    }

    #[test]
    fn steps_zoom_levels_cleanly_and_clamps_bounds() {
        assert_eq!(clamp_zoom_level(f64::NAN), DEFAULT_ZOOM_LEVEL);
        assert_eq!(clamp_zoom_level(f64::INFINITY), DEFAULT_ZOOM_LEVEL);
        assert_eq!(clamp_zoom_level(0.1), 0.5);
        assert_eq!(clamp_zoom_level(9.0), 3.0);

        let mut zoom = DEFAULT_ZOOM_LEVEL;
        zoom = next_zoom_in(zoom);
        assert_eq!(zoom, 1.1);
        zoom = next_zoom_in(zoom);
        assert_eq!(zoom, 1.25);
        assert_eq!(next_zoom_in(3.0), 3.0);

        zoom = next_zoom_out(DEFAULT_ZOOM_LEVEL);
        assert_eq!(zoom, 0.9);
        zoom = next_zoom_out(zoom);
        assert_eq!(zoom, 0.8);
        assert_eq!(next_zoom_out(0.5), 0.5);
    }

    #[test]
    fn persists_and_restores_zoom_level() {
        let dir = temp_test_dir("zoom");
        assert_eq!(load_persisted_zoom(&dir), DEFAULT_ZOOM_LEVEL);

        save_persisted_zoom(&dir, 1.25);
        assert_eq!(load_persisted_zoom(&dir), 1.25);

        fs::write(dir.join(ZOOM_STATE_FILE), "99.0\n").expect("write extreme zoom");
        assert_eq!(load_persisted_zoom(&dir), 3.0);

        fs::write(dir.join(ZOOM_STATE_FILE), "not-a-number\n").expect("write corrupt zoom");
        assert_eq!(load_persisted_zoom(&dir), DEFAULT_ZOOM_LEVEL);

        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn zoom_ignores_symlink_temp_fifo_and_oversized_file() {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let dir = temp_test_dir("safe-zoom");
        let path = dir.join(ZOOM_STATE_FILE);
        let target = dir.join("existing");
        fs::write(&target, "unchanged").unwrap();
        symlink(&target, dir.join("zoom.txt.tmp")).unwrap();
        save_persisted_zoom(&dir, 1.25);
        assert_eq!(load_persisted_zoom(&dir), 1.25);
        assert_eq!(fs::read_to_string(&target).unwrap(), "unchanged");
        assert_eq!(fs::metadata(&path).unwrap().mode() & 0o777, 0o600);

        fs::remove_file(&path).unwrap();
        let fifo = CString::new(path.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        assert_eq!(load_persisted_zoom(&dir), DEFAULT_ZOOM_LEVEL);
        fs::remove_file(&path).unwrap();

        fs::write(&path, format!("1.25{}", " ".repeat(128))).unwrap();
        assert_eq!(load_persisted_zoom(&dir), DEFAULT_ZOOM_LEVEL);
        fs::remove_dir_all(dir).unwrap();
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
