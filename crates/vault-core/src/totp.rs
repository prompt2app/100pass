//! RFC 6238 TOTP codes from an `otpauth://` URI or a bare base32 secret.

use hmac::{Hmac, KeyInit, Mac};
use serde::Serialize;

use crate::error::{Error, Result};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Algo {
    Sha1,
    Sha256,
    Sha512,
}

#[derive(Debug, Clone)]
struct TotpSpec {
    secret: Vec<u8>,
    digits: u32,
    period: u64,
    algo: Algo,
}

#[derive(Debug, Clone, Serialize)]
pub struct TotpCode {
    pub code: String,
    /// Seconds until the code changes.
    pub remaining: u64,
    pub period: u64,
}

fn decode_base32(s: &str) -> Result<Vec<u8>> {
    let clean: String =
        s.chars().filter(|c| !c.is_whitespace() && *c != '-' && *c != '=').map(|c| c.to_ascii_uppercase()).collect();
    let mut spec = data_encoding::BASE32_NOPAD.specification();
    spec.check_trailing_bits = false;
    let enc = spec.encoding().map_err(|e| Error::Invalid(e.to_string()))?;
    enc.decode(clean.as_bytes()).map_err(|_| Error::Invalid("TOTP secret is not valid base32".into()))
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn parse(input: &str) -> Result<TotpSpec> {
    let input = input.trim();
    let mut spec = TotpSpec { secret: vec![], digits: 6, period: 30, algo: Algo::Sha1 };
    if let Some(rest) = input.strip_prefix("otpauth://totp/").or_else(|| input.strip_prefix("otpauth://TOTP/")) {
        let query = rest.split_once('?').map(|(_, q)| q).unwrap_or("");
        for pair in query.split('&') {
            let (k, v) = pair.split_once('=').unwrap_or((pair, ""));
            let v = percent_decode(v);
            match k.to_ascii_lowercase().as_str() {
                "secret" => spec.secret = decode_base32(&v)?,
                "digits" => spec.digits = v.parse().map_err(|_| Error::Invalid("digits".into()))?,
                "period" => spec.period = v.parse().map_err(|_| Error::Invalid("period".into()))?,
                "algorithm" => {
                    spec.algo = match v.to_ascii_uppercase().as_str() {
                        "SHA1" => Algo::Sha1,
                        "SHA256" => Algo::Sha256,
                        "SHA512" => Algo::Sha512,
                        _ => return Err(Error::Invalid("unsupported TOTP algorithm".into())),
                    }
                }
                _ => {}
            }
        }
    } else {
        spec.secret = decode_base32(input)?;
    }
    if spec.secret.is_empty() || !(6..=8).contains(&spec.digits) || spec.period == 0 {
        return Err(Error::Invalid("invalid TOTP settings".into()));
    }
    Ok(spec)
}

fn hotp(spec: &TotpSpec, counter: u64) -> u32 {
    let msg = counter.to_be_bytes();
    let h: Vec<u8> = match spec.algo {
        Algo::Sha1 => {
            let mut m = <Hmac<sha1::Sha1> as KeyInit>::new_from_slice(&spec.secret).unwrap();
            m.update(&msg);
            m.finalize().into_bytes().to_vec()
        }
        Algo::Sha256 => {
            let mut m = <Hmac<sha2::Sha256> as KeyInit>::new_from_slice(&spec.secret).unwrap();
            m.update(&msg);
            m.finalize().into_bytes().to_vec()
        }
        Algo::Sha512 => {
            let mut m = <Hmac<sha2::Sha512> as KeyInit>::new_from_slice(&spec.secret).unwrap();
            m.update(&msg);
            m.finalize().into_bytes().to_vec()
        }
    };
    let off = (h[h.len() - 1] & 0x0f) as usize;
    let bin = u32::from_be_bytes([h[off] & 0x7f, h[off + 1], h[off + 2], h[off + 3]]);
    bin % 10u32.pow(spec.digits)
}

/// Validate a TOTP secret / URI without producing a code.
pub fn validate(input: &str) -> Result<()> {
    parse(input).map(|_| ())
}

pub fn code_at(input: &str, unix_secs: u64) -> Result<TotpCode> {
    let spec = parse(input)?;
    let v = hotp(&spec, unix_secs / spec.period);
    Ok(TotpCode {
        code: format!("{:0width$}", v, width = spec.digits as usize),
        remaining: spec.period - unix_secs % spec.period,
        period: spec.period,
    })
}

pub fn code_now(input: &str) -> Result<TotpCode> {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_secs();
    code_at(input, now)
}

#[cfg(test)]
mod tests {
    use super::*;
    // RFC 6238 Appendix B test vectors (SHA1 secret "12345678901234567890").
    const SECRET_B32: &str = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ";
    #[test]
    fn rfc6238_vectors() {
        let uri = format!("otpauth://totp/x?secret={SECRET_B32}&digits=8");
        assert_eq!(code_at(&uri, 59).unwrap().code, "94287082");
        assert_eq!(code_at(&uri, 1111111109).unwrap().code, "07081804");
        assert_eq!(code_at(&uri, 2000000000).unwrap().code, "69279037");
        let c = code_at(&SECRET_B32.to_lowercase(), 59).unwrap();
        assert_eq!(c.code, "287082");
        assert_eq!(c.remaining, 1);
        assert!(validate("not base32!").is_err());
    }
}
