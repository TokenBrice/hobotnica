#[cfg(target_os = "linux")]
mod linux {
    use hobotnica_focus_peer::matches_socket_peer;
    use std::io::{self, Read, Write};
    use std::os::unix::net::UnixStream;
    use std::path::Path;
    use std::time::{Duration, Instant};

    const TIMEOUT: Duration = Duration::from_secs(3);
    const MAX_BODY: usize = 8 * 1024;
    const MAX_RESPONSE: usize = 4 * 1024;

    fn focus(
        socket: &Path,
        pid: u32,
        port: u16,
        mut input: impl Read,
        mut output: impl Write,
    ) -> Option<()> {
        let mut stream = UnixStream::connect(socket).ok()?;
        if pid == 0 || port == 0 || !matches_socket_peer(&stream, pid, unsafe { libc::geteuid() }) {
            return None;
        }
        output.write_all(b"ready\n").ok()?;
        output.flush().ok()?;

        let mut request = Vec::new();
        input
            .by_ref()
            .take((44 + MAX_BODY + 1) as u64)
            .read_to_end(&mut request)
            .ok()?;
        let (token, body) = request.split_at_checked(44)?;
        let token = token.strip_suffix(b"\n")?;
        if !token
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(*byte, b'_' | b'-'))
            || body.is_empty()
            || body.len() > MAX_BODY
        {
            return None;
        }
        let token = std::str::from_utf8(token).ok()?;
        stream.set_write_timeout(Some(TIMEOUT)).ok()?;
        write!(
            stream,
            "POST /api/cockpit/focus HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body.len(),
        )
        .ok()?;
        stream.write_all(body).ok()?;

        let deadline = Instant::now() + TIMEOUT;
        let mut response = Vec::new();
        let mut buffer = [0; 1024];
        loop {
            stream
                .set_read_timeout(Some(deadline.checked_duration_since(Instant::now())?))
                .ok()?;
            let read = stream.read(&mut buffer).ok()?;
            if read == 0 {
                break;
            }
            if response.len() + read > MAX_RESPONSE {
                return None;
            }
            response.extend_from_slice(&buffer[..read]);
        }

        let response = std::str::from_utf8(&response).ok()?;
        let (header, body) = response.split_once("\r\n\r\n")?;
        let mut status_line = header.lines().next()?.split_ascii_whitespace();
        if !matches!(status_line.next()?, "HTTP/1.0" | "HTTP/1.1") {
            return None;
        }
        let status = status_line.next()?.parse::<u16>().ok()?;
        for (name, value) in header
            .lines()
            .skip(1)
            .filter_map(|line| line.split_once(':'))
        {
            if name.eq_ignore_ascii_case("content-length")
                && value.trim().parse::<usize>().ok()? != body.len()
            {
                return None;
            }
        }
        let body: serde_json::Value = serde_json::from_str(body).ok()?;
        match status {
            200 | 202
                if body["ok"].as_bool() == Some(true)
                    && body["delivered"].as_bool() == Some(status == 200) => {}
            404 if body["error"].as_str() == Some("thread_not_found") => {}
            _ => return None,
        }
        writeln!(output, "{status}").ok()
    }

    pub fn run() -> Option<()> {
        let args = std::env::args_os().skip(1).collect::<Vec<_>>();
        let [socket, pid, port] = args.as_slice() else {
            return None;
        };
        focus(
            Path::new(socket),
            pid.to_str()?.parse().ok()?,
            port.to_str()?.parse().ok()?,
            io::stdin().lock(),
            io::stdout().lock(),
        )
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::os::unix::fs::DirBuilderExt;
        use std::os::unix::net::UnixListener;

        #[test]
        fn wrong_pid_or_uid_cannot_receive_credential_bytes() {
            let base = if std::env::temp_dir().as_os_str().len() > 32 {
                std::path::PathBuf::from("/tmp")
            } else {
                std::env::temp_dir()
            };
            let dir = base.join(format!("hbt-peer-test-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::DirBuilder::new().mode(0o700).create(&dir).unwrap();
            let socket = dir.join("test.sock");
            let listener = UnixListener::bind(&socket).unwrap();
            let mut handshake = Vec::new();
            let credential = b"credential";
            assert!(focus(
                &socket,
                std::process::id() + 1,
                3873,
                &credential[..],
                &mut handshake
            )
            .is_none());
            assert!(handshake.is_empty());
            let (mut wrong_pid, _) = listener.accept().unwrap();
            let mut received = Vec::new();
            wrong_pid.read_to_end(&mut received).unwrap();
            assert!(received.is_empty());

            let stream = UnixStream::connect(&socket).unwrap();
            let uid = unsafe { libc::geteuid() };
            assert!(!matches_socket_peer(&stream, std::process::id(), uid ^ 1));
            assert!(matches_socket_peer(&stream, std::process::id(), uid));
            drop(stream);
            let (mut wrong_uid, _) = listener.accept().unwrap();
            wrong_uid.read_to_end(&mut received).unwrap();
            assert!(received.is_empty());
            std::fs::remove_dir_all(dir).unwrap();
        }
    }
}

fn main() {
    #[cfg(target_os = "linux")]
    if linux::run().is_some() {
        return;
    }
    eprintln!(
        "Hobotnica focus could not confirm a response from the verified local control socket."
    );
    std::process::exit(1);
}
