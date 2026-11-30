// Content script: finds login fields, shows the 百密 menu when the user focuses one,
// fills on an explicit click, and offers to save credentials after a login.
// All UI lives in a closed shadow root so the page can't read or restyle it.

function run() {
  interface Match {
    id: string;
    title: string;
    username: string;
    has_totp: boolean;
  }

  const send = <T = any>(msg: Record<string, unknown>) => chrome.runtime.sendMessage(msg) as Promise<T>;

  // ---------- field detection ----------

  const USER_HINT = /user|login|account|email|mail|phone|mobile|tel|name|账号|帐号|用户|手机|邮箱/i;
  const OTP_HINT = /otp|totp|2fa|mfa|one.?time|verif|code|验证码|动态码|口令/i;

  function visible(el: HTMLElement): boolean {
    const r = el.getBoundingClientRect();
    if (r.width < 20 || r.height < 10) return false;
    const st = getComputedStyle(el);
    return st.visibility !== "hidden" && st.display !== "none" && parseFloat(st.opacity) > 0.1;
  }

  const isTextLike = (i: HTMLInputElement) => ["text", "email", "tel", ""].includes(i.type) && !i.readOnly && !i.disabled;

  function attrs(i: HTMLInputElement) {
    return [i.name, i.id, i.autocomplete, i.placeholder, i.getAttribute("aria-label") ?? ""].join(" ");
  }

  function passwordFields(root: ParentNode = document): HTMLInputElement[] {
    return [...root.querySelectorAll<HTMLInputElement>("input[type=password]")].filter(
      (i) => visible(i) && !i.disabled && !i.readOnly,
    );
  }

  /** The username field that belongs with a password field: the closest preceding text input. */
  function usernameFor(pw: HTMLInputElement): HTMLInputElement | null {
    const scope = pw.form ?? document;
    const inputs = [...scope.querySelectorAll<HTMLInputElement>("input")].filter((i) => visible(i) && isTextLike(i));
    const before = inputs.filter((i) => pw.compareDocumentPosition(i) & Node.DOCUMENT_POSITION_PRECEDING);
    const hinted = before.filter((i) => USER_HINT.test(attrs(i)) && !OTP_HINT.test(attrs(i)));
    return hinted.at(-1) ?? before.at(-1) ?? null;
  }

  /** For a focused text field with no password field yet (two-step logins), treat it as a username field. */
  function looksLikeUsername(i: HTMLInputElement): boolean {
    return isTextLike(i) && (i.autocomplete === "username" || i.autocomplete === "email" || USER_HINT.test(attrs(i))) && !OTP_HINT.test(attrs(i));
  }

  function isOtpField(i: HTMLInputElement): boolean {
    return isTextLike(i) && (i.autocomplete === "one-time-code" || OTP_HINT.test(attrs(i)));
  }

  // ---------- filling ----------

  function setValue(el: HTMLInputElement, value: string) {
    el.focus();
    // Use the native setter so React / Vue notice the change.
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter ? setter.call(el, value) : (el.value = value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function fillCreds(creds: { username?: string; password?: string; totp?: string | null }, near?: HTMLInputElement) {
    const pws = passwordFields();
    let pw = near?.type === "password" ? near : pws.find((p) => near && (p.form === near.form)) ?? pws[0];
    let user = pw ? usernameFor(pw) : near && looksLikeUsername(near) ? near : null;
    if (!pw && !user) {
      const otp = [...document.querySelectorAll<HTMLInputElement>("input")].find((i) => visible(i) && isOtpField(i));
      if (otp && creds.totp) setValue(otp, creds.totp);
      return;
    }
    if (user && creds.username) setValue(user, creds.username);
    if (pw && creds.password) setValue(pw, creds.password);
    if (!pw && near && isOtpField(near) && creds.totp) setValue(near, creds.totp);
  }

  // ---------- UI (closed shadow root) ----------

  const host = document.createElement("pass100-ui");
  const shadow = host.attachShadow({ mode: "closed" });
  shadow.innerHTML = `<style>
    :host { all: initial; }
    .menu, .bar { position: fixed; z-index: 2147483647; font: 13px/1.4 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
      background: #fff; color: #1d2129; border: 1px solid #dcdfe6; border-radius: 8px; box-shadow: 0 6px 24px rgba(0,0,0,.16); }
    .menu { min-width: 240px; max-width: 340px; padding: 4px; }
    .head { font-size: 11px; color: #86909c; padding: 4px 8px; }
    .item { display: block; width: 100%; text-align: left; border: 0; background: none; padding: 7px 8px; border-radius: 6px; cursor: pointer; font: inherit; color: inherit; }
    .item:hover, .item:focus { background: #eef3fe; outline: none; }
    .t { font-weight: 600; } .s { color: #86909c; font-size: 12px; }
    .bar { top: 16px; right: 16px; width: 300px; padding: 14px; }
    .bar .row { display: flex; gap: 8px; margin-top: 10px; justify-content: flex-end; }
    .btn { border: 1px solid #dcdfe6; background: #f6f7f9; border-radius: 6px; padding: 5px 12px; cursor: pointer; font: inherit; }
    .btn.p { background: #2f6fed; border-color: #2f6fed; color: #fff; }
    @media (prefers-color-scheme: dark) {
      .menu, .bar { background: #22252a; color: #e6e8eb; border-color: #34383f; }
      .item:hover, .item:focus { background: #2d3137; } .btn { background: #2d3137; border-color: #34383f; color: #e6e8eb; }
    }
  </style><div id="root"></div>`;
  const root = shadow.getElementById("root")!;
  let menuFor: HTMLInputElement | null = null;

  function mountHost() {
    if (!host.isConnected) document.documentElement.appendChild(host);
  }

  function closeMenu() {
    root.querySelector(".menu")?.remove();
    menuFor = null;
  }

  function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ""): HTMLElementTagNameMap[K] {
    const e = document.createElement(tag);
    e.className = cls;
    e.textContent = text;
    return e;
  }

  function positionMenu(menu: HTMLElement, field: HTMLInputElement) {
    const r = field.getBoundingClientRect();
    menu.style.left = `${Math.max(4, Math.min(r.left, innerWidth - 344))}px`;
    const below = r.bottom + 4;
    menu.style.top = below + 200 > innerHeight && r.top > 220 ? `${r.top - 4 - menu.offsetHeight}px` : `${below}px`;
  }

  async function openMenu(field: HTMLInputElement) {
    if (menuFor === field) return;
    closeMenu();
    menuFor = field;
    const r = await send<{ ok: boolean; error?: string; items?: Match[] }>({ type: "find" }).catch(() => null);
    if (menuFor !== field || !r) return;
    const menu = el("div", "menu");
    if (!r.ok) {
      if (r.error !== "locked") return closeMenu(); // app not running / not connected: stay quiet in pages
      menu.append(el("div", "head", "百密"));
      const b = el("button", "item");
      b.append(el("div", "t", "百密已锁定"), el("div", "s", "点击打开桌面 App 解锁"));
      b.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        send({ type: "show" });
        closeMenu();
      });
      menu.append(b);
    } else {
      const items = r.items ?? [];
      if (items.length === 0) return closeMenu();
      menu.append(el("div", "head", "百密 · 选择要填充的账号"));
      for (const it of items.slice(0, 8)) {
        const b = el("button", "item");
        b.append(el("div", "t", it.title || "（无标题）"), el("div", "s", it.username || ""));
        b.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus on the field
        b.addEventListener("click", async (e) => {
          if (!e.isTrusted) return; // only real user clicks fill
          const creds = await send<{ ok: boolean; username?: string; password?: string; totp?: string | null }>({ type: "fill", id: it.id });
          closeMenu();
          if (creds?.ok) fillCreds(creds, field);
        });
        menu.append(b);
      }
    }
    mountHost();
    root.append(menu);
    positionMenu(menu, field);
  }

  function isLoginField(t: EventTarget | null): t is HTMLInputElement {
    if (!(t instanceof HTMLInputElement) || !visible(t)) return false;
    if (t.type === "password") return true;
    if (!isTextLike(t)) return false;
    return passwordFields(t.form ?? document).some((pw) => usernameFor(pw) === t) || looksLikeUsername(t) || isOtpField(t);
  }

  document.addEventListener(
    "focusin",
    (e) => {
      if (isLoginField(e.target)) openMenu(e.target);
    },
    true,
  );
  document.addEventListener(
    "mousedown",
    (e) => {
      if (e.composedPath().includes(host)) return;
      if (isLoginField(e.target)) {
        if (menuFor !== e.target) openMenu(e.target);
      } else closeMenu();
    },
    true,
  );
  document.addEventListener("keydown", (e) => e.key === "Escape" && closeMenu(), true);
  addEventListener("scroll", () => menuFor && root.querySelector<HTMLElement>(".menu") && positionMenu(root.querySelector<HTMLElement>(".menu")!, menuFor), true);

  // ---------- save after login ----------

  let lastCapture = 0;
  function capture(form: ParentNode | null) {
    const pw = passwordFields(form ?? document).find((p) => p.value);
    if (!pw) return;
    // Sign-up / change-password forms: use the last (new / confirm) password field.
    const all = passwordFields(pw.form ?? document).filter((p) => p.value);
    const password = (all.length >= 2 ? all.at(-1)?.value : undefined) ?? pw.value;
    const username = usernameFor(pw)?.value ?? "";
    if (Date.now() - lastCapture < 500) return;
    lastCapture = Date.now();
    send({ type: "save-candidate", username, password }).catch(() => {});
  }

  document.addEventListener("submit", (e) => capture(e.target as HTMLFormElement), true);
  document.addEventListener(
    "click",
    (e) => {
      const b = (e.target as HTMLElement | null)?.closest?.("button, input[type=submit], [role=button], a");
      if (!b) return;
      const text = (b.textContent ?? "") + ((b as HTMLInputElement).value ?? "");
      const scope = (b as HTMLButtonElement).form ?? b.closest("form") ?? document;
      if ((b as HTMLButtonElement).type === "submit" || /登录|登 录|log ?in|sign ?in|continue|下一步|提交|注册|sign ?up/i.test(text)) {
        if (passwordFields(scope).some((p) => p.value)) capture(scope);
      }
    },
    true,
  );
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Enter" && e.target instanceof HTMLInputElement && e.target.type === "password") capture(e.target.form);
    },
    true,
  );

  async function showSaveBar() {
    if (window !== window.top || root.querySelector(".bar")) return;
    const p = await send<{ action: "create" | "update"; username: string; site: string } | null>({ type: "get-pending" }).catch(() => null);
    if (!p) return;
    const bar = el("div", "bar");
    bar.append(
      el("div", "t", p.action === "update" ? "更新百密里的密码？" : "保存到百密？"),
      el("div", "s", `${p.username || "（无用户名）"} · ${p.site}`),
    );
    const row = el("div", "row");
    const no = el("button", "btn", p.action === "update" ? "不更新" : "不保存");
    const yes = el("button", "btn p", p.action === "update" ? "更新" : "保存");
    no.addEventListener("click", () => {
      send({ type: "save-dismiss" });
      bar.remove();
    });
    yes.addEventListener("click", async (e) => {
      if (!e.isTrusted) return;
      const r = await send<{ ok: boolean; error?: string }>({ type: "save-confirm" });
      bar.replaceChildren(el("div", "t", r?.ok ? "已保存到百密" : r?.error === "locked" ? "百密已锁定，请先解锁再保存" : "保存失败"));
      setTimeout(() => bar.remove(), 2000);
    });
    row.append(no, yes);
    bar.append(row);
    mountHost();
    root.append(bar);
  }

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "show-save") showSaveBar();
    if (msg?.type === "do-fill" && window === window.top) {
      const focused = document.activeElement instanceof HTMLInputElement ? document.activeElement : undefined;
      fillCreds(msg.creds, focused);
    }
  });

  if (window === window.top) setTimeout(showSaveBar, 600);
}

export default defineContentScript({
  matches: ["<all_urls>"],
  allFrames: true,
  runAt: "document_idle",
  main() {
    run();
  },
});
