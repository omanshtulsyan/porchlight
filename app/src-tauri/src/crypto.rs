#![allow(dead_code)] // consumed by later tasks (core, commands)
//! Client-side password hashing (Argon2id), per the plan's Global Constraints.

use argon2::{Algorithm, Argon2, Params, Version};
use base64::{engine::general_purpose::STANDARD, Engine};

const M_COST_KIB: u32 = 65_536;
const T_COST: u32 = 3;
const P_COST: u32 = 1;
const OUT_LEN: usize = 32;

/// Argon2id prehash of the password. The salt is derived from the lowercased
/// username so "Rahul" and "rahul" produce the same hash. Standard base64.
pub fn prehash(username: &str, password: &str) -> String {
    let salt = format!("porchlight:v1:{}", username.to_lowercase());
    let params = Params::new(M_COST_KIB, T_COST, P_COST, Some(OUT_LEN))
        .expect("argon2 parameters are valid constants");
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, params);
    let mut out = [0u8; OUT_LEN];
    argon
        .hash_password_into(password.as_bytes(), salt.as_bytes(), &mut out)
        .expect("argon2 hashing with valid parameters");
    STANDARD.encode(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Case {
        username: String,
        password: String,
        #[serde(rename = "hashB64")]
        hash_b64: String,
    }

    #[test]
    fn matches_shared_fixture() {
        let cases: Vec<Case> =
            serde_json::from_str(include_str!("../../../protocol/fixtures/argon2.json")).unwrap();
        assert!(!cases.is_empty());
        for c in cases {
            assert_eq!(prehash(&c.username, &c.password), c.hash_b64, "user {}", c.username);
        }
    }

    #[test]
    fn username_case_does_not_change_hash() {
        assert_eq!(prehash("Rahul", "pw-pw-pw-pw"), prehash("rahul", "pw-pw-pw-pw"));
    }
}
