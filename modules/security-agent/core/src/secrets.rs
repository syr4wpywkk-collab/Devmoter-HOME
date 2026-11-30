//! DSA-03 contracts: secret handles (never values), the Secret Broker policy
//! check, redaction for logs and AI context, and the local password generator.
//! Encryption at rest lives in `vault`.

use crate::crypto;
use crate::model::{Decision, DecisionReason, Principal};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

/// Broker lease limits shared with `packages/security-contracts`.
pub const BROKER_MAX_TTL_MS: u64 = 24 * 60 * 60 * 1000;
pub const BROKER_DEFAULT_TTL_MS: u64 = 60 * 60 * 1000;
pub const BROKER_MAX_USES: u32 = 1000;
pub const BROKER_MAX_ACTIVE: usize = 256;
pub const BROKER_MAX_FORWARD_BODY: usize = 16 * 1024 * 1024;
pub const BROKER_MAX_PURPOSE_CHARS: usize = 200;
pub const BROKER_MAX_DESTINATIONS: usize = 8;
pub const BROKER_MAX_OPERATIONS: usize = 8;
pub const BROKER_MAX_PATHS: usize = 16;
pub const BROKER_MAX_OPERATION_CHARS: usize = 64;
pub const BROKER_MAX_DESTINATION_CHARS: usize = 256;
pub const BROKER_MAX_PATH_CHARS: usize = 256;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SecretCategory {
    Password,
    AiApiKey,
    OauthToken,
    DatabaseCredential,
    McpCredential,
    GitCredential,
    ServiceCredential,
    EncryptionKey,
    RecoveryMaterial,
    UserDefined,
}

impl SecretCategory {
    pub const ALL: [SecretCategory; 10] = [
        Self::Password,
        Self::AiApiKey,
        Self::OauthToken,
        Self::DatabaseCredential,
        Self::McpCredential,
        Self::GitCredential,
        Self::ServiceCredential,
        Self::EncryptionKey,
        Self::RecoveryMaterial,
        Self::UserDefined,
    ];
}

/// What callers see of a secret: metadata and a reference, never the value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretHandle {
    pub id: String,
    pub category: SecretCategory,
    pub owner: Principal,
    pub created_at: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<u64>,
}

/// `https://api.example.com:443` style destination; matched exactly.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct Destination {
    pub scheme: String,
    pub host: String,
    pub port: u16,
}

impl Destination {
    pub fn parse(url: &str) -> Option<Self> {
        if url.bytes().any(|b| b.is_ascii_control() || b == b' ') {
            return None;
        }
        let (scheme, rest) = url.split_once("://")?;
        let scheme = scheme.to_ascii_lowercase();
        if scheme != "https" && scheme != "http" {
            return None;
        }
        let default = if scheme == "https" { 443 } else { 80 };
        let authority = rest.split(['/', '?', '#']).next()?;
        if authority.contains('@') || authority.is_empty() || authority.bytes().any(|b| b.is_ascii_control() || b == b' ') {
            return None;
        }
        // `[v6]` or `[v6]:port`; otherwise the last ':' separates the port.
        let (host, port) = if authority.starts_with('[') {
            let end = authority.find(']')?;
            let (h, rest) = authority.split_at(end + 1);
            match rest {
                "" => (h, default),
                r => (h, r.strip_prefix(':')?.parse().ok()?),
            }
        } else {
            if authority.matches(':').count() > 1 {
                return None;
            }
            match authority.rsplit_once(':') {
                Some((h, p)) => (h, p.parse().ok()?),
                None => (authority, default),
            }
        };
        if host.is_empty() || port == 0 {
            return None;
        }
        Some(Self {
            scheme,
            host: host.to_ascii_lowercase(),
            port,
        })
    }
}

/// One permitted use of a secret by one principal.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrokerLease {
    pub id: String,
    /// How the holder gets to use the value. Leases written before this field existed read
    /// as `Proxy`, so they lose plaintext delivery rather than gain it.
    #[serde(default)]
    pub delivery: Delivery,
    /// Where the Agent puts the value on a proxied request.
    #[serde(default)]
    pub inject: Inject,
    pub secret_id: String,
    pub holder: Principal,
    pub purpose: String,
    pub destinations: BTreeSet<Destination>,
    pub operations: BTreeSet<String>,
    /// Path prefixes on the destination a proxied request may name; empty allows any path.
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub paths: BTreeSet<String>,
    pub expires_at: u64,
    pub max_uses: u32,
    pub uses: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at: Option<u64>,
}

/// `Proxy`: the Agent makes the request itself and the holder never sees the value.
/// `Value`: the holder receives the plaintext (for a child process environment, say);
/// a human has to ask for it explicitly when granting the lease.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Delivery {
    #[default]
    Proxy,
    Value,
}

impl Delivery {
    pub const ALL: [Delivery; 2] = [Self::Proxy, Self::Value];
}

/// A fixed set of header shapes: the holder cannot steer the value into a header,
/// query string or body of its choosing.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Inject {
    /// `Authorization: Bearer <value>`
    #[default]
    Bearer,
    /// `x-api-key: <value>` (Anthropic)
    XApiKey,
    /// `x-goog-api-key: <value>` (Gemini)
    XGoogApiKey,
}

impl Inject {
    pub const ALL: [Inject; 3] = [Self::Bearer, Self::XApiKey, Self::XGoogApiKey];
}

impl Inject {
    pub fn header(self) -> &'static str {
        match self {
            Inject::Bearer => "authorization",
            Inject::XApiKey => "x-api-key",
            Inject::XGoogApiKey => "x-goog-api-key",
        }
    }

    pub fn header_value(self, value: &str) -> String {
        match self {
            Inject::Bearer => format!("Bearer {value}"),
            _ => value.to_string(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct BrokerRequest {
    pub holder: Principal,
    pub secret_id: String,
    pub purpose: String,
    pub destination: String,
    pub operation: String,
    pub now: u64,
}

impl BrokerLease {
    /// Checks a use and consumes budget on success. The adapter that then
    /// injects the credential is the only component that sees the value.
    pub fn authorize_use(&mut self, req: &BrokerRequest) -> Decision {
        let deny = |r| Decision::deny(r).with_policy("secret_broker");
        if self.revoked_at.is_some() {
            return deny(DecisionReason::GrantRevoked);
        }
        if req.now >= self.expires_at {
            return deny(DecisionReason::GrantExpired);
        }
        if req.holder != self.holder || req.secret_id != self.secret_id {
            return deny(DecisionReason::NoMatchingGrant);
        }
        let dest_ok = Destination::parse(&req.destination).is_some_and(|d| self.destinations.contains(&d));
        if req.purpose != self.purpose || !dest_ok || !self.operations.contains(&req.operation) {
            return deny(DecisionReason::ConditionMismatch);
        }
        if self.uses >= self.max_uses {
            return deny(DecisionReason::ConditionMismatch);
        }
        self.uses += 1;
        Decision::allow(&self.id).with_policy("secret_broker")
    }
}

const SECRET_PREFIXES: &[&str] = &[
    "sk-",
    "sk_live_",
    "sk_test_",
    "ghp_",
    "gho_",
    "ghs_",
    "ghu_",
    "github_pat_",
    "glpat-",
    "xoxb-",
    "xoxp-",
    "xapp-",
    "AKIA",
    "ASIA",
    "AIza",
    "dsacap_",
    "dsarec_",
    "dsasess_",
    "dsasvc_",
    "dsadev_",
    "dmb_",
];

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '+' | '/' | '=' | '.')
}

fn looks_high_entropy(tok: &str) -> bool {
    if tok.len() < 32 {
        return false;
    }
    let classes = [
        tok.chars().any(|c| c.is_ascii_lowercase()),
        tok.chars().any(|c| c.is_ascii_uppercase()),
        tok.chars().any(|c| c.is_ascii_digit()),
    ];
    let distinct: BTreeSet<char> = tok.chars().collect();
    let hexish = tok.chars().all(|c| c.is_ascii_hexdigit()) && tok.len() >= 40;
    (classes.iter().filter(|b| **b).count() >= 2 && distinct.len() >= 16) || hexish
}

/// Heuristic redaction for audit/log/AI-context text: known token prefixes,
/// PEM blocks, `password=`-style assignments and long high-entropy tokens.
pub fn redact_secret_like(text: &str) -> String {
    if text.contains("-----BEGIN") {
        return "[REDACTED:pem]".into();
    }
    let mut out = String::with_capacity(text.len());
    let mut token = String::new();
    let mut redact_next = false;
    let flush = |token: &mut String, out: &mut String, redact_next: &mut bool| {
        if token.is_empty() {
            return;
        }
        let lower = token.to_ascii_lowercase();
        let assignment = ["password=", "passwd=", "secret=", "token=", "api_key=", "apikey="]
            .iter()
            .find(|k| lower.starts_with(*k));
        if let Some(k) = assignment {
            out.push_str(&token[..k.len()]);
            out.push_str("[REDACTED]");
        } else if *redact_next || SECRET_PREFIXES.iter().any(|p| token.starts_with(p) && token.len() >= p.len() + 8) || looks_high_entropy(token) {
            out.push_str("[REDACTED]");
        } else {
            out.push_str(token);
        }
        *redact_next = matches!(lower.as_str(), "bearer" | "basic");
        token.clear();
    };
    for c in text.chars() {
        if is_token_char(c) {
            token.push(c);
        } else {
            flush(&mut token, &mut out, &mut redact_next);
            out.push(c);
        }
    }
    flush(&mut token, &mut out, &mut redact_next);
    out
}

/// Refuses text bound for an AI model that contains a known secret value or
/// anything secret-shaped.
pub fn guard_ai_context(text: &str, known_secrets: &[&str]) -> Result<(), &'static str> {
    if known_secrets.iter().any(|s| s.len() >= 6 && text.contains(s)) {
        return Err("known secret value in AI context");
    }
    if redact_secret_like(text) != text {
        return Err("secret-like value in AI context");
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PasswordPolicy {
    pub length: usize,
    pub lowercase: bool,
    pub uppercase: bool,
    pub digits: bool,
    pub symbols: bool,
}

impl Default for PasswordPolicy {
    fn default() -> Self {
        Self {
            length: 24,
            lowercase: true,
            uppercase: true,
            digits: true,
            symbols: true,
        }
    }
}

const LOWER: &str = "abcdefghijkmnopqrstuvwxyz";
const UPPER: &str = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const DIGITS: &str = "23456789";
const SYMBOLS: &str = "!#$%&*+-=?@^_~";

/// OS CSPRNG password with at least one character of each selected class.
/// Never stored by this function.
pub fn generate_password(p: PasswordPolicy) -> Result<String, String> {
    let sets: Vec<&str> = [(p.lowercase, LOWER), (p.uppercase, UPPER), (p.digits, DIGITS), (p.symbols, SYMBOLS)]
        .into_iter()
        .filter_map(|(on, s)| on.then_some(s))
        .collect();
    if sets.is_empty() {
        return Err("select at least one character class".into());
    }
    if p.length < 12.max(sets.len()) || p.length > 256 {
        return Err("length must be between 12 and 256".into());
    }
    let all: Vec<char> = sets.concat().chars().collect();
    loop {
        let mut out = String::with_capacity(p.length);
        for _ in 0..p.length {
            out.push(all[crypto::random_below(all.len() as u32).map_err(|e| e.to_string())? as usize]);
        }
        if sets.iter().all(|s| out.chars().any(|c| s.contains(c))) {
            return Ok(out);
        }
    }
}

pub fn generate_passphrase(words: &[&str], count: usize, separator: &str) -> Result<String, String> {
    if words.len() < 1024 {
        return Err("word list too small".into());
    }
    if !(4..=20).contains(&count) {
        return Err("word count must be between 4 and 20".into());
    }
    let mut out = Vec::with_capacity(count);
    for _ in 0..count {
        out.push(words[crypto::random_below(words.len() as u32).map_err(|e| e.to_string())? as usize]);
    }
    Ok(out.join(separator))
}

/// Entropy in bits of a uniformly generated secret.
pub fn entropy_bits(alphabet: usize, symbols: usize) -> f64 {
    symbols as f64 * (alphabet as f64).log2()
}
