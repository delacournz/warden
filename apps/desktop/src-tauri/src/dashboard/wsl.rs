//! The CLI of a Windows PC lives in a WSL distro: the dashboard runs it with `wsl.exe`. Windows env does not cross into
//! WSL, so what the CLI needs is set by `env` on the Linux side. Pure argv building, so every OS tests it.

use serde::Deserialize;
use std::collections::BTreeMap;

/// `desktop.json`'s `wsl` (apps/cli `src/viewer/desktop-record.ts`).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct Wsl {
    pub distro: String,
    /// This app's executable as the distro sees it (`/mnt/c/…`).
    pub viewer: String,
}

/// Who the dashboard's leases belong to there. Elsewhere the CLI takes its parent process, this app; through
/// `wsl.exe` its parent is a WSL process that is gone once the call returns, so the app names itself instead.
pub fn session_id(app_pid: u32) -> String {
    format!("warden-desktop-{app_pid}")
}

/// `wsl.exe`'s arguments that run `argv` in the distro with `unset` removed from its env and `env` set.
pub fn args(
    wsl: &Wsl,
    unset: &[&str],
    env: &BTreeMap<String, String>,
    argv: &[String],
) -> Vec<String> {
    let mut out: Vec<String> = ["-d", &wsl.distro, "--cd", "~", "--exec", "/usr/bin/env"]
        .map(str::to_string)
        .to_vec();
    for key in unset {
        out.extend(["-u".to_string(), key.to_string()]);
    }
    out.extend(env.iter().map(|(k, v)| format!("{k}={v}")));
    out.extend(argv.iter().cloned());
    out
}

/// Runs its arguments and ends them once stdin closes. Killing `wsl.exe` leaves its Linux process running, so a
/// command that never ends by itself (`events --follow`) is tied to the pipe this app holds. Its own stdout is let go
/// of, so the app still reads EOF when the command ends first.
const TIED: &str = r#""$@" </dev/null & p=$!; exec >/dev/null 2>&1; cat; kill "$p""#;

pub fn tied_to_stdin(argv: &[String]) -> Vec<String> {
    ["/bin/sh", "-c", TIED, "sh"]
        .map(str::to_string)
        .into_iter()
        .chain(argv.iter().cloned())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_cli_runs_in_its_distro_with_its_env_set_on_the_linux_side() {
        let wsl = Wsl {
            distro: "Ubuntu-24.04".into(),
            viewer: "/mnt/c/w.exe".into(),
        };
        let env = BTreeMap::from([(
            "PATH".to_string(),
            "/usr/bin:/mnt/c/Program Files".to_string(),
        )]);
        let argv = ["/home/me/.local/bin/warden", "ls", "--json"].map(str::to_string);
        assert_eq!(
            args(&wsl, &["CI", "TTY"], &env, &argv),
            [
                "-d",
                "Ubuntu-24.04",
                "--cd",
                "~",
                "--exec",
                "/usr/bin/env",
                "-u",
                "CI",
                "-u",
                "TTY",
                "PATH=/usr/bin:/mnt/c/Program Files",
                "/home/me/.local/bin/warden",
                "ls",
                "--json",
            ]
        );
    }

    #[cfg(unix)]
    mod tied {
        use super::super::tied_to_stdin;
        use std::io::Read;
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        fn start(script: &str) -> std::process::Child {
            let argv = tied_to_stdin(&["/bin/sh", "-c", script].map(str::to_string));
            Command::new(&argv[0])
                .args(&argv[1..])
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap()
        }

        #[test]
        fn closing_stdin_ends_a_command_that_never_would() {
            let started = Instant::now();
            let mut child = start("exec sleep 30");
            drop(child.stdin.take());
            child.wait().unwrap();
            let mut rest = String::new();
            // EOF only comes once `sleep`, which holds the other end, is gone too
            child
                .stdout
                .take()
                .unwrap()
                .read_to_string(&mut rest)
                .unwrap();
            assert!(started.elapsed() < Duration::from_secs(10));
        }

        #[test]
        fn a_command_that_ends_first_reads_as_eof_with_all_it_printed() {
            let mut child = start("echo one; echo two");
            let mut out = String::new();
            child
                .stdout
                .take()
                .unwrap()
                .read_to_string(&mut out)
                .unwrap();
            assert_eq!(out, "one\ntwo\n");
            drop(child.stdin.take());
            child.wait().unwrap();
        }
    }
}
