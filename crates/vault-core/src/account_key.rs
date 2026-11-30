//! Account key (账户密钥): 128 random bits that never leave the user's devices.
//!
//! Text form: `K1` + 6-char account id + 26-char secret + 2-char checksum = 36 chars,
//! Crockford base32, shown in groups of 4: `K1E0-RYWC-DCQG-S6PM-3T3N-AFX0-Q496-RKF8-Y4ES`.

use sha2::{Digest, Sha256};
use zeroize::{Zeroize, ZeroizeOnDrop};

use crate::crypto::fill_random;
use crate::error::{Error, Result};

const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const PREFIX: &str = "K1";
const ID_LEN: usize = 6;
const SECRET_CHARS: usize = 26;
const CHECK_CHARS: usize = 2;
const TOTAL: usize = 2 + ID_LEN + SECRET_CHARS + CHECK_CHARS;

#[derive(Clone, Zeroize, ZeroizeOnDrop)]
pub struct AccountKey {
    account_id: String,
    secret: [u8; 16],
}

impl std::fmt::Debug for AccountKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "AccountKey({}..)", self.account_id)
    }
}

fn random_chars(n: usize) -> String {
    let mut buf = vec![0u8; n];
    fill_random(&mut buf);
    buf.iter().map(|b| ALPHABET[(b & 31) as usize] as char).collect()
}

/// Encode 16 bytes (128 bits) as 26 base32 chars (last 2 bits are zero padding).
fn encode_secret(secret: &[u8; 16]) -> String {
    let mut out = String::with_capacity(SECRET_CHARS);
    let (mut acc, mut bits) = (0u32, 0u32);
    for &b in secret {
        acc = (acc << 8) | b as u32;
        bits += 8;
        while bits >= 5 {
            bits -= 5;
            out.push(ALPHABET[((acc >> bits) & 31) as usize] as char);
        }
    }
    if bits > 0 {
        out.push(ALPHABET[((acc << (5 - bits)) & 31) as usize] as char);
    }
    out
}

fn decode_secret(s: &str) -> Result<[u8; 16]> {
    let mut out = [0u8; 16];
    let (mut acc, mut bits, mut i) = (0u32, 0u32, 0usize);
    for c in s.bytes() {
        let v = ALPHABET.iter().position(|&a| a == c).ok_or(Error::InvalidAccountKey)? as u32;
        acc = (acc << 5) | v;
        bits += 5;
        if bits >= 8 {
            bits -= 8;
            if i < 16 {
                out[i] = (acc >> bits) as u8;
                i += 1;
            }
        }
    }
    if i != 16 || (acc & ((1 << bits) - 1)) != 0 {
        return Err(Error::InvalidAccountKey);
    }
    Ok(out)
}

fn checksum(body: &str) -> String {
    let h = Sha256::digest(body.as_bytes());
    let v = ((h[0] as u16) << 2) | ((h[1] as u16) >> 6); // first 10 bits
    let mut s = String::new();
    s.push(ALPHABET[(v >> 5) as usize & 31] as char);
    s.push(ALPHABET[v as usize & 31] as char);
    s
}

impl AccountKey {
    pub fn generate() -> Self {
        let mut secret = [0u8; 16];
        fill_random(&mut secret);
        AccountKey { account_id: random_chars(ID_LEN), secret }
    }

    /// Parse user input; tolerant of case, spaces, dashes and the usual Crockford look-alikes.
    pub fn parse(input: &str) -> Result<Self> {
        let s: String = input
            .chars()
            .filter(|c| !c.is_whitespace() && *c != '-')
            .map(|c| match c.to_ascii_uppercase() {
                'O' => '0',
                'I' | 'L' => '1',
                c => c,
            })
            .collect();
        if s.len() != TOTAL || !s.starts_with(PREFIX) {
            return Err(Error::InvalidAccountKey);
        }
        let body = &s[..TOTAL - CHECK_CHARS];
        if checksum(body) != s[TOTAL - CHECK_CHARS..] {
            return Err(Error::InvalidAccountKey);
        }
        let account_id = s[2..2 + ID_LEN].to_string();
        if !account_id.bytes().all(|c| ALPHABET.contains(&c)) {
            return Err(Error::InvalidAccountKey);
        }
        let secret = decode_secret(&s[2 + ID_LEN..TOTAL - CHECK_CHARS])?;
        Ok(AccountKey { account_id, secret })
    }

    /// Fixed all-zero key used only to derive backup-file keys from a password.
    pub(crate) fn zero_for_backup() -> Self {
        AccountKey { account_id: "BACKVP".to_string(), secret: [0u8; 16] }
    }

    pub fn account_id(&self) -> &str {
        &self.account_id
    }

    pub(crate) fn secret(&self) -> &[u8; 16] {
        &self.secret
    }

    /// Canonical display form, grouped by 4.
    pub fn to_display(&self) -> String {
        let body = format!("{PREFIX}{}{}", self.account_id, encode_secret(&self.secret));
        let full = format!("{body}{}", checksum(&body));
        full.as_bytes()
            .chunks(4)
            .map(|c| std::str::from_utf8(c).unwrap())
            .collect::<Vec<_>>()
            .join("-")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn roundtrip_and_format() {
        let k = AccountKey::generate();
        let d = k.to_display();
        assert_eq!(d.len(), TOTAL + 8);
        assert!(d.starts_with("K1"));
        let p = AccountKey::parse(&d.to_lowercase().replace('-', " ")).unwrap();
        assert_eq!(p.secret(), k.secret());
        assert_eq!(p.account_id(), k.account_id());
    }

    #[test]
    fn rejects_typos() {
        let d = AccountKey::generate().to_display();
        let mut chars: Vec<char> = d.chars().collect();
        let i = 12;
        chars[i] = if chars[i] == 'A' { 'B' } else { 'A' };
        let bad: String = chars.into_iter().collect();
        assert!(AccountKey::parse(&bad).is_err());
        assert!(AccountKey::parse("K1").is_err());
    }
}
