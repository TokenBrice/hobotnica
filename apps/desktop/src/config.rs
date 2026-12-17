use crate::navigation::{is_loopback_host, launch_nonce, sanitize_launch_target, with_fresh_nonce};
use std::env;
use std::ffi::{CStr, OsString};
use std::fs;
use std::io::ErrorKind;
use std::os::unix::ffi::OsStringExt;
use std::path::{Component, Path, PathBuf};
use url::Url;

const DEFAULT_HOST: &str = "127.0.0.1";
const DEFAULT_PORT: u16 = 3873;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebviewHwAccel {
    Auto,
    On,
    Never,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DesktopConfig {
    /// Always a loopback `http://` origin.
    pub base_url: Url,
    pub initial_launch_url: Option<Url>,
    pub hobotnica_home: PathBuf,
    pub webview_data_dir: PathBuf,
    pub devtools_enabled: bool,
    pub webview_hw_accel: WebviewHwAccel,
    pub webview_media_enabled: bool,
    pub(crate) stock_homes: [PathBuf; 2],
}

#[derive(Debug, Clone, Default)]
pub struct EnvSnapshot {
    pub home: Option<OsString>,
    pub hobotnica_home: Option<String>,
    pub webview_data_dir: Option<String>,
    pub hobotnica_url: Option<String>,
    pub hobotnica_host: Option<String>,
    pub hobotnica_port: Option<String>,
    pub no_mint: Option<String>,
    pub devtools: Option<String>,
    pub webview_hw_accel: Option<String>,
    pub webview_media: Option<String>,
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
            no_mint: non_empty_env("HOBOTNICA_NO_MINT"),
            devtools: non_empty_env("HOBOTNICA_DESKTOP_DEVTOOLS"),
            webview_hw_accel: non_empty_env("HOBOTNICA_WEBKIT_HW_ACCEL"),
            webview_media: non_empty_env("HOBOTNICA_WEBKIT_MEDIA"),
            runtime_dir: env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from),
        }
    }
}

fn non_empty_env(name: &str) -> Option<String> {
    env::var(name)
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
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

fn expand_tilde(raw: &str, home_dir: &Path) -> PathBuf {
    if raw == "~" {
        home_dir.to_path_buf()
    } else if let Some(rest) = raw.strip_prefix("~/") {
        home_dir.join(rest)
    } else {
        PathBuf::from(raw)
    }
}

/// Resolves symlinks hop by hop, keeping missing trailing components.
pub fn canonical_with_missing(path: &Path, remaining: u8) -> std::io::Result<PathBuf> {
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

fn account_home() -> Option<PathBuf> {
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

pub(crate) fn reject_stock_t3_path(
    label: &str,
    candidate: &Path,
    homes: &[PathBuf; 2],
) -> Result<(), String> {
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

fn resolve_base_url(env: &EnvSnapshot) -> Result<Url, String> {
    let (label, parsed) = if let Some(raw_url) = env.hobotnica_url.as_deref() {
        let parsed =
            Url::parse(raw_url).map_err(|err| format!("invalid HOBOTNICA_URL={raw_url}: {err}"))?;
        if parsed.scheme() != "http" || parsed.port_or_known_default().is_none() {
            return Err(format!(
                "invalid HOBOTNICA_URL={raw_url}: expected an http:// loopback URL."
            ));
        }
        (format!("HOBOTNICA_URL={raw_url}"), parsed)
    } else {
        let host = env.hobotnica_host.as_deref().unwrap_or(DEFAULT_HOST);
        let port = match env.hobotnica_port.as_deref() {
            Some(raw) => raw
                .parse::<u16>()
                .ok()
                .filter(|port| *port >= 1 && !raw.starts_with(['0', '+']))
                .ok_or_else(|| format!("invalid HOBOTNICA_PORT={raw} (expected 1-65535)."))?,
            None => DEFAULT_PORT,
        };
        let formatted_host =
            if host.contains(':') && !(host.starts_with('[') && host.ends_with(']')) {
                format!("[{host}]")
            } else {
                host.to_string()
            };
        let parsed = Url::parse(&format!("http://{formatted_host}:{port}/")).map_err(|err| {
            format!("invalid HOBOTNICA_HOST={host} / HOBOTNICA_PORT={port}: {err}")
        })?;
        (format!("HOBOTNICA_HOST={host}"), parsed)
    };
    if !is_loopback_host(&parsed) {
        return Err(format!(
            "refusing non-loopback {label}; the desktop shell only opens a local server."
        ));
    }
    Ok(parsed)
}

impl DesktopConfig {
    pub fn requires_local_auth(&self, env: &EnvSnapshot) -> bool {
        !parse_bool_flag(env.no_mint.as_deref(), false)
    }

    pub fn from_snapshot(env: &EnvSnapshot) -> Result<Self, String> {
        Self::from_snapshot_with_account(env, account_home())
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
        let home_dir = env::current_dir()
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

        let base_url = resolve_base_url(env)?;
        let nonce = launch_nonce(&base_url);
        let base_url = sanitize_launch_target(base_url);
        let initial_launch_url = nonce.and_then(|nonce| with_fresh_nonce(&base_url, &nonce));

        Ok(Self {
            base_url,
            initial_launch_url,
            hobotnica_home,
            webview_data_dir,
            devtools_enabled: parse_bool_flag(env.devtools.as_deref(), cfg!(debug_assertions)),
            webview_hw_accel,
            webview_media_enabled: parse_bool_flag(env.webview_media.as_deref(), false),
            stock_homes,
        })
    }
}

#[cfg(test)]
pub(crate) fn base_env(home: &Path) -> EnvSnapshot {
    EnvSnapshot {
        home: Some(home.as_os_str().to_owned()),
        no_mint: Some("1".to_string()),
        ..EnvSnapshot::default()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::profile::temp_test_dir;
    use std::os::unix::fs::{symlink, MetadataExt, PermissionsExt};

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

    #[test]
    fn disables_webview_media_by_default_unless_opted_in() {
        let home = temp_test_dir("webview-media");
        let mut env = base_env(&home);
        assert!(
            !DesktopConfig::from_snapshot(&env)
                .unwrap()
                .webview_media_enabled
        );
        for raw in ["1", "true", "yes", "on"] {
            env.webview_media = Some(raw.into());
            assert!(
                DesktopConfig::from_snapshot(&env)
                    .unwrap()
                    .webview_media_enabled
            );
        }
        for raw in ["0", "false", "no", "off", "unexpected"] {
            env.webview_media = Some(raw.into());
            assert!(
                !DesktopConfig::from_snapshot(&env)
                    .unwrap()
                    .webview_media_enabled
            );
        }
        let _ = fs::remove_dir_all(&home);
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

        let link = home.join("sneaky-link");
        symlink(&stock_t3, &link).expect("symlink to fake .t3");
        let mut via_symlink = base_env(&home);
        via_symlink.hobotnica_home = Some(link.join("child").to_string_lossy().into_owned());
        assert!(DesktopConfig::from_snapshot(&via_symlink).is_err());

        let _ = fs::remove_dir_all(&home);
    }

    #[test]
    fn accepts_only_loopback_http_hosts_ports_and_urls() {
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

        for port in ["0", "05833", "+5833", "65536", "port"] {
            let mut bad_port = base_env(&home);
            bad_port.hobotnica_port = Some(port.to_string());
            assert!(DesktopConfig::from_snapshot(&bad_port).is_err(), "{port}");
        }

        let mut remote_host = base_env(&home);
        remote_host.hobotnica_host = Some("192.168.1.2".to_string());
        assert!(DesktopConfig::from_snapshot(&remote_host).is_err());
        for url in [
            "https://example.com:443/",
            "http://example.com:3873/",
            "https://localhost:7443/",
            "ftp://127.0.0.1:3873/",
        ] {
            let mut rejected = base_env(&home);
            rejected.hobotnica_url = Some(url.to_string());
            assert!(DesktopConfig::from_snapshot(&rejected).is_err(), "{url}");
        }

        let _ = fs::remove_dir_all(&home);
    }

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
}
