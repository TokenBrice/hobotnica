//! Owner-private control socket helpers shared by `hobotnica-desktop` and `hobotnica-focus-peer`.
use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::time::{Duration, Instant};

const RESPONSE_LIMIT: usize = 4 * 1024;

pub fn matches_socket_peer(stream: &UnixStream, pid: u32, uid: u32) -> bool {
    let mut peer = std::mem::MaybeUninit::<libc::ucred>::uninit();
    let mut len = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    let result = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            peer.as_mut_ptr().cast(),
            &mut len,
        )
    };
    if result != 0 || len as usize != std::mem::size_of::<libc::ucred>() {
        return false;
    }
    let peer = unsafe { peer.assume_init() };
    peer.uid == uid && u32::try_from(peer.pid) == Ok(pid)
}

#[derive(Debug, PartialEq, Eq)]
pub struct Response {
    pub status: u16,
    pub body: Vec<u8>,
}

/// Sends one bearer-authenticated HTTP/1.0 POST over an already verified control socket.
///
/// The whole response must fit in 4 KiB, arrive before `timeout`, and carry an exact
/// `Content-Length` when it declares one; chunked or ambiguous framing is rejected.
pub fn unix_http_post(
    stream: &mut UnixStream,
    port: u16,
    path: &str,
    token: &str,
    body: &[u8],
    timeout: Duration,
) -> Option<Response> {
    let deadline = Instant::now() + timeout;
    let content_type = if body.is_empty() {
        ""
    } else {
        "Content-Type: application/json\r\n"
    };
    stream.set_write_timeout(Some(timeout)).ok()?;
    write!(
        stream,
        "POST {path} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n{content_type}Content-Length: {}\r\nConnection: close\r\n\r\n",
        body.len(),
    )
    .ok()?;
    stream.write_all(body).ok()?;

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
        if response.len() + read > RESPONSE_LIMIT {
            return None;
        }
        response.extend_from_slice(&buffer[..read]);
    }

    let split = response.windows(4).position(|part| part == b"\r\n\r\n")?;
    let body = response.split_off(split + 4);
    let head = std::str::from_utf8(&response[..split]).ok()?;
    let mut lines = head.split("\r\n");
    let mut status = lines.next()?.splitn(3, ' ');
    if !matches!(status.next(), Some("HTTP/1.0" | "HTTP/1.1")) {
        return None;
    }
    let status = status.next().filter(|code| code.len() == 3)?.parse().ok()?;
    let mut length_seen = false;
    for line in lines {
        let (name, value) = line.split_once(':')?;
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
    Some(Response { status, body })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn exchange(reply: &'static [u8], body: &[u8]) -> (Option<Response>, String) {
        let (mut client, mut server) = UnixStream::pair().unwrap();
        let worker = std::thread::spawn(move || {
            let mut request = Vec::new();
            let mut buffer = [0; 1024];
            // Read the head, then its declared body, so a split write never truncates the request.
            let complete = |request: &[u8]| {
                let split = request.windows(4).position(|part| part == b"\r\n\r\n")?;
                let head = std::str::from_utf8(&request[..split]).ok()?;
                let length = head
                    .split("\r\n")
                    .filter_map(|line| line.split_once(':'))
                    .find(|(name, _)| name.eq_ignore_ascii_case("content-length"))
                    .map_or(0, |(_, value)| value.trim().parse::<usize>().unwrap());
                (request.len() >= split + 4 + length).then_some(())
            };
            while complete(&request).is_none() {
                let read = server.read(&mut buffer).unwrap();
                assert_ne!(read, 0, "request ended before its declared body");
                request.extend_from_slice(&buffer[..read]);
            }
            server.write_all(reply).unwrap();
            String::from_utf8(request).unwrap()
        });
        let response = unix_http_post(
            &mut client,
            3873,
            "/api/test",
            "token",
            body,
            Duration::from_secs(3),
        );
        drop(client);
        (response, worker.join().unwrap())
    }

    #[test]
    fn posts_bearer_requests_and_accepts_only_exactly_framed_responses() {
        let (response, request) = exchange(
            b"HTTP/1.1 202 Accepted\r\nContent-Length: 2\r\n\r\n{}",
            b"{}",
        );
        assert_eq!(
            response,
            Some(Response {
                status: 202,
                body: b"{}".to_vec()
            })
        );
        assert_eq!(
            request,
            "POST /api/test HTTP/1.0\r\nHost: 127.0.0.1:3873\r\nAuthorization: Bearer token\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"
        );
        let (_, empty) = exchange(b"HTTP/1.0 200 OK\r\n\r\n", b"");
        assert!(!empty.contains("Content-Type"));
        assert!(empty.contains("Content-Length: 0\r\n"));

        for reply in [
            &b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\n{}"[..],
            b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nContent-Length: 2\r\n\r\n{}",
            b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n{}",
            b"HTTP/2 200 OK\r\n\r\n{}",
            b"HTTP/1.1 20 OK\r\n\r\n{}",
            b"HTTP/1.1 200 OK\r\nbroken header\r\n\r\n{}",
            b"HTTP/1.1 200 OK\r\n{}",
        ] {
            assert_eq!(
                exchange(reply, b"").0,
                None,
                "{}",
                String::from_utf8_lossy(reply)
            );
        }
    }
}
