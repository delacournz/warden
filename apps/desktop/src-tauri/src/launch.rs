//! What a start of the binary is: the CLI's relay, the internal host, or an app launch that opens
//! the dashboard (Dock, Finder, Spotlight, `warden desktop`).
//!
//! The CLI spawns the binary with no args and its session on a piped stdin. A Finder/Dock launch
//! has no args either, but stdin is `/dev/null` (or a terminal when run by hand), so a stdin that
//! cannot carry a session line means "open the app". `--dashboard` says so explicitly.

use crate::host::DASHBOARD_LABEL;
use crate::ipc::{self, ToHost, ToRelay};
use std::time::Duration;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// `--host`: the one Tauri app, started detached by a relay or an app launch.
    Host,
    /// The CLI's session relay (`relay::run_relay`).
    Relay,
    /// Open or focus the dashboard in the running host (starting it if needed), then exit.
    Dashboard,
}

/// What stdin is, as far as choosing a mode goes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stdin {
    /// A pipe, socket or file: a session line can arrive on it.
    Data,
    /// A terminal, `/dev/null` or closed: an app launch.
    Interactive,
}

/// `args` excludes the program name.
pub fn mode(args: &[String], stdin: Stdin) -> Mode {
    match args.first().map(String::as_str) {
        Some("--host") => Mode::Host,
        Some("--dashboard") => Mode::Dashboard,
        _ if stdin == Stdin::Data => Mode::Relay,
        _ => Mode::Dashboard,
    }
}

/// macOS: `fstat(0)` is a FIFO, socket or regular file.
#[cfg(unix)]
pub fn stdin_kind() -> Stdin {
    // SAFETY: fstat on fd 0 writes only into `st`; a closed fd returns -1.
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(0, &mut st) } != 0 {
        return Stdin::Interactive;
    }
    match st.st_mode & libc::S_IFMT {
        libc::S_IFIFO | libc::S_IFSOCK | libc::S_IFREG => Stdin::Data,
        _ => Stdin::Interactive,
    }
}

/// Windows: the bare exe is only ever started by the CLI with a piped stdin, so no-arg stays a
/// relay. The dashboard opens with `--dashboard` (`warden desktop`).
#[cfg(windows)]
pub fn stdin_kind() -> Stdin {
    Stdin::Data
}

const CONNECT_DEADLINE: Duration = Duration::from_secs(5);
const ATTEMPTS: usize = 3;

/// One attempt: send `dashboard`, read the reply. `Ok(true)` = shown, `Ok(false)` = host exiting.
async fn ask(conn: ipc::Conn) -> Result<bool, String> {
    let ipc::Conn {
        mut reader,
        mut writer,
    } = conn;
    ipc::write_frame(&mut writer, &ToHost::Dashboard)
        .await
        .map_err(|e| e.to_string())?;
    match ipc::read_frame::<_, ToRelay>(&mut reader).await {
        Ok(Some(ToRelay::Ready)) => Ok(true),
        Ok(Some(ToRelay::Closed { .. })) | Ok(None) => Ok(false),
        Ok(Some(ToRelay::Error { message })) => Err(message),
        Ok(Some(_)) => Err("unexpected reply to dashboard".into()),
        Err(e) => Err(e.to_string()),
    }
}

/// Reach (or start) the host and have it show the `dashboard` window. Exits 0 once it is up.
pub fn run_dashboard() -> ! {
    let fail = |message: String| -> ! {
        eprintln!("warden desktop: {message}");
        std::process::exit(1)
    };
    let exe = std::env::current_exe()
        .unwrap_or_else(|e| fail(format!("could not find the executable: {e}")));
    let key = ipc::instance_key(env!("CARGO_PKG_VERSION"), &exe);
    let ep = ipc::endpoint(&key).unwrap_or_else(|e| fail(format!("socket dir: {e}")));
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap_or_else(|e| fail(format!("could not start: {e}")));
    runtime.block_on(async {
        for _ in 0..ATTEMPTS {
            let conn = ipc::connect_or_spawn(
                &ep,
                || ipc::spawn_host_detached(&exe, &ep.log),
                CONNECT_DEADLINE,
            )
            .await
            .unwrap_or_else(|e| fail(format!("could not reach the app: {e}")));
            match ask(conn).await {
                Ok(true) => {
                    log::info!("{DASHBOARD_LABEL} shown");
                    std::process::exit(0)
                }
                Ok(false) => tokio::time::sleep(Duration::from_millis(200)).await,
                Err(e) => fail(e),
            }
        }
        fail("the app kept shutting down".into())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn host_flag_wins_whatever_stdin_is() {
        assert_eq!(mode(&args(&["--host"]), Stdin::Interactive), Mode::Host);
        assert_eq!(mode(&args(&["--host"]), Stdin::Data), Mode::Host);
    }

    #[test]
    fn the_cli_spawn_is_a_relay() {
        assert_eq!(mode(&[], Stdin::Data), Mode::Relay);
    }

    #[test]
    fn a_dock_or_finder_launch_opens_the_dashboard() {
        assert_eq!(mode(&[], Stdin::Interactive), Mode::Dashboard);
    }

    #[test]
    fn dashboard_flag_opens_it_even_with_a_pipe() {
        assert_eq!(mode(&args(&["--dashboard"]), Stdin::Data), Mode::Dashboard);
    }

    #[test]
    fn unknown_args_fall_back_to_stdin() {
        assert_eq!(
            mode(&args(&["-psn_0_123"]), Stdin::Interactive),
            Mode::Dashboard
        );
        assert_eq!(mode(&args(&["-psn_0_123"]), Stdin::Data), Mode::Relay);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn ask_reads_ready_as_shown_and_closed_as_retry() {
        for (reply, want) in [
            (ToRelay::Ready, true),
            (
                ToRelay::Closed {
                    reason: ipc::CloseReason::Shutdown,
                },
                false,
            ),
        ] {
            let (a, b) = tokio::io::duplex(4096);
            let (ar, aw) = tokio::io::split(a);
            let (br, mut bw) = tokio::io::split(b);
            let conn = ipc::Conn {
                reader: tokio::io::BufReader::new(Box::new(ar)),
                writer: Box::new(aw),
            };
            let task = tokio::spawn(ask(conn));
            let mut host_reader = tokio::io::BufReader::new(br);
            let first: Option<ToHost> = ipc::read_frame(&mut host_reader).await.unwrap();
            assert_eq!(first, Some(ToHost::Dashboard));
            ipc::write_frame(&mut bw, &reply).await.unwrap();
            assert_eq!(task.await.unwrap(), Ok(want));
        }
    }
}
