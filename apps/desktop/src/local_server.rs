//! Readiness, runtime-record, presence, and launch-nonce access to the local Hobotnica server.
use crate::config::{reject_stock_t3_path, DesktopConfig, EnvSnapshot};
use crate::navigation::{
    is_loopback_host, is_same_server_origin, url_origin_root, with_fresh_nonce,
};
use crate::profile::{is_private_file, read_regular_file};
use hobotnica_focus_peer::{matches_socket_peer, unix_http_post};
use std::fs;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr, TcpStream};
use std::os::unix::fs::{FileTypeExt, MetadataExt};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use url::{Host, Url};

const CONTROL_TIMEOUT: Duration = Duration::from_secs(3);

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

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct ServerRuntimeRecord {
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

    /// True only when the recorded backend PID serves `base_url` directly (no separate dev proxy).
    pub fn serves_base_url_directly(&self, base_url: &Url) -> bool {
        let Ok(origin) = Url::parse(&self.record.origin) else {
            return false;
        };
        if let Some(dev_url) = self.record.dev_url.as_deref() {
            let Ok(dev) = Url::parse(dev_url) else {
                return false;
            };
            if !is_same_server_origin(&dev, &origin) {
                return false;
            }
        }
        is_same_server_origin(&origin, base_url)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PresenceStatus {
    version: u8,
    instance_id: String,
    pub needs_you_count: u32,
    #[serde(default)]
    pub failed_count: u32,
    #[serde(default)]
    pub status_class: String,
}

/// The process and socket file whose peer credentials a control connection already proved.
#[derive(Debug, Clone, PartialEq, Eq)]
struct ControlPeer {
    boot: (u32, String),
    process_start: u64,
    socket: PathBuf,
    socket_id: (u64, u64),
}

/// Remembers the verified control peer, so presence polls connect once per server boot:
/// every connection wakes the server.
#[derive(Default)]
pub struct PresenceReader {
    verified: Mutex<Option<ControlPeer>>,
}

fn is_private_directory(path: &Path, uid: u32) -> bool {
    fs::symlink_metadata(path)
        .is_ok_and(|info| info.is_dir() && info.uid() == uid && info.mode() & 0o7777 == 0o700)
}

fn presence_instance_id(canonical_state_dir: &Path) -> Option<String> {
    use gtk::glib::{compute_checksum_for_data, ChecksumType};

    let state_dir = canonical_state_dir.to_str()?;
    let digest = compute_checksum_for_data(ChecksumType::Sha256, state_dir.as_bytes())?;
    Some(digest[..24].to_string())
}

fn read_presence_status(directory: &Path, instance_id: &str, uid: u32) -> Option<PresenceStatus> {
    let path = directory.join(format!("status-{instance_id}.json"));
    let raw = read_regular_file(&path, 64 * 1024, |info| is_private_file(info, uid))?;
    let status: PresenceStatus = serde_json::from_slice(&raw).ok()?;
    if status.version != 1 || status.instance_id != instance_id {
        return None;
    }
    Some(status)
}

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

/// Unpadded base64url, matching the server's owner bearer encoding.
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

fn request_launch_nonce(mut stream: UnixStream, port: u16, token: &[u8; 32]) -> Option<String> {
    #[derive(serde::Deserialize)]
    struct NonceResponse {
        nonce: String,
    }
    let response = unix_http_post(
        &mut stream,
        port,
        "/api/auth/launch-nonce",
        &encode_token(token),
        &[],
        CONTROL_TIMEOUT,
    )?;
    (response.status == 200).then_some(())?;
    Some(
        serde_json::from_slice::<NonceResponse>(&response.body)
            .ok()?
            .nonce,
    )
}

impl DesktopConfig {
    pub fn is_server_ready(&self, timeout: Duration) -> bool {
        is_server_reachable(&self.base_url, timeout)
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
            if !crate::process_is_alive(record.pid) {
                return None;
            }
            let origin = Url::parse(&record.origin).ok()?;
            if origin.port_or_known_default() != Some(record.port) {
                return None;
            }
            let target = record
                .dev_url
                .as_deref()
                .map_or(Some(origin), |url| Url::parse(url).ok())?;
            is_same_server_origin(&target, &self.base_url)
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
        if !self.requires_local_auth(env) {
            return Some(supplied.unwrap_or(&self.base_url).clone());
        }
        self.socket_launch(runtime?, supplied, read_owner_token)
    }

    /// Checks the recorded owner-private socket's path and modes; returns its device and inode.
    fn private_control_socket<'a>(
        &self,
        runtime: &'a LocalRuntime,
    ) -> Option<(&'a Path, (u64, u64))> {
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
        Some((socket, (info.dev(), info.ino())))
    }

    /// Connects to the recorded owner-private socket after checking its path, modes, and peer.
    fn verified_control_stream(&self, runtime: &LocalRuntime) -> Option<UnixStream> {
        let (socket, _) = self.private_control_socket(runtime)?;
        let stream = UnixStream::connect(socket).ok()?;
        let uid = unsafe { libc::geteuid() };
        matches_socket_peer(&stream, runtime.record.pid, uid).then_some(stream)
    }

    fn control_peer(&self, runtime: &LocalRuntime) -> Option<ControlPeer> {
        let (socket, socket_id) = self.private_control_socket(runtime)?;
        Some(ControlPeer {
            boot: runtime.boot(),
            process_start: crate::live_process_starttime(runtime.record.pid)?,
            socket: socket.to_owned(),
            socket_id,
        })
    }

    /// Reads the verified instance's private presence file for the tray and title.
    pub fn presence_status(
        &self,
        env: &EnvSnapshot,
        reader: &PresenceReader,
    ) -> Option<PresenceStatus> {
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
        let peer = self.control_peer(&runtime)?;
        let mut verified = reader.verified.lock().unwrap();
        if verified.as_ref() != Some(&peer) {
            *verified = None;
            self.verified_control_stream(&runtime)?;
            *verified = Some(peer);
        }
        Some(status)
    }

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
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::base_env;
    use crate::navigation::launch_nonce;
    use crate::profile::write_profile_file;
    use std::os::unix::fs::{symlink, PermissionsExt};

    #[test]
    fn loopback_requires_a_valid_ready_http_status() {
        use std::io::{BufRead, BufReader};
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

    fn socket_fixture(name: &str) -> (PathBuf, EnvSnapshot, DesktopConfig, PathBuf) {
        let base = if std::env::temp_dir().as_os_str().len() > 32 {
            PathBuf::from("/tmp")
        } else {
            std::env::temp_dir()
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
        assert!(config
            .presence_status(&env, &PresenceReader::default())
            .is_none());
        symlink(&other, &path).unwrap();
        assert!(config
            .presence_status(&env, &PresenceReader::default())
            .is_none());
        fs::remove_file(&path).unwrap();
        fs::hard_link(&other, &path).unwrap();
        assert!(config
            .presence_status(&env, &PresenceReader::default())
            .is_none());
        fs::remove_file(&path).unwrap();
        let fifo = CString::new(path.as_os_str().as_bytes()).unwrap();
        assert_eq!(unsafe { libc::mkfifo(fifo.as_ptr(), 0o600) }, 0);
        assert!(config
            .presence_status(&env, &PresenceReader::default())
            .is_none());
        fs::remove_file(&path).unwrap();

        write_profile_file(
            &directory,
            path.file_name().unwrap().to_str().unwrap(),
            status_json("other-instance").as_bytes(),
        );
        assert!(config
            .presence_status(&env, &PresenceReader::default())
            .is_none());
        fs::write(&path, status_json(&id)).unwrap();
        let uid = unsafe { libc::geteuid() };
        assert!(read_presence_status(&directory, &id, uid.wrapping_add(1)).is_none());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o644)).unwrap();
        assert!(config
            .presence_status(&env, &PresenceReader::default())
            .is_none());
        fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(config
            .presence_status(&env, &PresenceReader::default())
            .is_none());
        fs::set_permissions(&runtime, fs::Permissions::from_mode(0o700)).unwrap();

        let status = config
            .presence_status(&env, &PresenceReader::default())
            .unwrap();
        assert_eq!(status.needs_you_count, 2);
        assert_eq!(status.failed_count, 0);
        assert_eq!(status.status_class, "");

        let failed_json = serde_json::json!({
            "version": 1,
            "instanceId": id,
            "needsYouCount": 1,
            "failedCount": 3,
            "statusClass": "failed"
        })
        .to_string();
        fs::write(&path, failed_json).unwrap();
        let failed_status = config
            .presence_status(&env, &PresenceReader::default())
            .unwrap();
        assert_eq!(failed_status.needs_you_count, 1);
        assert_eq!(failed_status.failed_count, 3);
        assert_eq!(failed_status.status_class, "failed");

        fs::write(&path, " ".repeat(64 * 1024 + 1)).unwrap();
        assert!(config
            .presence_status(&env, &PresenceReader::default())
            .is_none());
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn presence_polls_connect_once_per_server_boot() {
        use std::os::unix::net::UnixListener;

        let (home, mut env, config, state) = socket_fixture("polls");
        let runtime = home.join("runtime");
        let directory = runtime.join("hobotnica");
        fs::create_dir_all(&directory).unwrap();
        for dir in [&runtime, &directory] {
            fs::set_permissions(dir, fs::Permissions::from_mode(0o700)).unwrap();
        }
        env.runtime_dir = Some(runtime);
        let id = presence_instance_id(&state).unwrap();
        let body =
            serde_json::json!({ "version": 1, "instanceId": id, "needsYouCount": 2 }).to_string();
        write_profile_file(&directory, &format!("status-{id}.json"), body.as_bytes());
        let socket = state.join("local-control.sock");
        let bind = || {
            let listener = UnixListener::bind(&socket).unwrap();
            listener.set_nonblocking(true).unwrap();
            fs::set_permissions(&socket, fs::Permissions::from_mode(0o600)).unwrap();
            listener
        };
        let dev = Some("http://localhost:5833");
        write_runtime(&state, &socket, std::process::id(), 13873, dev);
        let accepted =
            |listener: &UnixListener| std::iter::from_fn(|| listener.accept().ok()).count();
        let reader = PresenceReader::default();
        let polls = |count: usize| {
            (0..count)
                .filter(|_| config.presence_status(&env, &reader).is_some())
                .count()
        };

        let listener = bind();
        assert_eq!(polls(5), 5);
        assert_eq!(accepted(&listener), 1);

        // Looser modes still refuse a peer that was verified before.
        fs::set_permissions(&socket, fs::Permissions::from_mode(0o666)).unwrap();
        assert_eq!(polls(1), 0);
        fs::set_permissions(&socket, fs::Permissions::from_mode(0o600)).unwrap();

        // A replaced socket file is a peer nobody verified. Keep the old one open, so its
        // inode number cannot be reused.
        fs::remove_file(&socket).unwrap();
        let replaced = bind();
        assert_eq!(polls(3), 3);
        assert_eq!(accepted(&listener), 0);
        assert_eq!(accepted(&replaced), 1);

        // So is another boot on the same socket.
        let record = state.join("server-runtime.json");
        let rebooted = fs::read_to_string(&record)
            .unwrap()
            .replace("2026-11-30T15:00:00Z", "2026-11-30T16:00:00Z");
        fs::write(&record, rebooted).unwrap();
        assert_eq!(polls(3), 3);
        assert_eq!(accepted(&replaced), 1);
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn presence_status_parses_legacy_and_failed_payloads() {
        let legacy: PresenceStatus = serde_json::from_str(
            r#"{"version":1,"instanceId":"abc123","needsYouCount":2,"pausedCount":1}"#,
        )
        .unwrap();
        assert_eq!(legacy.needs_you_count, 2);
        assert_eq!(legacy.failed_count, 0);
        assert_eq!(legacy.status_class, "");

        let with_fault: PresenceStatus = serde_json::from_str(
            r#"{"version":1,"instanceId":"abc123","needsYouCount":1,"failedCount":4,"statusClass":"failed"}"#,
        )
        .unwrap();
        assert_eq!(with_fault.needs_you_count, 1);
        assert_eq!(with_fault.failed_count, 4);
        assert_eq!(with_fault.status_class, "failed");
    }

    #[test]
    fn verifies_private_unix_peer_before_minting_with_the_dev_token() {
        check_socket_launch(
            "http://127.0.0.1:5833",
            13873,
            Some("http://localhost:5833"),
            "http://localhost:5833",
        );
    }

    #[test]
    fn hands_nonce_to_the_exact_runtime_origin_even_with_an_ipv6_base_url() {
        check_socket_launch("http://[::1]:3873", 3873, None, "http://127.0.0.1:3873");
    }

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
            assert_eq!(headers[3], "Content-Length: 0\r\n");
            write!(
                stream.get_mut(),
                "HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{body}",
                body.len()
            )
            .unwrap();
        });

        let runtime = config.server_runtime().unwrap();
        let launch = config
            .verified_launch(&env, Some(&runtime), None, true)
            .unwrap();
        assert_eq!(
            launch.as_str(),
            format!("{expected}/thread/123?foo=1#nonce={nonce}&section")
        );
        assert_eq!(launch_nonce(&launch), Some(nonce));
        server.join().unwrap();
        fs::remove_dir_all(home).unwrap();
    }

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

    #[test]
    fn runtime_only_serves_base_url_directly_without_separate_dev_proxy() {
        let (home, _env, mut config, state) = socket_fixture("direct-origin");
        let socket = state.join("local-control.sock");
        let pid = std::process::id();

        // Dev mode: Vite devUrl differs from backend origin, so backend PID does not serve base_url directly.
        write_runtime(&state, &socket, pid, 13873, Some("http://localhost:5833"));
        let dev_runtime = config.server_runtime().unwrap();
        assert!(!dev_runtime.serves_base_url_directly(&config.base_url));

        // Direct server mode: no separate dev proxy, origin matches base_url.
        config.base_url = Url::parse("http://localhost:3873/").unwrap();
        write_runtime(&state, &socket, pid, 3873, None);
        let prod_runtime = config.server_runtime().unwrap();
        assert!(prod_runtime.serves_base_url_directly(&config.base_url));

        fs::remove_dir_all(home).unwrap();
    }
}
