// Popup: status, logins for the current site (fill / copy), search, password generator.
// Copying is done by the desktop app, so secrets never pass through the popup.

type Item = { id: string; title: string; username: string; url?: string | null; has_totp?: boolean };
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

function itemRow(it: Item, canFill: boolean) {
  const actions: HTMLElement[] = [];
  if (canFill) {
    // 登录 = fill and submit in the frame that owns the form; 只填充 = fill only, so the user can check first.
    // 验证码 = fill only the 2FA code (the 2FA step of a bastion host / two-step login).
    const buttons = [["只填充", false, "", "login"], ["登录", true, "p", "login"]] as [string, boolean, string, string][];
    if (it.has_totp) buttons.unshift(["验证码", false, "", "totp"]);
    for (const [label, submit, cls, mode] of buttons) {
      actions.push(
        h("button", {
          className: cls,
          textContent: label,
          title: mode === "totp" ? "填入两步验证码" : "",
          onclick: async () => {
            const r = await send({ type: "fill-tab", id: it.id, submit, mode });
            if (r.ok) window.close();
            else toast(`${label}失败`);
          },
        }),
      );
    }
  }
  // Search results can't be filled into the page: offer copy there only (the desktop app does the copying).
  if (!canFill) {
    for (const [field, label] of [["username", "用户名"], ["password", "密码"]] as const) {
      actions.push(
        h("button", {
          textContent: label,
          title: `复制${label}`,
          onclick: async () => {
            const r = await send({ type: "copy", id: it.id, field });
            toast(r.ok ? `已复制${label}，30 秒后清除` : "复制失败");
          },
        }),
      );
    }
  }
  return h(
    "div",
    { className: "item" },
    h("div", { className: "txt" }, h("div", { className: "t" }, it.title || "（无标题）"), h("div", { className: "s" }, it.username || it.url || "")),
    ...actions,
  );
}

function generator() {
  const code = h("code", {}, "");
  const regen = async () => {
    const r = await send({ type: "generate" });
    code.textContent = r.ok ? r.password : "";
  };
  regen();
  return h(
    "div",
    { className: "gen" },
    code,
    h("button", { textContent: "换", onclick: regen }),
    h("button", {
      textContent: "复制",
      onclick: async () => {
        await navigator.clipboard.writeText(code.textContent ?? "");
        toast("已复制");
      },
    }),
  );
}

async function render() {
  const st = await send({ type: "status" });
  app.replaceChildren();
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
    stateEl.textContent = "🔒 已锁定";
    app.append(
      h("p", { className: "msg" }, "100Pass 已锁定。请在桌面 App 里输入主密码解锁。"),
      h("button", { className: "p big", textContent: "打开 100Pass 解锁", onclick: () => send({ type: "show" }).then(() => window.close()) }),
    );
    return;
  }
  stateEl.textContent = "已解锁";

  const search = h("input", { placeholder: "搜索全部条目", autofocus: true });
  const results = h("div");
  const forSite = h("div");
  app.append(search, forSite, results, h("h4", {}, "密码生成器"), generator());

  const site = await send({ type: "find-tab" });
  const siteItems: Item[] = site.ok ? site.items : [];
  if (siteItems.length) {
    forSite.append(h("h4", {}, "当前网站"), ...siteItems.map((i) => itemRow(i, true)));
  } else {
    // Nothing for this page (or a browser page like chrome://extensions): show everything instead.
    const all = await send({ type: "search", query: "" });
    const allItems: Item[] = all.ok ? all.items : [];
    forSite.append(
      h("h4", {}, allItems.length ? "当前网站没有保存的账号 · 全部条目" : "当前网站没有保存的账号"),
      ...allItems.map((i) => itemRow(i, false)),
    );
    if (allItems.length >= 50) forSite.append(h("h4", {}, "只显示前 50 个，输入关键词搜索更多"));
  }

  let timer = 0;
  search.addEventListener("input", () => {
    clearTimeout(timer);
    timer = window.setTimeout(async () => {
      const q = search.value.trim();
      results.replaceChildren();
      forSite.hidden = q !== "";
      if (!q) return;
      const r = await send({ type: "search", query: q });
      const items: Item[] = r.ok ? r.items : [];
      results.append(h("h4", {}, items.length ? "搜索结果" : "没有找到"), ...items.map((i) => itemRow(i, false)));
    }, 150);
  });
  search.focus();
}

render();
