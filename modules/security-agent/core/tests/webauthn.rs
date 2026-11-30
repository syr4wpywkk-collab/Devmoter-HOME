use ciborium::Value as Cbor;
use dsa_core::webauthn::*;
use p256::ecdsa::signature::Signer;
use sha2::{Digest, Sha256};

const ORIGIN: &str = "http://localhost:8790";

fn rp() -> RelyingParty {
    RelyingParty::new("localhost", &[ORIGIN.into()]).unwrap()
}

fn client(kind: &str, challenge: &str, origin: &str) -> String {
    b64url(
        serde_json::json!({ "type": kind, "challenge": challenge, "origin": origin, "crossOrigin": false })
            .to_string()
            .as_bytes(),
    )
}

fn auth_data(rp_id: &str, flags: u8, count: u32, attested: &[u8]) -> Vec<u8> {
    let mut a = Sha256::digest(rp_id.as_bytes()).to_vec();
    a.push(flags);
    a.extend(count.to_be_bytes());
    a.extend(attested);
    a
}

fn cbor(v: &Cbor) -> Vec<u8> {
    let mut out = Vec::new();
    ciborium::ser::into_writer(v, &mut out).unwrap();
    out
}

fn i(n: i64) -> Cbor {
    Cbor::Integer(n.into())
}

struct Es256 {
    key: p256::ecdsa::SigningKey,
}

impl Es256 {
    fn new() -> Self {
        Es256 {
            key: p256::ecdsa::SigningKey::from_slice(&[7u8; 32]).unwrap(),
        }
    }
    fn cose(&self) -> Vec<u8> {
        let p = self.key.verifying_key().to_encoded_point(false);
        cbor(&Cbor::Map(vec![
            (i(1), i(2)),
            (i(3), i(-7)),
            (i(-1), i(1)),
            (i(-2), Cbor::Bytes(p.x().unwrap().to_vec())),
            (i(-3), Cbor::Bytes(p.y().unwrap().to_vec())),
        ]))
    }
    fn sign(&self, msg: &[u8]) -> Vec<u8> {
        let s: p256::ecdsa::Signature = self.key.sign(msg);
        s.to_der().as_bytes().to_vec()
    }
}

fn attestation(rp_id: &str, flags: u8, cred: &[u8], cose: &[u8]) -> String {
    let mut att = vec![0u8; 16];
    att.extend((cred.len() as u16).to_be_bytes());
    att.extend(cred);
    att.extend(cose);
    b64url(&cbor(&Cbor::Map(vec![
        (Cbor::Text("fmt".into()), Cbor::Text("none".into())),
        (Cbor::Text("attStmt".into()), Cbor::Map(vec![])),
        (Cbor::Text("authData".into()), Cbor::Bytes(auth_data(rp_id, flags, 0, &att))),
    ])))
}

const UP_UV_AT: u8 = 0x45;
const UP_UV: u8 = 0x05;

#[test]
fn relying_party_matches_where_browsers_offer_webauthn() {
    assert!(RelyingParty::new("localhost", &["http://localhost:8790".into()]).is_ok());
    assert!(RelyingParty::new("localhost", &["http://home.localhost:8790".into()]).is_ok());
    assert!(RelyingParty::new("devmoter.lan", &["https://home.devmoter.lan".into()]).is_ok());
    assert!(
        RelyingParty::new("127.0.0.1", &["http://127.0.0.1:8790".into()]).is_err(),
        "IP is never an RP ID"
    );
    assert!(
        RelyingParty::new("devmoter.lan", &["http://devmoter.lan".into()]).is_err(),
        "not a secure context"
    );
    assert!(RelyingParty::new("localhost", &["http://192.168.1.10:8790".into()]).is_err());
    assert!(RelyingParty::new("devmoter.lan", &["https://evil.example".into()]).is_err(), "not on the RP ID");
    assert!(RelyingParty::new("localhost", &["http://localhost:8790/path".into()]).is_err());
    assert!(RelyingParty::new("localhost", &[]).is_err());
    let rp = RelyingParty::new("devmoter.lan", &["https://home.devmoter.lan:443/".into(), "https://x.devmoter.lan:8443".into()]).unwrap();
    assert_eq!(
        rp.origins,
        ["https://home.devmoter.lan", "https://x.devmoter.lan:8443"],
        "default port as browsers send it"
    );
}

#[test]
fn registration_and_assertion_es256() {
    let rp = rp();
    let k = Es256::new();
    let cred = [9u8; 20];
    let ch = challenge().unwrap();
    let att = attestation("localhost", UP_UV_AT, &cred, &k.cose());
    let r = verify_registration(&rp, &ch, &b64url(&cred), &client("webauthn.create", &ch, ORIGIN), &att).unwrap();
    assert_eq!(r.credential_id, b64url(&cred));
    assert_eq!(r.public_key.alg, ES256);

    let e = |kind: &str, c: &str, o: &str, a: &str| verify_registration(&rp, &ch, &b64url(&cred), &client(kind, c, o), a).unwrap_err();
    assert_eq!(e("webauthn.get", &ch, ORIGIN, &att), WebauthnError::WrongType);
    assert_eq!(e("webauthn.create", "other", ORIGIN, &att), WebauthnError::ChallengeMismatch);
    assert_eq!(e("webauthn.create", &ch, "http://localhost:9999", &att), WebauthnError::OriginNotAllowed);
    let other_rp = attestation("example.com", UP_UV_AT, &cred, &k.cose());
    assert_eq!(e("webauthn.create", &ch, ORIGIN, &other_rp), WebauthnError::RpIdMismatch);
    let no_uv = attestation("localhost", 0x41, &cred, &k.cose());
    assert_eq!(e("webauthn.create", &ch, ORIGIN, &no_uv), WebauthnError::UserNotVerified);
    assert_eq!(
        verify_registration(&rp, &ch, &b64url(&[1u8; 20]), &client("webauthn.create", &ch, ORIGIN), &att).unwrap_err(),
        WebauthnError::Malformed,
        "rawId must be the attested credential"
    );

    let assert_with = |count: u32, stored: u32, tamper: bool| {
        let ch = challenge().unwrap();
        let cd = client("webauthn.get", &ch, ORIGIN);
        let ad = auth_data("localhost", UP_UV, count, &[]);
        let msg = [ad.as_slice(), &Sha256::digest(b64url_decode(&cd).unwrap())].concat();
        let mut sig = k.sign(&msg);
        if tamper {
            let n = sig.len() - 1;
            sig[n] ^= 1;
        }
        verify_assertion(&rp, &ch, &r.public_key, stored, &cd, &b64url(&ad), &b64url(&sig))
    };
    assert_eq!(assert_with(5, 4, false), Ok(5));
    assert_eq!(assert_with(0, 0, false), Ok(0), "synced passkeys report no counter");
    assert_eq!(assert_with(4, 4, false), Err(WebauthnError::CounterRegressed));
    assert_eq!(assert_with(6, 5, true), Err(WebauthnError::BadSignature));
}

#[test]
fn ed25519_passkeys_verify() {
    let rp = rp();
    let sk = ed25519_dalek::SigningKey::from_bytes(&[3u8; 32]);
    let cose = cbor(&Cbor::Map(vec![
        (i(1), i(1)),
        (i(3), i(-8)),
        (i(-1), i(6)),
        (i(-2), Cbor::Bytes(sk.verifying_key().to_bytes().to_vec())),
    ]));
    let cred = [4u8; 16];
    let ch = challenge().unwrap();
    let r = verify_registration(
        &rp,
        &ch,
        &b64url(&cred),
        &client("webauthn.create", &ch, ORIGIN),
        &attestation("localhost", UP_UV_AT, &cred, &cose),
    )
    .unwrap();
    assert_eq!(r.public_key.alg, EDDSA);
    let cd = client("webauthn.get", &ch, ORIGIN);
    let ad = auth_data("localhost", UP_UV, 1, &[]);
    let msg = [ad.as_slice(), &Sha256::digest(b64url_decode(&cd).unwrap())].concat();
    use ed25519_dalek::Signer as _;
    let sig = sk.sign(&msg).to_bytes();
    assert_eq!(verify_assertion(&rp, &ch, &r.public_key, 0, &cd, &b64url(&ad), &b64url(&sig)), Ok(1));
    assert_eq!(client_challenge(&cd), Some(ch));
}
