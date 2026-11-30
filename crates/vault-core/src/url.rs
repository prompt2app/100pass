//! URL matching for autofill: an item matches a page when they share the same site
//! (registrable domain). Exact host matches rank higher.

/// Lower-cased host of a URL or bare domain, without port or `www.`.
pub fn host_of(url: &str) -> Option<String> {
    let s = url.trim();
    let s = s.split_once("://").map(|(_, r)| r).unwrap_or(s);
    let s = s.split(['/', '?', '#']).next()?;
    let s = s.rsplit_once('@').map(|(_, h)| h).unwrap_or(s);
    let host = if s.starts_with('[') {
        s.split(']').next()?.trim_start_matches('[')
    } else {
        s.split(':').next()?
    };
    let host = host.trim_end_matches('.').to_ascii_lowercase();
    if host.is_empty() {
        return None;
    }
    Some(host.strip_prefix("www.").unwrap_or(&host).to_string())
}

/// Common multi-label public suffixes (enough for typical CN/JP/UK/AU sites).
const MULTI_SUFFIXES: &[&str] = &[
    "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn", "com.hk", "com.tw", "co.jp", "ne.jp",
    "or.jp", "co.uk", "org.uk", "ac.uk", "com.au", "net.au", "co.kr", "com.sg", "co.nz", "com.br",
];

pub fn site_of(host: &str) -> String {
    if host.parse::<std::net::IpAddr>().is_ok() || !host.contains('.') {
        return host.to_string();
    }
    let labels: Vec<&str> = host.split('.').collect();
    let n = labels.len();
    let take = if n >= 3 && MULTI_SUFFIXES.contains(&labels[n - 2..].join(".").as_str()) { 3 } else { 2 };
    labels[n.saturating_sub(take)..].join(".")
}

/// None = no match; higher = better (2 exact host, 1 same site).
pub fn match_score(item_url: &str, page_url: &str) -> Option<u8> {
    let a = host_of(item_url)?;
    let b = host_of(page_url)?;
    if a == b {
        Some(2)
    } else if site_of(&a) == site_of(&b) {
        Some(1)
    } else {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn matching() {
        assert_eq!(host_of("https://user@www.GitHub.com:443/x?y").as_deref(), Some("github.com"));
        assert_eq!(match_score("github.com", "https://github.com/login"), Some(2));
        assert_eq!(match_score("https://accounts.google.com", "https://mail.google.com"), Some(1));
        assert_eq!(match_score("a.com.cn", "b.com.cn"), None);
        assert_eq!(match_score("https://evilgithub.com", "https://github.com"), None);
        assert_eq!(match_score("http://192.168.1.1", "http://192.168.1.1:8080/"), Some(2));
        assert_eq!(match_score("http://192.168.1.1", "http://192.168.1.2"), None);
    }
}
