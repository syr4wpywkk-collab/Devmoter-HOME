use ciborium::Value as Cbor;
use devmoter_security::identity::{self, AuthPaths, AuthRequest, IdentityStore};
use dsa_core::webauthn::{b64url, b64url_decode};
use p256::ecdsa::signature::Signer;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::PathBuf;

const PW: &str = "correct horse battery";
const ORIGIN: &str = "http://localhost:8790";

struct Env {
    store: PathBuf,
    defense: PathBuf,
}

impl Env {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(dsa_core::crypto::random_id("dsa-pk").unwrap());
        std::fs::create_dir_all(&dir).unwrap();
        let store = dir.join("identity.json");
        let mut s = IdentityStore::default();
        s.set_password("owner", PW, 1).unwrap();
        s.save(&store, 1).unwrap();
        Env {
            store,
            defense: dir.join("defense.json"),
        }
    }

    fn call(&self, path: &str, session: Option<&str>, body: Value, now: u64) -> (u16, Value) {
        let paths = AuthPaths {
            store: &self.store,
            defense: &self.defense,
            audit: None,
        };
        let (method, body) = if body.is_null() { ("GET", String::new()) } else { ("POST", body.to_string()) };
        let r = identity::handle(
            &paths,
            &AuthRequest {
                method,
                path,
                session,
                body: &body,
                passive: false,
                device: None,
                service: false,
            },
            now,
        );
        (r.status, serde_json::from_str(&r.body).unwrap())
    }
}

fn cbor(v: &Cbor) -> Vec<u8> {
    let mut out = Vec::new();
    ciborium::ser::into_writer(v, &mut out).unwrap();
    out
}

fn i(n: i64) -> Cbor {
    Cbor::Integer(n.into())
}

fn client(kind: &str, challenge: &str, origin: &str) -> String {
    b64url(json!({ "type": kind, "challenge": challenge, "origin": origin }).to_string().as_bytes())
}

fn auth_data(flags: u8, count: u32, attested: &[u8]) -> Vec<u8> {
    let mut a = Sha256::digest(b"localhost").to_vec();
    a.push(flags);
    a.extend(count.to_be_bytes());
    a.extend(attested);
    a
}

struct Authenticator {
    key: p256::ecdsa::SigningKey,
    cred: Vec<u8>,
}

impl Authenticator {
    fn register(&self, challenge: &str) -> Value {
        let p = self.key.verifying_key().to_encoded_point(false);
        let cose = cbor(&Cbor::Map(vec![
            (i(1), i(2)),
            (i(3), i(-7)),
            (i(-1), i(1)),
            (i(-2), Cbor::Bytes(p.x().unwrap().to_vec())),
            (i(-3), Cbor::Bytes(p.y().unwrap().to_vec())),
        ]));
        let mut att = vec![0u8; 16];
        att.extend((self.cred.len() as u16).to_be_bytes());
        att.extend(&self.cred);
        att.extend(cose);
        let obj = cbor(&Cbor::Map(vec![
            (Cbor::Text("fmt".into()), Cbor::Text("none".into())),
            (Cbor::Text("attStmt".into()), Cbor::Map(vec![])),
            (Cbor::Text("authData".into()), Cbor::Bytes(auth_data(0x45, 0, &att))),
        ]));
        json!({ "name": "Laptop", "id": b64url(&self.cred), "client_data": client("webauthn.create", challenge, ORIGIN), "attestation": b64url(&obj) })
    }

    fn assert(&self, challenge: &str, count: u32, origin: &str) -> Value {
        let cd = client("webauthn.get", challenge, origin);
        let ad = auth_data(0x05, count, &[]);
        let msg = [ad.as_slice(), &Sha256::digest(b64url_decode(&cd).unwrap())].concat();
        let sig: p256::ecdsa::Signature = self.key.sign(&msg);
        json!({ "id": b64url(&self.cred), "client_data": cd, "authenticator_data": b64url(&ad), "signature": b64url(sig.to_der().as_bytes()) })
    }
}

#[test]
fn passkeys_register_sign_in_and_are_removed() {
    let e = Env::new();
    let now = 1_000_000;
    let (_, st) = e.call("/v1/auth/status", None, Value::Null, now);
    assert_eq!(st["passkeys"]["available"], true);
    assert_eq!(st["passkeys"]["rp_id"], "localhost");

    let (_, b) = e.call("/v1/auth/login", None, json!({ "user": "owner", "password": PW }), now);
    let pw_token = b["token"].as_str().unwrap().to_string();
    let a = Authenticator {
        key: p256::ecdsa::SigningKey::from_slice(&[5u8; 32]).unwrap(),
        cred: vec![1, 2, 3, 4, 5, 6, 7, 8],
    };

    let (st, o) = e.call("/v1/auth/passkeys/register/options", Some(&pw_token), json!({}), now);
    assert_eq!(st, 200, "{o}");
    assert_eq!(o["publicKey"]["authenticatorSelection"]["userVerification"], "required");
    let challenge = o["publicKey"]["challenge"].as_str().unwrap().to_string();
    let mut wrong = a.register(&challenge);
    wrong["client_data"] = client("webauthn.create", &challenge, "http://localhost:1").into();
    let (st, b) = e.call("/v1/auth/passkeys/register", Some(&pw_token), wrong, now);
    assert_eq!((st, b["reason"].as_str()), (400, Some("origin_not_allowed")));
    let (st, b) = e.call("/v1/auth/passkeys/register", Some(&pw_token), a.register(&challenge), now);
    assert_eq!(b["error"], "challenge-expired", "a challenge is answered once ({st})");

    let (_, o) = e.call("/v1/auth/passkeys/register/options", Some(&pw_token), json!({}), now);
    let challenge = o["publicKey"]["challenge"].as_str().unwrap().to_string();
    let (st, b) = e.call("/v1/auth/passkeys/register", Some(&pw_token), a.register(&challenge), now);
    assert_eq!(st, 200, "{b}");
    let id = b["passkey"]["id"].as_str().unwrap().to_string();
    let (_, list) = e.call("/v1/auth/passkeys", Some(&pw_token), Value::Null, now);
    assert_eq!(list["passkeys"][0]["name"], "Laptop");
    assert!(!list.to_string().contains("public_key"));

    let login = |count: u32, origin: &str, at: u64| {
        let (_, o) = e.call("/v1/auth/passkey/options", None, json!({}), at);
        let ch = o["publicKey"]["challenge"].as_str().unwrap().to_string();
        let body = a.assert(&ch, count, origin);
        (e.call("/v1/auth/passkey/login", None, body.clone(), at), body)
    };
    let ((st, b), used) = login(1, ORIGIN, now + 1);
    assert_eq!(st, 200, "{b}");
    assert_eq!((b["session"]["method"].as_str(), b["session"]["mfa"].as_bool()), (Some("passkey"), Some(true)));
    let pk_token = b["token"].as_str().unwrap().to_string();
    assert_eq!(
        e.call("/v1/auth/passkey/login", None, used, now + 2).1["error"],
        "challenge-expired",
        "no replay"
    );

    assert_eq!(login(2, "https://evil.example", now + 3).0 .0, 401);
    assert_eq!(login(1, ORIGIN, now + 4).0 .1["error"], "invalid-credentials", "counter went back");
    let (_, act) = e.call("/v1/auth/activity", Some(&pw_token), Value::Null, now + 5);
    assert!(act["activity"].as_array().unwrap().iter().any(|a| a["event"] == "passkey_cloned"));
    let ((st, _), _) = login(5, "http://localhost:8788", now + 6);
    assert_eq!(st, 200);

    let (st, b) = e.call("/v1/auth/passkeys/remove", Some(&pw_token), json!({ "id": id }), now + 7);
    assert_eq!((st, b["revoked"].as_u64()), (200, Some(2)), "{b}");
    assert_eq!(e.call("/v1/auth/session", Some(&pk_token), Value::Null, now + 8).0, 401);
    assert_eq!(e.call("/v1/auth/session", Some(&pw_token), Value::Null, now + 8).0, 200);
    let ((st, _), _) = login(9, ORIGIN, now + 9);
    assert_eq!(st, 401, "removed passkeys no longer sign in");
}
