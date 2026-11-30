//! Scanner adapters. Each returns a `ScanResult`; a missing or failing tool
//! gives `not_scanned` / `failed`, never an empty "clean" result.
//!
//! Commands run with argument arrays (no shell), a cleared environment except
//! PATH/HOME, and flags that keep the tools offline.

use crate::posture::ScanResult;
use dsa_core::detection::{self, fingerprint, Finding, Listener};
use dsa_core::secrets::redact_secret_like;
use dsa_core::Severity;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::{Command, Output};

pub trait Runner {
    fn find(&self, bin: &str) -> Option<PathBuf>;
    fn run(&self, bin: &Path, args: &[&str], cwd: &Path) -> std::io::Result<Output>;
}

/// Real process runner. Only PATH and HOME are passed through, so tool
/// settings such as BETTERLEAKS_VALIDATE cannot turn on network checks.
pub struct System;

impl Runner for System {
    fn find(&self, bin: &str) -> Option<PathBuf> {
        let path = std::env::var_os("PATH")?;
        std::env::split_paths(&path).map(|d| d.join(bin)).find(|p| p.is_file())
    }

    fn run(&self, bin: &Path, args: &[&str], cwd: &Path) -> std::io::Result<Output> {
        let mut c = Command::new(bin);
        c.args(args).current_dir(cwd).env_clear();
        for k in ["PATH", "HOME"] {
            if let Some(v) = std::env::var_os(k) {
                c.env(k, v);
            }
        }
        c.output()
    }
}

fn clean(text: &str, max: usize) -> String {
    let t = redact_secret_like(text.trim());
    t.chars().take(max).collect()
}

fn relative(root: &Path, p: &str) -> String {
    let path = Path::new(p);
    path.strip_prefix(root).map(|r| r.display().to_string()).unwrap_or_else(|_| p.to_string())
}

fn version(runner: &dyn Runner, bin: &Path, root: &Path) -> Option<String> {
    let out = runner.run(bin, &["--version"], root).ok()?;
    out.status.success().then(|| clean(&String::from_utf8_lossy(&out.stdout), 80))
}

/// Parses Betterleaks JSON or JSONL findings. Only rule, location,
/// description and the scanner's value fingerprint are kept.
pub fn parse_betterleaks(root: &Path, stdout: &str) -> Result<Vec<Finding>, String> {
    let trimmed = stdout.trim();
    let items: Vec<Value> = if trimmed.is_empty() {
        vec![]
    } else if trimmed.starts_with('[') {
        serde_json::from_str(trimmed).map_err(|e| e.to_string())?
    } else {
        trimmed
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(serde_json::from_str)
            .collect::<Result<_, _>>()
            .map_err(|e| e.to_string())?
    };
    Ok(items
        .iter()
        // JSONL wraps each finding as {"schema_version", "finding"}; records
        // without a rule (summaries) are not findings.
        .map(|item| if item.get("finding").is_some() { &item["finding"] } else { item })
        .filter(|f| f["rule_id"].as_str().is_some())
        .map(|f| {
            let rule = f["rule_id"].as_str().unwrap_or("unknown");
            let path = relative(root, f["location"]["path"].as_str().unwrap_or(""));
            let line = f["location"]["start_line"].as_u64().map(|l| l as u32);
            let severity = match f["confidence"].as_str() {
                Some("low") => Severity::Medium,
                _ => Severity::High,
            };
            let fp = f["match"]["fingerprint"]
                .as_str()
                .map(|s| s.trim_start_matches("hmac-sha256:").chars().take(16).collect())
                .unwrap_or_else(|| fingerprint(rule, &path, &line.unwrap_or(0).to_string()));
            Finding {
                rule_id: format!("betterleaks.{}", clean(rule, 80)),
                source: "betterleaks".into(),
                severity,
                target: path,
                line,
                message: clean(f["description"].as_str().unwrap_or("secret detected"), 200),
                fingerprint: fp,
            }
        })
        .collect())
}

pub fn betterleaks(runner: &dyn Runner, root: &Path) -> ScanResult {
    let target = root.display().to_string();
    let Some(bin) = runner.find("betterleaks") else {
        return ScanResult::not_scanned("betterleaks", &target, "betterleaks not installed");
    };
    let v = version(runner, &bin, root);
    let root_s = root.to_string_lossy();
    match runner.run(
        &bin,
        &["fs", "--no-banner", "--redact", "--jsonl", "--output", "-", "--exit-code", "0", &root_s],
        root,
    ) {
        Ok(out) if out.status.success() => match parse_betterleaks(root, &String::from_utf8_lossy(&out.stdout)) {
            Ok(f) => ScanResult::scanned("betterleaks", &target, f, v),
            Err(_) => ScanResult::failed("betterleaks", &target, "unreadable betterleaks output"),
        },
        Ok(out) => ScanResult::failed("betterleaks", &target, &format!("betterleaks exited with {}", out.status)),
        Err(e) => ScanResult::failed("betterleaks", &target, &e.to_string()),
    }
}

pub fn parse_ast_grep(root: &Path, stdout: &str) -> Result<Vec<Finding>, String> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() {
        return Ok(vec![]);
    }
    let items: Vec<Value> = serde_json::from_str(trimmed).map_err(|e| e.to_string())?;
    Ok(items
        .iter()
        .map(|m| {
            let rule = m["ruleId"].as_str().unwrap_or("unknown");
            let path = relative(root, m["file"].as_str().unwrap_or(""));
            let line = m["range"]["start"]["line"].as_u64().map(|l| l as u32 + 1);
            let severity = match m["severity"].as_str() {
                Some("error") => Severity::High,
                Some("warning") => Severity::Medium,
                Some("info") => Severity::Low,
                _ => Severity::Info,
            };
            Finding {
                rule_id: format!("ast_grep.{}", clean(rule, 80)),
                source: "ast_grep".into(),
                severity,
                target: path.clone(),
                line,
                message: clean(m["message"].as_str().unwrap_or(rule), 200),
                fingerprint: fingerprint(rule, &path, &line.unwrap_or(0).to_string()),
            }
        })
        .collect())
}

/// `/usr/bin/sg` is often shadow-utils, so only `ast-grep` is used and its
/// `--version` must name ast-grep.
pub fn ast_grep(runner: &dyn Runner, root: &Path, rules: &Path) -> ScanResult {
    let target = root.display().to_string();
    let Some(bin) = runner.find("ast-grep") else {
        return ScanResult::not_scanned("ast_grep", &target, "ast-grep not installed");
    };
    let v = version(runner, &bin, root);
    if !v.as_deref().is_some_and(|s| s.starts_with("ast-grep")) {
        return ScanResult::failed("ast_grep", &target, "ast-grep binary did not identify itself");
    }
    let config = rules.join("sgconfig.yml");
    let (config_s, root_s) = (config.to_string_lossy(), root.to_string_lossy());
    match runner.run(&bin, &["scan", "--config", &config_s, "--json=compact", &root_s], root) {
        Ok(out) if out.status.code().is_some_and(|c| c == 0 || c == 1) => match parse_ast_grep(root, &String::from_utf8_lossy(&out.stdout)) {
            Ok(f) => ScanResult::scanned("ast_grep", &target, f, v),
            Err(_) => ScanResult::failed("ast_grep", &target, "unreadable ast-grep output"),
        },
        Ok(out) => ScanResult::failed("ast_grep", &target, &format!("ast-grep exited with {}", out.status)),
        Err(e) => ScanResult::failed("ast_grep", &target, &e.to_string()),
    }
}

pub fn parse_crowdsec_alerts(stdout: &str) -> Result<Vec<Finding>, String> {
    let trimmed = stdout.trim();
    if trimmed.is_empty() || trimmed == "null" {
        return Ok(vec![]);
    }
    let items: Vec<Value> = serde_json::from_str(trimmed).map_err(|e| e.to_string())?;
    Ok(items
        .iter()
        .map(|a| {
            let scenario = a["scenario"].as_str().unwrap_or("unknown");
            let src = a["source"]["value"].as_str().or(a["source"]["ip"].as_str()).unwrap_or("unknown");
            let id = a["id"].to_string();
            Finding {
                rule_id: format!("crowdsec.{}", clean(scenario, 120)),
                source: "crowdsec".into(),
                severity: Severity::Medium,
                target: clean(src, 80),
                line: None,
                message: format!("{} events", a["events_count"].as_u64().unwrap_or(0)),
                fingerprint: fingerprint(scenario, src, &id),
            }
        })
        .collect())
}

/// Reads alerts from a local CrowdSec through `cscli`; never enrols or
/// talks to the central API.
pub fn crowdsec(runner: &dyn Runner, root: &Path) -> ScanResult {
    let target = "local crowdsec".to_string();
    let Some(bin) = runner.find("cscli") else {
        return ScanResult::not_scanned("crowdsec", &target, "cscli not installed");
    };
    match runner.run(&bin, &["alerts", "list", "-o", "json", "--limit", "100"], root) {
        Ok(out) if out.status.success() => match parse_crowdsec_alerts(&String::from_utf8_lossy(&out.stdout)) {
            Ok(f) => ScanResult::scanned("crowdsec", &target, f, None),
            Err(_) => ScanResult::failed("crowdsec", &target, "unreadable cscli output"),
        },
        Ok(_) => ScanResult::failed("crowdsec", &target, "cscli could not reach the local API"),
        Err(e) => ScanResult::failed("crowdsec", &target, &e.to_string()),
    }
}

const CROWDSEC_CONFIG: &str = "local crowdsec config";

/// Looks up a `cscli config show -o json` key, which is the Go field name;
/// the YAML name is accepted too.
fn cs_key<'a>(v: &'a Value, go: &str, yaml: &str) -> &'a Value {
    if v.get(go).is_some() {
        &v[go]
    } else {
        &v[yaml]
    }
}

fn cs_finding(rule: &str, severity: Severity, message: &str) -> Finding {
    let rule_id = format!("crowdsec.{rule}");
    Finding {
        fingerprint: fingerprint(&rule_id, CROWDSEC_CONFIG, ""),
        rule_id,
        source: "crowdsec".into(),
        severity,
        target: CROWDSEC_CONFIG.into(),
        line: None,
        message: message.into(),
    }
}

const CROWDSEC_CONSOLE_DEFAULT: &str = "/etc/crowdsec/console.yaml";

/// Value of a top-level key in a flat YAML file: block `key: value` lines,
/// or a JSON object (YAML accepts both).
fn yaml_value(text: &str, key: &str) -> Option<String> {
    if let Ok(Value::Object(m)) = serde_json::from_str(text.trim()) {
        return m
            .get(key)
            .filter(|v| !v.is_null())
            .map(|v| v.as_str().map_or_else(|| v.to_string(), String::from));
    }
    let v = text.lines().find_map(|l| {
        let l = l.split(" #").next().unwrap_or("");
        let (k, v) = l.split_once(':')?;
        (k.trim().trim_matches(['"', '\'']) == key).then(|| v.trim())
    })?;
    (!matches!(v, "" | "~" | "null" | "Null" | "NULL")).then(|| v.trim_matches(['"', '\'']).to_string())
}

/// True when every line is blank, a comment or a plain `key: value`, so
/// `yaml_value` reads the file fully.
fn flat_yaml(text: &str) -> bool {
    serde_json::from_str::<Value>(text.trim()).is_ok_and(|v| v.is_object())
        || text.lines().all(|l| {
            let l = l.split(" #").next().unwrap_or("").trim();
            l.is_empty() || l.starts_with('#') || l.split_once(':').is_some_and(|(k, _)| !k.trim().is_empty() && !k.contains(['{', '[', ' ']))
        })
}

/// CrowdSec only talks to the Central API once registered: an empty
/// credentials file, or one without login and password, means it never
/// starts the online client. An unreadable or unparsed file counts as
/// registered.
fn capi_registered(creds_yaml: Option<&str>) -> bool {
    creds_yaml.is_none_or(|t| !flat_yaml(t) || ["login", "password"].iter().all(|k| yaml_value(t, k).is_some_and(|v| !v.is_empty())))
}

/// Console options in effect; like CrowdSec, a missing file or key means
/// custom and tainted scenarios are shared, manual decisions and context not.
fn console_options(console_yaml: Option<&str>) -> Vec<&'static str> {
    [
        ("share_custom", true),
        ("share_tainted", true),
        ("share_manual_decisions", false),
        ("share_context", false),
    ]
    .into_iter()
    .filter(|(opt, default)| match console_yaml.and_then(|t| yaml_value(t, opt)) {
        Some(v) => v.eq_ignore_ascii_case("true"),
        None => *default,
    })
    .map(|(opt, _)| opt)
    .collect()
}

/// Checks that CrowdSec stays local-only: not registered with the Central API
/// (which console enrolment needs), no signal sharing, no community or console
/// blocklists, no console sharing. Unset CAPI switches default to on.
pub fn check_crowdsec_config(config_json: &str, creds_yaml: Option<&str>, console_yaml: Option<&str>) -> Result<Vec<Finding>, String> {
    let cfg: Value = serde_json::from_str(config_json.trim()).map_err(|e| e.to_string())?;
    let server = cs_key(cs_key(&cfg, "API", "api"), "Server", "server");
    if server.is_null() {
        return Ok(vec![]);
    }
    let online = cs_key(server, "OnlineClient", "online_client");
    let creds = cs_key(online, "CredentialsFilePath", "credentials_path").as_str().unwrap_or("");
    if online.is_null() || creds.trim().is_empty() || !capi_registered(creds_yaml) {
        return Ok(vec![]);
    }
    let on = |v: &Value| v.as_bool().unwrap_or(true);
    let pull = cs_key(online, "PullConfig", "pull");
    let mut out = vec![cs_finding(
        "central_api_enabled",
        Severity::High,
        "registered with the Central API (online_client); console enrolment is possible",
    )];
    if on(cs_key(online, "Sharing", "sharing")) {
        out.push(cs_finding("signal_sharing", Severity::High, "alerts are shared with the Central API"));
    }
    if on(cs_key(pull, "Community", "community")) {
        out.push(cs_finding("community_blocklist", Severity::Medium, "community blocklist is pulled"));
    }
    if on(cs_key(pull, "Blocklists", "blocklists")) {
        out.push(cs_finding("external_blocklists", Severity::Medium, "console blocklists are pulled"));
    }
    let opts = console_options(console_yaml);
    if !opts.is_empty() {
        out.push(cs_finding(
            "console_sharing",
            Severity::High,
            &format!("console sharing enabled: {}", opts.join(", ")),
        ));
    }
    Ok(out)
}

/// Reads the local CrowdSec configuration through `cscli config show` (no
/// network call) and reports anything that is not local-only.
pub fn crowdsec_local_only(runner: &dyn Runner, root: &Path) -> ScanResult {
    let Some(bin) = runner.find("cscli") else {
        return ScanResult::not_scanned("crowdsec", CROWDSEC_CONFIG, "cscli not installed");
    };
    let out = match runner.run(&bin, &["config", "show", "-o", "json"], root) {
        Ok(out) if out.status.success() => out,
        Ok(_) => return ScanResult::failed("crowdsec", CROWDSEC_CONFIG, "cscli could not read its config"),
        Err(e) => return ScanResult::failed("crowdsec", CROWDSEC_CONFIG, &e.to_string()),
    };
    let stdout = String::from_utf8_lossy(&out.stdout);
    let cfg = serde_json::from_str::<Value>(stdout.trim()).unwrap_or(Value::Null);
    let server = cs_key(cs_key(&cfg, "API", "api"), "Server", "server");
    let path = |v: &Value| v.as_str().filter(|p| !p.trim().is_empty()).map(PathBuf::from);
    let online = cs_key(server, "OnlineClient", "online_client");
    let creds = path(cs_key(online, "CredentialsFilePath", "credentials_path")).and_then(|p| std::fs::read_to_string(p).ok());
    let console_path = path(cs_key(server, "ConsoleConfigPath", "console_path")).unwrap_or_else(|| PathBuf::from(CROWDSEC_CONSOLE_DEFAULT));
    let console = std::fs::read_to_string(console_path).ok();
    match check_crowdsec_config(&stdout, creds.as_deref(), console.as_deref()) {
        Ok(f) => ScanResult::scanned("crowdsec", CROWDSEC_CONFIG, f, None),
        Err(_) => ScanResult::failed("crowdsec", CROWDSEC_CONFIG, "unreadable cscli config"),
    }
}

/// DevMoter rules that need only git and the OS.
pub fn devmoter_rules(runner: &dyn Runner, root: &Path, home_dirs: &[&str], listeners: Option<Vec<Listener>>) -> Vec<ScanResult> {
    let target = root.display().to_string();
    let mut out = Vec::new();
    match runner.find("git") {
        None => out.push(ScanResult::not_scanned("dsa_rule.git", &target, "git not installed")),
        Some(git) => {
            let toplevel = runner.run(&git, &["rev-parse", "--show-toplevel"], root).ok().filter(|o| o.status.success());
            let staged = runner
                .run(&git, &["diff", "--cached", "--name-only", "--diff-filter=ACMRT", "-z"], root)
                .ok()
                .filter(|o| o.status.success());
            match (toplevel, staged) {
                (Some(t), Some(s)) => {
                    let top = String::from_utf8_lossy(&t.stdout).trim().to_string();
                    let names = String::from_utf8_lossy(&s.stdout).to_string();
                    let paths: Vec<&str> = names.split('\0').filter(|p| !p.is_empty()).collect();
                    let mut f = detection::check_staged_paths(&paths);
                    f.extend(detection::check_git_root(&top, home_dirs));
                    out.push(ScanResult::scanned("dsa_rule.git", &target, f, None));
                }
                _ => out.push(ScanResult::not_scanned("dsa_rule.git", &target, "not a git repository")),
            }
        }
    }
    match listeners {
        Some(l) => out.push(ScanResult::scanned(
            "dsa_rule.listeners",
            "local listeners",
            detection::check_listeners(&l, &[]),
            None,
        )),
        None => out.push(ScanResult::not_scanned(
            "dsa_rule.listeners",
            "local listeners",
            "listener table not readable on this OS",
        )),
    }
    out
}

const KNOWN_PORTS: &[(u16, &str)] = &[(8790, "home"), (5178, "home-dev"), (8787, "fast"), (8795, "security-agent")];

fn decode_addr(hex: &str) -> Option<(String, u16)> {
    let (ip, port) = hex.split_once(':')?;
    let port = u16::from_str_radix(port, 16).ok()?;
    let bytes: Vec<u8> = (0..ip.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&ip[i..i + 2], 16))
        .collect::<Result<_, _>>()
        .ok()?;
    let addr = match bytes.len() {
        4 => std::net::Ipv4Addr::new(bytes[3], bytes[2], bytes[1], bytes[0]).to_string(),
        16 => {
            let mut b = [0u8; 16];
            for (w, chunk) in bytes.chunks(4).enumerate() {
                for (i, v) in chunk.iter().rev().enumerate() {
                    b[w * 4 + i] = *v;
                }
            }
            let v6 = std::net::Ipv6Addr::from(b);
            match v6.to_ipv4_mapped() {
                Some(v4) => v4.to_string(),
                None => v6.to_string(),
            }
        }
        _ => return None,
    };
    Some((addr, port))
}

/// Listening TCP sockets from `/proc/net/tcp{,6}` text (Linux).
pub fn parse_proc_net_tcp(tables: &[&str]) -> Vec<Listener> {
    let mut out: Vec<Listener> = Vec::new();
    for table in tables {
        for line in table.lines().skip(1) {
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() < 4 || cols[3] != "0A" {
                continue;
            }
            if let Some((bind, port)) = decode_addr(cols[1]) {
                let module = KNOWN_PORTS
                    .iter()
                    .find(|(p, _)| *p == port)
                    .map(|(_, m)| (*m).to_string())
                    .unwrap_or_else(|| format!("port-{port}"));
                let bind = if bind == "::1" { "::1".into() } else { bind };
                let l = Listener { module, bind, port };
                if !out.contains(&l) {
                    out.push(l);
                }
            }
        }
    }
    out
}

pub fn system_listeners() -> Option<Vec<Listener>> {
    let v4 = std::fs::read_to_string("/proc/net/tcp").ok()?;
    let v6 = std::fs::read_to_string("/proc/net/tcp6").unwrap_or_default();
    Some(parse_proc_net_tcp(&[&v4, &v6]))
}
