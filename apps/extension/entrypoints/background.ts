// Background service worker: the only part of the extension that talks to the
// desktop app (through the native-messaging host). Content scripts never choose
// which URL they are on: we always use the URL Chrome reports for the sender frame.

const HOST = "com.pass100.native";
const PENDING_TTL_MS = 2 * 60 * 1000;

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
  at: number;
}

const pendingKey = (tabId: number) => `pending:${tabId}`;

async function getPending(tabId: number): Promise<Pending | null> {
  const key = pendingKey(tabId);
  const p = (await chrome.storage.session.get(key))[key] as Pending | undefined;
  if (!p || Date.now() - p.at > PENDING_TTL_MS) return null;
  return p;
}

const siteOf = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
};

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function handle(msg: any, sender: chrome.runtime.MessageSender): Promise<unknown> {
  const fromContent = sender.tab != null && sender.id === chrome.runtime.id && sender.url != null;
  const fromPopup = sender.tab == null && sender.id === chrome.runtime.id && (sender.url ?? "").startsWith(chrome.runtime.getURL(""));
  const frameUrl = sender.url ?? "";
  const popupOnly = ["status", "show", "generate", "search", "copy", "find-tab", "fill-tab"];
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
      const r = await native({ cmd: "check_save", url: frameUrl, username: String(msg.username ?? ""), password: String(msg.password) });
      if (r.ok && (r.action === "create" || r.action === "update")) {
        const p: Pending = {
          url: frameUrl,
          title: String(sender.tab?.title ?? ""),
          username: String(msg.username ?? ""),
          password: String(msg.password),
          action: r.action as "create" | "update",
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
      return { action: p.action, username: p.username, site: siteOf(p.url) };
    }
    case "save-confirm": {
      if (!fromContent) return { ok: false };
      const p = await getPending(sender.tab!.id!);
      await chrome.storage.session.remove(pendingKey(sender.tab!.id!));
      if (!p) return { ok: false, error: "expired" };
      return native({ cmd: "save", url: p.url, title: p.title, username: p.username, password: p.password });
    }
    case "save-dismiss":
      if (sender.tab?.id != null) await chrome.storage.session.remove(pendingKey(sender.tab.id));
      return { ok: true };

    // ----- from the popup -----
    case "status":
      return native({ cmd: "status" }, 5000);
    case "show":
      return native({ cmd: "show" });
    case "generate":
      return native({ cmd: "generate" });
    case "search":
      return native({ cmd: "search", query: String(msg.query ?? "") });
    case "copy":
      return native({ cmd: "copy", id: String(msg.id), field: String(msg.field) });
    case "find-tab": {
      const tab = await activeTab();
      if (!tab?.url) return { ok: true, items: [] };
      return native({ cmd: "find", url: tab.url });
    }
    case "fill-tab": {
      // Popup click = explicit user action; fill the top frame of the active tab.
      const tab = await activeTab();
      if (!tab?.id || !tab.url) return { ok: false };
      const r = await native({ cmd: "fill", id: String(msg.id), url: tab.url });
      if (!r.ok) return r;
      await chrome.tabs.sendMessage(tab.id, { type: "do-fill", creds: r }, { frameId: 0 });
      return { ok: true };
    }
  }
  return { ok: false, error: "unknown" };
}

export default defineBackground(() => {
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    handle(msg, sender).then(sendResponse);
    return true;
  });
  chrome.tabs.onRemoved.addListener((tabId) => chrome.storage.session.remove(pendingKey(tabId)));
});
