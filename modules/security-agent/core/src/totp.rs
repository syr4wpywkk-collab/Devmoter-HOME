//! RFC 6238 time-based one-time passwords (HMAC-SHA1, 6 digits, 30 s steps): the
//! parameters every authenticator app accepts. Verification allows one step of clock
//! drift either way and never accepts a step at or before the last one used.

use crate::crypto::{constant_time_eq, random_bytes, RandomUnavailable};
use hmac::{Hmac, Mac};
use sha1::Sha1;

pub const STEP_MS: u64 = 30_000;
pub const DIGITS: usize = 6;
pub const SECRET_LEN: usize = 20;

/// A fresh 160-bit secret from the OS RNG, base32-encoded for authenticator apps.
pub fn new_secret() -> Result<String, RandomUnavailable> {
    Ok(base32_encode(&random_bytes::<SECRET_LEN>()?))
}

pub fn step_at(now_ms: u64) -> u64 {
    now_ms / STEP_MS
}

/// The HOTP code for `step` (RFC 4226 dynamic truncation).
pub fn code(secret: &[u8], step: u64) -> String {
    let mut mac = Hmac::<Sha1>::new_from_slice(secret).expect("HMAC accepts any key length");
    mac.update(&step.to_be_bytes());
    let h = mac.finalize().into_bytes();
    let o = (h[19] & 0x0f) as usize;
    let bin = u32::from_be_bytes([h[o] & 0x7f, h[o + 1], h[o + 2], h[o + 3]]);
    format!("{:0width$}", bin % 10u32.pow(DIGITS as u32), width = DIGITS)
}

/// Returns the step `input` matches (now, or one step either side), if it is later than
/// `last_step`. The caller stores the result as the new `last_step`, so a code is single-use.
pub fn verify(secret_b32: &str, input: &str, now_ms: u64, last_step: Option<u64>) -> Option<u64> {
    if input.len() != DIGITS || !input.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let secret = base32_decode(secret_b32)?;
    let now = step_at(now_ms);
    let mut found = None;
    // Check every candidate so timing does not reveal which step matched.
    for step in [now.saturating_sub(1), now, now + 1] {
        if constant_time_eq(code(&secret, step).as_bytes(), input.as_bytes()) && last_step.is_none_or(|l| step > l) {
            found = Some(step);
        }
    }
    found
}

/// `otpauth://` URI for QR enrolment. `issuer` and `account` must be URI-safe
/// (the agent only passes validated user names).
pub fn otpauth_uri(issuer: &str, account: &str, secret_b32: &str) -> String {
    format!("otpauth://totp/{issuer}:{account}?secret={secret_b32}&issuer={issuer}&algorithm=SHA1&digits={DIGITS}&period=30")
}

const ALPHABET: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

pub fn base32_encode(data: &[u8]) -> String {
    let mut out = String::new();
    for chunk in data.chunks(5) {
        let mut buf = [0u8; 5];
        buf[..chunk.len()].copy_from_slice(chunk);
        let n = u64::from_be_bytes([0, 0, 0, buf[0], buf[1], buf[2], buf[3], buf[4]]);
        let chars = (chunk.len() * 8).div_ceil(5);
        for i in 0..chars {
            out.push(ALPHABET[((n >> (35 - i * 5)) & 31) as usize] as char);
        }
    }
    out
}

pub fn base32_decode(s: &str) -> Option<Vec<u8>> {
    let mut bits = 0u64;
    let mut n = 0u32;
    let mut out = Vec::new();
    for c in s.trim_end_matches('=').bytes() {
        let v = ALPHABET.iter().position(|&a| a == c.to_ascii_uppercase())? as u64;
        bits = (bits << 5) | v;
        n += 5;
        if n >= 8 {
            n -= 8;
            out.push((bits >> n) as u8);
            bits &= (1 << n) - 1;
        }
    }
    Some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    const RFC: &[u8] = b"12345678901234567890";

    #[test]
    fn rfc6238_sha1_vectors() {
        // RFC 6238 Appendix B (8-digit values, last 6 digits).
        for (t, want) in [
            (59u64, "287082"),
            (1_111_111_109, "081804"),
            (1_234_567_890, "005924"),
            (2_000_000_000, "279037"),
        ] {
            assert_eq!(code(RFC, t / 30), want, "t={t}");
        }
    }

    #[test]
    fn base32_round_trips() {
        assert_eq!(base32_encode(b"foobar"), "MZXW6YTBOI");
        assert_eq!(base32_decode("MZXW6YTBOI").unwrap(), b"foobar");
        for len in 0..25 {
            let data: Vec<u8> = (0..len as u8).collect();
            assert_eq!(base32_decode(&base32_encode(&data)).unwrap(), data);
        }
        assert!(base32_decode("not base32!").is_none());
    }

    #[test]
    fn verify_allows_one_step_of_drift_and_no_replay() {
        let s = base32_encode(RFC);
        let now = 1_234_567_890_000;
        let step = step_at(now);
        assert_eq!(verify(&s, &code(RFC, step), now, None), Some(step));
        assert_eq!(verify(&s, &code(RFC, step - 1), now, None), Some(step - 1));
        assert_eq!(verify(&s, &code(RFC, step + 1), now, None), Some(step + 1));
        assert_eq!(verify(&s, &code(RFC, step - 2), now, None), None);
        assert_eq!(verify(&s, &code(RFC, step), now, Some(step)), None, "a used code is refused");
        assert_eq!(verify(&s, "12345", now, None), None);
        assert_eq!(verify(&s, "12a456", now, None), None);
    }

    #[test]
    fn secrets_are_160_bits() {
        let s = new_secret().unwrap();
        assert_eq!(base32_decode(&s).unwrap().len(), SECRET_LEN);
        assert_ne!(s, new_secret().unwrap());
    }
}
