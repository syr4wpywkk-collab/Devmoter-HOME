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

const REGISTERED: Option<&str> = Some("login: m\npassword: p\n");

fn rules(json: &str, console: Option<&str>) -> Vec<String> {
    adapters::check_crowdsec_config(json, REGISTERED, console)
        .unwrap()
        .into_iter()
        .map(|f| f.rule_id)
        .collect()
}

fn capi_config() -> String {
    fixture("crowdsec-config-capi.json").replace("/etc/crowdsec/online_api_credentials.yaml", &format!("{FIX}/crowdsec-capi-credentials.yaml"))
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
    let f = fake(0, &capi_config());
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
    assert!(!json.contains("crowdsec-capi-credentials") && !json.contains("fixture-not-a-secret"), "{json}");
}

#[test]
fn explicitly_disabled_switches_are_not_reported() {
    let capi = fixture("crowdsec-config-capi.json")
        .replace(r#""Community": null"#, r#""Community": false"#)
        .replace(r#""Blocklists": null"#, r#""Blocklists": false"#)
        .replace(r#""Sharing": null"#, r#""Sharing": false"#);
    let console = "share_custom: false\nshare_tainted: false # off\nshare_manual_decisions: false\nshare_context: false\n";
    assert_eq!(rules(&capi, Some(console)), ["crowdsec.central_api_enabled"]);
    let console_on = "share_custom: false\nshare_tainted: false\nshare_context: true\n";
    let ids = rules(&capi, Some(console_on));
    assert_eq!(ids, ["crowdsec.central_api_enabled", "crowdsec.console_sharing"]);
}

#[test]
fn console_keys_left_out_default_to_shared() {
    let capi = fixture("crowdsec-config-capi.json");
    let only_context = "share_manual_decisions: false\n";
    let f = adapters::check_crowdsec_config(&capi, REGISTERED, Some(only_context)).unwrap();
    let console = f.iter().find(|f| f.rule_id == "crowdsec.console_sharing").unwrap();
    assert_eq!(console.message, "console sharing enabled: share_custom, share_tainted");
}

#[test]
fn unregistered_online_client_is_local_only() {
    let capi = fixture("crowdsec-config-capi.json");
    for creds in ["", "url: https://api.crowdsec.net/\n", "login: m\npassword: \"\"\n"] {
        assert!(adapters::check_crowdsec_config(&capi, Some(creds), None).unwrap().is_empty(), "{creds:?}");
    }
    for creds in [
        r#"{"url": "https://api.crowdsec.net/", "login": "m", "password": "p"}"#,
        "{login: m, password: p}",
        "\"login\": m\n\"password\": p\n",
    ] {
        assert_eq!(adapters::check_crowdsec_config(&capi, Some(creds), None).unwrap().len(), 5, "{creds:?}");
    }
    assert_eq!(adapters::check_crowdsec_config(&capi, None, None).unwrap().len(), 5);
    for creds in [r#"{"login": "m", "password": null}"#, "login: m\npassword: ~\n", "login: m\npassword:\n"] {
        assert!(adapters::check_crowdsec_config(&capi, Some(creds), None).unwrap().is_empty(), "{creds:?}");
    }
    let null_console = r#"{"share_custom": null, "share_tainted": false}"#;
    let f = adapters::check_crowdsec_config(&capi, REGISTERED, Some(null_console)).unwrap();
    assert_eq!(f.last().unwrap().message, "console sharing enabled: share_custom");
    let json_console = r#"{"share_custom": false, "share_tainted": false, "share_context": true}"#;
    let ids = rules(&capi, Some(json_console));
    assert!(ids.contains(&"crowdsec.console_sharing".to_string()), "{ids:?}");
}

#[test]
fn online_client_without_credentials_is_local_only() {
    let no_creds = fixture("crowdsec-config-capi.json").replace("/etc/crowdsec/online_api_credentials.yaml", "");
    assert!(rules(&no_creds, None).is_empty());
    let yaml_keys = r#"{"api":{"server":{"online_client":{"credentials_path":"/etc/crowdsec/online_api_credentials.yaml","sharing":false,"pull":{"community":false,"blocklists":true}}}}}"#;
    assert_eq!(
        rules(yaml_keys, Some("share_custom: false\nshare_tainted: false\n")),
        ["crowdsec.central_api_enabled", "crowdsec.external_blocklists"]
    );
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
