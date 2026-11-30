//! DSA-04 passkeys: WebAuthn Level 2 registration and assertion checks,
//! offline and deterministic. Attestation is not trusted (`"none"` is
//! requested): a passkey proves possession of its private key plus user
//! verification (biometric or PIN), which is what sign-in needs.
//!
//! Where a browser offers WebAuthn at all: a secure context, i.e. `https://`
//! with a certificate it trusts, or `http://localhost` / `http://*.localhost`.
//! The RP ID must be a domain name equal to or a parent of the origin's host;
//! an IP address (`127.0.0.1`, `192.168.x.y`) is never a valid RP ID, and
//! plain `http://` on a private-network address is not a secure context.

use crate::crypto::{constant_time_eq, random_bytes};
use base64::alphabet::URL_SAFE;
use base64::engine::general_purpose::GeneralPurposeConfig;
use base64::engine::{DecodePaddingMode, GeneralPurpose};
use base64::Engine;
use ciborium::Value as Cbor;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

const B64: GeneralPurpose = GeneralPurpose::new(
    &URL_SAFE,
    GeneralPurposeConfig::new()
        .with_encode_padding(false)
        .with_decode_padding_mode(DecodePaddingMode::Indifferent),
);

pub const ES256: i64 = -7;
pub const EDDSA: i64 = -8;
const MAX_INPUT: usize = 16 * 1024;

const FLAG_UP: u8 = 0x01;
const FLAG_UV: u8 = 0x04;
const FLAG_BE: u8 = 0x08;
const FLAG_BS: u8 = 0x10;
const FLAG_AT: u8 = 0x40;

pub fn b64url(bytes: &[u8]) -> String {
    B64.encode(bytes)
}

pub fn b64url_decode(s: &str) -> Option<Vec<u8>> {
    (s.len() <= MAX_INPUT * 2).then(|| B64.decode(s).ok()).flatten()
}

/// A fresh 32-byte challenge, base64url.
pub fn challenge() -> Result<String, String> {
    Ok(b64url(&random_bytes::<32>().map_err(|e| e.to_string())?))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WebauthnError {
    Malformed,
    WrongType,
    ChallengeMismatch,
    OriginNotAllowed,
    CrossOrigin,
    RpIdMismatch,
    UserNotPresent,
    UserNotVerified,
    UnsupportedAlgorithm,
    BadSignature,
    CounterRegressed,
}

impl WebauthnError {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Malformed => "malformed",
            Self::WrongType => "wrong_type",
            Self::ChallengeMismatch => "challenge_mismatch",
            Self::OriginNotAllowed => "origin_not_allowed",
            Self::CrossOrigin => "cross_origin",
            Self::RpIdMismatch => "rp_id_mismatch",
            Self::UserNotPresent => "user_not_present",
            Self::UserNotVerified => "user_not_verified",
            Self::UnsupportedAlgorithm => "unsupported_algorithm",
            Self::BadSignature => "bad_signature",
            Self::CounterRegressed => "counter_regressed",
        }
    }
}

/// The relying party: one RP ID and the exact origins HOME is served on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RelyingParty {
    pub id: String,
    pub origins: Vec<String>,
}

fn valid_domain(d: &str) -> bool {
    !d.is_empty()
        && d.len() <= 253
        && d.split('.').all(|l| {
            (1..=63).contains(&l.len())
                && l.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
                && !l.starts_with('-')
                && !l.ends_with('-')
        })
        // An IP address is never an RP ID (all-numeric last label covers IPv4; ':' cannot pass).
        && !d.rsplit('.').next().is_some_and(|l| l.bytes().all(|b| b.is_ascii_digit()))
}

/// `scheme://host[:port]` with nothing after it; returns (scheme, host).
fn split_origin(o: &str) -> Option<(&str, &str)> {
    let (scheme, rest) = o.split_once("://")?;
    let host = match rest.rsplit_once(':') {
        Some((h, p)) if !p.is_empty() && p.len() <= 5 && p.bytes().all(|b| b.is_ascii_digit()) => h,
        _ => rest,
    };
    (!host.is_empty() && !rest.contains(['/', '?', '#', '@'])).then_some((scheme, host))
}

impl RelyingParty {
    /// Refuses a combination no browser would allow, so a misconfiguration
    /// shows up as "passkeys unavailable" instead of failing in the browser.
    pub fn new(id: &str, origins: &[String]) -> Result<Self, String> {
        let id = id.trim().to_ascii_lowercase();
        if !valid_domain(&id) {
            return Err(format!("RP ID {id:?} must be a domain name (an IP address cannot be one)"));
        }
        if origins.is_empty() {
            return Err("no passkey origins configured".into());
        }
        let mut out = Vec::new();
        for o in origins {
            let o = o.trim().trim_end_matches('/').to_ascii_lowercase();
            let Some((scheme, host)) = split_origin(&o) else {
                return Err(format!("origin {o:?} must be scheme://host[:port]"));
            };
            let localhost = host == "localhost" || host.ends_with(".localhost");
            if !(scheme == "https" || (scheme == "http" && localhost)) {
                return Err(format!("origin {o:?} is not a secure context: use https, or http only on localhost"));
            }
            if host != id && !host.ends_with(&format!(".{id}")) {
                return Err(format!("origin {o:?} is not on RP ID {id:?}"));
            }
            // Browsers serialize the origin without its scheme's default port.
            let o = match (scheme, o.rsplit_once(':')) {
                ("https", Some((h, "443"))) | ("http", Some((h, "80"))) => h.to_string(),
                _ => o,
            };
            out.push(o);
        }
        Ok(Self { id, origins: out })
    }

    fn rp_hash(&self) -> [u8; 32] {
        Sha256::digest(self.id.as_bytes()).into()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicKey {
    /// COSE algorithm: -7 ES256 (SEC1 uncompressed point) or -8 EdDSA (32 bytes).
    pub alg: i64,
    /// base64url key bytes.
    pub key: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Registered {
    pub credential_id: String,
    pub public_key: PublicKey,
    pub sign_count: u32,
    pub aaguid: [u8; 16],
    pub backup_eligible: bool,
    pub backed_up: bool,
}

#[derive(Deserialize)]
struct ClientData {
    #[serde(rename = "type")]
    kind: String,
    challenge: String,
    origin: String,
    #[serde(default, rename = "crossOrigin")]
    cross_origin: Option<bool>,
}

fn decode(s: &str) -> Result<Vec<u8>, WebauthnError> {
    b64url_decode(s).filter(|b| b.len() <= MAX_INPUT).ok_or(WebauthnError::Malformed)
}

/// The challenge a `clientDataJSON` answers, to find the pending ceremony.
pub fn client_challenge(client_data: &str) -> Option<String> {
    let raw = decode(client_data).ok()?;
    serde_json::from_slice::<ClientData>(&raw).ok().map(|c| c.challenge)
}

fn check_client(rp: &RelyingParty, client_data: &str, kind: &str, challenge: &str) -> Result<Vec<u8>, WebauthnError> {
    let raw = decode(client_data)?;
    let c: ClientData = serde_json::from_slice(&raw).map_err(|_| WebauthnError::Malformed)?;
    if c.kind != kind {
        return Err(WebauthnError::WrongType);
    }
    if !constant_time_eq(c.challenge.as_bytes(), challenge.as_bytes()) {
        return Err(WebauthnError::ChallengeMismatch);
    }
    if !rp.origins.contains(&c.origin) {
        return Err(WebauthnError::OriginNotAllowed);
    }
    if c.cross_origin == Some(true) {
        return Err(WebauthnError::CrossOrigin);
    }
    Ok(raw)
}

struct AuthData<'a> {
    flags: u8,
    sign_count: u32,
    attested: &'a [u8],
}

fn check_auth_data<'a>(rp: &RelyingParty, a: &'a [u8]) -> Result<AuthData<'a>, WebauthnError> {
    if a.len() < 37 {
        return Err(WebauthnError::Malformed);
    }
    if !constant_time_eq(&a[..32], &rp.rp_hash()) {
        return Err(WebauthnError::RpIdMismatch);
    }
    let flags = a[32];
    if flags & FLAG_UP == 0 {
        return Err(WebauthnError::UserNotPresent);
    }
    if flags & FLAG_UV == 0 {
        return Err(WebauthnError::UserNotVerified);
    }
    Ok(AuthData {
        flags,
        sign_count: u32::from_be_bytes([a[33], a[34], a[35], a[36]]),
        attested: &a[37..],
    })
}

fn cbor_map_get<'a>(m: &'a [(Cbor, Cbor)], key: &Cbor) -> Option<&'a Cbor> {
    m.iter().find(|(k, _)| k == key).map(|(_, v)| v)
}

fn int(i: i64) -> Cbor {
    Cbor::Integer(i.into())
}

fn cose_key(v: &Cbor) -> Result<PublicKey, WebauthnError> {
    let m = v.as_map().ok_or(WebauthnError::Malformed)?;
    let get_int = |k: i64| -> Option<i128> { cbor_map_get(m, &int(k)).and_then(Cbor::as_integer).map(i128::from) };
    let get_bytes = |k: i64| -> Option<&Vec<u8>> { cbor_map_get(m, &int(k)).and_then(Cbor::as_bytes) };
    match (get_int(1), get_int(3), get_int(-1)) {
        (Some(2), Some(-7), Some(1)) => {
            let (Some(x), Some(y)) = (get_bytes(-2), get_bytes(-3)) else {
                return Err(WebauthnError::Malformed);
            };
            if x.len() != 32 || y.len() != 32 {
                return Err(WebauthnError::Malformed);
            }
            let point = [&[0x04][..], x, y].concat();
            p256::ecdsa::VerifyingKey::from_sec1_bytes(&point).map_err(|_| WebauthnError::Malformed)?;
            Ok(PublicKey {
                alg: ES256,
                key: b64url(&point),
            })
        }
        (Some(1), Some(-8), Some(6)) => {
            let x: [u8; 32] = get_bytes(-2).and_then(|x| x.as_slice().try_into().ok()).ok_or(WebauthnError::Malformed)?;
            ed25519_dalek::VerifyingKey::from_bytes(&x).map_err(|_| WebauthnError::Malformed)?;
            Ok(PublicKey { alg: EDDSA, key: b64url(&x) })
        }
        _ => Err(WebauthnError::UnsupportedAlgorithm),
    }
}

/// Checks a `navigator.credentials.create()` result for `challenge`.
/// `credential_id` is the base64url `rawId` the browser reported.
pub fn verify_registration(
    rp: &RelyingParty,
    challenge: &str,
    credential_id: &str,
    client_data: &str,
    attestation_object: &str,
) -> Result<Registered, WebauthnError> {
    check_client(rp, client_data, "webauthn.create", challenge)?;
    let att: Cbor = ciborium::de::from_reader(decode(attestation_object)?.as_slice()).map_err(|_| WebauthnError::Malformed)?;
    let m = att.as_map().ok_or(WebauthnError::Malformed)?;
    let auth = cbor_map_get(m, &Cbor::Text("authData".into()))
        .and_then(Cbor::as_bytes)
        .ok_or(WebauthnError::Malformed)?;
    let a = check_auth_data(rp, auth)?;
    if a.flags & FLAG_AT == 0 || a.attested.len() < 18 {
        return Err(WebauthnError::Malformed);
    }
    let aaguid: [u8; 16] = a.attested[..16].try_into().map_err(|_| WebauthnError::Malformed)?;
    let n = u16::from_be_bytes([a.attested[16], a.attested[17]]) as usize;
    if n == 0 || n > 1023 || a.attested.len() < 18 + n {
        return Err(WebauthnError::Malformed);
    }
    let id = &a.attested[18..18 + n];
    if decode(credential_id)? != id {
        return Err(WebauthnError::Malformed);
    }
    let key: Cbor = ciborium::de::from_reader(&a.attested[18 + n..]).map_err(|_| WebauthnError::Malformed)?;
    Ok(Registered {
        credential_id: b64url(id),
        public_key: cose_key(&key)?,
        sign_count: a.sign_count,
        aaguid,
        backup_eligible: a.flags & FLAG_BE != 0,
        backed_up: a.flags & FLAG_BS != 0,
    })
}

/// Checks a `navigator.credentials.get()` result against the stored key,
/// returning the new signature counter.
pub fn verify_assertion(
    rp: &RelyingParty,
    challenge: &str,
    key: &PublicKey,
    stored_count: u32,
    client_data: &str,
    authenticator_data: &str,
    signature: &str,
) -> Result<u32, WebauthnError> {
    let client = check_client(rp, client_data, "webauthn.get", challenge)?;
    let auth = decode(authenticator_data)?;
    let a = check_auth_data(rp, &auth)?;
    let sig = decode(signature)?;
    let msg = [auth.as_slice(), &Sha256::digest(&client)].concat();
    let raw = decode(&key.key)?;
    let ok = match key.alg {
        ES256 => {
            use p256::ecdsa::signature::Verifier;
            let k = p256::ecdsa::VerifyingKey::from_sec1_bytes(&raw).map_err(|_| WebauthnError::Malformed)?;
            p256::ecdsa::Signature::from_der(&sig).is_ok_and(|s| k.verify(&msg, &s).is_ok())
        }
        EDDSA => {
            let k: [u8; 32] = raw.as_slice().try_into().map_err(|_| WebauthnError::Malformed)?;
            let k = ed25519_dalek::VerifyingKey::from_bytes(&k).map_err(|_| WebauthnError::Malformed)?;
            ed25519_dalek::Signature::from_slice(&sig).is_ok_and(|s| k.verify_strict(&msg, &s).is_ok())
        }
        _ => return Err(WebauthnError::UnsupportedAlgorithm),
    };
    if !ok {
        return Err(WebauthnError::BadSignature);
    }
    // Counters are optional (synced passkeys report 0); one that moves must only grow,
    // otherwise two copies of the private key are in use.
    if (a.sign_count != 0 || stored_count != 0) && a.sign_count <= stored_count {
        return Err(WebauthnError::CounterRegressed);
    }
    Ok(a.sign_count)
}
