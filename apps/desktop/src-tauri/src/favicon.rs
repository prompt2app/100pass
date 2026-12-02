//! Website icons for login items. Fetched straight from the site itself (no third-party
//! icon service learns which sites the user has accounts on), then cached inside the
//! encrypted vault (see `Vault::put_local_cache`).

use std::sync::OnceLock;
use std::time::Duration;

use base64::Engine as _;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use tokio::sync::Semaphore;

const MAX_PAGE_BYTES: usize = 512 * 1024;
const MAX_ICON_BYTES: usize = 256 * 1024;
const MAX_PARALLEL: usize = 6;
pub const CACHE_KIND: &str = "site-icon";
const FOUND_TTL_MS: i64 = 30 * 24 * 3600 * 1000;
const MISSING_TTL_MS: i64 = 3 * 24 * 3600 * 1000;

#[derive(Serialize, Deserialize)]
pub struct Cached {
    /// When it was fetched (ms since epoch).
    pub at: i64,
    /// `data:` URL, or `None` when the site has no usable icon.
    pub icon: Option<String>,
}

impl Cached {
    pub fn is_fresh(&self, now: i64) -> bool {
        let ttl = if self.icon.is_some() { FOUND_TTL_MS } else { MISSING_TTL_MS };
        now - self.at < ttl
    }
}

/// The host to fetch an icon for, or `None` for addresses we should not contact
/// (IP addresses, intranet names): those keep the letter avatar.
pub fn icon_host(url: &str) -> Option<String> {
    let host = vault_core::url::host_of(url)?;
    let ok_chars = host.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '.');
    let tld = host.rsplit('.').next().unwrap_or("");
    let internal = ["local", "lan", "internal", "localhost", "home", "corp", "intranet", "test", "invalid"];
    if !ok_chars
        || !host.contains('.')
        || host.parse::<std::net::IpAddr>().is_ok()
        || tld.chars().all(|c| c.is_ascii_digit())
        || internal.contains(&tld)
    {
        return None;
    }
    Some(host)
}

fn client() -> &'static reqwest::Client {
    static C: OnceLock<reqwest::Client> = OnceLock::new();
    C.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(10))
            .user_agent("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15")
            .build()
            .expect("http client")
    })
}

fn limiter() -> &'static Semaphore {
    static S: OnceLock<Semaphore> = OnceLock::new();
    S.get_or_init(|| Semaphore::new(MAX_PARALLEL))
}

/// Read at most `limit` bytes; `None` if the body is larger.
async fn read_capped(mut resp: reqwest::Response, limit: usize, truncate: bool) -> Option<Vec<u8>> {
    let mut buf = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        buf.extend_from_slice(&chunk);
        if buf.len() > limit {
            if truncate {
                buf.truncate(limit);
                return Some(buf);
            }
            return None;
        }
    }
    Some(buf)
}

/// Fetch the icon for `host`: the icons the home page declares, then `/favicon.ico`,
/// then the same for the parent site (e.g. `alipay.com` for `cashier.alipay.com`)
/// and its `www.` host.
pub async fn fetch(host: &str) -> Option<String> {
    let _permit = limiter().acquire().await.ok()?;
    let mut hosts = vec![host.to_string()];
    let site = vault_core::url::site_of(host);
    if site != host {
        hosts.push(site.clone());
    }
    // Some bare domains only serve a redirect script; their `www.` page has the icons.
    hosts.push(format!("www.{site}"));
    for h in hosts {
        for candidate in candidates(&h).await {
            if let Some(icon) = download_icon(&candidate).await {
                return Some(icon);
            }
        }
    }
    None
}

async fn candidates(host: &str) -> Vec<Url> {
    let mut out = Vec::new();
    let home = Url::parse(&format!("https://{host}/")).ok();
    let Some(home) = home else { return out };
    if let Ok(resp) = client().get(home.clone()).send().await {
        let base = resp.url().clone();
        let html_ok = resp.status().is_success()
            && resp
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .and_then(|v| v.to_str().ok())
                .is_none_or(|v| v.contains("html"));
        if html_ok && let Some(body) = read_capped(resp, MAX_PAGE_BYTES, true).await {
            let html = String::from_utf8_lossy(&body);
            for href in icon_links(&html) {
                if let Ok(u) = base.join(&href)
                    && matches!(u.scheme(), "https" | "http" | "data")
                    && !out.contains(&u)
                {
                    out.push(u);
                }
            }
            // The page may have redirected to another host (e.g. a login domain).
            if let Ok(u) = base.join("/favicon.ico")
                && !out.contains(&u)
            {
                out.push(u);
            }
        }
    }
    if let Ok(u) = home.join("/favicon.ico")
        && !out.contains(&u)
    {
        out.push(u);
    }
    out
}

async fn download_icon(url: &Url) -> Option<String> {
    let bytes = if url.scheme() == "data" {
        let (meta, data) = url.as_str().strip_prefix("data:")?.split_once(',')?;
        if meta.ends_with(";base64") {
            base64::engine::general_purpose::STANDARD.decode(data.trim()).ok()?
        } else {
            percent_decode(data)
        }
    } else {
        let resp = client().get(url.clone()).send().await.ok()?;
        if !resp.status().is_success() {
            return None;
        }
        read_capped(resp, MAX_ICON_BYTES, false).await?
    };
    if bytes.len() > MAX_ICON_BYTES {
        return None;
    }
    let mime = sniff(&bytes)?;
    Some(format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&bytes)
    ))
}

fn percent_decode(s: &str) -> Vec<u8> {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%'
            && i + 2 < b.len()
            && let Ok(v) = u8::from_str_radix(std::str::from_utf8(&b[i + 1..i + 3]).unwrap_or(""), 16)
        {
            out.push(v);
            i += 3;
        } else {
            out.push(b[i]);
            i += 1;
        }
    }
    out
}

/// The image type, judged from the bytes (servers often send wrong content types,
/// or an HTML error page with status 200).
pub fn sniff(b: &[u8]) -> Option<&'static str> {
    if b.len() < 4 {
        return None;
    }
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if b.starts_with(&[0, 0, 1, 0]) {
        return Some("image/x-icon");
    }
    if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        return Some("image/jpeg");
    }
    if b.starts_with(b"GIF8") {
        return Some("image/gif");
    }
    if b.len() >= 12 && b.starts_with(b"RIFF") && &b[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    let head = String::from_utf8_lossy(&b[..b.len().min(1024)]).to_ascii_lowercase();
    if head.contains("<svg") {
        // Shown through <img>, where SVG scripts never run.
        return Some("image/svg+xml");
    }
    None
}

/// `href`s of icon `<link>` tags, best first (larger and apple-touch icons before small ones).
pub fn icon_links(html: &str) -> Vec<String> {
    let lower = html.to_ascii_lowercase();
    let mut found: Vec<(u32, String)> = Vec::new();
    let mut pos = 0;
    while let Some(i) = lower[pos..].find("<link") {
        let start = pos + i;
        let Some(end) = lower[start..].find('>') else { break };
        let tag = &html[start..start + end];
        pos = start + end;
        let attrs = parse_attrs(tag);
        let get = |k: &str| attrs.iter().find(|(n, _)| n == k).map(|(_, v)| v.as_str());
        let rel = get("rel").unwrap_or("").to_ascii_lowercase();
        let rels: Vec<&str> = rel.split_ascii_whitespace().collect();
        let is_icon = rels.contains(&"icon") || rels.contains(&"apple-touch-icon") || rels.contains(&"apple-touch-icon-precomposed");
        if !is_icon || rels.contains(&"mask-icon") {
            continue;
        }
        let Some(href) = get("href").map(|h| h.trim().to_string()).filter(|h| !h.is_empty()) else {
            continue;
        };
        let size: u32 = get("sizes")
            .and_then(|s| s.split_ascii_whitespace().filter_map(|p| p.split(['x', 'X']).next()?.parse().ok()).max())
            .unwrap_or(if rel.contains("apple") { 180 } else { 16 });
        let is_svg = href.to_ascii_lowercase().ends_with(".svg") || get("type") == Some("image/svg+xml");
        // SVGs scale perfectly; otherwise the smallest icon that is sharp on a retina avatar
        // (≥ 64 px), then the largest of the small ones.
        let score = if is_svg { 1000 } else if size >= 64 { 900 - size.min(2048) / 4 } else { size * 10 };
        found.push((score, href));
    }
    found.sort_by(|a, b| b.0.cmp(&a.0));
    found.into_iter().map(|(_, h)| decode_entities(&h)).collect()
}

fn decode_entities(s: &str) -> String {
    s.replace("&amp;", "&").replace("&#38;", "&").replace("&quot;", "\"").replace("&#x2F;", "/").replace("&#47;", "/")
}

/// Attribute (name, value) pairs of one tag, names lower-cased.
fn parse_attrs(tag: &str) -> Vec<(String, String)> {
    let b: Vec<char> = tag.chars().collect();
    let mut i = 0;
    // Skip "<link".
    while i < b.len() && !b[i].is_whitespace() {
        i += 1;
    }
    let mut out = Vec::new();
    while i < b.len() {
        while i < b.len() && (b[i].is_whitespace() || b[i] == '/') {
            i += 1;
        }
        let ns = i;
        while i < b.len() && !b[i].is_whitespace() && b[i] != '=' && b[i] != '/' {
            i += 1;
        }
        let name: String = b[ns..i].iter().collect::<String>().to_ascii_lowercase();
        while i < b.len() && b[i].is_whitespace() {
            i += 1;
        }
        let mut value = String::new();
        if i < b.len() && b[i] == '=' {
            i += 1;
            while i < b.len() && b[i].is_whitespace() {
                i += 1;
            }
            if i < b.len() && (b[i] == '"' || b[i] == '\'') {
                let q = b[i];
                i += 1;
                let vs = i;
                while i < b.len() && b[i] != q {
                    i += 1;
                }
                value = b[vs..i].iter().collect();
                i += 1;
            } else {
                let vs = i;
                while i < b.len() && !b[i].is_whitespace() {
                    i += 1;
                }
                value = b[vs..i].iter().collect();
            }
        }
        if name.is_empty() {
            i += 1;
        } else {
            out.push((name, value));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_icon_links_best_first() {
        let html = r#"<html><head>
            <link rel="stylesheet" href="/a.css">
            <link rel="shortcut icon" href="/favicon-16.png" sizes="16x16">
            <LINK REL='icon' type="image/png" sizes="32x32" href='/fav32.png?a=1&amp;b=2'>
            <link rel="apple-touch-icon" href="/apple.png">
            <link rel="mask-icon" href="/mask.svg">
            <link href=/bare.ico rel=icon>
        </head></html>"#;
        let links = icon_links(html);
        assert_eq!(links[0], "/apple.png");
        assert_eq!(links[1], "/fav32.png?a=1&b=2");
        assert!(links.contains(&"/favicon-16.png".to_string()));
        assert!(links.contains(&"/bare.ico".to_string()));
        assert!(!links.iter().any(|l| l.contains("mask") || l.contains(".css")));
    }

    #[test]
    fn only_real_images_are_accepted() {
        assert_eq!(sniff(b"\x89PNG\r\n\x1a\n...."), Some("image/png"));
        assert_eq!(sniff(&[0, 0, 1, 0, 1, 0]), Some("image/x-icon"));
        assert_eq!(sniff(b"<?xml version='1.0'?><svg xmlns=..."), Some("image/svg+xml"));
        assert_eq!(sniff(b"<!DOCTYPE html><html>Not found</html>"), None);
        assert_eq!(sniff(b""), None);
    }

    #[test]
    fn skips_ip_addresses_and_intranet_hosts() {
        assert_eq!(icon_host("https://www.GitHub.com/login").as_deref(), Some("github.com"));
        assert_eq!(icon_host("cashier.alipay.com").as_deref(), Some("cashier.alipay.com"));
        assert_eq!(icon_host("119.45.102.226"), None);
        assert_eq!(icon_host("http://192.168.1.1:8080"), None);
        assert_eq!(icon_host("http://nas.local"), None);
        assert_eq!(icon_host("http://localhost:3000"), None);
        assert_eq!(icon_host("router"), None);
        assert_eq!(icon_host(""), None);
    }

    #[test]
    fn decodes_percent_data_urls() {
        assert_eq!(percent_decode("%3Csvg%3E"), b"<svg>");
    }
}

#[cfg(test)]
mod network_tests {
    /// Run by hand: `cargo test -p pass100-desktop -- --ignored live_sites --nocapture`
    #[test]
    #[ignore]
    fn live_sites() {
        for h in ["github.com", "cashiersa128.alipay.com", "account.alibabacloud.com", "bing.com", "dash.cloudflare.com", "51cto.com", "bilibili.com", "apipost.cn"] {
            let r = tauri::async_runtime::block_on(super::fetch(h));
            println!("{h}: {}", r.as_deref().map(|s| &s[..s.len().min(40)]).unwrap_or("NONE"));
        }
    }
}
