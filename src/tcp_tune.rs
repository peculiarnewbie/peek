//! Optional TCP telemetry for the screen socket. Keep an owned duplicate:
//! axum takes ownership of the original on upgrade and can close it at any time.
use std::net::TcpStream;
use std::sync::Arc;
use std::time::Duration;

#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Info {
    pub rtt: Duration,
    pub min_rtt: Duration,
    pub outstanding: usize,
    pub notsent: usize,
    pub delivery_rate: Option<u64>,
    pub app_limited: bool,
}

impl Info {
    pub fn queue(self) -> Duration {
        self.rtt.saturating_sub(self.min_rtt)
    }
}

pub(crate) fn duplicate(stream: &tokio::net::TcpStream) -> Option<Arc<TcpStream>> {
    #[cfg(target_os = "linux")]
    let socket = std::os::fd::AsFd::as_fd(stream).try_clone_to_owned().ok()?;
    #[cfg(windows)]
    let socket = std::os::windows::io::AsSocket::as_socket(stream).try_clone_to_owned().ok()?;
    #[cfg(any(windows, target_os = "linux"))]
    return Some(Arc::new(socket.into()));
    #[cfg(not(any(windows, target_os = "linux")))]
    None
}

pub(crate) fn tune(socket: &TcpStream) {
    #[cfg(target_os = "linux")]
    {
        use std::os::fd::AsRawFd;
        let lowat: u32 = 16 * 1024;
        // SAFETY: the fd is borrowed for this call and the option is a live u32.
        unsafe {
            libc::setsockopt(
                socket.as_raw_fd(),
                libc::IPPROTO_TCP,
                libc::TCP_NOTSENT_LOWAT,
                (&raw const lowat).cast(),
                size_of_val(&lowat) as _,
            );
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = socket;
}

#[cfg(target_os = "linux")]
pub(crate) fn info(socket: &TcpStream) -> Option<Info> {
    use std::os::fd::AsRawFd;
    let fd = socket.as_raw_fd();
    // Linux extends struct tcp_info by appending fields. libc's definition
    // can predate delivery_rate. Read native-endian bytes up to optlen only.
    let mut buf = [0u8; 168];
    let mut len = buf.len() as libc::socklen_t;
    // SAFETY: both outputs are writable for exactly the indicated sizes.
    if unsafe { libc::getsockopt(fd, libc::IPPROTO_TCP, libc::TCP_INFO, buf.as_mut_ptr().cast(), &mut len) } != 0 {
        return None;
    }
    let buf = buf.get(..len as usize)?;
    let word = |i| Some(u32::from_ne_bytes(buf.get(i..i + 4)?.try_into().ok()?));
    let notsent = word(144)? as usize;
    // TIOCOUTQ includes data already on the wire but not yet acknowledged.
    // Multiplying tcpi_unacked by MSS overcounts short and coalesced segments.
    let mut queued: libc::c_int = 0;
    // SAFETY: Linux TIOCOUTQ writes one int to the given live pointer.
    let outstanding = if unsafe { libc::ioctl(fd, libc::TIOCOUTQ, &raw mut queued) } == 0 {
        queued.max(0) as usize
    } else {
        (word(24)? as usize).saturating_mul(word(16)? as usize).saturating_add(notsent)
    };
    Some(Info {
        rtt: Duration::from_micros(word(68)? as u64),
        min_rtt: Duration::from_micros(word(148)? as u64),
        outstanding: outstanding.max(notsent),
        notsent,
        delivery_rate: buf.get(160..168).map(|b| u64::from_ne_bytes(b.try_into().unwrap())).filter(|&n| n > 0),
        app_limited: buf[7] & if cfg!(target_endian = "little") { 1 } else { 128 } != 0,
    })
}

#[cfg(windows)]
pub(crate) fn info(socket: &TcpStream) -> Option<Info> {
    use std::mem::offset_of;
    use std::os::windows::io::AsRawSocket;
    use windows::Win32::Networking::WinSock::{SIO_TCP_INFO, TCP_INFO_v0};

    // The generated WSAIoctl wrapper requires the optional System_IO feature.
    // Only the synchronous ABI is used here, with no OVERLAPPED or callback.
    #[link(name = "ws2_32")]
    unsafe extern "system" {
        fn WSAIoctl(
            socket: usize,
            code: u32,
            input: *const u32,
            input_len: u32,
            output: *mut u8,
            output_len: u32,
            returned: *mut u32,
            overlapped: *mut std::ffi::c_void,
            completion: *const std::ffi::c_void,
        ) -> i32;
    }
    let version = 0u32;
    let mut returned = 0;
    // Read the integer fields via the SDK layout, never transmute native
    // BOOLEANs or padding into a Rust value.
    let mut buf = [0u8; size_of::<TCP_INFO_v0>()];
    // SAFETY: synchronous call, live socket, version and sized output buffers.
    let result = unsafe {
        WSAIoctl(
            socket.as_raw_socket() as usize,
            SIO_TCP_INFO,
            &version,
            size_of_val(&version) as _,
            buf.as_mut_ptr(),
            buf.len() as _,
            &mut returned,
            std::ptr::null_mut(),
            std::ptr::null(),
        )
    };
    if result != 0 || returned as usize != buf.len() {
        return None;
    }
    let word = |i| u32::from_ne_bytes(buf[i..i + 4].try_into().unwrap());
    Some(Info {
        rtt: Duration::from_micros(word(offset_of!(TCP_INFO_v0, RttUs)) as u64),
        min_rtt: Duration::from_micros(word(offset_of!(TCP_INFO_v0, MinRttUs)) as u64),
        outstanding: word(offset_of!(TCP_INFO_v0, BytesInFlight)) as usize,
        ..Info::default()
    })
}

#[cfg(not(any(windows, target_os = "linux")))]
pub(crate) fn info(_: &TcpStream) -> Option<Info> {
    None
}

#[cfg(all(test, target_os = "linux"))]
#[test]
fn lowat_and_tcp_info_on_loopback() {
    use std::io::{Read, Write};
    use std::os::fd::AsRawFd;
    let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
    let mut reader = TcpStream::connect(listener.local_addr().unwrap()).unwrap();
    let (mut writer, _) = listener.accept().unwrap();
    tune(&writer);
    let mut lowat = 0u32;
    let mut len = size_of_val(&lowat) as libc::socklen_t;
    // SAFETY: lowat is a writable u32 and len describes it.
    let rc =
        unsafe { libc::getsockopt(writer.as_raw_fd(), libc::IPPROTO_TCP, libc::TCP_NOTSENT_LOWAT, (&raw mut lowat).cast(), &mut len) };
    assert_eq!((rc, lowat), (0, 16 * 1024));
    writer.write_all(&[42; 8192]).unwrap();
    reader.read_exact(&mut [0; 8192]).unwrap();
    reader.write_all(&[1]).unwrap();
    writer.read_exact(&mut [0]).unwrap();
    let sample = info(&writer).unwrap();
    eprintln!("lowat {lowat} B, {sample:?}");
    assert!(sample.rtt > Duration::ZERO && sample.min_rtt > Duration::ZERO);
    assert_eq!(sample.notsent, 0);
    assert!(sample.delivery_rate.is_some());
}

#[cfg(all(test, windows))]
#[tokio::test]
async fn duplicate_and_tcp_info_on_loopback() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0)).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let (mut reader, (mut writer, _)) =
        tokio::try_join!(tokio::net::TcpStream::connect(addr), listener.accept()).unwrap();
    let dup = duplicate(&writer).expect("duplicate Windows socket");
    tune(&dup);
    let before = info(&dup).expect("SIO_TCP_INFO before transfer");
    writer.write_all(&[42; 8192]).await.unwrap();
    let mut buf = [0u8; 8192];
    reader.read_exact(&mut buf).await.unwrap();
    reader.write_all(&[1]).await.unwrap();
    let mut ack = [0u8; 1];
    writer.read_exact(&mut ack).await.unwrap();
    let after = info(&dup).expect("SIO_TCP_INFO after transfer");
    eprintln!("before {before:?}, after {after:?}");
    assert!(after.rtt > Duration::ZERO || after.min_rtt > Duration::ZERO);
    assert_eq!(after.notsent, 0);
}
