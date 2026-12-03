// Content script (runs in every frame):
// - finds login fields and shows the in-field 百密 menu when the user focuses one;
// - tells the background when a frame has a login form, so the top frame can show the 1Password-style card;
// - fills only on an explicit user action (trusted click, or the popup / card button), and only in the
//   frame the desktop bridge matched by URL;
// - offers to save credentials after a login.
// All UI lives in a closed shadow root so the page can't read or restyle it.

function run() {
  interface Match {
    id: string;
    title: string;
    username: string;
    has_totp: boolean;
  }
  interface CardItem {
    id: string;
    title: string;
    username: string;
    has_totp?: boolean;
  }
  /** "login" fills username / password (and a 2FA box sitting next to them); "totp" fills only the 2FA code. */
  type Mode = "login" | "totp";
  type Creds = { username?: string; password?: string; totp?: string | null };

  // After the extension is updated or reloaded, scripts already in open pages are cut off from it
  // ("Extension context invalidated"). Then stay quiet, except when the user clicks one of our buttons:
  // tell them to reload the page instead of doing nothing.
  const USER_ACTIONS = ["find", "show", "fill", "card-fill", "save-confirm"];
  let orphaned = false;
  const send = <T = any>(msg: Record<string, unknown>): Promise<T> => {
    const cutOff = () => {
      if (USER_ACTIONS.includes(String(msg.type))) toast("100Pass 插件已更新，请刷新页面后再试");
      if (!orphaned) {
        orphaned = true;
        removeCard();
        closeMenu();
      }
      return Promise.reject(new Error("extension reloaded"));
    };
    if (orphaned || !chrome.runtime?.id) return cutOff();
    return (chrome.runtime.sendMessage(msg) as Promise<T>).catch((e) => {
      if (/context invalidated/i.test(String(e?.message ?? e))) return cutOff();
      throw e;
    });
  };
  const isTop = window === window.top;

  // ---------- field detection ----------

  const USER_HINT = /user|login|account|email|mail|phone|mobile|tel|name|账号|帐号|用户|手机|邮箱/i;
  const OTP_HINT = /otp|totp|2fa|mfa|one.?time|verif|code|验证码|动态码|动态口令|口令|令牌|两步|二次|双因|多因|身份验证器|authenticator|校验码|安全码/i;
  // A password-type box is a 2FA box only with a strong hint ("登录口令" / "verifyPassword" are passwords).
  const OTP_STRONG = /otp|totp|2fa|mfa|one.?time|验证码|动态码|动态口令|令牌|两步|二次|双因|多因|身份验证器|authenticator|校验码/i;
  // Codes that a TOTP secret can't produce: image captchas, SMS / e-mail codes, coupons, searches.
  const NOT_OTP = /captcha|图形|图片|img|短信|sms|邮件|e-?mail|手机|phone|invite|邀请|promo|coupon|优惠|postal|邮编|search|搜索/i;
  // Page text of a 2FA step, for unlabelled numeric boxes.
  const OTP_PAGE = /两步|二次验证|二次认证|双因|多因|mfa|2fa|otp|动态口令|动态码|身份验证器|authenticator|谷歌验证|令牌/i;

  function visible(el: HTMLElement): boolean {
    const r = el.getBoundingClientRect();
    if (r.width < 20 || r.height < 10) return false;
    const st = getComputedStyle(el);
    return st.visibility !== "hidden" && st.display !== "none" && parseFloat(st.opacity) > 0.1;
  }

  // A frame too small to show a form (tracking / single-sign-on helper iframes).
  const tinyFrame = () => window !== window.top && (innerWidth < 120 || innerHeight < 80);

  /**
   * On the page for the user to see, for deciding whether to offer the card: also not hidden by an ancestor
   * (a pre-rendered login modal at opacity 0), not parked off the page (left: -9999px), not in a tiny frame.
   * Below the fold still counts: the form is there, just scrolled away.
   */
  function shown(el: HTMLElement): boolean {
    if (!visible(el) || tinyFrame()) return false;
    const r = el.getBoundingClientRect();
    if (r.right + scrollX <= 0 || r.bottom + scrollY <= 0) return false;
    if (typeof el.checkVisibility === "function" && !el.checkVisibility({ visibilityProperty: true, opacityProperty: true })) return false;
    return true;
  }

  // Search, comment and subscribe boxes are not usernames.
  const NOT_USER = /search|搜索|query|keyword|关键词|comment|评论|subscribe|订阅|newsletter/i;
  const STRONG_USER = /user|login|account|账号|帐号|用户名|邮箱|手机号|e-?mail/i;
  /**
   * A username box shown without a password box (step one of a two-step login). Stricter than
   * looksLikeUsername, because a stray text box must not make the card pop up on an ordinary page:
   * it must say it is a username, and sit next to a log-in / next button.
   */
  function usernameStep(i: HTMLInputElement): boolean {
    if (!shown(i) || !looksLikeUsername(i) || isOtpField(i) || i.type === "search") return false;
    const a = `${attrs(i)} ${i.getAttribute("role") ?? ""} ${i.className}`;
    if (NOT_USER.test(a) || i.closest("[role=search], search")) return false;
    if (!(i.autocomplete === "username" || i.autocomplete === "email" || STRONG_USER.test(attrs(i)))) return false;
    return findActionButton(i, LOGIN_RE, false) != null;
  }

  const isTextLike = (i: HTMLInputElement) => ["text", "email", "tel", ""].includes(i.type) && !i.readOnly && !i.disabled;

  function attrs(i: HTMLInputElement) {
    return [i.name, i.id, i.autocomplete, i.placeholder, i.getAttribute("aria-label") ?? ""].join(" ");
  }

  /** attrs plus the visible label text and title: bastion hosts often label the 2FA box only with a <label>. */
  function hintText(i: HTMLInputElement) {
    const labels = [...(i.labels ?? [])].map((l) => l.textContent ?? "").join(" ");
    return `${attrs(i)} ${i.title} ${labels}`;
  }

  let pageOtpAt = 0;
  let pageOtp = false;
  /** Does the page talk about 2FA? Cached briefly: it is called for every input on DOM changes. */
  function pageTalksOtp(): boolean {
    if (Date.now() - pageOtpAt > 1000) {
      pageOtpAt = Date.now();
      pageOtp = OTP_PAGE.test((document.body?.innerText ?? "").slice(0, 5000));
    }
    return pageOtp;
  }

  /** 4–8 single-character boxes in one group (one box per digit). Returns the group, else null. */
  function digitGroup(i: HTMLInputElement): HTMLInputElement[] | null {
    if (i.maxLength !== 1) return null;
    let scope: HTMLElement | null = i.parentElement;
    for (let d = 0; d < 3 && scope; d++, scope = scope.parentElement) {
      const boxes = [...scope.querySelectorAll<HTMLInputElement>("input")].filter(
        (b) => b.maxLength === 1 && visible(b) && !b.disabled && !b.readOnly && ["text", "tel", "number", "password", ""].includes(b.type),
      );
      if (boxes.length >= 4 && boxes.length <= 8) return boxes;
    }
    return null;
  }

  /** A box for a 2FA (TOTP) code, including password-type boxes that bastion hosts use for 动态口令. */
  function isOtpField(i: HTMLInputElement): boolean {
    if (!["text", "tel", "number", "password", ""].includes(i.type) || i.readOnly || i.disabled) return false;
    if (i.autocomplete === "one-time-code") return true;
    if (i.autocomplete === "current-password" || i.autocomplete === "new-password" || i.autocomplete === "username") return false;
    const t = hintText(i);
    if (NOT_OTP.test(t)) return false;
    if (i.type === "password") return OTP_STRONG.test(t);
    if (OTP_HINT.test(t)) return true;
    if (digitGroup(i)) return true;
    // An unlabelled short numeric box on a page that talks about 2FA.
    const numeric = i.inputMode === "numeric" || i.type === "number" || i.type === "tel" || /\\d|0-9/.test(i.pattern);
    return (numeric || (i.maxLength >= 4 && i.maxLength <= 8)) && pageTalksOtp();
  }

  function otpFields(root: ParentNode = document): HTMLInputElement[] {
    return [...root.querySelectorAll<HTMLInputElement>("input")].filter((i) => visible(i) && isOtpField(i));
  }

  /** Real password boxes: a password-type 2FA box (动态口令) never gets the password. */
  function passwordFields(root: ParentNode = document): HTMLInputElement[] {
    return [...root.querySelectorAll<HTMLInputElement>("input[type=password]")].filter(
      (i) => visible(i) && !i.disabled && !i.readOnly && !isOtpField(i),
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

  /** For a text field with no password field yet (two-step logins), treat it as a username field. */
  function looksLikeUsername(i: HTMLInputElement): boolean {
    return isTextLike(i) && (i.autocomplete === "username" || i.autocomplete === "email" || USER_HINT.test(attrs(i))) && !OTP_HINT.test(attrs(i));
  }

  /** Does this frame currently show anything we could fill a login into? */
  function hasLoginField(): boolean {
    return passwordFields().length > 0 || otpFields().length > 0 || [...document.querySelectorAll<HTMLInputElement>("input")].some(usernameStep);
  }

  /** The 2FA step: a 2FA box is on screen and no password box (the password was entered on the step before). */
  function isOtpStep(): boolean {
    return passwordFields().length === 0 && otpFields().length > 0;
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

  /**
   * Put the 2FA code into the 2FA box: the focused one, else the first one on the page. One-box-per-digit
   * inputs get one digit each. With `anyBox` (the user picked 验证码 explicitly in the field's menu), a field
   * we did not recognise as a 2FA box still gets the code. Returns the box filled, or null.
   */
  function fillOtp(code: string, near?: HTMLInputElement, anyBox = false): HTMLInputElement | null {
    const target = near && (isOtpField(near) || anyBox) ? near : otpFields()[0];
    if (!target) return null;
    const group = digitGroup(target);
    if (group && code.length === group.length) {
      group.forEach((b, k) => setValue(b, code.charAt(k)));
      return group.at(-1)!;
    }
    setValue(target, code);
    return target;
  }

  /** Fill in this frame. Returns the 2FA box when only the code was filled (so the caller can submit it). */
  function fillCreds(creds: Creds, near?: HTMLInputElement, mode: Mode = "login", anyBox = false): HTMLInputElement | null {
    // The user is on a 2FA box, asked for the code, or the page only shows a 2FA box: fill just the code.
    const nothingElse = !pickPassword(near) && !(near && looksLikeUsername(near) && !isOtpField(near)) && !firstUsername();
    if (mode === "totp" || (near && isOtpField(near)) || (nothingElse && otpFields().length > 0)) {
      if (!creds.totp) {
        hint("这个账号没有设置两步验证（验证码）");
        return null;
      }
      const box = fillOtp(creds.totp, near, anyBox);
      if (!box) hint("没找到验证码输入框，请先点一下验证码输入框");
      return box;
    }
    const pw = pickPassword(near);
    // Two-step logins: only the username field is visible yet; without a near field, pick the first one.
    const user = pw ? usernameFor(pw) : near && looksLikeUsername(near) ? near : firstUsername();
    if (user && creds.username) setValue(user, creds.username);
    if (pw && creds.password) setValue(pw, creds.password);
    // Single-page logins that ask for the 2FA code next to the password: fill it too.
    if (pw && creds.totp) {
      const otp = otpFields(pw.form ?? document)[0];
      if (otp) fillOtp(creds.totp, otp);
    }
    return null;
  }

  function firstUsername(): HTMLInputElement | null {
    return [...document.querySelectorAll<HTMLInputElement>("input")].find((i) => visible(i) && looksLikeUsername(i) && !isOtpField(i)) ?? null;
  }

  // ---------- UI (closed shadow root) ----------

  const host = document.createElement("pass100-ui");
  const shadow = host.attachShadow({ mode: "closed" });
  shadow.innerHTML = `<style>
    /* The host never intercepts clicks; only our own boxes do, so the page under a menu stays usable. */
    :host { all: initial; pointer-events: none; }
    .menu, .bar, .card, .toast { position: fixed; z-index: 2147483647; pointer-events: auto;
      font: 13px/1.4 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
      background: #fff; color: #1d2129; border: 1px solid #dcdfe6; border-radius: 8px; box-shadow: 0 6px 24px rgba(0,0,0,.16); }
    .menu { min-width: 240px; max-width: 340px; padding: 4px; }
    .head { font-size: 11px; color: #86909c; padding: 4px 8px; }
    .item { display: block; width: 100%; text-align: left; border: 0; background: none; padding: 7px 8px; border-radius: 6px; cursor: pointer; font: inherit; color: inherit; }
    .item:hover, .item:focus { background: #eef3fe; outline: none; }
    .row2 { display: flex; align-items: center; gap: 4px; }
    .row2 .item { flex: 1; min-width: 0; }
    .side { flex: none; border: 1px solid #c9d8fb; background: #eef3fe; color: #2f6fed; border-radius: 6px; padding: 4px 8px; cursor: pointer; font: inherit; font-size: 12px; white-space: nowrap; }
    .side:hover { background: #dfe9fd; }
    .t { font-weight: 600; } .s { color: #86909c; font-size: 12px; }
    .bar { top: 16px; right: 16px; width: 300px; padding: 14px; }
    .bar .row { display: flex; gap: 8px; margin-top: 10px; justify-content: flex-end; }
    .btn { border: 1px solid #dcdfe6; background: #f6f7f9; border-radius: 6px; padding: 5px 12px; cursor: pointer; font: inherit; }
    .btn.p { background: #2f6fed; border-color: #2f6fed; color: #fff; }
    /* Floating card, centred under the address bar (1Password-style). */
    .card { top: 12px; left: 50%; transform: translateX(-50%); display: flex; align-items: center; gap: 10px;
      min-width: 320px; max-width: 560px; box-sizing: border-box; padding: 7px 8px 7px 8px; border: 1px solid #2f6fed; border-radius: 999px; }
    .card.shift { top: 200px; left: auto; right: 16px; transform: none; }
    .logo { flex: none; width: 26px; height: 26px; border-radius: 7px; background: #2f6fed; color: #fff; display: grid; place-items: center; font-weight: 700; font-size: 14px; }
    .meta { flex: 1; min-width: 0; }
    .meta .t, .meta .s { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .link { border: 0; background: none; color: #2f6fed; font: inherit; cursor: pointer; padding: 4px 6px; border-radius: 6px; white-space: nowrap; }
    .link.login { font-weight: 600; font-size: 14px; padding: 5px 10px; }
    .toast { left: 50%; bottom: 24px; transform: translateX(-50%); background: #22252a; color: #fff; padding: 8px 14px; border-radius: 8px; box-shadow: 0 6px 24px rgba(0,0,0,.25); white-space: nowrap; }
    .link:hover { background: #eef3fe; }
    .x { flex: none; border: 0; background: none; color: #86909c; font-size: 16px; line-height: 1; cursor: pointer; padding: 4px 6px; border-radius: 6px; }
    .x:hover { background: #f2f3f5; }
    .others { position: absolute; top: calc(100% + 6px); right: 0; min-width: 240px; padding: 4px; }
    .rel { position: relative; }
    @media (prefers-color-scheme: dark) {
      .menu, .bar, .card, .others { background: #22252a; color: #e6e8eb; border-color: #34383f; }
      .item:hover, .item:focus, .link:hover { background: #2d3137; } .btn { background: #2d3137; border-color: #34383f; color: #e6e8eb; }
      .x:hover { background: #2d3137; }
    }
  </style><div id="root"></div>`;
  const root = shadow.getElementById("root")!;
  let menuFor: HTMLInputElement | null = null;
  // Bumped on every close, so a menu whose lookup is still in flight is dropped instead of covering the page.
  let menuToken = 0;

  function mountHost() {
    if (!host.isConnected) document.documentElement.appendChild(host);
  }

  function closeMenu() {
    menuToken++;
    root.querySelector(".menu")?.remove();
    menuFor = null;
  }

  function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text = ""): HTMLElementTagNameMap[K] {
    const e = document.createElement(tag);
    e.className = cls;
    e.textContent = text;
    return e;
  }

  // Placement avoids covering the fields below: above the field if it fits, else beside it, else below.
  function positionMenu(menu: HTMLElement, field: HTMLInputElement) {
    const r = field.getBoundingClientRect();
    const w = menu.offsetWidth || 240;
    const h = menu.offsetHeight;
    const above = r.top - 4 - h;
    if (above >= 4) {
      menu.style.left = `${Math.max(4, Math.min(r.left, innerWidth - w - 4))}px`;
      menu.style.top = `${above}px`;
    } else if (r.right + 8 + w <= innerWidth) {
      menu.style.left = `${r.right + 8}px`;
      menu.style.top = `${Math.max(4, Math.min(r.top, innerHeight - h - 4))}px`;
    } else {
      menu.style.left = `${Math.max(4, Math.min(r.left, innerWidth - w - 4))}px`;
      menu.style.top = `${r.bottom + 4}px`;
    }
  }

  async function openMenu(field: HTMLInputElement) {
    if (menuFor === field) return;
    closeMenu();
    const token = menuToken;
    menuFor = field;
    const r = await send<{ ok: boolean; error?: string; items?: Match[] }>({ type: "find" }).catch(() => null);
    if (token !== menuToken || !r) return;
    const menu = el("div", "menu");
    if (!r.ok) {
      if (r.error !== "locked") return closeMenu(); // app not running / not connected: stay quiet in pages
      menu.append(el("div", "head", "100Pass"));
      const b = el("button", "item");
      b.append(el("div", "t", "100Pass 已锁定"), el("div", "s", "点击打开桌面 App 解锁"));
      b.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        send({ type: "show" });
        closeMenu();
      });
      menu.append(b);
    } else {
      // On a 2FA box, the menu fills the 2FA code, and only accounts that have one are listed.
      const otp = isOtpField(field);
      const items = (r.items ?? []).filter((it) => !otp || it.has_totp);
      if (items.length === 0) return closeMenu();
      menu.append(el("div", "head", otp ? "100Pass · 选择要填入验证码的账号" : "100Pass · 选择要填充的账号"));
      const pick = (b: HTMLElement, it: Match, mode: Mode) => {
        b.addEventListener("mousedown", (e) => e.preventDefault()); // keep focus on the field
        b.addEventListener("click", async (e) => {
          if (!e.isTrusted) return; // only real user clicks fill
          const creds = await send<{ ok: boolean } & Creds>({ type: "fill", id: it.id });
          closeMenu();
          // 验证码 picked by hand on this field: fill the code here even if we didn't recognise the box.
          if (creds?.ok) fillCreds(creds, field, mode, mode === "totp");
        });
      };
      for (const it of items.slice(0, 8)) {
        const b = el("button", "item");
        b.append(el("div", "t", it.title || "（无标题）"), el("div", "s", otp ? `验证码 · ${it.username || ""}` : it.username || ""));
        pick(b, it, otp ? "totp" : "login");
        if (otp || !it.has_totp) {
          menu.append(b);
          continue;
        }
        // Accounts with 2FA: a 验证码 button, so the code can be chosen on any field.
        const row = el("div", "row2");
        const code = el("button", "side", "验证码");
        code.title = "在这个输入框填入两步验证码";
        pick(code, it, "totp");
        row.append(b, code);
        menu.append(row);
      }
    }
    mountHost();
    root.append(menu);
    positionMenu(menu, field);
  }

  function isLoginField(t: EventTarget | null): t is HTMLInputElement {
    if (!(t instanceof HTMLInputElement) || !visible(t)) return false;
    if (t.type === "password" || isOtpField(t)) return true;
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
  // Once the user types or presses a key, the menu has served its purpose: close it so it can't cover the
  // page's own controls (password box, login button). Focusing a login field again opens it again.
  document.addEventListener("keydown", () => closeMenu(), true);
  document.addEventListener("input", () => closeMenu(), true);
  addEventListener(
    "scroll",
    () => {
      const m = root.querySelector<HTMLElement>(".menu");
      if (menuFor && m) positionMenu(m, menuFor);
    },
    true,
  );

  // A field that already has focus when the script starts (e.g. HTML autofocus) gets the menu too.
  if (isLoginField(document.activeElement)) openMenu(document.activeElement);

  // ---------- login forms: tell the background, which decides whether to offer the card ----------

  let reportTimer = 0;
  let lastSig = "";
  function loginSignature(): string {
    const pw = passwordFields().filter(shown);
    const otp = otpFields().filter(shown);
    // A username box alone counts only as a real first login step; next to a password box any counts.
    return [...document.querySelectorAll<HTMLInputElement>("input")]
      .filter((i) => pw.includes(i) || otp.includes(i) || (shown(i) && looksLikeUsername(i) && !isOtpField(i) && (pw.length > 0 || usernameStep(i))))
      .map((i) => `${i.type}:${i.name}:${i.id}:${isOtpField(i) ? "otp" : ""}`)
      .join("|");
  }
  function reportLogin() {
    const sig = loginSignature();
    if (!sig || sig === lastSig) return; // only when the set of login fields changes
    lastSig = sig;
    send({ type: "login-seen", otp: isOtpStep() }).catch(() => {});
  }
  // SPA modals appear later: watch the DOM, debounced, so we never hammer the page or the native host.
  new MutationObserver(() => {
    clearTimeout(reportTimer);
    reportTimer = window.setTimeout(reportLogin, 400);
  }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "class", "hidden"] });
  reportTimer = window.setTimeout(reportLogin, 400);
  // A modal that fades in (opacity transition) changes no DOM after it is inserted: look again shortly after.
  for (const ms of [1500, 4000]) window.setTimeout(reportLogin, ms);

  // ---------- floating card (top frame only) ----------

  let card: HTMLElement | null = null;

  function removeCard() {
    card?.remove();
    card = null;
  }

  // 1Password's card also sits at the top-right of the page; detect its UI so ours doesn't hide under it.
  function cardNeedsShift(): boolean {
    return [...document.querySelectorAll("*")].some((e) => e.tagName.toLowerCase().startsWith("com-1password"));
  }

  // ---------- fill and submit ----------

  // Words for buttons that log in, continue to the password step, and never-do-this words.
  const LOGIN_RE = /登录|登 录|登陆|log ?in|sign ?in|continue|下一步|提交|submit/i;
  const NEXT_RE = /下一步|next|继续|continue/i;
  const EXACT_RE = /^(登录|登 录|登陆|log ?in|sign ?in|下一步|继续|continue|next|提交|submit)$/i;
  const NEG_RE = /注册|sign ?up|忘记|forgot|找回|扫码|二维码|qr|帮助|help|取消|cancel|获取|发送|重发|resend|send/i;
  // Buttons that confirm a 2FA code.
  const OTP_SUBMIT_RE = /登录|登 录|登陆|确认|确定|验证|提交|继续|下一步|log ?in|sign ?in|verify|confirm|submit|continue|next/i;
  const OTP_EXACT_RE = /^(登录|登 录|登陆|确认|确定|验证|提交|继续|下一步|log ?in|sign ?in|verify|confirm|submit|continue|next)$/i;
  // Captcha / slider widgets: an empty captcha input, or a captcha element (widgets are not inputs).
  const CAPTCHA_INPUT_RE = /captcha|验证码|验证|滑块|geetest|slider|滑动|人机|verif/i;
  const CAPTCHA_ELEMENT_RE = /captcha|geetest|slider|滑块|(^|[\s_-])nc[_-]/i;

  const textOf = (b: HTMLElement) => ((b.textContent ?? "") + " " + ((b as HTMLInputElement).value ?? "")).replace(/\s+/g, " ").trim();
  const DISABLED_CLASS = /(^|[\s_-])disabled([\s_-]|$)/i;
  // A styled <span> inside a disabled <div> button is disabled too, so look at the element and two ancestors.
  const enabled = (b: HTMLElement) => {
    if ((b as HTMLButtonElement).disabled || b.closest("[disabled], [aria-disabled=true]")) return false;
    for (let n: HTMLElement | null = b, i = 0; n && i < 3; n = n.parentElement, i++) if (DISABLED_CLASS.test(String(n.className))) return false;
    return true;
  };

  /** Truly on screen: non-zero box, inside the viewport, and not hidden by any ancestor (display / visibility / opacity). */
  function reallyVisible(e: HTMLElement): boolean {
    if (!visible(e)) return false;
    const r = e.getBoundingClientRect();
    if (r.bottom <= 0 || r.right <= 0 || r.top >= innerHeight || r.left >= innerWidth) return false;
    if (typeof e.checkVisibility === "function") return e.checkVisibility({ visibilityProperty: true, opacityProperty: true });
    for (let n: HTMLElement | null = e; n; n = n.parentElement) {
      const st = getComputedStyle(n);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) < 0.1) return false;
    }
    return true;
  }

  const BUTTONISH = "button, [role=button], input[type=submit], input[type=button], a";

  /** Buttons in a container, including <div>/<span> styled as buttons (pointer cursor, short exact label). */
  function actionCandidates(scope: HTMLElement, re: RegExp, wantEnabled: boolean, exact = EXACT_RE): HTMLElement[] {
    const fine = [...scope.querySelectorAll<HTMLElement>(BUTTONISH)].filter((b) => visible(b) && re.test(textOf(b)));
    const fake = [...scope.querySelectorAll<HTMLElement>("div, span, li")].filter(
      (b) => b.childElementCount <= 2 && visible(b) && exact.test(textOf(b)) && !b.closest(BUTTONISH) && getComputedStyle(b).cursor === "pointer",
    );
    // Keep the outermost fake button (the <div>, not the <span> label inside it).
    const outer = fake.filter((b) => !fake.some((o) => o !== b && o.contains(b)));
    return [...fine, ...outer].filter((b) => !NEG_RE.test(textOf(b)) && (!wantEnabled || enabled(b)));
  }

  /** Most likely action button near an anchor field: nearest container first, exact text wins. */
  function findActionButton(anchor: HTMLElement, re: RegExp, wantEnabled = true, exact = EXACT_RE): HTMLElement | null {
    let scope: HTMLElement | null = anchor;
    for (let depth = 0; depth < 7 && scope; depth++, scope = scope.parentElement) {
      const cands = actionCandidates(scope, re, wantEnabled, exact);
      if (cands.length) return cands.find((b) => exact.test(textOf(b))) ?? cands[0] ?? null;
    }
    return null;
  }

  /** A real-looking click at the element's centre: frameworks that listen to pointer or mouse events see it too. */
  function clickEl(target: HTMLElement) {
    target.scrollIntoView({ block: "center", inline: "nearest" });
    const r = target.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 };
    const p = { ...o, pointerId: 1, pointerType: "mouse", isPrimary: true };
    target.focus?.({ preventScroll: true });
    target.dispatchEvent(new PointerEvent("pointerdown", p));
    target.dispatchEvent(new MouseEvent("mousedown", o));
    target.dispatchEvent(new PointerEvent("pointerup", p));
    target.dispatchEvent(new MouseEvent("mouseup", o));
    // A dispatched click event also runs the button's default action (e.g. form submit), so no extra .click().
    target.dispatchEvent(new MouseEvent("click", o));
  }

  const sleep = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));

  /**
   * Submit the login that owns this password field. Wait (up to ~1.5 s) for the login button to become enabled
   * (Vue / React only enable it after they have seen our input events), click it; otherwise submit the form or
   * press Enter. Returns false when nothing could be triggered.
   */
  async function submitFrom(pw: HTMLInputElement, re = LOGIN_RE, exact = EXACT_RE): Promise<boolean> {
    const deadline = Date.now() + 1500;
    let btn: HTMLElement | null = null;
    for (;;) {
      btn = findActionButton(pw, re, true, exact);
      if (btn || Date.now() >= deadline) break;
      await sleep(100);
    }
    if (btn) {
      clickEl(btn);
      return true;
    }
    // A button exists but is still disabled: the page does not consider the form complete, so don't force it.
    if (findActionButton(pw, re, false, exact)) return false;
    const form = pw.form;
    if (form) {
      if (typeof form.requestSubmit === "function") form.requestSubmit();
      else form.submit();
      return true;
    }
    for (const type of ["keydown", "keypress", "keyup"]) {
      pw.dispatchEvent(new KeyboardEvent(type, { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
    }
    return true;
  }

  /** Wait for a frame (so framework state settles after our input events) plus a short pause. */
  const settle = () =>
    new Promise<void>((res) => {
      let done = false;
      const go = () => {
        if (!done) {
          done = true;
          setTimeout(res, 150);
        }
      };
      requestAnimationFrame(go);
      setTimeout(go, 200); // rAF does not run in background frames
    });

  /**
   * Captcha or slider that is still unsolved AND really on screen, in the same form area as the password field
   * (the container that also holds the login button). Hidden / inactive-tab widgets are ignored.
   */
  function hasPendingCaptcha(pw: HTMLInputElement): boolean {
    let scope: HTMLElement | null = null;
    const btn = findActionButton(pw, LOGIN_RE, false);
    if (btn) {
      for (let n: HTMLElement | null = pw; n; n = n.parentElement) {
        if (n.contains(btn)) {
          scope = n;
          break;
        }
      }
    }
    if (!scope) {
      scope = pw.form ?? pw;
      if (!pw.form) for (let i = 0; i < 4 && scope.parentElement; i++) scope = scope.parentElement;
    }
    return [...scope.querySelectorAll<HTMLElement>("input, iframe, [class], [id]")].some((e) => {
      if (!reallyVisible(e)) return false;
      if (e instanceof HTMLInputElement) return isTextLike(e) && !e.value && CAPTCHA_INPUT_RE.test(attrs(e));
      const tag = `${e.className} ${e.id} ${e instanceof HTMLIFrameElement ? e.src : ""}`;
      return CAPTCHA_ELEMENT_RE.test(tag);
    });
  }

  function waitForPassword(ms: number): Promise<HTMLInputElement | null> {
    return new Promise((res) => {
      const mo = new MutationObserver(check);
      const timer = setTimeout(() => finish(null), ms);
      function finish(v: HTMLInputElement | null) {
        mo.disconnect();
        clearTimeout(timer);
        res(v);
      }
      function check() {
        const p = passwordFields()[0];
        if (p) finish(p);
      }
      mo.observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "class", "hidden"] });
      check();
    });
  }

  /** The password field this fill should target: the focused one, else the first visible one. */
  function pickPassword(near?: HTMLInputElement): HTMLInputElement | undefined {
    const pws = passwordFields();
    return near?.type === "password" ? near : pws.find((p) => near && p.form === near.form) ?? pws[0];
  }

  // Set by our own submit, so the save prompt doesn't ask to save what we just used.
  let autoSubmit: { username: string; password: string; until: number } | null = null;

  /** Fill, then submit in this frame. Two-step logins: fill the username, click 下一步, fill the password page. */
  async function fillAndSubmit(creds: Creds, near?: HTMLInputElement, mode: Mode = "login") {
    // 2FA step (or the code asked for explicitly): fill the code and press the page's 确认 / 登录 button.
    if (mode === "totp" || (near && isOtpField(near)) || isOtpStep()) {
      const box = fillCreds(creds, near, "totp");
      if (!box) return;
      await settle();
      if (!box.isConnected) return; // the page submitted by itself once all digits were in
      if (!(await submitFrom(box, OTP_SUBMIT_RE, OTP_EXACT_RE))) hint("已填好验证码，请手动点击确认");
      return;
    }
    let target: HTMLInputElement | null | undefined = pickPassword(near);
    if (target) {
      fillCreds(creds, near);
    } else {
      const user = near && looksLikeUsername(near) ? near : firstUsername();
      if (!user || !creds.username) return;
      setValue(user, creds.username);
      const next = findActionButton(user, NEXT_RE);
      if (!next) return hint("已填好用户名，请手动继续");
      await settle();
      clickEl(next);
      target = await waitForPassword(5000);
      if (!target) return hint("请输入密码后点登录");
      setValue(target, creds.password ?? "");
    }
    await settle();
    const pw = target;
    if (!pw || !pw.value) return; // never submit an empty password
    if (hasPendingCaptcha(pw)) return hint("已填好，请完成验证后点登录");
    autoSubmit = { username: usernameFor(pw)?.value ?? creds.username ?? "", password: pw.value, until: Date.now() + 20000 };
    if (!(await submitFrom(pw))) hint("已填好，请手动点击页面上的登录");
  }

  /** Show a hint where the user looks: the top frame (a login iframe can be too small to show it). */
  function hint(text: string) {
    if (isTop) toast(text);
    else send({ type: "hint", text }).catch(() => toast(text));
  }

  function toast(text: string) {
    root.querySelector(".toast")?.remove();
    mountHost();
    const t = el("div", "toast", text);
    root.append(t);
    setTimeout(() => t.remove(), 3000);
  }

  // ---------- floating card (top frame only) ----------

  function showCard(items: CardItem[], locked: boolean, otp = false) {
    if (!isTop) return;
    removeCard();
    const c = el("div", "card");
    // Same place as 1Password's card is top-right; ours stays top-centre (visible next to theirs), and on narrow
    // windows where the two would overlap it drops below theirs.
    if (cardNeedsShift() && innerWidth < 1000) c.classList.add("shift");
    c.append(el("div", "logo", "百"));
    if (locked) {
      const meta = el("div", "meta");
      meta.append(el("div", "t", "100Pass 已锁定"), el("div", "s", "解锁后即可自动登录"));
      const unlock = el("button", "link unlock", "解锁");
      unlock.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        send({ type: "show" });
        removeCard();
      });
      c.append(meta, unlock);
    } else {
      const best = items[0];
      const others = items.slice(1);
      if (!best) return;

      // Card actions: 登录 = fill + submit in the owning frame; 只填充 = fill only (to check before submitting).
      // On a 2FA step the same two buttons fill the 2FA code instead: 填验证码 / 验证.
      const mode: Mode = otp ? "totp" : "login";
      const act = (item: CardItem, submit: boolean, btn: HTMLElement, done: string) =>
        btn.addEventListener("click", async (e) => {
          if (!e.isTrusted) return; // only a real click fills
          const r = await send<{ ok: boolean }>({ type: "card-fill", id: item.id, submit, mode }).catch(() => null);
          if (r?.ok) {
            btn.textContent = done;
            setTimeout(removeCard, 1200);
          }
        });

      const meta = el("div", "meta");
      meta.append(el("div", "t", best.title || "（无标题）"), el("div", "s", otp ? `两步验证码 · ${best.username || ""}` : best.username || ""));
      const only = el("button", "link only", otp ? "填验证码" : "只填充");
      const login = el("button", "link login", otp ? "验证" : "登录");
      act(best, false, only, "已填充");
      act(best, true, login, otp ? "已提交" : "已登录");
      c.append(meta);
      if (others.length) {
        const more = el("button", "link", "其他账号 ▾");
        const wrap = el("div", "rel");
        const list = el("div", "menu others");
        list.hidden = true;
        for (const it of others) {
          const b = el("button", "item");
          b.append(el("div", "t", it.title || "（无标题）"), el("div", "s", it.username || ""));
          act(it, true, b, otp ? "已提交" : "已登录");
          list.append(b);
        }
        more.addEventListener("click", (e) => {
          if (!e.isTrusted) return;
          list.hidden = !list.hidden;
        });
        wrap.append(more, list);
        c.append(wrap);
      }
      c.append(only, login);
    }
    const x = el("button", "x", "✕");
    x.title = "关闭（10 分钟内不再提示此网站）";
    x.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      send({ type: "card-dismiss" });
      removeCard();
    });
    c.append(x);
    card = c;
    mountHost();
    root.append(c);
  }

  // ---------- save after login ----------

  // What the user typed into each password box. Some pages clear or encrypt the box when the login
  // button is pressed, so the typed value is the one to save.
  const typedPw = new WeakMap<HTMLInputElement, string>();
  const valueOf = (p: HTMLInputElement) => typedPw.get(p) ?? p.value;
  // The latest typed login, for pages that log in without a form or a recognisable button (div buttons,
  // AJAX): offered when the page leaves or the password box goes away.
  let typed: { pw: HTMLInputElement; username: string; password: string } | null = null;
  let sentKey = "";

  let lastCapture = 0;
  function sendCandidate(username: string, password: string) {
    if (!password) return;
    // Our own submit just used these credentials: don't offer to save them again.
    if (autoSubmit && Date.now() < autoSubmit.until && username === autoSubmit.username && password === autoSubmit.password) return;
    const key = `${username}\n${password}`;
    if (Date.now() - lastCapture < 500 && key === sentKey) return;
    lastCapture = Date.now();
    sentKey = key;
    send({ type: "save-candidate", username, password }).catch(() => {});
  }
  function capture(form: ParentNode | null) {
    const pw = passwordFields(form ?? document).find((p) => valueOf(p));
    if (!pw) return;
    // Sign-up / change-password forms: use the last (new / confirm) password field.
    const all = passwordFields(pw.form ?? document).filter((p) => valueOf(p));
    const password = (all.length >= 2 ? valueOf(all.at(-1)!) : undefined) ?? valueOf(pw);
    const username = usernameFor(pw)?.value ?? "";
    sendCandidate(username, password);
  }
  /** Offer the typed login if nothing was captured for it yet. */
  function flushTyped() {
    if (!typed || !typed.password) return;
    if (`${typed.username}\n${typed.password}` === sentKey) return;
    sendCandidate(typed.username, typed.password);
  }

  document.addEventListener(
    "input",
    (e) => {
      const t = e.target;
      if (!e.isTrusted || !(t instanceof HTMLInputElement)) return;
      if (t.type === "password") {
        if (isOtpField(t)) return;
        typedPw.set(t, t.value);
        typed = { pw: t, username: usernameFor(t)?.value ?? "", password: t.value };
      } else if (typed && typed.pw.isConnected && usernameFor(typed.pw) === t) {
        typed.username = t.value;
      }
    },
    true,
  );

  const SAVE_BTN_RE = /登录|登 录|登陆|进入|确定|确认|立即|继续|log ?in|sign ?in|continue|下一步|next|提交|submit|注册|sign ?up/i;
  /** The button a press landed on: a real button, or a div / span styled as one (cursor: pointer). */
  function pressedButton(t: EventTarget | null): HTMLElement | null {
    let e = t instanceof Element ? (t as HTMLElement) : null;
    for (let i = 0; e && i < 5; e = e.parentElement, i++) {
      if (e.matches("input")) return null;
      if (e.matches("button, input[type=submit], [role=button], a")) return e;
      if (getComputedStyle(e).cursor === "pointer") return e;
    }
    return null;
  }
  // pointerdown comes before the page's click handler can clear the password box.
  const onPress = (e: Event) => {
    const b = pressedButton(e.target);
    if (!b) return;
    const text = ((b.textContent ?? "") + ((b as HTMLInputElement).value ?? "")).trim();
    const scope = (b as HTMLButtonElement).form ?? b.closest("form") ?? document;
    const isSubmit = (b as HTMLButtonElement).type === "submit";
    if (isSubmit || (text.length <= 20 && SAVE_BTN_RE.test(text))) {
      if (passwordFields(scope).some((p) => valueOf(p))) capture(scope);
    }
  };
  document.addEventListener("submit", (e) => capture(e.target as HTMLFormElement), true);
  document.addEventListener("pointerdown", onPress, true);
  document.addEventListener("click", onPress, true);
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Enter" && e.target instanceof HTMLInputElement && (e.target.type === "password" || typed)) {
        capture(e.target.type === "password" ? e.target.form : null);
      }
    },
    true,
  );
  // The page navigates away, or an SPA swaps the login box out, without any of the above firing.
  window.addEventListener("pagehide", flushTyped, true);
  new MutationObserver(() => {
    if (typed && (!typed.pw.isConnected || !visible(typed.pw))) {
      // Re-rendered (same login still on screen): follow the new box instead of offering early.
      const again = passwordFields().find((p) => p.value === typed!.password);
      if (again) {
        typedPw.set(again, typed.password);
        typed.pw = again;
        return;
      }
      flushTyped();
      typed = null;
    }
  }).observe(document.documentElement, { subtree: true, childList: true, attributes: true, attributeFilter: ["style", "class", "hidden"] });

  async function showSaveBar() {
    if (!isTop || root.querySelector(".bar")) return;
    const p = await send<{ action: "create" | "update"; locked?: boolean; username: string; site: string } | null>({ type: "get-pending" }).catch(() => null);
    if (!p) return;
    const bar = el("div", "bar");
    bar.append(
      el("div", "t", p.action === "update" ? "更新 100Pass 里的密码？" : "保存到 100Pass？"),
      el("div", "s", `${p.username || "（无用户名）"} · ${p.site}`),
    );
    if (p.locked) bar.append(el("div", "s", "100Pass 已锁定，先暂存，解锁后自动保存"));
    const row = el("div", "row");
    const no = el("button", "btn", p.action === "update" ? "不更新" : "不保存");
    const yes = el("button", "btn p", p.action === "update" ? "更新" : "保存");
    no.addEventListener("click", () => {
      send({ type: "save-dismiss" });
      bar.remove();
    });
    yes.addEventListener("click", async (e) => {
      if (!e.isTrusted) return;
      const r = await send<{ ok: boolean; action?: string; error?: string }>({ type: "save-confirm" });
      bar.replaceChildren(el("div", "t", r?.ok ? (r.action === "queued" ? "已暂存，解锁 100Pass 后自动保存" : "已保存到 100Pass") : r?.error === "locked" ? "100Pass 已锁定，请先解锁再保存" : "保存失败"));
      setTimeout(() => bar.remove(), 2000);
    });
    row.append(no, yes);
    bar.append(row);
    mountHost();
    root.append(bar);
  }

  // ---------- messages from the background (never from pages: sender must be the extension, not a tab) ----------

  chrome.runtime.onMessage.addListener((msg, sender) => {
    if (sender.tab || sender.id !== chrome.runtime.id) return;
    switch (msg?.type) {
      case "show-save":
        showSaveBar();
        break;
      case "show-card":
        showCard(msg.items ?? [], !!msg.locked, !!msg.otp);
        break;
      case "fill-probe":
        // Broadcast to every frame of the tab: only frames with a login form answer, and the background
        // asks the desktop app for this frame's URL, so creds go only where the site matches.
        // For a 2FA fill, the frame with the 2FA box is the "password frame" that wins over username-only frames.
        if (hasLoginField())
          send({
            type: "fill-here",
            id: msg.id,
            submit: !!msg.submit,
            probe: msg.probe,
            mode: msg.mode,
            pw: passwordFields().length > 0 || (msg.mode === "totp" && otpFields().length > 0),
          }).catch(() => {});
        break;
      case "show-hint":
        if (isTop && typeof msg.text === "string") toast(msg.text.slice(0, 60));
        break;
      case "do-fill": {
        const focused = document.activeElement instanceof HTMLInputElement && isLoginField(document.activeElement) ? document.activeElement : undefined;
        const mode: Mode = msg.mode === "totp" ? "totp" : "login";
        if (msg.submit) fillAndSubmit(msg.creds, focused, mode).catch(() => {});
        else fillCreds(msg.creds, focused, mode);
        break;
      }
    }
  });

  if (isTop) setTimeout(showSaveBar, 600);
}

export default defineContentScript({
  matches: ["<all_urls>"],
  allFrames: true,
  // about:blank / srcdoc login frames take the origin of their parent for matching.
  matchOriginAsFallback: true,
  runAt: "document_idle",
  main() {
    run();
  },
});
