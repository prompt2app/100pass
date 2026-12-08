// New-version check for the extension itself (plain functions, no chrome.* here, so they can be unit tested).
//
// The official site publishes one small JSON file per product. The extension reads its
// `parts.extension` ({ version, download }); the first file layout only had `extension: "0.1.x"`.

/** Read once a day by the background (plain GET, no query string, nothing sent). */
export const UPDATE_URL = "https://prompt2app.dev/apps/100pass/latest.json";
/** The first version file; still on the site. Tried when the one above cannot be read. */
export const LEGACY_UPDATE_URL = "https://prompt2app.dev/downloads/100pass-latest.json";
export const DOWNLOAD_PAGE = "https://prompt2app.dev/apps/100pass/";

export type ExtUpdate = { version: string; download: string };

const clean = (v: unknown) => (typeof v === "string" ? v.trim().replace(/^v/i, "") : "");
const https = (u: unknown): u is string => typeof u === "string" && u.startsWith("https://");

/** "0.1.10" > "0.1.9", numerically. Missing parts count as 0; a part stops at the first non-digit. */
export function newer(a: string, b: string): boolean {
  const parse = (v: string) => clean(v).split(".").map((p) => parseInt(p, 10) || 0);
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  }
  return false;
}

/** The extension part of either file layout, or null. Non-https download links fall back to the product page. */
export function extensionUpdateFrom(json: unknown): ExtUpdate | null {
  if (!json || typeof json !== "object") return null;
  const j = json as Record<string, any>;
  const part = j.parts && typeof j.parts === "object" ? j.parts.extension : null;
  const version = clean(part?.version) || clean(j.extension);
  if (!version) return null;
  const download = [part?.download, j.downloads?.extension].find(https) ?? DOWNLOAD_PAGE;
  return { version, download };
}

/** A test URL set in chrome.storage.local is used only if it is https or a local http server. */
export function allowedOverride(u: unknown): string | null {
  if (typeof u !== "string") return null;
  try {
    const url = new URL(u.trim());
    if (url.protocol === "https:") return url.href;
    if (url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)) return url.href;
  } catch {
    /* not a URL */
  }
  return null;
}

/** What to offer: the newest known version, if newer than this one and not skipped. */
export function offer(mine: string, known: (ExtUpdate | null | undefined)[], skipped?: string | null): ExtUpdate | null {
  let best: ExtUpdate | null = null;
  for (const k of known) if (k?.version && (!best || newer(k.version, best.version))) best = k;
  if (!best || !newer(best.version, mine) || best.version === skipped) return null;
  return best;
}
