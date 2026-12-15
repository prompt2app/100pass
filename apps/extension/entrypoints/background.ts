// Background service worker: the only part of the extension that talks to the
// desktop app (through the native-messaging host). Content scripts never choose
// which URL they are on: we always use the URL Chrome reports for the sender frame.

import { siteOf as registrableSite } from "../utils/site";
import { setDesktopLang } from "../utils/i18n";
import { allowedOverride, extensionUpdateFrom, LEGACY_UPDATE_URL, offer, UPDATE_URL, type ExtUpdate } from "../utils/update";

const HOST = "com.pass100.native";
const PENDING_TTL_MS = 2 * 60 * 1000;
// After the user closes the card, don't offer it again on the same site for this long.
const CARD_COOLDOWN_MS = 10 * 60 * 1000;
// Minimum gap between desktop lookups for the same frame (the page can re-report on every DOM change).
const LOOKUP_GAP_MS = 3000;
// The account last filled in a tab goes first on that tab's 2FA step (password page -> 验证码 page).
const LAST_FILL_TTL_MS = 5 * 60 * 1000;
const lastFillKey = (tabId: number) => `lastfill:${tabId}`;

type FillMode = "login" | "totp";
const modeOf = (m: unknown): FillMode => (m === "totp" ? "totp" : "login");
const lastLookup = new Map<string, number>();

type Reply = { ok: boolean; error?: string; [k: string]: unknown };

let port: chrome.runtime.Port | null = null;
let nextId = 1;
const waiting = new Map<number, (r: Reply) => void>();

function connect(): chrome.runtime.Port {
  if (port) return port;
  const p = chrome.runtime.connectNative(HOST);
  p.onMessage.addListener((msg: Reply & { rid?: number }) => {
    const cb = msg.rid != null ? waiting.get(msg.rid) : undefined;
    if (cb) {
      waiting.delete(msg.rid!);
      cb(msg);
    }
  });
  p.onDisconnect.addListener(() => {
    const err = chrome.runtime.lastError?.message ?? "";
    port = null;
    for (const cb of waiting.values()) cb({ ok: false, error: err.includes("not found") ? "host_missing" : "disconnected" });
    waiting.clear();
  });
  port = p;
  return p;
}

function native(msg: Record<string, unknown>, timeoutMs = 15000): Promise<Reply> {
  return new Promise((resolve) => {
    const rid = nextId++;
    const timer = setTimeout(() => {
      waiting.delete(rid);
      resolve({ ok: false, error: "timeout" });
    }, timeoutMs);
    waiting.set(rid, (r) => {
      clearTimeout(timer);
      resolve(r);
    });
    try {
      connect().postMessage({ ...msg, rid });
    } catch {
      clearTimeout(timer);
      waiting.delete(rid);
      resolve({ ok: false, error: "host_missing" });
    }
  });
}

interface Pending {
  url: string;
  title: string;
  username: string;
  password: string;
  action: "create" | "update";
  /** The vault was locked: saving queues it in the desktop app until the next unlock. */
  locked?: boolean;
  at: number;
}

const pendingKey = (tabId: number) => `pending:${tabId}`;

async function getPending(tabId: number): Promise<Pending | null> {
  const key = pendingKey(tabId);
  const p = (await chrome.storage.session.get(key))[key] as Pending | undefined;
  if (!p || Date.now() - p.at > PENDING_TTL_MS) return null;
  return p;
}

const dismissKey = (tabId: number, site: string) => `dismissed:${tabId}:${site}`;

// ----- where the user turned prompts off (✕ on the login card, 不保存 on the save prompt) -----
// Kept in chrome.storage.local. ✕ turns the card off for that one page (host + path, and the hash route
// of single-page apps), so the site's real login page still offers the card; 不保存 is for the whole host.
// The popup shows a "prompts are off here" line with a button that turns them back on.
type MuteKind = "login" | "save";
const muteKey = (kind: MuteKind) => `mute:${kind}`;
async function mutedHosts(kind: MuteKind): Promise<string[]> {
  const v = (await chrome.storage.local.get(muteKey(kind)))[muteKey(kind)];
  // Login entries are pages ("host/path"); host-only ones were written by 0.1.17–0.1.18 and are dropped.
  return Array.isArray(v) ? v.filter((h): h is string => typeof h === "string" && (kind !== "login" || h.includes("/"))) : [];
}
/** The page a login-card mute is for: host (www. stripped) + path, plus the route of a #/ hash router. */
function pageOf(url: string): string {
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\./, "");
    if (!host) return "";
    const path = u.pathname.replace(/\/+$/, "") || "/";
    const route = u.hash.startsWith("#/") ? (u.hash.slice(1).split("?")[0] ?? "").replace(/\/+$/, "") : "";
    return `${host}${path}${route ? "#" + route : ""}`;
  } catch {
    return "";
  }
}
async function isMuted(kind: MuteKind, host: string): Promise<boolean> {
  return !!host && (await mutedHosts(kind)).includes(host);
}
async function setMuted(kind: MuteKind, host: string, on: boolean): Promise<void> {
  if (!host) return;
  const list = (await mutedHosts(kind)).filter((h) => h !== host);
  if (on) list.push(host);
  await chrome.storage.local.set({ [muteKey(kind)]: list });
}

const siteOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

/** The status reply carries the desktop app's language ("lang"); older apps send none, so the browser language is used. */
async function rememberDesktopLang(r: Reply): Promise<void> {
  await setDesktopLang(r.ok ? r.lang : undefined);
}

// ----- new extension version -----
// Once a day (and when the browser starts) read the official site's version file; the desktop app also
// reports what it read (status reply). A newer, not skipped version shows a notice in the popup and a dot
// on the toolbar icon. Store installs (manifest has update_url) are updated by the store: no reminder.
const UPDATE_ALARM = "update-check";
/** chrome.storage.local keys: what the site lists, what the desktop app lists, the skipped version. */
const UPDATE_SITE_KEY = "updateFromSite";
const UPDATE_DESKTOP_KEY = "updateFromDesktop";
const UPDATE_SKIP_KEY = "updateSkipped";
/** For testing only: another URL for the version file, e.g. http://127.0.0.1:8765/latest.json
 *  (set from the service worker console: chrome.storage.local.set({ debugUpdateUrl: "..." })). */
const UPDATE_URL_DEBUG_KEY = "debugUpdateUrl";
const storeInstall = () => "update_url" in chrome.runtime.getManifest();

async function fetchExtUpdate(url: string): Promise<ExtUpdate | null> {
  try {
    const r = await fetch(url, { cache: "no-store", credentials: "omit", redirect: "follow" });
    return r.ok ? extensionUpdateFrom(await r.json()) : null;
  } catch {
    return null;
  }
}

async function checkExtUpdate(): Promise<void> {
  if (storeInstall()) return;
  const debug = allowedOverride((await chrome.storage.local.get(UPDATE_URL_DEBUG_KEY))[UPDATE_URL_DEBUG_KEY]);
  const found = debug ? await fetchExtUpdate(debug) : (await fetchExtUpdate(UPDATE_URL)) ?? (await fetchExtUpdate(LEGACY_UPDATE_URL));
  // Offline / file not there: keep what we knew.
  if (found) await chrome.storage.local.set({ [UPDATE_SITE_KEY]: found });
  await refreshUpdateBadge();
}

/** The version to offer in the popup, or null. */
async function pendingExtUpdate(): Promise<ExtUpdate | null> {
  if (storeInstall()) return null;
  const v = await chrome.storage.local.get([UPDATE_SITE_KEY, UPDATE_DESKTOP_KEY, UPDATE_SKIP_KEY]);
  return offer(chrome.runtime.getManifest().version, [v[UPDATE_SITE_KEY] as ExtUpdate, v[UPDATE_DESKTOP_KEY] as ExtUpdate], v[UPDATE_SKIP_KEY] as string);
}

async function refreshUpdateBadge(): Promise<void> {
  const u = await pendingExtUpdate();
  await chrome.action.setBadgeText({ text: u ? " " : "" }).catch(() => {});
  if (u) await chrome.action.setBadgeBackgroundColor({ color: "#2f6fed" }).catch(() => {});
}

/** The desktop app's status reply lists the newest extension version it read from the site. */
async function rememberDesktopUpdate(r: Reply): Promise<void> {
  if (!r.ok || typeof r.latest_extension !== "string" || !r.latest_extension) return;
  const download = typeof r.extension_download === "string" && r.extension_download.startsWith("https://") ? r.extension_download : undefined;
  const u = extensionUpdateFrom({ parts: { extension: { version: r.latest_extension, download } } });
  if (u) {
    await chrome.storage.local.set({ [UPDATE_DESKTOP_KEY]: u });
    await refreshUpdateBadge();
  }
}

async function scheduleUpdateChecks(): Promise<void> {
  // Store builds have no "alarms" permission (see wxt.config.ts) and never check.
  if (storeInstall() || !chrome.alarms) return;
  if (!(await chrome.alarms.get(UPDATE_ALARM))) chrome.alarms.create(UPDATE_ALARM, { delayInMinutes: 1, periodInMinutes: 24 * 60 });
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

/**
 * Ask the desktop app which logins match one frame, and offer the card in the top frame when there are any.
 * Only ids/titles/usernames are forwarded to the page; secrets are never sent here.
 */
async function offerCard(tabId: number, frameUrl: string, topUrl: string, otp: boolean): Promise<Reply> {
  // The 2FA step often follows the password step within a second: it gets its own throttle slot.
  const key = `${tabId}|${frameUrl}|${otp ? "otp" : ""}`;
  const now = Date.now();
  if (now - (lastLookup.get(key) ?? 0) < LOOKUP_GAP_MS) return { ok: true, throttled: true };
  lastLookup.set(key, now);

  if (await isMuted("login", pageOf(topUrl))) return { ok: true, muted: true };
  const site = registrableSite(topUrl);
  const dk = dismissKey(tabId, site);
  const dismissedAt = ((await chrome.storage.session.get(dk))[dk] as number | undefined) ?? 0;
  if (now - dismissedAt < CARD_COOLDOWN_MS) return { ok: true, dismissed: true };

  // Keep the desktop app's language current for the card and the save prompt (no need to wait for it).
  void native({ cmd: "status" }, 5000).then(rememberDesktopLang);
  const r = await native({ cmd: "find", url: frameUrl }, 5000);
  // Desktop app not running / not connected: stay silent on the page.
  if (!r.ok && r.error !== "locked") return { ok: false, error: r.error };
  let items = r.ok
    ? ((r.items as { id: string; title: string; username: string; has_totp?: boolean }[]) ?? [])
        .slice(0, 8)
        .map((i) => ({ id: i.id, title: i.title, username: i.username, has_totp: !!i.has_totp }))
    : [];
  if (otp) {
    // 2FA step: only accounts that have a 2FA secret, and the one just used to log in first.
    items = items.filter((i) => i.has_totp);
    const lk = lastFillKey(tabId);
    const last = (await chrome.storage.session.get(lk))[lk] as { id: string; at: number } | undefined;
    if (last && now - last.at < LAST_FILL_TTL_MS) items.sort((a, b) => Number(b.id === last.id) - Number(a.id === last.id));
  }
  if (r.ok && items.length === 0) return { ok: true, items: 0 };
  await chrome.tabs.sendMessage(tabId, { type: "show-card", locked: !r.ok, items, otp }, { frameId: 0 }).catch(() => {});
  return { ok: true, items: items.length };
}

/**
 * Fill one item into every frame of the tab that has a login form. The probe is broadcast; each
 * frame that has a login form answers with "fill-here", and the desktop app decides per frame URL.
 */
async function fillProbe(tabId: number, id: string, submit: boolean, mode: FillMode): Promise<Reply> {
  const probe = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  await chrome.tabs.sendMessage(tabId, { type: "fill-probe", id, submit, probe, mode }).catch(() => {});
  return { ok: true };
}

// ----- payment cards -----

const cardPageKey = (tabId: number) => `cardpage:${tabId}`;
const payDismissKey = (tabId: number, site: string) => `paydismissed:${tabId}:${site}`;
type CardSummary = { id: string; title: string; username: string; brand?: string | null };

/** A frame shows a card-number box: remember it for the popup, and offer the vault's cards in the top frame. */
async function offerPayCard(tabId: number, frameUrl: string, topUrl: string): Promise<Reply> {
  const key = `${tabId}|${frameUrl}|card`;
  const now = Date.now();
  const site = registrableSite(topUrl);
  await chrome.storage.session.set({ [cardPageKey(tabId)]: { site, at: now } });
  if (now - (lastLookup.get(key) ?? 0) < LOOKUP_GAP_MS) return { ok: true, throttled: true };
  lastLookup.set(key, now);
  const dk = payDismissKey(tabId, site);
  const dismissedAt = ((await chrome.storage.session.get(dk))[dk] as number | undefined) ?? 0;
  if (now - dismissedAt < CARD_COOLDOWN_MS) return { ok: true, dismissed: true };
  const r = await native({ cmd: "cards" }, 5000);
  if (!r.ok && r.error !== "locked") return { ok: false, error: r.error };
  const items = r.ok ? ((r.items as CardSummary[]) ?? []).slice(0, 8) : [];
  if (r.ok && items.length === 0) return { ok: true, items: 0 };
  await chrome.tabs.sendMessage(tabId, { type: "show-pay-card", locked: !r.ok, items }, { frameId: 0 }).catch(() => {});
  return { ok: true, items: items.length };
}

const addrPageKey = (tabId: number) => `addrpage:${tabId}`;

/** Does the active tab's current page have a card form (or, with addrPageKey, an address form)? */
async function tabHasCardForm(tab: chrome.tabs.Tab, keyOf = cardPageKey): Promise<boolean> {
  if (tab.id == null || !tab.url) return false;
  const k = keyOf(tab.id);
  const v = (await chrome.storage.session.get(k))[k] as { site: string; at: number } | undefined;
  return !!v && v.site === registrableSite(tab.url);
}

// Card fills waiting for a frame with card boxes to answer the probe.
const cardProbes = new Map<string, (ok: boolean) => void>();

/**
 * Fill a card into the frames of the tab that show card boxes. Answers ok once a frame was filled,
 * or no_card_field when no frame answered within 1.5 s.
 */
async function fillCardProbe(tabId: number, id: string, type: "card-probe" | "addr-probe" = "card-probe"): Promise<Reply> {
  const probe = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const answered = new Promise<boolean>((res) => {
    cardProbes.set(probe, res);
    setTimeout(() => res(false), 1500);
  });
  await chrome.tabs.sendMessage(tabId, { type, id, probe }).catch(() => {});
  const ok = await answered;
  setTimeout(() => cardProbes.delete(probe), 15000);
  return ok ? { ok: true } : { ok: false, error: "no_card_field" };
}

// One submit per probe: if several frames of the page match the item, only the first one that fills submits.
const submitClaimed = new Set<string>();
function claimSubmit(probe: string): boolean {
  if (!probe || submitClaimed.has(probe)) return false;
  submitClaimed.add(probe);
  setTimeout(() => submitClaimed.delete(probe), 15000);
  return true;
}

// Frames with a password field win over username-only frames (stray search / comment boxes on the host page):
// a username-only frame fills only if no password frame has answered the same probe.
const pwFrameSeen = new Set<string>();
const sleepMs = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

async function handle(msg: any, sender: chrome.runtime.MessageSender): Promise<unknown> {
  const fromContent = sender.tab != null && sender.id === chrome.runtime.id && sender.url != null;
  const fromPopup = sender.tab == null && sender.id === chrome.runtime.id && (sender.url ?? "").startsWith(chrome.runtime.getURL(""));
  const frameUrl = sender.url ?? "";
  const popupOnly = ["status", "ext-update", "ext-update-skip", "show", "generate", "search", "copy", "reveal", "detail", "find-tab", "fill-tab", "fill-card-tab", "fill-address-tab", "unmute-tab"];
  if (popupOnly.includes(msg?.type) && !fromPopup && msg?.type !== "show") return { ok: false, error: "forbidden" };
  switch (msg?.type) {
    // ----- from content scripts (URL taken from the sender frame) -----
    case "find":
      if (!fromContent) return { ok: false };
      return native({ cmd: "find", url: frameUrl });
    case "fill":
      if (!fromContent) return { ok: false };
      return native({ cmd: "fill", id: String(msg.id), url: frameUrl });
    case "save-candidate": {
      if (!fromContent || !msg.password) return { ok: false };
      if (await isMuted("save", siteOf(sender.tab?.url ?? frameUrl))) return { ok: true, muted: true };
      const r = await native({ cmd: "check_save", url: frameUrl, username: String(msg.username ?? ""), password: String(msg.password) });
      if (r.ok && (r.action === "create" || r.action === "update")) {
        const p: Pending = {
          url: frameUrl,
          title: String(sender.tab?.title ?? ""),
          username: String(msg.username ?? ""),
          password: String(msg.password),
          action: r.action as "create" | "update",
          locked: !!r.locked,
          at: Date.now(),
        };
        await chrome.storage.session.set({ [pendingKey(sender.tab!.id!)]: p });
        // If the page doesn't navigate, show the prompt in the top frame shortly.
        setTimeout(() => chrome.tabs.sendMessage(sender.tab!.id!, { type: "show-save" }, { frameId: 0 }).catch(() => {}), 1200);
      }
      return r;
    }
    case "get-pending": {
      if (!fromContent || sender.frameId !== 0) return null;
      const p = await getPending(sender.tab!.id!);
      if (!p || siteOf(p.url) === "" ) return null;
      return { action: p.action, locked: !!p.locked, username: p.username, site: siteOf(p.url) };
    }
    case "save-confirm": {
      if (!fromContent) return { ok: false };
      const p = await getPending(sender.tab!.id!);
      await chrome.storage.session.remove(pendingKey(sender.tab!.id!));
      if (!p) return { ok: false, error: "expired" };
      return native({ cmd: "save", url: p.url, title: p.title, username: p.username, password: p.password });
    }
    // A frame reports that its set of login fields changed (page load, SPA modal, two-step field).
    case "login-seen": {
      if (!fromContent || sender.tab?.id == null) return { ok: false };
      return offerCard(sender.tab.id, frameUrl, sender.tab.url ?? frameUrl, !!msg.otp);
    }
    // The card (top frame) asks to fill an item into the frames that have a login form.
    case "card-fill": {
      if (!fromContent || sender.frameId !== 0 || sender.tab?.id == null) return { ok: false };
      return fillProbe(sender.tab.id, String(msg.id ?? ""), !!msg.submit, modeOf(msg.mode));
    }
    case "card-dismiss": {
      if (!fromContent || sender.frameId !== 0 || sender.tab?.id == null) return { ok: false };
      const site = registrableSite(sender.tab.url ?? frameUrl);
      // Payment card: quiet on this site for 10 minutes. The login card is muted for its page only (below),
      // so the site's login page still offers it.
      if (msg.pay) await chrome.storage.session.set({ [payDismissKey(sender.tab.id, site)]: Date.now() });
      // ✕ on the login card: this page never shows the card again (the popup can turn it back on).
      if (!msg.pay) await setMuted("login", pageOf(sender.tab.url ?? frameUrl), true);
      return { ok: true };
    }
    // A frame with a login form answered a fill-probe: fill it only if the desktop app matches its URL.
    case "fill-here": {
      if (!fromContent || sender.tab?.id == null) return { ok: false };
      const probe = String(msg.probe ?? "");
      if (msg.pw) {
        pwFrameSeen.add(probe);
        setTimeout(() => pwFrameSeen.delete(probe), 15000);
      } else {
        await sleepMs(800);
        if (pwFrameSeen.has(probe)) return { ok: false, error: "password_frame_preferred" };
      }
      const r = await native({ cmd: "fill", id: String(msg.id ?? ""), url: frameUrl });
      if (r.ok) {
        const submit = !!msg.submit && claimSubmit(String(msg.probe ?? ""));
        await chrome.storage.session.set({ [lastFillKey(sender.tab.id)]: { id: String(msg.id ?? ""), at: Date.now() } });
        await chrome.tabs.sendMessage(sender.tab.id, { type: "do-fill", creds: r, submit, mode: modeOf(msg.mode) }, { frameId: sender.frameId }).catch(() => {});
      }
      return { ok: !!r.ok, error: r.error };
    }
    // ----- payment cards (from content scripts) -----
    case "card-seen": {
      if (!fromContent || sender.tab?.id == null) return { ok: false };
      return offerPayCard(sender.tab.id, frameUrl, sender.tab.url ?? frameUrl);
    }
    // The vault's cards for the in-field menu (masked numbers only).
    case "cards":
      if (!fromContent) return { ok: false };
      return native({ cmd: "cards" }, 5000);
    // A real click on a card in the page's menu or floating card: fill every frame that shows card boxes.
    case "fill-card": {
      if (!fromContent || sender.tab?.id == null) return { ok: false };
      return fillCardProbe(sender.tab.id, String(msg.id ?? ""));
    }
    // A frame with card boxes answered a card-probe: the desktop app gives the card, sent to that frame only.
    case "card-here": {
      if (!fromContent || sender.tab?.id == null) return { ok: false };
      const done = cardProbes.get(String(msg.probe ?? ""));
      if (!done) return { ok: false, error: "expired" };
      const r = await native({ cmd: "fill_card", id: String(msg.id ?? "") });
      if (!r.ok) return { ok: false, error: r.error };
      const card = { number: r.number, holder: r.holder, exp_month: r.exp_month, exp_year: r.exp_year, cvv: r.cvv, billing: r.billing ?? null };
      await chrome.tabs.sendMessage(sender.tab.id, { type: "do-card-fill", card }, { frameId: sender.frameId }).catch(() => {});
      done(true);
      return { ok: true };
    }
    // ----- addresses (identity items), same flow as cards -----
    case "addr-seen": {
      if (!fromContent || sender.tab?.id == null) return { ok: false };
      await chrome.storage.session.set({ [addrPageKey(sender.tab.id)]: { site: registrableSite(sender.tab.url ?? frameUrl), at: Date.now() } });
      return { ok: true };
    }
    case "identities":
      if (!fromContent) return { ok: false };
      return native({ cmd: "identities" }, 5000);
    case "fill-address": {
      if (!fromContent || sender.tab?.id == null) return { ok: false };
      return fillCardProbe(sender.tab.id, String(msg.id ?? ""), "addr-probe");
    }
    case "addr-here": {
      if (!fromContent || sender.tab?.id == null) return { ok: false };
      const done = cardProbes.get(String(msg.probe ?? ""));
      if (!done) return { ok: false, error: "expired" };
      const r = await native({ cmd: "fill_identity", id: String(msg.id ?? "") });
      if (!r.ok) return { ok: false, error: r.error };
      const keys = ["name", "given", "family", "phone", "email", "country", "province", "city", "district", "street", "line2", "postal_code"];
      const address = Object.fromEntries(keys.map((k) => [k, String(r[k] ?? "")]));
      await chrome.tabs.sendMessage(sender.tab.id, { type: "do-addr-fill", address }, { frameId: sender.frameId }).catch(() => {});
      done(true);
      return { ok: true };
    }
    // A frame wants to tell the user something (e.g. "finish the captcha"): show it in the top frame.
    case "hint": {
      if (!fromContent || sender.tab?.id == null) return { ok: false };
      await chrome.tabs.sendMessage(sender.tab.id, { type: "show-hint", text: String(msg.text ?? "").slice(0, 60) }, { frameId: 0 }).catch(() => {});
      return { ok: true };
    }
    case "save-dismiss": {
      if (!fromContent || sender.tab?.id == null) return { ok: false };
      const p = await getPending(sender.tab.id);
      await chrome.storage.session.remove(pendingKey(sender.tab.id));
      // 不保存 (a new login, not an update): never offer to save on this site again.
      if (p?.action === "create") await setMuted("save", siteOf(sender.tab.url ?? p.url), true);
      return { ok: true };
    }

    // ----- from the popup -----
    case "status": {
      const r = await native({ cmd: "status" }, 5000);
      await rememberDesktopLang(r);
      await rememberDesktopUpdate(r);
      return r;
    }
    case "ext-update": {
      const u = await pendingExtUpdate();
      return u ? { ok: true, ...u, mine: chrome.runtime.getManifest().version } : { ok: false };
    }
    case "ext-update-skip": {
      const u = await pendingExtUpdate();
      if (u) await chrome.storage.local.set({ [UPDATE_SKIP_KEY]: u.version });
      await refreshUpdateBadge();
      return { ok: true };
    }
    case "show":
      return native({ cmd: "show" });
    case "generate":
      return native({ cmd: "generate", options: msg.options });
    case "search":
      return native({ cmd: "search", query: String(msg.query ?? "") });
    case "copy":
      return native({ cmd: "copy", id: String(msg.id), field: String(msg.field) });
    case "reveal":
      return native({ cmd: "reveal", id: String(msg.id), field: String(msg.field ?? "") });
    case "detail":
      return native({ cmd: "detail", id: String(msg.id) });
    case "find-tab": {
      const tab = await activeTab();
      if (!tab?.url) return { ok: true, items: [] };
      const r = await native({ cmd: "find", url: tab.url });
      const host = siteOf(tab.url);
      return {
        ...r,
        card_page: await tabHasCardForm(tab),
        addr_page: await tabHasCardForm(tab, addrPageKey),
        muted_host: host,
        muted_login: await isMuted("login", pageOf(tab.url)),
        muted_save: await isMuted("save", host),
      };
    }
    // The popup's "turn prompts back on" for the active tab's site.
    case "unmute-tab": {
      const tab = await activeTab();
      const host = siteOf(tab?.url ?? "");
      if (!host) return { ok: false };
      await setMuted("login", pageOf(tab!.url!), false);
      await setMuted("save", host, false);
      if (tab?.id != null) {
        await chrome.storage.session.remove(dismissKey(tab.id, registrableSite(tab.url!)));
        // A reload right after this should show the card at once, not wait out the lookup gap.
        for (const k of lastLookup.keys()) if (k.startsWith(`${tab.id}|`)) lastLookup.delete(k);
      }
      return { ok: true };
    }
    case "fill-card-tab": {
      const tab = await activeTab();
      if (!tab?.id) return { ok: false };
      return fillCardProbe(tab.id, String(msg.id ?? ""));
    }
    case "fill-address-tab": {
      const tab = await activeTab();
      if (!tab?.id) return { ok: false };
      return fillCardProbe(tab.id, String(msg.id ?? ""), "addr-probe");
    }
    case "fill-tab": {
      // Popup click = explicit user action. Probe every frame of the active tab, not only the top one:
      // login forms are often inside an iframe (e.g. a passport login modal).
      const tab = await activeTab();
      if (!tab?.id) return { ok: false };
      return fillProbe(tab.id, String(msg.id), !!msg.submit, modeOf(msg.mode));
    }
  }
  return { ok: false, error: "unknown" };
}

export default defineBackground(() => {
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    handle(msg, sender).then(sendResponse);
    return true;
  });
  chrome.alarms?.onAlarm.addListener((a) => {
    if (a.name === UPDATE_ALARM) void checkExtUpdate();
  });
  // Browser start and install / reload (a reloaded newer version clears the dot).
  chrome.runtime.onStartup.addListener(() => void checkExtUpdate());
  chrome.runtime.onInstalled.addListener(() => void checkExtUpdate());
  void scheduleUpdateChecks();
  chrome.tabs.onRemoved.addListener((tabId) => chrome.storage.session.remove([pendingKey(tabId), lastFillKey(tabId), cardPageKey(tabId), addrPageKey(tabId)]));
});
