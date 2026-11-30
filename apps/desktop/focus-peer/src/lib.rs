#[cfg(target_os = "linux")]
use std::os::unix::net::UnixStream;

#[cfg(target_os = "linux")]
pub fn matches_socket_peer(stream: &UnixStream, pid: u32, uid: u32) -> bool {
    use std::os::fd::AsRawFd;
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
