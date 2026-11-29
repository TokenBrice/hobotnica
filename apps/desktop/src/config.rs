use std::env;
use std::io::{ErrorKind, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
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

pub fn load_persisted_zoom(webview_data_dir: &Path) -> f64 {
    let path = webview_data_dir.join(ZOOM_STATE_FILE);
    std::fs::read_to_string(path)
        .ok()
        .and_then(|raw| raw.trim().parse::<f64>().ok())
        .map(clamp_zoom_level)
        .unwrap_or(DEFAULT_ZOOM_LEVEL)
}

pub fn save_persisted_zoom(webview_data_dir: &Path, level: f64) {
    let path = webview_data_dir.join(ZOOM_STATE_FILE);
    let tmp = webview_data_dir.join(format!("{ZOOM_STATE_FILE}.tmp"));
    let body = format!("{:.2}\n", clamp_zoom_level(level));
    if std::fs::write(&tmp, body).is_ok() {
        let _ = std::fs::rename(&tmp, &path);
    }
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
}

#[derive(Debug, Clone)]
pub struct EnvSnapshot {
    pub home: Option<String>,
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
}

impl EnvSnapshot {
    pub fn capture() -> Self {
        Self {
            home: non_empty_env("HOME"),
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

/// Normalize lexical `.` / `..` components and resolve symlinks on the deepest existing ancestor,
/// mirroring `realpath -m` so non-existent child paths under symlinked directories are still caught.
pub fn canonicalize_best_effort(path: &Path) -> PathBuf {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("/"))
            .join(path)
    };

    let mut existing = absolute.clone();
    let mut suffix = Vec::new();
    while !existing.exists() {
        match existing.file_name() {
            Some(name) => {
                suffix.push(name.to_os_string());
                if !existing.pop() {
                    break;
                }
            }
            None => break,
        }
    }

    let mut resolved = std::fs::canonicalize(&existing).unwrap_or(existing);
    for component in suffix.into_iter().rev() {
        resolved.push(component);
    }

    normalize_lexical(&resolved)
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

pub fn reject_stock_t3_path(label: &str, candidate: &Path, home_dir: &Path) -> Result<(), String> {
    let raw_stock = normalize_lexical(&home_dir.join(".t3"));
    let canonical_stock = canonicalize_best_effort(&raw_stock);
    let lexical_candidate = normalize_lexical(candidate);
    let canonical_candidate = canonicalize_best_effort(candidate);

    if lexical_candidate == raw_stock
        || lexical_candidate.starts_with(&raw_stock)
        || canonical_candidate == canonical_stock
        || canonical_candidate.starts_with(&canonical_stock)
    {
        return Err(format!(
            "refusing {label}={} (resolves to {}); Hobotnica must not share {}.",
            candidate.display(),
            canonical_candidate.display(),
            raw_stock.display()
        ));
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

fn launch_nonce(url: &Url) -> Option<String> {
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
    launch.set_fragment(Some(&format!("nonce={nonce}")));
    Some(launch)
}

pub fn url_origin_root(url: &Url) -> Url {
    Url::parse(&url.origin().ascii_serialization()).expect("configured HTTP(S) origin")
}

fn sanitize_launch_target(mut url: Url) -> Url {
    let _ = url.set_username("");
    let _ = url.set_password(None);
    url.set_fragment(None);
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

fn mint_target_nonce(env: &EnvSnapshot, config: &DesktopConfig) -> Option<String> {
    if !is_loopback_host(&config.base_url) {
        return None;
    }
    let home = Path::new(env.home.as_deref()?);
    let mut secret_path = config
        .hobotnica_home
        .join("userdata/secrets/owner-token.bin");
    reject_stock_t3_path("owner token", &secret_path, home).ok()?;
    let info = match std::fs::symlink_metadata(&secret_path) {
        Ok(info) => info,
        Err(err) if err.kind() == ErrorKind::NotFound => {
            secret_path = config.hobotnica_home.join("dev/secrets/owner-token.bin");
            reject_stock_t3_path("owner token", &secret_path, home).ok()?;
            std::fs::symlink_metadata(&secret_path).ok()?
        }
        Err(_) => return None,
    };
    if !info.is_file() {
        return None;
    }

    let mut endpoint = url_origin_root(&config.base_url);
    endpoint.set_path("/api/auth/launch-nonce");
    // Node supplies platform open flags and TLS without adding a native dependency.
    let mut cmd = Command::new(env.hobotnica_node_bin.as_deref().unwrap_or("node"));
    cmd.args([
        "-e",
        r#"
const endpoint = new URL(process.argv[1]);
const transport = require(endpoint.protocol === 'https:' ? 'node:https' : 'node:http');
const fs = require('node:fs');
const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
const unix = process.platform !== 'win32';
if (unix && !O_NOFOLLOW) process.exit(1);
const fd = fs.openSync(process.argv[2], O_RDONLY | (unix ? O_NOFOLLOW | O_NONBLOCK : 0));
const bytes = Buffer.alloc(32);
try {
  const info = fs.fstatSync(fd);
  if (!info.isFile() || info.size !== bytes.length || info.nlink !== 1 ||
      (unix && (info.mode & 0o777) !== 0o600) ||
      fs.readSync(fd, bytes) !== bytes.length) throw new Error('Invalid owner token file');
} finally {
  fs.closeSync(fd);
}
transport.request(endpoint, {
  method: 'POST',
  agent: false,
  headers: { Authorization: 'Bearer ' + bytes.toString('base64url') },
  lookup(host, options, callback) {
    require('node:dns').lookup(host, { all: true, family: options.family }, (error, addresses) => {
      if (error) return callback(error);
      const local = addresses.filter(({ address, family }) =>
        family === 4 ? address.startsWith('127.') : address === '::1');
      if (local.length === 0) return callback(new Error('No loopback address for launch target'));
      if (options.all) return callback(null, local);
      callback(null, local[0].address, local[0].family);
    });
  },
}, (response) => {
  if (response.statusCode !== 200) return response.destroy();
  let body = '';
  response.setEncoding('utf8');
  response.on('data', (chunk) => {
    body += chunk;
    if (body.length > 4096) response.destroy();
  });
  response.on('end', () => {
    const { nonce } = JSON.parse(body);
    if (typeof nonce === 'string') process.stdout.write(nonce);
  });
}).end();
"#,
    ])
    .arg(endpoint.as_str())
    .arg(secret_path);
    run_command_with_timeout(cmd, Duration::from_secs(3))
}

impl DesktopConfig {
    pub fn is_server_ready(&self, env: &EnvSnapshot, timeout: Duration) -> bool {
        if self.base_url.scheme() != "https" || !is_loopback_host(&self.base_url) {
            return is_server_reachable(&self.base_url, timeout);
        }
        let mut cmd = Command::new(env.hobotnica_node_bin.as_deref().unwrap_or("node"));
        cmd.args([
            "-e",
            r#"
const addresses = [{ address: '127.0.0.1', family: 4 }, { address: '::1', family: 6 }];
require('node:https').get(process.argv[1], {
  agent: false,
  lookup(_host, options, callback) {
    const matches = addresses.filter(({ family }) => !options.family || family === options.family);
    if (options.all) callback(null, matches);
    else callback(null, matches[0].address, matches[0].family);
  },
}, (response) => {
  if (response.statusCode >= 200 && response.statusCode < 400) process.stdout.write('ready');
  response.destroy();
}).on('error', () => process.exit(1));
"#,
        ])
        .arg(url_origin_root(&self.base_url).as_str());
        run_command_with_timeout(cmd, timeout).as_deref() == Some("ready")
    }

    pub fn mint_launch_url(&self, env: &EnvSnapshot) -> Url {
        if parse_bool_flag(env.no_mint.as_deref(), false) {
            return self.base_url.clone();
        }
        mint_target_nonce(env, self)
            .and_then(|nonce| with_fresh_nonce(&self.base_url, &nonce))
            .unwrap_or_else(|| self.base_url.clone())
    }

    pub fn from_snapshot(env: &EnvSnapshot) -> Result<Self, String> {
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

        let hobotnica_home = match env.hobotnica_home.as_deref() {
            Some(raw) => expand_tilde(raw, &home_dir),
            None => home_dir.join(".local/share/hobotnica"),
        };
        reject_stock_t3_path("HOBOTNICA_HOME", &hobotnica_home, &home_dir)?;

        let webview_data_dir = match env.webview_data_dir.as_deref() {
            Some(raw) => expand_tilde(raw, &home_dir),
            None => hobotnica_home.join("desktop-webview"),
        };
        reject_stock_t3_path("HOBOTNICA_WEBVIEW_DATA_DIR", &webview_data_dir, &home_dir)?;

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
            home: Some(home.to_string_lossy().into_owned()),
            hobotnica_home: None,
            webview_data_dir: None,
            hobotnica_url: None,
            hobotnica_host: None,
            hobotnica_port: None,
            hobotnica_node_bin: None,
            no_mint: Some("1".to_string()),
            devtools: None,
            allow_non_loopback: None,
            webview_hw_accel: None,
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
            "http://user:pass@127.0.0.1:5833/thread/123?foo=1&nonce=stale&token=secret#nonce={nonce}"
        ))
        .unwrap();
        assert_eq!(
            recovery_target(&base, Some(&current)).as_str(),
            "http://127.0.0.1:5833/thread/123?foo=1"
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
                cfg.mint_launch_url(&env).as_str(),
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

    #[cfg(unix)]
    #[test]
    fn uses_dev_token_when_present_and_falls_back_after_mint_failure() {
        let home = temp_test_dir("loopback-mint");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let mut env = base_env(&home);
        env.no_mint = None;
        env.hobotnica_url = Some(format!(
            "http://{}/thread/123?foo=1&token=stale#untrusted",
            listener.local_addr().unwrap()
        ));
        let reader = home.join("reader");
        env.hobotnica_node_bin = Some(reader.to_string_lossy().into_owned());
        let cfg = DesktopConfig::from_snapshot(&env).unwrap();
        assert_eq!(cfg.mint_launch_url(&env), cfg.base_url);

        let secrets = cfg.hobotnica_home.join("dev/secrets");
        fs::create_dir_all(&secrets).unwrap();
        let token = secrets.join("owner-token.bin");
        fs::write(&token, [0u8; 32]).unwrap();
        fs::set_permissions(&token, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(cfg.mint_launch_url(&env), cfg.base_url);

        let nonce = "a".repeat(43);
        fs::write(&reader, format!("#!/bin/sh\ncase \"$4\" in */dev/secrets/owner-token.bin) printf %s {nonce};; *) exit 1;; esac\n")).unwrap();
        fs::set_permissions(&reader, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(
            cfg.mint_launch_url(&env),
            with_fresh_nonce(&cfg.base_url, &nonce).unwrap()
        );

        fs::remove_dir_all(home).unwrap();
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
