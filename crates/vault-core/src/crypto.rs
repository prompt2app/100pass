//! Key derivation and authenticated encryption.
//!
//! Key hierarchy (see docs/design/12 §3):
//!   Argon2id(master password, salt) + account key --HKDF--> unlock key, auth key
//!   unlock key wraps the random master key (MK)
//!   MK wraps one random key per item; each item is sealed with its own key.

use argon2::{Algorithm, Argon2, Params, Version};
use chacha20poly1305::{KeyInit, XChaCha20Poly1305, XNonce, aead::Aead, aead::Payload};
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use unicode_normalization::UnicodeNormalization;
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::account_key::AccountKey;
use crate::error::{Error, Result};

pub const KEY_LEN: usize = 32;
const NONCE_LEN: usize = 24;
const HKDF_SALT: &[u8] = b"100pass/v1/2skd";

/// A 256-bit secret key that is wiped from memory on drop.
#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct SecretKey(pub(crate) [u8; KEY_LEN]);

impl SecretKey {
    pub fn random() -> Self {
        let mut k = [0u8; KEY_LEN];
        fill_random(&mut k);
        SecretKey(k)
    }
    pub fn as_bytes(&self) -> &[u8; KEY_LEN] {
        &self.0
    }
    pub fn from_slice(b: &[u8]) -> Result<Self> {
        let arr: [u8; KEY_LEN] = b.try_into().map_err(|_| Error::Crypto("bad key length"))?;
        Ok(SecretKey(arr))
    }
}

impl std::fmt::Debug for SecretKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SecretKey(..)")
    }
}

pub fn fill_random(buf: &mut [u8]) {
    getrandom::fill(buf).expect("OS random number generator failed");
}

/// Argon2id cost parameters; stored with the account so they can be raised later.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct KdfParams {
    pub m_kib: u32,
    pub t: u32,
    pub p: u32,
}

impl Default for KdfParams {
    fn default() -> Self {
        // 64 MiB, 3 passes, 4 lanes (docs/design/05 §3).
        KdfParams { m_kib: 64 * 1024, t: 3, p: 4 }
    }
}

impl KdfParams {
    /// Very cheap parameters for unit tests only.
    #[cfg(test)]
    pub fn insecure_for_tests() -> Self {
        KdfParams { m_kib: 64, t: 1, p: 1 }
    }
}

/// The two keys derived from master password + account key.
pub struct DerivedKeys {
    /// Wraps the master key; never leaves the device.
    pub unlock: SecretKey,
    /// Proves identity to the sync server; the server stores only a hash of it.
    pub auth: SecretKey,
}

/// Normalise the master password so the same text typed on different OSes derives the same key.
fn normalize_password(pw: &str) -> String {
    pw.nfkc().collect()
}

pub fn derive_keys(
    password: &str,
    account_key: &AccountKey,
    salt: &[u8],
    params: KdfParams,
) -> Result<DerivedKeys> {
    let argon_params = Params::new(params.m_kib, params.t, params.p, Some(KEY_LEN))
        .map_err(|_| Error::Crypto("invalid argon2 params"))?;
    let argon = Argon2::new(Algorithm::Argon2id, Version::V0x13, argon_params);
    let mut pw = normalize_password(password);
    let mut stretched = [0u8; KEY_LEN];
    let res = argon.hash_password_into(pw.as_bytes(), salt, &mut stretched);
    pw.zeroize();
    res.map_err(|_| Error::Crypto("argon2 failed"))?;

    // Combine the stretched password with the account key secret (2SKD).
    let mut ikm = [0u8; KEY_LEN + 16];
    ikm[..KEY_LEN].copy_from_slice(&stretched);
    ikm[KEY_LEN..].copy_from_slice(account_key.secret());
    stretched.zeroize();
    let hk = Hkdf::<Sha256>::new(Some(HKDF_SALT), &ikm);
    ikm.zeroize();

    let mut unlock = [0u8; KEY_LEN];
    let mut auth = [0u8; KEY_LEN];
    let account_id = account_key.account_id();
    hk.expand_multi_info(&[b"unlock|", account_id.as_bytes()], &mut unlock)
        .map_err(|_| Error::Crypto("hkdf"))?;
    hk.expand_multi_info(&[b"auth|", account_id.as_bytes()], &mut auth)
        .map_err(|_| Error::Crypto("hkdf"))?;
    Ok(DerivedKeys { unlock: SecretKey(unlock), auth: SecretKey(auth) })
}

/// Encrypt with XChaCha20-Poly1305. Output = nonce (24 bytes) || ciphertext+tag.
pub fn seal(key: &SecretKey, plaintext: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    let cipher = XChaCha20Poly1305::new_from_slice(key.as_bytes()).map_err(|_| Error::Crypto("key"))?;
    let mut nonce = [0u8; NONCE_LEN];
    fill_random(&mut nonce);
    let ct = cipher
        .encrypt(&XNonce::from(nonce), Payload { msg: plaintext, aad })
        .map_err(|_| Error::Crypto("encrypt"))?;
    let mut out = Vec::with_capacity(NONCE_LEN + ct.len());
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    Ok(out)
}

/// Decrypt data produced by [`seal`]; fails if the key, data or AAD don't match.
pub fn open(key: &SecretKey, sealed: &[u8], aad: &[u8]) -> Result<Vec<u8>> {
    if sealed.len() < NONCE_LEN + 16 {
        return Err(Error::Decrypt);
    }
    let cipher = XChaCha20Poly1305::new_from_slice(key.as_bytes()).map_err(|_| Error::Crypto("key"))?;
    let nonce: [u8; NONCE_LEN] = sealed[..NONCE_LEN].try_into().unwrap();
    cipher
        .decrypt(&XNonce::from(nonce), Payload { msg: &sealed[NONCE_LEN..], aad })
        .map_err(|_| Error::Decrypt)
}

/// Wrap one key under another.
pub fn wrap_key(wrapping: &SecretKey, key: &SecretKey, aad: &[u8]) -> Result<Vec<u8>> {
    seal(wrapping, key.as_bytes(), aad)
}

pub fn unwrap_key(wrapping: &SecretKey, wrapped: &[u8], aad: &[u8]) -> Result<SecretKey> {
    let mut raw = open(wrapping, wrapped, aad)?;
    let k = SecretKey::from_slice(&raw);
    raw.zeroize();
    k
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seal_open_roundtrip_and_aad_binding() {
        let k = SecretKey::random();
        let c = seal(&k, b"hello", b"item-1").unwrap();
        assert_eq!(open(&k, &c, b"item-1").unwrap(), b"hello");
        assert!(open(&k, &c, b"item-2").is_err(), "AAD must bind ciphertext");
        assert!(open(&SecretKey::random(), &c, b"item-1").is_err());
        let mut tampered = c.clone();
        *tampered.last_mut().unwrap() ^= 1;
        assert!(open(&k, &tampered, b"item-1").is_err());
    }

    #[test]
    fn derive_is_deterministic_and_depends_on_both_secrets() {
        let ak = AccountKey::generate();
        let ak2 = AccountKey::generate();
        let p = KdfParams::insecure_for_tests();
        let salt = [7u8; 16];
        let a = derive_keys("pässword", &ak, &salt, p).unwrap();
        let b = derive_keys("pa\u{0308}ssword", &ak, &salt, p).unwrap(); // NFKC-equal
        assert_eq!(a.unlock.as_bytes(), b.unlock.as_bytes());
        assert_ne!(a.unlock.as_bytes(), a.auth.as_bytes());
        let c = derive_keys("pässword", &ak2, &salt, p).unwrap();
        assert_ne!(a.unlock.as_bytes(), c.unlock.as_bytes());
        let d = derive_keys("password", &ak, &salt, p).unwrap();
        assert_ne!(a.unlock.as_bytes(), d.unlock.as_bytes());
    }
}
