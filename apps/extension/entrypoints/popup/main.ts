// Popup, laid out like 1Password's: search on top, item list on the left (this site's logins first,
// then everything), the selected item on the right. Secrets never reach the popup: copying is done by
// the desktop app, and filling goes straight from the desktop app to the page.

type Item = { id: string; title: string; username: string; url?: string | null; kind?: string; has_totp?: boolean };
type Reply = { ok: boolean; error?: string; [k: string]: any };

const app = document.getElementById("app")!;
const stateEl = document.getElementById("state")!;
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
    err.textContent = r.ok ? "" : r.error === "choose at least one character set" ? "至少要有一种可用字符" : r.error ?? "生成失败";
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
    lenLabel.textContent = `长度 ${opts.length}`;
    changed();
  };
  const checks = (
    [
      ["uppercase", "大写"],
      ["lowercase", "小写"],
      ["digits", "数字"],
      ["symbols", "符号"],
      ["avoid_ambiguous", "排除易混字符"],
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
  const symbolsInput = h("input", { type: "text", placeholder: `默认 ${DEFAULT_SYMBOLS}`, spellcheck: false });
  symbolsInput.oninput = () => {
    opts.symbol_set = symbolsInput.value;
    changed();
  };
  const excludeInput = h("input", { type: "text", placeholder: "例如 {}[]<>", spellcheck: false });
  excludeInput.oninput = () => {
    opts.exclude = excludeInput.value;
    changed();
  };
  const sync = () => {
    len.value = String(opts.length);
    lenLabel.textContent = `长度 ${opts.length}`;
    for (const c of checks) c.box.checked = opts[c.k];
    symbolsInput.value = opts.symbol_set;
    symbolsInput.disabled = !opts.symbols;
    excludeInput.value = opts.exclude;
  };
  const reset = h("button", {
    textContent: "恢复默认",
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
    h("div", { className: "dhead" }, h("div", { className: "av big gen-av" }, "🔑"), h("h2", {}, "密码生成器")),
    h("div", { className: "gen" }, code, err),
    h(
      "div",
      { className: "actions" },
      h("button", { textContent: "换一个", onclick: regen }),
      h("button", {
        className: "p",
        textContent: "复制",
        onclick: async () => {
          await navigator.clipboard.writeText(code.textContent ?? "");
          toast("已复制");
        },
      }),
    ),
    h(
      "div",
      { className: "gen-rules" },
      h("label", { className: "slider" }, lenLabel, len),
      h("div", { className: "checks" }, ...checks.map((c) => c.el)),
      h("label", { className: "field" }, h("span", {}, "可用符号"), symbolsInput),
      h("label", { className: "field" }, h("span", {}, "不使用的字符"), excludeInput),
      h("div", { className: "actions" }, reset),
    ),
  );
}

function detailPane(it: Item, onSite: boolean) {
  const copy = (field: "username" | "password", label: string) => async () => {
    const r = await send({ type: "copy", id: it.id, field });
    toast(r.ok ? `已复制${label}，30 秒后清除` : "复制失败");
  };
  const fill = (submit: boolean, mode = "login") => async () => {
    const r = await send({ type: "fill-tab", id: it.id, submit, mode });
    if (r.ok) window.close();
    else toast("填充失败");
  };
  const top: HTMLElement[] = [];
  if (onSite) {
    if (it.has_totp) top.push(h("button", { textContent: "填验证码", onclick: fill(false, "totp") }));
    top.push(h("button", { textContent: "只填充", onclick: fill(false) }), h("button", { className: "p", textContent: "登录", onclick: fill(true) }));
  } else if (it.url) {
    const url = /^[a-z]+:\/\//i.test(it.url) ? it.url : `https://${it.url}`;
    top.push(h("button", { className: "p outline", textContent: "打开网站", onclick: () => chrome.tabs.create({ url }).then(() => window.close()) }));
  }

  const rows = h("div", { className: "fields" });
  if (it.username) {
    rows.append(
      h("div", { className: "frow", onclick: copy("username", "用户名"), title: "点击复制" }, h("div", { className: "fl" }, "用户名"), h("div", { className: "fv" }, it.username), h("span", { className: "fc" }, "复制")),
    );
  }
  if (!it.kind || it.kind === "login") {
    rows.append(
      h("div", { className: "frow", onclick: copy("password", "密码"), title: "点击复制" }, h("div", { className: "fl" }, "密码"), h("div", { className: "fv mono" }, "••••••••••"), h("span", { className: "fc" }, "复制")),
    );
  }

  const pane = h("div", { className: "detail" }, h("div", { className: "dtop" }, ...top), h("div", { className: "dhead" }, avatar(it, true), h("h2", {}, it.title || "（无标题）")));
  if (rows.childElementCount) pane.append(rows);
  if (it.url) {
    pane.append(h("div", { className: "site" }, h("div", { className: "fl" }, "网站"), h("div", { className: "fv link", title: it.url }, it.url)));
  }
  if (it.kind && it.kind !== "login") pane.append(h("p", { className: "muted" }, "这类条目请在桌面 App 里查看。"));
  return pane;
}

/** "0.1.10" > "0.1.9", numerically. */
function newer(a: string, b: string) {
  const x = a.split(".").map((n) => parseInt(n, 10) || 0);
  const y = b.split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) > (y[i] ?? 0);
  return false;
}

/** The desktop app learns the newest extension version from the official site; suggest updating. */
function updateNotice(latest?: string | null) {
  const mine = chrome.runtime.getManifest().version;
  if (!latest || !newer(latest, mine)) return null;
  return h(
    "div",
    { className: "update" },
    `插件有新版本 ${latest}（当前 ${mine}）`,
    h("a", { href: "#", textContent: "下载", onclick: (e: Event) => { e.preventDefault(); chrome.tabs.create({ url: "https://prompt2app.dev/apps/100pass/" }).then(() => window.close()); } }),
  );
}

async function render() {
  const st = await send({ type: "status" });
  app.replaceChildren();
  document.body.classList.remove("wide");
  const notice = st.ok ? updateNotice(st.latest_extension) : null;
  if (!st.ok) {
    stateEl.textContent = "未连接";
    const notRunning = st.error === "app_not_running";
    app.append(
      h(
        "p",
        { className: "msg" },
        notRunning
          ? "100Pass 桌面 App 没有运行。"
          : "还没连上 100Pass 桌面 App。请先安装并打开桌面 App，在「设置 → 浏览器插件」里点「连接浏览器」，然后重启浏览器。",
      ),
    );
    if (notRunning) app.append(h("button", { className: "p big", textContent: "打开 100Pass", onclick: () => send({ type: "show" }) }));
    return;
  }
  if (!st.initialized) {
    stateEl.textContent = "未设置";
    app.append(h("p", { className: "msg" }, "请先在 100Pass 桌面 App 里创建账户。"));
    return;
  }
  if (!st.unlocked) {
    if (notice) app.append(notice);
    stateEl.textContent = "🔒 已锁定";
    app.append(
      h("p", { className: "msg" }, "100Pass 已锁定。请在桌面 App 里输入主密码解锁。"),
      h("button", { className: "p big", textContent: "打开 100Pass 解锁", onclick: () => send({ type: "show" }).then(() => window.close()) }),
    );
    return;
  }
  stateEl.textContent = "";
  document.body.classList.add("wide");

  const search = h("input", { placeholder: "搜索 100Pass", autofocus: true, className: "search" });
  const genBtn = h("button", { className: "icon-btn", title: "密码生成器", textContent: "🔑" });
  const list = h("div", { className: "list" });
  const right = h("div", { className: "right" });
  if (notice) app.append(notice);
  app.append(h("div", { className: "bar" }, search, genBtn), h("div", { className: "panes" }, list, right));

  const site = await send({ type: "find-tab" });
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
      h("div", { className: "txt" }, h("div", { className: "t" }, it.title || "（无标题）"), h("div", { className: "s" }, it.username || hostOf(it.url))),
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
      list.append(h("div", { className: "empty" }, "没有找到"));
      right.replaceChildren();
    }
  };

  const loadAll = async () => {
    const all = await send({ type: "search", query: "" });
    const allItems: Item[] = (all.ok ? all.items : []).filter((i: Item) => !siteIds.has(i.id));
    show([
      ["当前网站", siteItems.map((i) => ({ ...i, kind: "login" }))],
      ["所有条目", allItems],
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
      show([["搜索结果", r.ok ? r.items : []]]);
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

render();
