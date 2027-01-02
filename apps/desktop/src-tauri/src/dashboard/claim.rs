//! Where a new session runs, as the New session dialog picked it, and the `warden claim` that asks for it. The CLI
//! decides everything else (which runner is free, whether a Warden Mac has to start).

use serde::Deserialize;

/// The webview's `Place` (`src/modules/dashboard/places.ts`; keep the two equal).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase"
)]
pub enum Place {
    /// This machine.
    Local,
    /// One runner, by the name `warden host ls` gives it.
    Runner { name: String },
    /// The least busy runner; for iOS a Warden Mac when none is free.
    AnyRunner,
    /// A Warden Mac (iOS only), billed per minute.
    WardenMac,
    /// A hosted Android emulator, billed per minute.
    Hosted,
}

/// A host name that cannot read as a flag. What exists is the CLI's to say.
fn valid_host_name(name: &str) -> bool {
    !name.trim().is_empty()
        && name.len() <= 128
        && !name.starts_with('-')
        && !name.chars().any(char::is_control)
}

/// `claim <platform> --json` with the place's flags, or why there is no such claim.
pub fn claim_args(platform: &str, place: &Place) -> Result<Vec<String>, String> {
    if platform != "ios" && platform != "android" {
        return Err("platform is ios or android".into());
    }
    let extra: Vec<&str> = match place {
        Place::Local => vec![],
        Place::Runner { name } if valid_host_name(name) => vec!["--host", name],
        Place::Runner { .. } => return Err("not a runner name".into()),
        Place::AnyRunner => vec!["--host", "auto"],
        Place::WardenMac if platform == "ios" => vec!["--host", "cloud"],
        Place::WardenMac => return Err("a Warden Mac has no Android emulators".into()),
        Place::Hosted if platform == "android" => vec!["--remote"],
        Place::Hosted => return Err("hosted devices are Android only".into()),
    };
    Ok(["claim", platform, "--json"]
        .into_iter()
        .chain(extra)
        .map(str::to_string)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(platform: &str, place: serde_json::Value) -> Result<String, String> {
        claim_args(platform, &serde_json::from_value(place).unwrap()).map(|a| a.join(" "))
    }

    #[test]
    fn each_place_is_a_claim_flag() {
        let j = |kind: &str| serde_json::json!({ "kind": kind });
        assert_eq!(args("ios", j("local")).unwrap(), "claim ios --json");
        assert_eq!(
            args(
                "android",
                serde_json::json!({"kind":"runner","name":"mac-mini"})
            )
            .unwrap(),
            "claim android --json --host mac-mini"
        );
        assert_eq!(
            args("ios", j("any-runner")).unwrap(),
            "claim ios --json --host auto"
        );
        assert_eq!(
            args("ios", j("warden-mac")).unwrap(),
            "claim ios --json --host cloud"
        );
        assert_eq!(
            args("android", j("hosted")).unwrap(),
            "claim android --json --remote"
        );
    }

    #[test]
    fn a_place_the_platform_does_not_have_is_refused() {
        assert!(claim_args("android", &Place::WardenMac).is_err());
        assert!(claim_args("ios", &Place::Hosted).is_err());
        assert!(claim_args("windows", &Place::Local).is_err());
    }

    #[test]
    fn a_runner_name_never_reads_as_a_flag() {
        for name in ["", " ", "--all", "a\nb"] {
            let place = Place::Runner { name: name.into() };
            assert!(claim_args("ios", &place).is_err(), "{name:?}");
        }
    }
}
