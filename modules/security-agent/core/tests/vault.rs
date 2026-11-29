use dsa_core::crypto::hex;
use dsa_core::secrets::SecretCategory;
use dsa_core::vault::{NewSecret, VaultError, VaultFile};
use dsa_core::{DecisionReason, Principal};

const PASS: &[u8] = b"correct horse battery";
const VALUE: &[u8] = b"sk-test-FAKEVALUE0123456789abcdef";
const IDLE: u64 = 60_000;

fn vault() -> VaultFile {
    VaultFile::create_with(PASS, 256, 1).unwrap()
}

fn owner() -> Principal {
    Principal::user("alice")
}

fn add(v: &mut VaultFile, u: &mut dsa_core::vault::Unlocked, expires_at: Option<u64>) -> String {
    v.put(
        u,
        NewSecret {
            name: "openai",
            category: SecretCategory::AiApiKey,
            owner: owner(),
            value: VALUE,
            expires_at,
        },
        1,
    )
    .unwrap()
}

#[test]
fn values_are_never_stored_in_plaintext() {
    let dir = std::env::temp_dir().join(format!("dsa-vault-{}", std::process::id()));
    let path = dir.join("vault.json");
    let mut v = vault();
    let mut u = v.unlock(PASS, 0, IDLE).unwrap();
    add(&mut v, &mut u, None);
    v.save(&path).unwrap();
    let raw = std::fs::read(&path).unwrap();
    let text = String::from_utf8_lossy(&raw);
    assert!(!text.contains("FAKEVALUE"));
    assert!(!text.contains(&hex(VALUE)));
    assert!(!text.contains(std::str::from_utf8(PASS).unwrap()));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&path).unwrap().permissions().mode() & 0o777, 0o600);
    }
    let loaded = VaultFile::load(&path).unwrap();
    assert_eq!(loaded, v);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn owner_reveals_after_unlock_and_reads_are_counted() {
    let mut v = vault();
    let mut u = v.unlock(PASS, 0, IDLE).unwrap();
    let id = add(&mut v, &mut u, None);
    assert_eq!(v.reveal(&mut u, &id, &owner(), 2).unwrap().as_slice(), VALUE);
    assert_eq!(v.entries[&id].reads, 1);
    assert_eq!(v.list().len(), 1);
}

#[test]
fn wrong_passphrase_is_rejected() {
    let v = vault();
    assert!(matches!(v.unlock(b"wrong passphrase!", 0, IDLE), Err(VaultError::WrongPassphrase)));
}

#[test]
fn short_passphrase_is_rejected() {
    assert!(VaultFile::create_with(b"short", 256, 1).is_err());
    assert!(VaultFile::create_with("短いパスです".as_bytes(), 256, 1).is_err(), "6 chars, 18 bytes");
    assert!(VaultFile::create_with("十二文字の長いパスフレーズ".as_bytes(), 256, 1).is_ok());
}

#[test]
fn ai_principals_and_other_users_never_get_values() {
    let mut v = vault();
    let mut u = v.unlock(PASS, 0, IDLE).unwrap();
    let id = add(&mut v, &mut u, None);
    for p in [Principal::agent("devv"), Principal::user("mallory")] {
        assert!(matches!(v.reveal(&mut u, &id, &p, 2), Err(VaultError::Denied(_))), "{p:?}");
    }
    let ai_owned = v.put(
        &mut u,
        NewSecret {
            name: "x",
            category: SecretCategory::UserDefined,
            owner: Principal::agent("devv"),
            value: b"v",
            expires_at: None,
        },
        2,
    );
    assert!(matches!(ai_owned, Err(VaultError::Denied(DecisionReason::SelfEscalation))));
}

#[test]
fn revoked_and_expired_secrets_cannot_be_read() {
    let mut v = vault();
    let mut u = v.unlock(PASS, 0, IDLE).unwrap();
    let revoked = add(&mut v, &mut u, None);
    let expiring = add(&mut v, &mut u, Some(10));
    v.revoke(&revoked, 5).unwrap();
    assert!(v.entries.contains_key(&revoked), "revocation keeps the record");
    assert!(matches!(
        v.reveal(&mut u, &revoked, &owner(), 6),
        Err(VaultError::Denied(DecisionReason::GrantRevoked))
    ));
    assert!(matches!(
        v.value_for_broker(&mut u, &revoked, 6),
        Err(VaultError::Denied(DecisionReason::GrantRevoked))
    ));
    assert!(matches!(
        v.reveal(&mut u, &expiring, &owner(), 10),
        Err(VaultError::Denied(DecisionReason::GrantExpired))
    ));
}

#[test]
fn idle_vault_auto_locks() {
    let mut v = vault();
    let mut u = v.unlock(PASS, 0, 1_000).unwrap();
    let id = add(&mut v, &mut u, None);
    assert!(u.is_locked(5_000));
    assert!(matches!(v.reveal(&mut u, &id, &owner(), 5_000), Err(VaultError::Locked)));
    assert!(matches!(v.reveal(&mut u, &id, &owner(), 5_001), Err(VaultError::Locked)));
}

#[test]
fn rotating_the_data_key_reencrypts_every_entry() {
    let mut v = vault();
    let mut u = v.unlock(PASS, 0, IDLE).unwrap();
    let id = add(&mut v, &mut u, None);
    let before = v.entries[&id].sealed.clone();
    let snapshot = v.clone();
    assert!(matches!(v.rotate_data_key(&mut u, b"wrong passphrase!", 2), Err(VaultError::WrongPassphrase)));
    assert_eq!(v, snapshot, "failed rotation changes nothing");
    v.rotate_data_key(&mut u, PASS, 3).unwrap();
    assert_eq!(v.key_generation, 2);
    assert_ne!(v.entries[&id].sealed, before);
    assert_eq!(v.reveal(&mut u, &id, &owner(), 4).unwrap().as_slice(), VALUE);
    let mut again = v.unlock(PASS, 5, IDLE).unwrap();
    assert_eq!(v.reveal(&mut again, &id, &owner(), 6).unwrap().as_slice(), VALUE);
}

#[test]
fn changing_the_passphrase_keeps_entries() {
    let mut v = vault();
    let mut u = v.unlock(PASS, 0, IDLE).unwrap();
    let id = add(&mut v, &mut u, None);
    assert!(v.change_passphrase(b"not the passphrase", b"a brand new passphrase").is_err());
    v.change_passphrase(PASS, b"a brand new passphrase").unwrap();
    assert!(v.unlock(PASS, 1, IDLE).is_err());
    let mut u2 = v.unlock(b"a brand new passphrase", 1, IDLE).unwrap();
    assert_eq!(v.reveal(&mut u2, &id, &owner(), 2).unwrap().as_slice(), VALUE);
}

#[test]
fn ciphertext_cannot_be_moved_between_entries() {
    let mut v = vault();
    let mut u = v.unlock(PASS, 0, IDLE).unwrap();
    let a = add(&mut v, &mut u, None);
    let b = add(&mut v, &mut u, None);
    let sealed_a = v.entries[&a].sealed.clone();
    v.entries.get_mut(&b).unwrap().sealed = sealed_a;
    assert!(matches!(v.reveal(&mut u, &b, &owner(), 2), Err(VaultError::Corrupt(_))));
}

#[test]
fn tampered_ciphertext_is_rejected() {
    let mut v = vault();
    let mut u = v.unlock(PASS, 0, IDLE).unwrap();
    let id = add(&mut v, &mut u, None);
    let ct = &mut v.entries.get_mut(&id).unwrap().sealed.ciphertext;
    let flipped = if ct.starts_with('0') { "1" } else { "0" };
    ct.replace_range(0..1, flipped);
    assert!(matches!(v.reveal(&mut u, &id, &owner(), 2), Err(VaultError::Corrupt(_))));
}
