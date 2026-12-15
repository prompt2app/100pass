// Popup, laid out like 1Password's: search on top, item list on the left (this site's logins first,
// then everything), the selected item on the right. Secrets never reach the popup: copying is done by
// the desktop app, and filling goes straight from the desktop app to the page. The one exception is the
// eye on a hidden value: clicking it asks the desktop app for that one value to show it here.

import { t, loadLang, watchLang, getLang } from "../../utils/i18n";

type Item = { id: string; title: string; username: string; url?: string | null; kind?: string; has_totp?: boolean };
type Reply = { ok: boolean; error?: string; [k: string]: any };

const app = document.getElementById("app")!;
const stateEl = document.getElementById("state")!;
// Footer link to the feedback page (a tab, not this popup: the popup closes when a file picker opens).
const feedbackBtn = document.getElementById("feedback")!;
feedbackBtn.addEventListener("click", () => {
  chrome.tabs.create({ url: chrome.runtime.getURL("feedback.html") }).then(() => window.close());
});
const send = (msg: Record<string, unknown>) => chrome.runtime.sendMessage(msg) as Promise<Reply>;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Record<string, unknown> = {}, ...kids: (Node | string)[]): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  Object.assign(e, props);
  e.append(...kids);
  return e;
}

function toast(text: string) {
  const t = h("div", { className: "toast" }, text);
  document.body.append(t);
  setTimeout(() => t.remove(), 1600);
}

/** Letter tile in a colour derived from the title, like the desktop app's avatars. */
function avatar(it: Item, big = false) {
  const kindIcon: Record<string, string> = { note: "📝", card: "💳", identity: "🪪" };
  const icon = it.kind && kindIcon[it.kind];
  let hue = 0;
  for (const c of it.title) hue = (hue * 31 + c.charCodeAt(0)) % 360;
  const letter = icon ?? ([...it.title.trim()][0] ?? "?").toUpperCase();
  return h("div", { className: `av ${big ? "big" : ""}`, style: icon ? "" : `background:hsl(${hue} 55% 45%)` }, letter);
}

function hostOf(url?: string | null) {
  if (!url) return "";
  try {
    return new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`).host;
  } catch {
    return url;
  }
}

type GenOptions = {
  length: number;
  lowercase: boolean;
  uppercase: boolean;
  digits: boolean;
  symbols: boolean;
  avoid_ambiguous: boolean;
  symbol_set: string;
  exclude: string;
};
const DEFAULT_SYMBOLS = "!@#$%^&*-_=+?.,;:";
const GEN_DEFAULTS: GenOptions = { length: 20, lowercase: true, uppercase: true, digits: true, symbols: true, avoid_ambiguous: true, symbol_set: "", exclude: "" };
const GEN_KEY = "generatorOptions";

function generatorPane() {
  const code = h("code", {}, "");
  const err = h("div", { className: "muted gen-err" }, "");
  let opts: GenOptions = { ...GEN_DEFAULTS };
  const regen = async () => {
    const r = await send({ type: "generate", options: opts });
    code.textContent = r.ok ? r.password : "";
    err.textContent = r.ok ? "" : r.error === "choose at least one character set" ? t("popup.gen.noCharset") : r.error ?? t("popup.gen.failed");
  };
  let timer = 0;
  const changed = () => {
    chrome.storage.local.set({ [GEN_KEY]: opts });
    clearTimeout(timer);
    timer = window.setTimeout(regen, 150);
  };

  const lenLabel = h("span", {}, "");
  const len = h("input", { type: "range", min: "8", max: "64" });
  len.oninput = () => {
    opts.length = +len.value;
    lenLabel.textContent = t("popup.gen.length", { n: opts.length });
    changed();
  };
  const checks = (
    [
      ["uppercase", t("popup.gen.uppercase")],
      ["lowercase", t("popup.gen.lowercase")],
      ["digits", t("popup.gen.digits")],
      ["symbols", t("popup.gen.symbols")],
      ["avoid_ambiguous", t("popup.gen.avoidAmbiguous")],
    ] as const
  ).map(([k, label]) => {
    const box = h("input", { type: "checkbox" });
    box.onchange = () => {
      opts[k] = box.checked;
      symbolsInput.disabled = !opts.symbols;
      changed();
    };
    return { k, box, el: h("label", { className: "check" }, box, label) };
  });
  const symbolsInput = h("input", { type: "text", placeholder: t("popup.gen.symbolsHint", { symbols: DEFAULT_SYMBOLS }), spellcheck: false });
  symbolsInput.oninput = () => {
    opts.symbol_set = symbolsInput.value;
    changed();
  };
  const excludeInput = h("input", { type: "text", placeholder: t("popup.gen.excludeHint"), spellcheck: false });
  excludeInput.oninput = () => {
    opts.exclude = excludeInput.value;
    changed();
  };
  const sync = () => {
    len.value = String(opts.length);
    lenLabel.textContent = t("popup.gen.length", { n: opts.length });
    for (const c of checks) c.box.checked = opts[c.k];
    symbolsInput.value = opts.symbol_set;
    symbolsInput.disabled = !opts.symbols;
    excludeInput.value = opts.exclude;
  };
  const reset = h("button", {
    textContent: t("popup.gen.reset"),
    onclick: () => {
      opts = { ...GEN_DEFAULTS };
      sync();
      changed();
    },
  });

  sync();
  chrome.storage.local.get(GEN_KEY).then((v) => {
    const saved = v[GEN_KEY] as Partial<GenOptions> | undefined;
    if (saved) opts = { ...GEN_DEFAULTS, ...saved, length: Math.min(64, Math.max(8, Number(saved.length) || 20)) };
    sync();
    regen();
  });

  return h(
    "div",
    { className: "detail" },
    h("div", { className: "dhead" }, h("div", { className: "av big gen-av" }, "🔑"), h("h2", {}, t("popup.generator"))),
    h("div", { className: "gen" }, code, err),
    h(
      "div",
      { className: "actions" },
      h("button", { textContent: t("popup.gen.regenerate"), onclick: regen }),
      h("button", {
        className: "p",
        textContent: t("common.copy"),
        onclick: async () => {
          await navigator.clipboard.writeText(code.textContent ?? "");
          toast(t("popup.copied"));
        },
      }),
    ),
    h(
      "div",
      { className: "gen-rules" },
      h("label", { className: "slider" }, lenLabel, len),
      h("div", { className: "checks" }, ...checks.map((c) => c.el)),
      h("label", { className: "field" }, h("span", {}, t("popup.gen.symbolsLabel")), symbolsInput),
      h("label", { className: "field" }, h("span", {}, t("popup.gen.excludeLabel")), excludeInput),
      h("div", { className: "actions" }, reset),
    ),
  );
}

const MASK = "••••••••••";
const svg = (paths: string) =>
  `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths}</svg>`;
const EYE_SVG = svg('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="3"/>');
const EYE_OFF_SVG = svg(
  '<path d="M9.9 5.7A9.6 9.6 0 0 1 12 5.5c6 0 9.5 6.5 9.5 6.5a17 17 0 0 1-2.6 3.4"/><path d="M6.6 6.6C4 8.3 2.5 12 2.5 12S6 18.5 12 18.5a9.4 9.4 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/><path d="M3 3l18 18"/>',
);

const COPY_LABEL = { username: "fields.username", password: "fields.password", card_number: "fields.cardNumber", card_cvv: "fields.cvv" } as const;

type DetailField = { key: string; name: string; secret: boolean; value: string };

/** A hidden value (password, PIN ...): masked until the eye is clicked; then the desktop app sends it for this item only. */
function secretRow(id: string, label: string, field: string, onCopy: () => void, showLabel: string, hideLabel: string) {
  const text = h("div", { className: "fv mono" }, MASK);
  const eye = h("button", { className: "eye" });
  let shown = false;
  const setEye = () => {
    const l = shown ? hideLabel : showLabel;
    eye.title = l;
    eye.setAttribute("aria-label", l);
    eye.innerHTML = shown ? EYE_OFF_SVG : EYE_SVG;
  };
  setEye();
  eye.addEventListener("click", async (e) => {
    e.stopPropagation();
    if (shown) {
      shown = false;
      text.textContent = MASK;
      text.classList.remove("revealed");
    } else {
      const r = await send({ type: "reveal", id, field });
      if (!r.ok || typeof r.password !== "string") return toast(t("popup.revealFailed"));
      shown = true;
      text.textContent = r.password;
      text.classList.add("revealed");
    }
    setEye();
  });
  return h("div", { className: "frow", onclick: onCopy, title: t("popup.clickToCopy") }, h("div", { className: "fl" }, label), text, h("div", { className: "facts" }, eye, h("span", { className: "fc" }, t("common.copy"))));
}

function detailPane(it: Item, onSite: boolean) {
  const copy = (field: keyof typeof COPY_LABEL) => async () => {
    const r = await send({ type: "copy", id: it.id, field });
    toast(r.ok ? t("popup.copiedField", { field: t(COPY_LABEL[field]) }) : t("popup.copyFailed"));
  };
  const fill = (submit: boolean, mode = "login") => async () => {
    const r = await send({ type: "fill-tab", id: it.id, submit, mode });
    if (r.ok) window.close();
    else toast(t("popup.fillFailed"));
  };
  const top: HTMLElement[] = [];
  if (it.kind === "identity") {
    // Identities fill the address form of the current tab (收货人, 手机, 省市区, 详细地址, 邮编 ...).
    top.push(
      h("button", {
        className: "p",
        textContent: t("popup.fillCard"),
        onclick: async () => {
          const r = await send({ type: "fill-address-tab", id: it.id });
          if (r.ok) window.close();
          else toast(r.error === "no_card_field" ? t("content.hintNoAddressField") : t("popup.fillFailed"));
        },
      }),
    );
  } else if (it.kind === "card") {
    // Cards fit any shop: fill into the payment form of the current tab (all frames that show card boxes).
    top.push(
      h("button", {
        className: "p",
        textContent: t("popup.fillCard"),
        onclick: async () => {
          const r = await send({ type: "fill-card-tab", id: it.id });
          if (r.ok) window.close();
          else toast(r.error === "no_card_field" ? t("content.hintNoCardField") : t("popup.fillFailed"));
        },
      }),
    );
  } else if (onSite) {
    if (it.has_totp) top.push(h("button", { textContent: t("common.fillCode"), onclick: fill(false, "totp") }));
    top.push(h("button", { textContent: t("common.fillOnly"), onclick: fill(false) }), h("button", { className: "p", textContent: t("common.login"), onclick: fill(true) }));
  } else if (it.url) {
    const url = /^[a-z]+:\/\//i.test(it.url) ? it.url : `https://${it.url}`;
    top.push(h("button", { className: "p outline", textContent: t("popup.openSite"), onclick: () => chrome.tabs.create({ url }).then(() => window.close()) }));
  }

  const rows = h("div", { className: "fields" });
  const row = (label: string, value: string, field: keyof typeof COPY_LABEL, mono = false) =>
    h("div", { className: "frow", onclick: copy(field), title: t("popup.clickToCopy") }, h("div", { className: "fl" }, label), h("div", { className: `fv${mono ? " mono" : ""}` }, value), h("span", { className: "fc" }, t("common.copy")));
  if (it.kind === "card") {
    // The number is shown masked; copying is done by the desktop app (cleared from the clipboard later).
    rows.append(row(t("fields.cardNumber"), it.username || "••••", "card_number", true), row(t("fields.cvv"), "•••", "card_cvv", true));
  } else if (it.username && it.kind !== "identity") {
    rows.append(
      h("div", { className: "frow", onclick: copy("username"), title: t("popup.clickToCopy") }, h("div", { className: "fl" }, t("fields.username")), h("div", { className: "fv" }, it.username), h("span", { className: "fc" }, t("common.copy"))),
    );
  }
  if (!it.kind || it.kind === "login") {
    rows.append(secretRow(it.id, t("fields.password"), "password", copy("password"), t("popup.showPassword"), t("popup.hidePassword")));
  }

  const pane = h("div", { className: "detail" }, h("div", { className: "dtop" }, ...top), h("div", { className: "dhead" }, avatar(it, true), h("h2", {}, it.title || t("common.untitled"))));
  if (rows.childElementCount) pane.append(rows);
  if (it.url) {
    pane.append(h("div", { className: "site" }, h("div", { className: "fl" }, t("fields.website")), h("div", { className: "fv link", title: it.url }, it.url)));
  }
  if (it.kind === "card") pane.append(h("p", { className: "muted" }, t("popup.cardHint")));
  else if (it.kind === "identity") pane.append(h("p", { className: "muted" }, t("popup.addressHint")));
  const hint = it.kind && !["login", "card", "identity"].includes(it.kind) ? h("p", { className: "muted" }, t("popup.nonLoginHint")) : null;
  if (hint) pane.append(hint);
  // Notes and custom fields come in a second call; a desktop app too old to send them leaves the pane as it is.
  void send({ type: "detail", id: it.id }).then((d) => {
    if (!d.ok) return;
    const fields: DetailField[] = Array.isArray(d.fields) ? d.fields : [];
    if (fields.length) {
      const box = h("div", { className: "fields more" });
      for (const f of fields) {
        const copyField = async () => {
          const r = await send({ type: "copy", id: it.id, field: f.key });
          toast(r.ok ? t("popup.copiedText") : t("popup.copyFailed"));
        };
        box.append(
          f.secret
            ? secretRow(it.id, f.name, f.key, copyField, t("popup.showField"), t("popup.hideField"))
            : h("div", { className: "frow", onclick: copyField, title: t("popup.clickToCopy") }, h("div", { className: "fl" }, f.name), h("div", { className: "fv" }, f.value), h("span", { className: "fc" }, t("common.copy"))),
        );
      }
      pane.insertBefore(box, rows.isConnected ? rows.nextSibling : pane.querySelector(".site") ?? hint);
    }
    if (typeof d.notes === "string" && d.notes.trim()) {
      pane.insertBefore(h("div", { className: "site notes" }, h("div", { className: "fl" }, t("popup.notes")), h("div", { className: "note-text" }, d.notes)), hint);
    }
    if (hint && (fields.length || (d.notes ?? "").trim())) hint.remove();
  });
  return pane;
}

type ExtUpdate = { ok: boolean; version?: string; download?: string; mine?: string };

/** The site (or the desktop app) lists a newer extension: link to the zip, explain the reload, allow skipping. */
function updateNotice(u: ExtUpdate) {
  if (!u.ok || !u.version || !u.download?.startsWith("https://")) return null;
  const box = h("div", { className: "update" });
  box.append(
    h("div", { className: "ut" }, t("popup.updateAvailable", { latest: u.version, mine: u.mine ?? "" })),
    h("div", { className: "uh" }, t("popup.updateHow")),
    h(
      "div",
      { className: "ua" },
      h("button", { className: "p", textContent: t("popup.download"), onclick: () => chrome.tabs.create({ url: u.download! }).then(() => window.close()) }),
      h("button", { textContent: t("popup.skip"), onclick: () => send({ type: "ext-update-skip" }).then(() => box.remove()) }),
    ),
  );
  return box;
}

async function render() {
  const [st, upd] = await Promise.all([send({ type: "status" }), send({ type: "ext-update" }).catch(() => ({ ok: false }))]);
  // The background stores the desktop app's language before answering the status request.
  await loadLang();
  document.documentElement.lang = { zh: "zh-CN", en: "en", ja: "ja" }[getLang()];
  feedbackBtn.textContent = t("popup.feedback");
  // One-line brand title: "100Pass 百密" in Chinese, "100Pass" otherwise.
  document.querySelector("header b")!.textContent = t("common.brandName");
  document.title = t("common.brandName");
  app.replaceChildren();
  document.body.classList.remove("wide");
  // The status reply may have brought a newer version from the desktop app: ask again only then.
  const notice = updateNotice(upd.ok || !st.latest_extension ? upd : await send({ type: "ext-update" }));
  if (!st.ok) {
    if (notice) app.append(notice);
    stateEl.textContent = t("popup.notConnected");
    const notRunning = st.error === "app_not_running";
    app.append(
      h(
        "p",
        { className: "msg" },
        notRunning
          ? t("popup.appNotRunning")
          : t("popup.connectHelp"),
      ),
    );
    if (notRunning) app.append(h("button", { className: "p big", textContent: t("popup.openApp"), onclick: () => send({ type: "show" }) }));
    return;
  }
  if (!st.initialized) {
    if (notice) app.append(notice);
    stateEl.textContent = t("popup.notSetUp");
    app.append(h("p", { className: "msg" }, t("popup.createAccount")));
    return;
  }
  if (!st.unlocked) {
    if (notice) app.append(notice);
    stateEl.textContent = t("popup.lockedState");
    app.append(
      h("p", { className: "msg" }, t("popup.lockedMessage")),
      h("button", { className: "p big", textContent: t("popup.openToUnlock"), onclick: () => send({ type: "show" }).then(() => window.close()) }),
    );
    return;
  }
  stateEl.textContent = "";
  document.body.classList.add("wide");

  const search = h("input", { placeholder: t("popup.searchPlaceholder"), autofocus: true, className: "search" });
  const genBtn = h("button", { className: "icon-btn", title: t("popup.generator"), textContent: "🔑" });
  // Bring the desktop app to the front (to edit, add or look at items there).
  const appBtn = h("button", { className: "icon-btn app-btn", title: t("popup.openApp") });
  appBtn.setAttribute("aria-label", t("popup.openApp"));
  appBtn.append(h("img", { src: "/icon/48.png", alt: "", width: 24, height: 24 }));
  appBtn.addEventListener("click", () => send({ type: "show" }).then(() => window.close()));
  const list = h("div", { className: "list" });
  const right = h("div", { className: "right" });
  if (notice) app.append(notice);
  app.append(h("div", { className: "bar" }, appBtn, search, genBtn), h("div", { className: "panes" }, list, right));

  const site = await send({ type: "find-tab" });
  // Prompts turned off on this site (✕ on the login card / 不保存): say so and allow turning them back on.
  if (site.muted_login || site.muted_save) {
    const box = h("div", { className: "update" });
    const what = site.muted_login && site.muted_save ? t("popup.mutedBoth") : site.muted_login ? t("popup.mutedLogin") : t("popup.mutedSave");
    box.append(
      h("div", { className: "uh" }, t("popup.mutedHere", { site: site.muted_host ?? "", what })),
      h(
        "div",
        { className: "ua" },
        h("button", {
          textContent: t("popup.unmute"),
          onclick: () => send({ type: "unmute-tab" }).then((r) => (r?.ok ? (box.remove(), toast(t("popup.unmuted"))) : undefined)),
        }),
      ),
    );
    app.insertBefore(box, app.lastElementChild);
  }
  const siteItems: Item[] = site.ok ? site.items : [];
  const siteIds = new Set(siteItems.map((i) => i.id));
  let selectedId = "";

  const select = (it: Item, row: HTMLElement) => {
    selectedId = it.id;
    list.querySelectorAll(".row.sel").forEach((r) => r.classList.remove("sel"));
    row.classList.add("sel");
    right.replaceChildren(detailPane(it, siteIds.has(it.id)));
  };
  const rowFor = (it: Item) => {
    const row = h(
      "div",
      { className: "row", tabIndex: 0 },
      avatar(it),
      h("div", { className: "txt" }, h("div", { className: "t" }, it.title || t("common.untitled")), h("div", { className: "s" }, it.username || hostOf(it.url))),
    );
    row.addEventListener("click", () => select(it, row));
    return row;
  };

  const show = (groups: [string, Item[]][]) => {
    list.replaceChildren();
    let first: [Item, HTMLElement] | null = null;
    for (const [title, items] of groups) {
      if (!items.length) continue;
      list.append(h("div", { className: "group" }, title));
      for (const it of items) {
        const row = rowFor(it);
        list.append(row);
        if (!first || it.id === selectedId) first = [it, row];
      }
    }
    if (first) select(...first);
    else {
      list.append(h("div", { className: "empty" }, t("popup.noResults")));
      right.replaceChildren();
    }
  };

  const loadAll = async () => {
    const all = await send({ type: "search", query: "" });
    const allItems: Item[] = (all.ok ? all.items : []).filter((i: Item) => !siteIds.has(i.id));
    // On a payment page, the cards come first.
    const cards = site.card_page ? allItems.filter((i) => i.kind === "card") : [];
    const ids = site.addr_page ? allItems.filter((i) => i.kind === "identity") : [];
    show([
      [t("popup.groupCards"), cards],
      [t("popup.groupAddresses"), ids],
      [t("popup.groupThisSite"), siteItems.map((i) => ({ ...i, kind: "login" }))],
      [t("popup.groupAll"), allItems.filter((i) => !cards.includes(i) && !ids.includes(i))],
    ]);
  };
  await loadAll();

  genBtn.addEventListener("click", () => {
    list.querySelectorAll(".row.sel").forEach((r) => r.classList.remove("sel"));
    selectedId = "";
    right.replaceChildren(generatorPane());
  });

  let timer = 0;
  search.addEventListener("input", () => {
    clearTimeout(timer);
    timer = window.setTimeout(async () => {
      const q = search.value.trim();
      if (!q) return loadAll();
      const r = await send({ type: "search", query: q });
      show([[t("popup.groupResults"), r.ok ? r.items : []]]);
    }, 150);
  });
  search.addEventListener("keydown", (e) => {
    // ↓ / ↑ move through the list, Enter fills (on this site) or copies the password.
    const rows = [...list.querySelectorAll<HTMLElement>(".row")];
    const i = rows.findIndex((r) => r.classList.contains("sel"));
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = rows[Math.max(0, Math.min(rows.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)))];
      next?.click();
      next?.scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      right.querySelector<HTMLButtonElement>(".dtop button.p")?.click();
    }
  });
  search.focus();
}

watchLang();
render();
