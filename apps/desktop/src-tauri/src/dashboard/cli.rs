//! The dashboard drives the `warden` CLI; it never reads the lease store itself, so the CLI's rules
//! (owners, foreign devices, heartbeats) are the only rules.
//!
//! Finding it: a Dock/Finder launch has a bare PATH and no `WARDEN_HOME`, so the CLI records itself in
//! `~/.warden/desktop.json` (apps/cli `src/viewer/desktop-record.ts`; keep the shapes equal) on every
//! `warden view` / `warden desktop`. No record: `warden` on the login shell's PATH. On Windows the CLI lives in WSL
//! and the record is in `%USERPROFILE%\.warden`, written by `warden desktop` there (`wsl.rs`).

use super::wsl::{self, Wsl};
use crate::commands::ApiError;
use serde::Deserialize;
use std::collections::BTreeMap;
use std::io::{BufRead, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub cli: Vec<String>,
    pub warden_home: String,
    pub version: String,
    #[serde(default)]
    pub env: BTreeMap<String, String>,
    #[serde(default)]
    pub wsl: Option<Wsl>,
}

/// Env the host may have inherited from whoever started it (an agent's shell, CI) that would make
/// the CLI file the dashboard's leases under that owner instead of this app.
pub const OWNER_ENV: &[&str] = &[
    "WARDEN_HOST_OWNER",
    "WARDEN_SESSION_ID",
    "CLAUDE_CODE_SESSION_ID",
    "CLAUDE_SESSION_ID",
    "CI",
    "GITHUB_ACTIONS",
    "TTY",
    "WARDEN_SHIM_PID",
    "WARDEN_SHIM_PPID",
    "WARDEN_VIEW_LEASE",
];

pub fn record_path(home: &Path) -> PathBuf {
    home.join(".warden").join("desktop.json")
}

pub fn parse_record(text: &str) -> Option<Record> {
    serde_json::from_str::<Record>(text)
        .ok()
        .filter(|r| !r.cli.is_empty() && !r.cli[0].is_empty())
}

/// How to run the CLI: argv prefix plus the env to set on top of the host's.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Cli {
    pub argv: Vec<String>,
    pub env: BTreeMap<String, String>,
    /// it runs in this WSL distro, not here
    pub wsl: Option<Wsl>,
}

impl Cli {
    pub fn from_record(r: Record) -> Self {
        let mut env = r.env;
        env.insert("WARDEN_HOME".into(), r.warden_home);
        Self {
            argv: r.cli,
            env,
            wsl: r.wsl,
        }
    }

    /// `argv + args` with the owner env scrubbed, the recorded env set, and `viewer` (this very
    /// binary) as `WARDEN_VIEWER_PATH`, so a `warden view` it starts opens in this app, not another copy.
    pub fn command(&self, args: &[&str], viewer: Option<&Path>) -> Command {
        let argv: Vec<String> = self
            .argv
            .iter()
            .cloned()
            .chain(args.iter().map(|a| a.to_string()))
            .collect();
        if let Some(w) = &self.wsl {
            return self.in_wsl(w, &argv, viewer.is_some(), false);
        }
        let mut cmd = Command::new(&argv[0]);
        cmd.args(&argv[1..]);
        for key in OWNER_ENV {
            cmd.env_remove(key);
        }
        cmd.envs(&self.env);
        if let Some(v) = viewer {
            cmd.env("WARDEN_VIEWER_PATH", v);
        }
        cmd.stdin(Stdio::null());
        cmd
    }

    /// `command` for what the dashboard runs on its own (the `ls` poll, `events --follow`): not the
    /// user's doing, so not counted as warden usage.
    pub fn background(&self, args: &[&str]) -> Command {
        let mut cmd = self.untracked().command(args, None);
        cmd.stdin(Stdio::null());
        cmd
    }

    /// `background` for a command that runs until it is stopped. Under WSL it also ends when its stdin closes, so
    /// keep the child's stdin for as long as it should run.
    pub fn follow(&self, args: &[&str]) -> Command {
        let Some(w) = &self.wsl else {
            return self.background(args);
        };
        let argv: Vec<String> = self
            .argv
            .iter()
            .cloned()
            .chain(args.iter().map(|a| a.to_string()))
            .collect();
        self.untracked().in_wsl(w, &argv, false, true)
    }

    fn untracked(&self) -> Self {
        let mut cli = self.clone();
        cli.env
            .insert("WARDEN_TELEMETRY_DISABLED".into(), "1".into());
        cli
    }

    fn in_wsl(&self, w: &Wsl, argv: &[String], view: bool, tied: bool) -> Command {
        let mut env = self.env.clone();
        env.insert(
            "WARDEN_SESSION_ID".into(),
            wsl::session_id(std::process::id()),
        );
        if view {
            env.insert("WARDEN_VIEWER_PATH".into(), w.viewer.clone());
        }
        let argv = if tied {
            wsl::tied_to_stdin(argv)
        } else {
            argv.to_vec()
        };
        let mut cmd = Command::new("wsl.exe");
        cmd.args(wsl::args(w, OWNER_ENV, &env, &argv));
        // its own errors (no such distro) are UTF-16 otherwise
        cmd.env("WSL_UTF8", "1");
        cmd.stdin(if tied { Stdio::piped() } else { Stdio::null() });
        hide_console(&mut cmd);
        cmd
    }

    /// The session id the dashboard's leases carry, where the app's pid cannot be their owner (WSL).
    pub fn session(&self) -> Option<String> {
        self.wsl
            .as_ref()
            .map(|_| wsl::session_id(std::process::id()))
    }

    /// `run_json`, telling `on_line` each line of progress the CLI prints on stderr.
    pub fn run_json_saying(
        &self,
        args: &[&str],
        on_line: impl Fn(&str) + Send + 'static,
    ) -> Result<serde_json::Value, ApiError> {
        run_json_saying(self.command(args, None), on_line)
    }

    /// Run to completion and parse stdout as one JSON document (every command keeps `--json`). A
    /// failure is the CLI's `{ok:false,error:{code,message}}` envelope when it printed one.
    pub fn run_json(
        &self,
        args: &[&str],
        viewer: Option<&Path>,
    ) -> Result<serde_json::Value, ApiError> {
        run_json(self.command(args, viewer))
    }

    /// `run_json` of a `background` command.
    pub fn poll_json(&self, args: &[&str]) -> Result<serde_json::Value, ApiError> {
        run_json(self.background(args))
    }
}

fn run_json(mut cmd: Command) -> Result<serde_json::Value, ApiError> {
    let out = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .map_err(|e| ApiError::new("CLI_MISSING", format!("could not run warden: {e}")))?;
    parse_output(out.status.success(), &out.stdout, &out.stderr)
}

/// A console program started by this windowless app would flash a terminal window.
#[cfg(windows)]
fn hide_console(cmd: &mut Command) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    cmd.creation_flags(CREATE_NO_WINDOW);
}

#[cfg(not(windows))]
fn hide_console(_cmd: &mut Command) {}

fn run_json_saying(
    mut cmd: Command,
    on_line: impl Fn(&str) + Send + 'static,
) -> Result<serde_json::Value, ApiError> {
    let missing =
        |e: std::io::Error| ApiError::new("CLI_MISSING", format!("could not run warden: {e}"));
    let mut child = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(missing)?;
    let stderr = child.stderr.take();
    let said = std::thread::spawn(move || {
        let mut all = String::new();
        let reader = stderr.map(std::io::BufReader::new);
        for line in reader.into_iter().flat_map(|r| r.lines()) {
            let Ok(line) = line else { break };
            if !line.trim().is_empty() {
                on_line(line.trim());
            }
            all.push_str(&line);
            all.push('\n');
        }
        all
    });
    let mut stdout = Vec::new();
    if let Some(mut out) = child.stdout.take() {
        let _ = out.read_to_end(&mut stdout);
    }
    let status = child.wait().map_err(missing)?;
    let stderr = said.join().unwrap_or_default();
    parse_output(status.success(), &stdout, stderr.as_bytes())
}

/// Exit status + stdout/stderr → the JSON document or an error.
pub fn parse_output(ok: bool, stdout: &[u8], stderr: &[u8]) -> Result<serde_json::Value, ApiError> {
    let doc = serde_json::from_slice::<serde_json::Value>(stdout).ok();
    if ok {
        return doc.ok_or_else(|| ApiError::new("CLI_OUTPUT", "warden printed no JSON"));
    }
    if let Some(err) = doc.as_ref().and_then(|d| d.get("error")) {
        let code = err.get("code").and_then(|c| c.as_str()).unwrap_or("failed");
        let message = err
            .get("message")
            .and_then(|m| m.as_str())
            .unwrap_or("warden failed");
        return Err(ApiError::new(code, message));
    }
    let stderr = String::from_utf8_lossy(stderr);
    let last = stderr
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .unwrap_or("warden failed");
    Err(ApiError::new("failed", last.trim()))
}

/// One `warden view` the dashboard starts.
pub struct View<'a> {
    pub lease_id: &'a str,
    /// the lease ends with the view unless the user says otherwise
    pub release: bool,
    /// the device is on this machine, not a runner's or a hosted one
    pub local: bool,
}

/// Live video is sent by the Mac a device is on. An emulator on a Linux or Windows PC has no sender, so its view is
/// the screenshot page in a browser.
pub fn view_args<'a>(view: &View<'a>, os: &str) -> Vec<&'a str> {
    let mut args = vec!["view", view.lease_id];
    if view.release {
        args.push("--release");
    }
    if view.local && os != "macos" {
        args.push("--browser");
    }
    args
}

/// Why a `warden view` that ended could not show its device, from its exit code and stderr. `None`: its window
/// closed (0), its lease ended (11) or a signal stopped it.
pub fn view_failure(code: Option<i32>, stderr: &[u8]) -> Option<String> {
    if matches!(code, None | Some(0) | Some(11)) {
        return None;
    }
    let stderr = String::from_utf8_lossy(stderr);
    let said = stderr
        .lines()
        .rev()
        .find_map(|l| l.split_once("warden view: ").map(|(_, why)| why.trim()));
    Some(
        said.unwrap_or("the device window could not open")
            .to_string(),
    )
}

/// Windows has no warden of its own to find: only the record says which WSL distro has one.
#[cfg(windows)]
fn login_shell_warden() -> Option<Cli> {
    None
}

/// `$SHELL -lc 'command -v warden'`: a user who never ran `warden view` / `warden desktop`.
#[cfg(not(windows))]
fn login_shell_warden() -> Option<Cli> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let out = Command::new(shell)
        .args(["-lc", "command -v warden; printf '%s' \"$PATH\""])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines();
    let path = lines.next()?.trim().to_string();
    if !path.starts_with('/') {
        return None;
    }
    let mut env = BTreeMap::new();
    if let Some(p) = lines.next().filter(|p| !p.is_empty()) {
        env.insert("PATH".into(), p.to_string());
    }
    Some(Cli {
        argv: vec![path],
        env,
        wsl: None,
    })
}

/// Every absolute path in the argv prefix (the binary, or bun + a checkout's `cli.ts`) still exists:
/// a record from a deleted worktree or an uninstalled binary is skipped.
pub fn runnable(argv: &[String], exists: impl Fn(&Path) -> bool) -> bool {
    !argv.is_empty()
        && argv
            .iter()
            .map(Path::new)
            .filter(|p| p.is_absolute())
            .all(exists)
}

/// The record, else the login shell. `None`: no warden here yet.
pub fn locate() -> Option<Cli> {
    let home = std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" });
    let home = home.map(PathBuf::from);
    let record = home
        .map(|h| record_path(&h))
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| parse_record(&t))
        // a WSL record's paths are not this machine's to check
        .filter(|r| r.wsl.is_some() || runnable(&r.cli, Path::exists));
    match record {
        Some(r) => Some(Cli::from_record(r)),
        None => login_shell_warden(),
    }
}

/// A lease id the CLI could have printed (`l_<hex>` today): nothing that reads as a flag.
pub fn valid_lease_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && !id.starts_with('-')
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

/// The dashboard's own leases, from `warden ls --json`, that only heartbeats keep: those filed under `session`. A hosted
/// device is left out: its heartbeat buys more of its time, which an open window does.
pub fn leases_to_beat(ls: &serde_json::Value, session: &str) -> Vec<String> {
    let text = |v: &serde_json::Value, path: &str| {
        v.pointer(path).and_then(|s| s.as_str()).map(str::to_string)
    };
    ls.get("leases")
        .and_then(|l| l.as_array())
        .into_iter()
        .flatten()
        .filter(|l| text(l, "/owner/sessionId").as_deref() == Some(session))
        .filter(|l| {
            matches!(
                text(l, "/resource/kind").as_deref(),
                Some("device" | "host-device")
            )
        })
        .filter_map(|l| text(l, "/id"))
        .filter(|id| valid_lease_id(id))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn wsl_cli() -> Cli {
        Cli::from_record(
            parse_record(
                r#"{"cli":["/home/me/warden"],"wardenHome":"/home/me/.warden","version":"1","wsl":{"distro":"Ubuntu","viewer":"/mnt/c/w.exe"}}"#,
            )
            .unwrap(),
        )
    }

    fn argv_of(cmd: &Command) -> Vec<String> {
        cmd.get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn only_a_device_on_a_pc_is_viewed_as_screenshots() {
        let view = |release, local| View {
            lease_id: "l_1",
            release,
            local,
        };
        assert_eq!(
            view_args(&view(true, true), "macos"),
            ["view", "l_1", "--release"]
        );
        for os in ["linux", "windows"] {
            assert_eq!(view_args(&view(false, false), os), ["view", "l_1"]);
            assert_eq!(
                view_args(&view(true, true), os),
                ["view", "l_1", "--release", "--browser"]
            );
        }
    }

    #[test]
    fn a_wsl_cli_runs_through_wsl_exe_and_never_with_the_windows_path_of_this_app() {
        let cmd = wsl_cli().command(&["view", "l_1"], Some(Path::new(r"C:\w.exe")));
        assert_eq!(cmd.get_program(), "wsl.exe");
        let args = argv_of(&cmd);
        assert!(args.contains(&"WARDEN_HOME=/home/me/.warden".to_string()));
        assert!(args.contains(&"WARDEN_VIEWER_PATH=/mnt/c/w.exe".to_string()));
        assert!(args.contains(&format!(
            "WARDEN_SESSION_ID=warden-desktop-{}",
            std::process::id()
        )));
        assert_eq!(args[args.len() - 3..], ["/home/me/warden", "view", "l_1"]);
        // nothing but WSL_UTF8 is set on the Windows side: the recorded PATH is a Linux one
        assert_eq!(cmd.get_envs().count(), 1);
    }

    #[test]
    fn what_a_wsl_cli_runs_in_the_background_is_not_counted_either() {
        let untracked = "WARDEN_TELEMETRY_DISABLED=1".to_string();
        let cli = wsl_cli();
        assert!(argv_of(&cli.background(&["ls"])).contains(&untracked));
        let follow = argv_of(&cli.follow(&["events", "--follow"]));
        assert!(follow.contains(&untracked) && follow.contains(&"/bin/sh".to_string()));
        assert!(!argv_of(&cli.command(&["release"], None)).contains(&untracked));
    }

    #[test]
    fn only_its_own_running_devices_are_kept_alive() {
        let lease = |id: &str, kind: &str, session: &str| {
            serde_json::json!({
                "id": id, "resource": {"kind": kind}, "owner": {"kind": "agent", "sessionId": session}
            })
        };
        let ls = serde_json::json!({ "leases": [
            lease("l_a", "device", "me"),
            lease("l_b", "host-device", "me"),
            lease("l_hosted", "remote-device", "me"),
            lease("l_other", "device", "them"),
        ]});
        assert_eq!(leases_to_beat(&ls, "me"), ["l_a", "l_b"]);
    }

    #[cfg(unix)]
    #[test]
    fn progress_is_told_line_by_line_and_the_document_still_parsed() {
        let run = |script: &str| {
            let (tx, rx) = std::sync::mpsc::channel();
            let mut cmd = Command::new("/bin/sh");
            cmd.args(["-c", script]);
            let got = run_json_saying(cmd, move |l| tx.send(l.to_string()).unwrap());
            (got, rx.iter().collect::<Vec<_>>())
        };
        let (got, said) =
            run("echo starting >&2; echo >&2; echo booting >&2; echo '{\"leases\":[]}'");
        assert_eq!(got.unwrap(), serde_json::json!({"leases":[]}));
        assert_eq!(said, ["starting", "booting"]);
        let (got, _) = run("echo 'no credit' >&2; exit 1");
        assert_eq!(got.unwrap_err().message, "no credit");
    }

    #[test]
    fn a_record_carries_argv_home_and_tool_env() {
        let r = parse_record(
            r#"{"cli":["/usr/local/bin/bun","/w/cli.ts"],"wardenHome":"/h","version":"1.2.0","env":{"PATH":"/opt/homebrew/bin"},"installed":{"app":"/A","version":"1"}}"#,
        )
        .unwrap();
        let cli = Cli::from_record(r);
        assert_eq!(cli.argv, ["/usr/local/bin/bun", "/w/cli.ts"]);
        assert_eq!(cli.env.get("WARDEN_HOME").map(String::as_str), Some("/h"));
        assert_eq!(
            cli.env.get("PATH").map(String::as_str),
            Some("/opt/homebrew/bin")
        );
    }

    #[test]
    fn a_record_without_a_cli_is_none() {
        assert!(parse_record(r#"{"cli":[],"wardenHome":"/h","version":"1"}"#).is_none());
        assert!(parse_record("not json").is_none());
    }

    #[test]
    fn the_command_scrubs_owner_env_and_points_view_at_this_app() {
        let cli = Cli {
            argv: vec!["/bin/warden".into()],
            env: BTreeMap::from([("WARDEN_HOME".to_string(), "/h".to_string())]),
            wsl: None,
        };
        let cmd = cli.command(&["ls", "--json"], Some(Path::new("/App/warden-viewer")));
        assert_eq!(cmd.get_program(), "/bin/warden");
        let args: Vec<_> = cmd.get_args().collect();
        assert_eq!(args, ["ls", "--json"]);
        let envs: BTreeMap<_, _> = cmd.get_envs().collect();
        for key in OWNER_ENV {
            assert_eq!(
                envs.get(std::ffi::OsStr::new(key)),
                Some(&None),
                "{key} not removed"
            );
        }
        assert_eq!(
            envs.get(std::ffi::OsStr::new("WARDEN_VIEWER_PATH")),
            Some(&Some(std::ffi::OsStr::new("/App/warden-viewer")))
        );
    }

    #[test]
    fn background_reads_are_not_counted_as_usage() {
        let cli = Cli {
            argv: vec!["/bin/warden".into()],
            env: BTreeMap::new(),
            wsl: None,
        };
        let polled = cli.background(&["ls", "--json"]);
        let envs: BTreeMap<_, _> = polled.get_envs().collect();
        assert_eq!(
            envs.get(std::ffi::OsStr::new("WARDEN_TELEMETRY_DISABLED")),
            Some(&Some(std::ffi::OsStr::new("1")))
        );
        let acted = cli.command(&["release", "l_1"], None);
        let envs: BTreeMap<_, _> = acted.get_envs().collect();
        assert!(!envs.contains_key(std::ffi::OsStr::new("WARDEN_TELEMETRY_DISABLED")));
    }

    #[test]
    fn output_parses_json_or_the_failure_envelope() {
        assert_eq!(
            parse_output(true, br#"{"leases":[]}"#, b"").unwrap(),
            serde_json::json!({"leases":[]})
        );
        let e = parse_output(
            false,
            br#"{"ok":false,"error":{"code":"no_capacity","message":"no iOS sim free"}}"#,
            b"",
        )
        .unwrap_err();
        assert_eq!(e, ApiError::new("no_capacity", "no iOS sim free"));
        let e =
            parse_output(false, b"", b"warn\nwarden release: L-x is not a lease\n").unwrap_err();
        assert_eq!(e.message, "warden release: L-x is not a lease");
        assert_eq!(parse_output(true, b"", b"").unwrap_err().code, "CLI_OUTPUT");
    }

    #[test]
    fn a_view_that_failed_says_why_and_one_that_closed_says_nothing() {
        let stderr = "↓ downloading\n✗ warden view: no direct path to mac in 5 s\nlater note\n";
        assert_eq!(
            view_failure(Some(1), stderr.as_bytes()).as_deref(),
            Some("no direct path to mac in 5 s")
        );
        assert_eq!(
            view_failure(Some(1), b"").as_deref(),
            Some("the device window could not open")
        );
        for ended in [Some(0), Some(11), None] {
            assert_eq!(view_failure(ended, stderr.as_bytes()), None);
        }
    }

    #[test]
    fn a_record_whose_cli_is_gone_is_not_runnable() {
        let argv = |a: &[&str]| a.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        let only = |p: &'static str| move |q: &Path| q == Path::new(p);
        assert!(runnable(&argv(&["/bin/warden"]), only("/bin/warden")));
        assert!(!runnable(&argv(&["/bun", "/gone/cli.ts"]), only("/bun")));
        assert!(!runnable(&[], |_| true));
    }

    #[test]
    fn lease_ids_never_read_as_flags() {
        assert!(valid_lease_id("l_622412d78baa"));
        assert!(!valid_lease_id("--all"));
        assert!(!valid_lease_id("a b"));
        assert!(!valid_lease_id(""));
    }
}
