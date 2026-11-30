// Registrable-domain ("site") helper. Mirrors crates/vault-core/src/url.rs so the extension and the
// desktop app agree on which pages belong together (passport.csdn.net and blog.csdn.net -> csdn.net).

const MULTI_SUFFIXES = new Set([
  "com.cn", "net.cn", "org.cn", "gov.cn", "edu.cn", "ac.cn", "com.hk", "com.tw", "co.jp", "ne.jp",
  "or.jp", "co.uk", "org.uk", "ac.uk", "com.au", "net.au", "co.kr", "com.sg", "co.nz", "com.br",
]);

/** Site of a page URL, or "" when the URL cannot be parsed. */
export function siteOf(url: string): string {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "";
  }
  host = host.replace(/^www\./, "");
  const labels = host.split(".");
  // IP addresses and single-label hosts are their own site.
  if (labels.length < 2 || /^[\d.]+$/.test(host) || host.includes(":")) return host;
  const n = labels.length;
  const take = n >= 3 && MULTI_SUFFIXES.has(labels.slice(-2).join(".")) ? 3 : 2;
  return labels.slice(Math.max(0, n - take)).join(".");
}
