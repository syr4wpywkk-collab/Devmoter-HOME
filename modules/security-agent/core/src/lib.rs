//! DevMoter Security Agent — Security Core.
//!
//! Deterministic enforcement layer shared by the six DSA mechanisms. Nothing in
//! this crate calls an AI model or the network: decisions here must keep working
//! when the Intelligence Layer, HOME, BASE or Docker are down.

pub mod accounts;
pub mod audit;
pub mod authz;
pub mod countermeasures;
pub mod crypto;
pub mod defense;
pub mod detection;
pub mod identity;
pub mod incident;
pub mod invariants;
pub mod isolation;
pub mod model;
pub mod permissions;
pub mod recovery;
pub mod secrets;
pub mod totp;
pub mod vault;
pub mod webauthn;

pub use model::*;
