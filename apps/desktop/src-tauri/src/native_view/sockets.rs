//! Room for a whole keyframe in the receive buffer of every socket a peer opens.
//!
//! Linux gives a UDP socket about 200 KB. A full-size keyframe is more than that in one burst, so the kernel drops
//! its tail (`RcvbufErrors` in /proc/net/snmp) and the picture never starts. The kernel caps what is asked for at
//! `net.core.rmem_max`; whatever it grants is never less than the default.

use std::future::Future;
use std::io;
use std::net::{SocketAddr, TcpListener, UdpSocket};
use std::os::fd::AsRawFd;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};
use webrtc::runtime::{
    default_runtime, AsyncInterval, AsyncTcpListener, AsyncTcpStream, AsyncUdpSocket, JoinHandle,
    Runtime,
};

const RECEIVE_BUFFER: libc::c_int = 4 * 1024 * 1024;

fn grow(socket: &UdpSocket) {
    let size = RECEIVE_BUFFER;
    // SAFETY: the descriptor is open for the call, and the value outlives it with its own length.
    let done = unsafe {
        libc::setsockopt(
            socket.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_RCVBUF,
            std::ptr::from_ref(&size).cast(),
            std::mem::size_of_val(&size) as libc::socklen_t,
        )
    };
    if done != 0 {
        log::warn!(
            "native view: receive buffer: {}",
            io::Error::last_os_error()
        );
    }
}

/// The stack's own runtime, with every UDP socket grown before it is used.
#[derive(Debug)]
struct Roomy(Arc<dyn Runtime>);

type Boxed<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

impl Runtime for Roomy {
    fn spawn(&self, future: Boxed<'static, ()>) -> Box<dyn JoinHandle> {
        self.0.spawn(future)
    }
    fn spawn_reactor(&self, pool: usize, future: Boxed<'static, ()>) -> Box<dyn JoinHandle> {
        self.0.spawn_reactor(pool, future)
    }
    fn wrap_udp_socket(&self, socket: UdpSocket) -> io::Result<Arc<dyn AsyncUdpSocket>> {
        grow(&socket);
        self.0.wrap_udp_socket(socket)
    }
    fn wrap_tcp_listener(&self, listener: TcpListener) -> io::Result<Arc<dyn AsyncTcpListener>> {
        self.0.wrap_tcp_listener(listener)
    }
    fn connect_tcp<'a>(
        &'a self,
        remote: SocketAddr,
    ) -> Boxed<'a, io::Result<Arc<dyn AsyncTcpStream>>> {
        self.0.connect_tcp(remote)
    }
    fn resolve_host<'a>(&'a self, host: &'a str) -> Boxed<'a, io::Result<Vec<SocketAddr>>> {
        self.0.resolve_host(host)
    }
    fn now(&self) -> Instant {
        self.0.now()
    }
    fn sleep(&self, duration: Duration) -> Boxed<'static, ()> {
        self.0.sleep(duration)
    }
    fn interval(&self, period: Duration) -> Box<dyn AsyncInterval> {
        self.0.interval(period)
    }
    fn block_on(&self, future: Pin<Box<dyn Future<Output = ()> + '_>>) {
        self.0.block_on(future)
    }
    fn yield_now(&self) -> Boxed<'static, ()> {
        self.0.yield_now()
    }
    fn name(&self) -> &'static str {
        self.0.name()
    }
}

/// The runtime for a peer that receives video; `None` when the stack has none, which its builder then reports.
pub fn roomy() -> Option<Arc<dyn Runtime>> {
    default_runtime().map(|inner| Arc::new(Roomy(inner)) as Arc<dyn Runtime>)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn size(socket: &UdpSocket) -> libc::c_int {
        let (mut v, mut len) = (0, std::mem::size_of::<libc::c_int>() as libc::socklen_t);
        // SAFETY: both pointers are to live locals of the length given.
        unsafe {
            libc::getsockopt(
                socket.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_RCVBUF,
                std::ptr::from_mut(&mut v).cast(),
                &mut len,
            );
        }
        v
    }

    #[test]
    fn a_grown_socket_never_has_less_room_than_before() {
        let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        let before = size(&socket);
        grow(&socket);
        assert!(size(&socket) >= before);
    }
}
