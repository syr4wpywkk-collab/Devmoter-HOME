//! Security Agent runtime. Runs local scanners through adapters, stores a
//! posture report in the state dir, and serves it read-only on loopback.
//! Adapters never enable credential validation or any other network use.

pub mod adapters;
pub mod artifacts;
pub mod broker;
pub mod chat_delegation;
pub mod defense_cli;
pub mod detection_api;
pub mod dsa_rules;
pub mod identity;
pub mod integration;
pub mod osv;
pub mod passkey;
pub mod permissions_api;
pub mod posture;
pub mod runtime;
pub mod sandbox;
pub mod sandbox_api;
pub mod sandbox_cli;
pub mod secret_rules;
pub mod server;
pub mod service_tokens;
pub mod supply;
pub mod vault_api;
pub mod vault_cli;

use std::path::PathBuf;

pub fn home_dir() -> PathBuf {
    std::env::var_os("HOME").map(PathBuf::from).unwrap_or_else(|| PathBuf::from("."))
}

pub fn state_dir() -> PathBuf {
    std::env::var_os("DEVMOTER_SECURITY_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".devmoter").join("security"))
}

pub fn recovery_dir() -> PathBuf {
    std::env::var_os("DEVMOTER_RECOVERY_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| home_dir().join(".devmoter").join("recovery"))
}
