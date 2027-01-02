//! What installs an H.264 decoder on this Linux, for a system that has none. The decoder is the system's, never ours:
//! the app ships no H.264 code.

use serde::Serialize;
use std::path::Path;
use std::process::Command;

/// A package manager's install command, without `sudo`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Recipe(&'static [&'static str]);

const APT: Recipe = Recipe(&["apt-get", "install", "-y", "gstreamer1.0-libav"]);
/// Fedora's `gstreamer1-plugin-libav` is built without H.264; this is Cisco's build, from a repo Fedora turns on.
const DNF: Recipe = Recipe(&["dnf", "install", "-y", "gstreamer1-plugin-openh264"]);
const PACMAN: Recipe = Recipe(&["pacman", "-S", "--needed", "--noconfirm", "gst-libav"]);
/// Its OpenH264 plugin is in here; openSUSE's libav has no H.264 either.
const ZYPPER: Recipe = Recipe(&[
    "zypper",
    "--non-interactive",
    "install",
    "gstreamer-plugins-bad",
]);

impl Recipe {
    /// To paste in a terminal.
    pub fn shown(&self) -> String {
        format!("sudo {}", self.0.join(" "))
    }
}

/// The recipe for an `/etc/os-release`, `None` where no package is known to work.
pub fn recipe(os_release: &str) -> Option<Recipe> {
    let field = |key: &str| {
        os_release
            .lines()
            .find_map(|l| l.strip_prefix(key)?.strip_prefix('='))
            .unwrap_or("")
            .trim_matches(['"', '\''])
            .to_lowercase()
    };
    let (id, like) = (field("ID"), field("ID_LIKE"));
    let names: Vec<&str> = id
        .split_whitespace()
        .chain(like.split_whitespace())
        .collect();
    let is = |name: &str| names.contains(&name);
    // like Fedora, but without its packages
    if is("rhel") || is("centos") {
        return None;
    }
    if is("debian") || is("ubuntu") {
        Some(APT)
    } else if is("fedora") {
        Some(DNF)
    } else if is("arch") {
        Some(PACMAN)
    } else if names.iter().any(|n| n.contains("suse")) {
        Some(ZYPPER)
    } else {
        None
    }
}

/// This machine's recipe. An image-based system (Silverblue) has a read-only `/usr`, where the command cannot work.
fn here() -> Option<Recipe> {
    if Path::new("/run/ostree-booted").exists() {
        return None;
    }
    let text = std::fs::read_to_string("/etc/os-release")
        .or_else(|_| std::fs::read_to_string("/usr/lib/os-release"))
        .ok()?;
    recipe(&text)
}

fn on_path(program: &str) -> bool {
    std::env::var_os("PATH")
        .is_some_and(|path| std::env::split_paths(&path).any(|dir| dir.join(program).is_file()))
}

/// To the page: whether the system can decode, and if not how to fix that.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct DecoderState {
    pub ready: bool,
    /// the command for a terminal, when one is known for this distribution
    pub command: Option<String>,
    /// the app can run it itself, behind the system's password prompt
    pub automatic: bool,
}

impl DecoderState {
    pub fn now(ready: bool) -> Self {
        let recipe = if ready { None } else { here() };
        Self {
            ready,
            automatic: recipe.is_some_and(|r| on_path("pkexec") && on_path(r.0[0])),
            command: recipe.map(|r| r.shown()),
        }
    }
}

/// Run this machine's recipe as root through `pkexec`, which shows the system's own password prompt. Only ever on
/// the user's click. Blocks until it ends.
pub fn run() -> Result<(), String> {
    let recipe = here().ok_or("no package is known for this distribution")?;
    let out = Command::new("pkexec")
        .args(recipe.0)
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("could not ask for permission: {e}"))?;
    outcome(out.status.code(), &String::from_utf8_lossy(&out.stderr))
}

fn outcome(code: Option<i32>, stderr: &str) -> Result<(), String> {
    match code {
        Some(0) => Ok(()),
        // pkexec's own: dismissed, or not allowed / nobody to ask
        Some(126) => Err("it was cancelled".into()),
        Some(127) => Err("the system did not allow it".into()),
        _ => Err(stderr
            .lines()
            .rev()
            .map(str::trim)
            .find(|l| !l.is_empty())
            .unwrap_or("the package manager failed")
            .to_owned()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn each_distribution_gets_the_package_that_decodes_h264_there() {
        let shown = |text: &str| recipe(text).map(|r| r.shown());
        let apt = Some("sudo apt-get install -y gstreamer1.0-libav".to_owned());
        assert_eq!(shown("NAME=\"Debian\"\nID=debian\n"), apt);
        assert_eq!(shown("ID=ubuntu\nID_LIKE=debian\n"), apt);
        assert_eq!(shown("ID=linuxmint\nID_LIKE=\"ubuntu debian\"\n"), apt);
        assert_eq!(recipe("ID=fedora\n"), Some(DNF));
        assert_eq!(recipe("ID=manjaro\nID_LIKE=arch\n"), Some(PACMAN));
        assert_eq!(
            recipe("ID=\"opensuse-tumbleweed\"\nID_LIKE=\"opensuse suse\"\n"),
            Some(ZYPPER)
        );
    }

    #[test]
    fn a_distribution_with_no_known_package_gets_none() {
        assert_eq!(recipe("ID=nixos\n"), None);
        assert_eq!(recipe(""), None);
        assert_eq!(
            recipe("ID=\"rocky\"\nID_LIKE=\"rhel centos fedora\"\n"),
            None
        );
    }

    #[test]
    fn a_failed_install_says_why() {
        assert_eq!(outcome(Some(0), "a warning"), Ok(()));
        assert_eq!(outcome(Some(126), ""), Err("it was cancelled".into()));
        assert_eq!(
            outcome(
                Some(100),
                "Reading lists\nE: Unable to locate package x\n\n"
            ),
            Err("E: Unable to locate package x".into())
        );
    }
}
