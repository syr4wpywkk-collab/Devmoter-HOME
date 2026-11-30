use devmoter_security::adapters::{self, Runner};
use dsa_core::detection::Coverage;
use dsa_core::Severity;
use std::cell::RefCell;
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Output};

const FIX: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures");

struct Fake {
    bins: Vec<&'static str>,
    reply: (i32, String),
    calls: RefCell<Vec<Vec<String>>>,
}

impl Runner for Fake {
    fn find(&self, bin: &str) -> Option<PathBuf> {
        self.bins.contains(&bin).then(|| PathBuf::from(format!("/fake/{bin}")))
    }
    fn run(&self, _bin: &Path, args: &[&str], _cwd: &Path) -> std::io::Result<Output> {
        self.calls.borrow_mut().push(args.iter().map(|a| a.to_string()).collect());
        Ok(Output {
            status: ExitStatus::from_raw(self.reply.0 << 8),
            stdout: self.reply.1.clone().into_bytes(),
            stderr: vec![],
        })
    }
}

fn fake(code: i32, out: &str) -> Fake {
    Fake {
        bins: vec!["cscli"],
        reply: (code, out.into()),
        calls: RefCell::new(vec![]),
    }
}

fn fixture(name: &str) -> String {
    std::fs::read_to_string(format!("{FIX}/{name}")).unwrap()
}

fn rules(json: &str, console: Option<&str>) -> Vec<String> {
    adapters::check_crowdsec_config(json, console).unwrap().into_iter().map(|f| f.rule_id).collect()
}

#[test]
fn local_only_config_has_no_findings() {
    let f = fake(0, &fixture("crowdsec-config-local.json"));
    let r = adapters::crowdsec_local_only(&f, Path::new("/repo"));
    assert_eq!(r.coverage, Coverage::Scanned);
    assert!(r.findings.is_empty(), "{:?}", r.findings);
    assert_eq!(f.calls.borrow()[0], ["config", "show", "-o", "json"]);
}

#[test]
fn default_capi_install_flags_enrolment_sharing_and_blocklists() {
    let f = fake(0, &fixture("crowdsec-config-capi.json"));
    let r = adapters::crowdsec_local_only(&f, Path::new("/repo"));
    assert_eq!(r.coverage, Coverage::Scanned);
    let ids: Vec<&str> = r.findings.iter().map(|f| f.rule_id.as_str()).collect();
    assert_eq!(
        ids,
        [
            "crowdsec.central_api_enabled",
            "crowdsec.signal_sharing",
            "crowdsec.community_blocklist",
            "crowdsec.external_blocklists",
            "crowdsec.console_sharing",
        ]
    );
    assert!(r.findings.iter().all(|f| f.source == "crowdsec"));
    assert_eq!(r.findings[0].severity, Severity::High);
    assert!(r.findings[4].message.contains("share_custom, share_tainted"));
    let json = serde_json::to_string(&r).unwrap();
    assert!(!json.contains("online_api_credentials"), "{json}");
}

#[test]
fn explicitly_disabled_switches_are_not_reported() {
    let capi = fixture("crowdsec-config-capi.json")
        .replace(r#""Community": null"#, r#""Community": false"#)
        .replace(r#""Blocklists": null"#, r#""Blocklists": false"#)
        .replace(r#""Sharing": null"#, r#""Sharing": false"#);
    let console = "share_custom: false\nshare_tainted: false # off\nshare_manual_decisions: false\nshare_context: false\n";
    assert_eq!(rules(&capi, Some(console)), ["crowdsec.central_api_enabled"]);
    let console_on = "share_custom: false\nshare_context: true\n";
    let ids = rules(&capi, Some(console_on));
    assert_eq!(ids, ["crowdsec.central_api_enabled", "crowdsec.console_sharing"]);
}

#[test]
fn online_client_without_credentials_is_local_only() {
    let no_creds = fixture("crowdsec-config-capi.json").replace("/etc/crowdsec/online_api_credentials.yaml", "");
    assert!(rules(&no_creds, None).is_empty());
    let yaml_keys = r#"{"api":{"server":{"online_client":{"credentials_path":"/etc/crowdsec/online_api_credentials.yaml","sharing":false,"pull":{"community":false,"blocklists":true}}}}}"#;
    assert_eq!(rules(yaml_keys, Some("")), ["crowdsec.central_api_enabled", "crowdsec.external_blocklists"]);
}

#[test]
fn unreadable_config_is_failed_never_clean() {
    let missing = Fake {
        bins: vec![],
        reply: (0, String::new()),
        calls: RefCell::new(vec![]),
    };
    assert_eq!(adapters::crowdsec_local_only(&missing, Path::new("/repo")).coverage, Coverage::NotScanned);
    assert_eq!(adapters::crowdsec_local_only(&fake(1, ""), Path::new("/repo")).coverage, Coverage::Failed);
    assert_eq!(
        adapters::crowdsec_local_only(&fake(0, "{not json"), Path::new("/repo")).coverage,
        Coverage::Failed
    );
}
