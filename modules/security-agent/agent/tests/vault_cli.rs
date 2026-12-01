use std::path::Path;
use std::process::{Command, Output};

fn cli(dir: &Path, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_devmoter-security"))
        .args(args)
        .env("DEVMOTER_SECURITY_DIR", dir.join("state"))
        .env("DEVMOTER_VAULT_PASSPHRASE_FILE", dir.join("pass"))
        .env("DEVMOTER_VAULT_VALUE_FILE", dir.join("value"))
        .env("USER", "tester")
        .output()
        .unwrap()
}

fn ok(o: &Output) -> String {
    assert!(o.status.success(), "stderr: {}", String::from_utf8_lossy(&o.stderr));
    String::from_utf8(o.stdout.clone()).unwrap()
}

#[test]
fn vault_cli_round_trip_keeps_values_out_of_disk_and_audit() {
    let dir = std::env::temp_dir().join(format!("dsa-vault-cli-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("pass"), "correct horse battery staple\n").unwrap();
    std::fs::write(dir.join("value"), "ghp_FAKEFAKEFAKEFAKEFAKE0123456789\n").unwrap();

    let missing = cli(&dir, &["vault", "list"]);
    assert!(!missing.status.success());
    assert!(
        String::from_utf8_lossy(&missing.stderr).contains("devmoter security vault init"),
        "missing-vault error uses the installed wrapper command"
    );

    ok(&cli(&dir, &["vault", "init"]));
    assert!(!cli(&dir, &["vault", "init"]).status.success(), "init twice");
    let id = ok(&cli(&dir, &["vault", "add", "--name", "github", "--category", "git_credential"]))
        .trim()
        .to_string();
    assert!(ok(&cli(&dir, &["vault", "list"])).contains("git_credential"));
    assert_eq!(ok(&cli(&dir, &["vault", "reveal", "--id", &id])).trim(), "ghp_FAKEFAKEFAKEFAKEFAKE0123456789");
    ok(&cli(&dir, &["vault", "rotate"]));
    assert_eq!(ok(&cli(&dir, &["vault", "reveal", "--id", &id])).trim(), "ghp_FAKEFAKEFAKEFAKEFAKE0123456789");

    std::fs::write(dir.join("pass"), "wrong passphrase entirely\n").unwrap();
    assert!(!cli(&dir, &["vault", "reveal", "--id", &id]).status.success());
    std::fs::write(dir.join("pass"), "correct horse battery staple\n").unwrap();

    ok(&cli(&dir, &["vault", "revoke", "--id", &id]));
    assert!(!cli(&dir, &["vault", "reveal", "--id", &id]).status.success());
    assert!(ok(&cli(&dir, &["vault", "list"])).contains("revoked"));

    let state = dir.join("state");
    for entry in walk(&state) {
        let text = String::from_utf8_lossy(&std::fs::read(&entry).unwrap()).to_string();
        assert!(!text.contains("FAKEFAKE"), "{} holds the value", entry.display());
        assert!(!text.contains("correct horse"), "{} holds the passphrase", entry.display());
    }
    assert!(!state.join("vault.lock").exists());
    std::fs::remove_dir_all(dir).unwrap();
}

fn walk(dir: &Path) -> Vec<std::path::PathBuf> {
    let mut out = vec![];
    for e in std::fs::read_dir(dir).unwrap().flatten() {
        let p = e.path();
        if p.is_dir() {
            out.extend(walk(&p));
        } else {
            out.push(p);
        }
    }
    out
}
