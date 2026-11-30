//! Random password and passphrase generator (OS randomness, no modulo bias).

use serde::{Deserialize, Serialize};

use crate::crypto::fill_random;
use crate::error::{Error, Result};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct PasswordOptions {
    pub length: usize,
    pub lowercase: bool,
    pub uppercase: bool,
    pub digits: bool,
    pub symbols: bool,
    /// Skip look-alike characters such as 0/O and 1/l/I.
    pub avoid_ambiguous: bool,
}

impl Default for PasswordOptions {
    fn default() -> Self {
        PasswordOptions { length: 20, lowercase: true, uppercase: true, digits: true, symbols: true, avoid_ambiguous: true }
    }
}

fn random_below(n: u32) -> u32 {
    let zone = u32::MAX - (u32::MAX % n);
    loop {
        let mut b = [0u8; 4];
        fill_random(&mut b);
        let v = u32::from_le_bytes(b);
        if v < zone {
            return v % n;
        }
    }
}

pub fn generate_password(o: &PasswordOptions) -> Result<String> {
    if !(4..=128).contains(&o.length) {
        return Err(Error::Invalid("length must be 4-128".into()));
    }
    const AMBIG: &str = "0O1lI|`'\"";
    let sets: Vec<Vec<char>> = [
        (o.lowercase, "abcdefghijklmnopqrstuvwxyz"),
        (o.uppercase, "ABCDEFGHIJKLMNOPQRSTUVWXYZ"),
        (o.digits, "0123456789"),
        (o.symbols, "!@#$%^&*-_=+?.,;:"),
    ]
    .iter()
    .filter(|(on, _)| *on)
    .map(|(_, s)| s.chars().filter(|c| !o.avoid_ambiguous || !AMBIG.contains(*c)).collect())
    .collect();
    if sets.is_empty() {
        return Err(Error::Invalid("choose at least one character set".into()));
    }
    let all: Vec<char> = sets.concat();
    // One from each chosen set, the rest from all, then shuffle.
    let mut chars: Vec<char> = sets.iter().map(|s| s[random_below(s.len() as u32) as usize]).collect();
    while chars.len() < o.length {
        chars.push(all[random_below(all.len() as u32) as usize]);
    }
    for i in (1..chars.len()).rev() {
        let j = random_below(i as u32 + 1) as usize;
        chars.swap(i, j);
    }
    Ok(chars.into_iter().collect())
}

const WORDS: &str = include_str!("words.txt");

pub fn generate_passphrase(words: usize, separator: &str) -> Result<String> {
    if !(3..=12).contains(&words) {
        return Err(Error::Invalid("3-12 words".into()));
    }
    let list: Vec<&str> = WORDS.split_whitespace().collect();
    let picked: Vec<&str> = (0..words).map(|_| list[random_below(list.len() as u32) as usize]).collect();
    Ok(picked.join(separator))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn password_respects_options() {
        let o = PasswordOptions { length: 32, symbols: false, ..Default::default() };
        for _ in 0..50 {
            let p = generate_password(&o).unwrap();
            assert_eq!(p.chars().count(), 32);
            assert!(p.chars().all(|c| c.is_ascii_alphanumeric()));
            assert!(p.chars().any(|c| c.is_ascii_digit()));
            assert!(!p.contains('0') && !p.contains('l'));
        }
        assert_eq!(generate_passphrase(4, "-").unwrap().split('-').count(), 4);
    }
}
