// Content script (runs in every frame):
// - finds login fields and shows the in-field 百密 menu when the user focuses one;
// - tells the background when a frame has a login form, so the top frame can show the 1Password-style card;
// - fills only on an explicit user action (trusted click, or the popup / card button), and only in the
//   frame the desktop bridge matched by URL;
// - offers to save credentials after a login.
// All UI lives in a closed shadow root so the page can't read or restyle it.

import { t, loadLang, watchLang } from "../utils/i18n";

function run() {
  void loadLang();
  watchLang();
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
  const USER_ACTIONS = ["find", "show", "fill", "card-fill", "save-confirm", "cards", "fill-card", "identities", "fill-address"];
  let orphaned = false;
  const send = <T = any>(msg: Record<string, unknown>): Promise<T> => {
    const cutOff = () => {
      if (USER_ACTIONS.includes(String(msg.type))) toast(t("content.updated"));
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
  const NOT_OTP = /captcha|图形|图片|img|短信|sms|邮件|e-?mail|invite|邀请|promo|coupon|优惠|postal|邮编|search|搜索/i;
  // "手机验证码" is an SMS code, but "手机令牌" / "phone token" is an authenticator app (TOTP).
  const PHONE = /手机|phone/i;
  const APP_TOKEN = /令牌|token|totp|authenticator|身份验证器|动态口令/i;
  const notOtp = (t: string) => NOT_OTP.test(t) || (PHONE.test(t) && !APP_TOKEN.test(t));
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

  // Search, filter, comment and subscribe boxes are not usernames (nor do they open the menu on focus).
  const NOT_USER = /search|搜索|query|keyword|关键词|查询|检索|筛选|过滤|filter|comment|评论|subscribe|订阅|newsletter/i;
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
    if (isCardField(i)) return false; // 安全码 / CVV on a payment form
    if (i.autocomplete === "one-time-code") return true;
    if (i.autocomplete === "current-password" || i.autocomplete === "new-password" || i.autocomplete === "username") return false;
    const t = hintText(i);
    if (notOtp(t)) return false;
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
      (i) => visible(i) && !i.disabled && !i.readOnly && !isOtpField(i) && !isCardField(i),
    );
  }

  // ---------- business forms (not logins) ----------
  // A password box in a form that saves business data — a data source / database connection, a mail or
  // SSH server, "新增用户" in an admin page — is not the user logging in: no card, no save prompt, no menu.
  const CONFIG_RE = /数据源|数据库|驱动|jdbc|driver|database|连接地址|测试连接|端口|\bport\b|\bhost\b|主机|schema|smtp|pop3|imap|ftp|ssh|redis|mysql|oracle|postgres|sql ?server|mongodb|api ?key|secret ?key|access ?key|webhook|代理|proxy/i;
  const AUTH_WORDS_RE = /登录|登 录|登陆|log ?in|sign ?in|注册|sign ?up|register|create account|忘记密码|forgot/i;
  const SKIP_COUNT_TYPES = ["hidden", "checkbox", "radio", "submit", "button", "image", "reset", "file", "range", "color"];
  /** The form or dialog a field belongs to (a modal's title sits outside its <form>). */
  function formScope(i: HTMLElement): HTMLElement {
    const dialog = i.closest<HTMLElement>("dialog, [role=dialog], [aria-modal=true], .ant-modal, .el-dialog, .modal, .arco-modal, .n-modal, .t-dialog");
    if (dialog) return dialog;
    const form = (i as HTMLInputElement).form ?? i.closest("form");
    if (form) return form;
    let e: HTMLElement | null = i.parentElement;
    for (let d = 0; e && d < 6; d++, e = e.parentElement) {
      if (e.querySelectorAll("input, select, textarea").length >= 3) return e;
    }
    return i.parentElement ?? i;
  }
  const businessCache = new WeakMap<HTMLElement, { at: number; v: boolean }>();
  function isBusinessForm(i: HTMLElement): boolean {
    const scope = formScope(i);
    const c = businessCache.get(scope);
    if (c && Date.now() - c.at < 1000) return c.v;
    let v = false;
    if (scope !== document.body && scope !== document.documentElement) {
      const text = `${(scope.innerText ?? "").slice(0, 3000)} ${[...scope.querySelectorAll("input")].map((x) => attrs(x)).join(" ")}`;
      if (!AUTH_WORDS_RE.test(text)) {
        const others = [...scope.querySelectorAll<HTMLElement>("input, select, textarea")].filter((x) => {
          if (x instanceof HTMLInputElement && (SKIP_COUNT_TYPES.includes(x.type) || x.type === "password")) return false;
          return visible(x) || x.closest(".ant-select, .el-select") != null;
        });
        // A login has a username and maybe a captcha besides the password: 5+ other boxes is a data form.
        v = CONFIG_RE.test(text) || others.length >= 5;
      }
    }
    businessCache.set(scope, { at: Date.now(), v });
    return v;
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
    return isTextLike(i) && !isCardField(i) && !isAddrField(i) && (i.autocomplete === "username" || i.autocomplete === "email" || USER_HINT.test(attrs(i))) && !OTP_HINT.test(attrs(i));
  }

  /** Does this frame currently show anything we could fill a login into? */
  function hasLoginField(): boolean {
    return passwordFields().length > 0 || otpFields().length > 0 || [...document.querySelectorAll<HTMLInputElement>("input")].some(usernameStep);
  }

  /** The 2FA step: a 2FA box is on screen and no password box (the password was entered on the step before). */
  function isOtpStep(): boolean {
    return passwordFields().length === 0 && otpFields().length > 0;
  }

  // ---------- payment cards ----------

  type CardRole = "number" | "holder" | "given" | "family" | "exp" | "month" | "year" | "cvv";
  type Billing = { street: string; city: string; province: string; postal_code: string; country: string; phone: string };
  type CardData = { number: string; holder: string; exp_month: string; exp_year: string; cvv: string; billing?: Billing | null };
  type CardBox = HTMLInputElement | HTMLSelectElement;
  const AUTOCOMPLETE_ROLE: Record<string, CardRole> = {
    "cc-number": "number",
    "cc-name": "holder",
    "cc-given-name": "given",
    "cc-family-name": "family",
    "cc-exp": "exp",
    "cc-exp-month": "month",
    "cc-exp-year": "year",
    "cc-csc": "cvv",
  };
  const CC_NUMBER = /card.?num|card.?no\b|cardno|ccnum|cc.?number|卡号|カード番号/i;
  const CC_NUMBER_PLACEHOLDER = /\d{4}[\s-]\d{4}[\s-]\d{4}/;
  const CC_CVV = /cvv|cvc|csc|cvn|security.?code|card.?code|card.?verif|安全码|校验码|卡验证码|信用卡验证码|后三位|末三位|背面|セキュリティ/i;
  // A short box next to the card number that is none of these is the CVV, even unlabelled.
  const NOT_CVV = /sms|短信|手机|phone|mobile|tel|captcha|图形|图片|邮编|postal|zip|pin|密码|password|one-time|coupon|优惠|promo/i;
  const CC_EXP = /expir|\bexp\b|exp[-_ .]?(date|month|year|mm|yy)|valid.?(thru|until|date)|有效期|有効期限|mm\s*\/\s*yy/i;
  const CC_MONTH = /month|\bmm\b|月/i;
  const CC_YEAR = /year|\byy(yy)?\b|年/i;
  const CC_HOLDER = /holder|name.?on.?card|card.?name|cc.?name|持卡人|户名|名義/i;

  function boxHint(b: CardBox) {
    const labels = [...(b.labels ?? [])].map((l) => l.textContent ?? "").join(" ");
    const ph = b instanceof HTMLInputElement ? b.placeholder : "";
    return `${b.name} ${b.id} ${b.getAttribute("autocomplete") ?? ""} ${ph} ${b.getAttribute("aria-label") ?? ""} ${b.title} ${labels}`;
  }
  const cardTyped = (b: Element): b is CardBox =>
    (b instanceof HTMLSelectElement || (b instanceof HTMLInputElement && ["text", "tel", "number", "password", ""].includes(b.type))) &&
    !b.disabled &&
    !(b as HTMLInputElement).readOnly;

  /** A card-number box: said by autocomplete, its name / label, or a "1234 1234 1234 1234" placeholder. */
  function isCardNumber(b: Element): boolean {
    if (!(b instanceof HTMLInputElement) || !cardTyped(b)) return false;
    const ac = (b.getAttribute("autocomplete") ?? "").toLowerCase();
    if (ac.includes("cc-number")) return true;
    if (ac.startsWith("cc-")) return false;
    const h = boxHint(b);
    return (CC_NUMBER.test(h) || CC_NUMBER_PLACEHOLDER.test(b.placeholder)) && !CC_CVV.test(h);
  }

  let cardNumsAt = 0;
  let cardNums: HTMLInputElement[] = [];
  /** Card-number boxes in this frame. Cached briefly: card roles are asked for every input on DOM changes. */
  function cardNumberBoxes(): HTMLInputElement[] {
    if (Date.now() - cardNumsAt > 500) {
      cardNumsAt = Date.now();
      cardNums = [...document.querySelectorAll("input")].filter((i) => isCardNumber(i) && visible(i));
    }
    return cardNums;
  }

  /** Same payment form as a card-number box: same <form>, or a shared container a few levels up. */
  function nearCardNumber(b: CardBox): boolean {
    const nums = cardNumberBoxes();
    if (!nums.length) return false;
    if (b.form && nums.some((n) => n.form === b.form)) return true;
    let scope: HTMLElement | null = b.parentElement;
    for (let d = 0; d < 6 && scope; d++, scope = scope.parentElement) if (nums.some((n) => scope!.contains(n))) return true;
    return false;
  }

  /**
   * What a box is in a payment form. autocomplete="cc-*" counts on its own (Stripe-style forms put every
   * field in its own iframe); names / labels count only next to a card-number box, so "有效期" on an
   * ordinary page, or a 校验码 box on a login page, is not taken for a card field.
   */
  function cardRole(b: EventTarget | null): CardRole | null {
    if (!(b instanceof Element) || !cardTyped(b)) return null;
    const ac = (b.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/);
    for (const a of ac) if (AUTOCOMPLETE_ROLE[a]) return AUTOCOMPLETE_ROLE[a];
    if (isCardNumber(b)) return "number";
    if (!nearCardNumber(b)) return null;
    const h = boxHint(b);
    if (CC_CVV.test(h)) return "cvv";
    const m = CC_MONTH.test(h);
    const y = CC_YEAR.test(h);
    if (CC_EXP.test(h) || ((m || y) && !(b instanceof HTMLInputElement && b.type === "password"))) {
      if (m && !y) return "month";
      if (y && !m) return "year";
      return "exp";
    }
    if (CC_HOLDER.test(h)) return "holder";
    if (b instanceof HTMLInputElement && (b.maxLength === 3 || b.maxLength === 4) && !NOT_CVV.test(h)) return "cvv";
    return null;
  }

  const isCardField = (b: EventTarget | null) => cardRole(b) != null;

  /** On screen, like shown(), but small frames count: Stripe-style forms put each card box in a ~40px iframe. */
  function cardShown(b: CardBox): boolean {
    if (!visible(b)) return false;
    const r = b.getBoundingClientRect();
    if (r.right + scrollX <= 0 || r.bottom + scrollY <= 0) return false;
    return typeof b.checkVisibility !== "function" || b.checkVisibility({ visibilityProperty: true, opacityProperty: true });
  }

  /** Card boxes on screen in this frame (or in one form), by role. */
  function cardBoxes(scope: ParentNode = document): Map<CardRole, CardBox[]> {
    const out = new Map<CardRole, CardBox[]>();
    for (const b of scope.querySelectorAll<CardBox>("input, select")) {
      const r = cardRole(b);
      if (!r || !visible(b)) continue;
      out.set(r, [...(out.get(r) ?? []), b]);
    }
    return out;
  }

  /** Pick the option of a month / year <select> that matches one of the wanted values ("08", "8", "2029", "29"). */
  function selectValue(sel: HTMLSelectElement, wanted: string[]) {
    const norm = (s: string) => s.trim().replace(/^0+(?=\d)/, "");
    const want = wanted.map(norm);
    const opt =
      [...sel.options].find((o) => want.includes(norm(o.value))) ??
      [...sel.options].find((o) => want.includes(norm(o.text))) ??
      [...sel.options].find((o) => want.some((w) => new RegExp(`^0?${w}(\\D|$)`).test(o.text.trim())));
    if (!opt) return;
    sel.value = opt.value;
    sel.dispatchEvent(new Event("input", { bubbles: true }));
    sel.dispatchEvent(new Event("change", { bubbles: true }));
  }

  function fillBox(b: CardBox, value: string) {
    if (!value) return;
    if (b instanceof HTMLSelectElement) selectValue(b, [value]);
    else setValue(b, value);
  }

  /**
   * Fill the card into this frame (the form of `near` if given). The number goes in as digits (the page
   * formats it), split across boxes when the page has one box per four digits. Never submits: paying stays
   * the user's click. Returns how many boxes were filled.
   */
  function fillCard(c: CardData, near?: Element): number {
    const scope: ParentNode = (near && (near as CardBox).form) || document;
    const boxes = cardBoxes(scope);
    let n = 0;
    const put = (b: CardBox, v: string) => {
      if (!v) return;
      fillBox(b, v);
      n++;
    };
    const nums = boxes.get("number") ?? [];
    if (nums.length > 1 && nums.every((b) => (b as HTMLInputElement).maxLength > 0 && (b as HTMLInputElement).maxLength <= 6)) {
      let rest = c.number;
      for (const b of nums) {
        const len = (b as HTMLInputElement).maxLength;
        put(b, rest.slice(0, len));
        rest = rest.slice(len);
      }
    } else if (nums[0]) put(nums[0], c.number);
    const yy = c.exp_year.slice(-2);
    for (const b of boxes.get("exp") ?? []) {
      if (!c.exp_month || !c.exp_year) break;
      const h = boxHint(b);
      const ml = (b as HTMLInputElement).maxLength;
      const full = /yyyy|年/i.test(h) || (ml >= 7 && ml <= 9);
      put(b, ml === 4 ? `${c.exp_month}${yy}` : `${c.exp_month}/${full ? c.exp_year : yy}`);
    }
    for (const b of boxes.get("month") ?? []) put(b, c.exp_month);
    for (const b of boxes.get("year") ?? []) {
      if (!c.exp_year) break;
      if (b instanceof HTMLSelectElement) {
        selectValue(b, [c.exp_year, yy]);
        n++;
      } else put(b, b.maxLength === 2 || /\byy\b/i.test(boxHint(b)) ? yy : c.exp_year);
    }
    for (const b of boxes.get("cvv") ?? []) put(b, c.cvv);
    // The name only goes into an empty box: checkout forms often prefill it from the account.
    const words = c.holder.trim().split(/\s+/);
    for (const b of boxes.get("holder") ?? []) if (!(b as HTMLInputElement).value) put(b, c.holder);
    for (const b of boxes.get("given") ?? []) if (!(b as HTMLInputElement).value) put(b, words.length > 1 ? words.slice(0, -1).join(" ") : c.holder);
    for (const b of boxes.get("family") ?? []) if (!(b as HTMLInputElement).value && words.length > 1) put(b, words.at(-1)!);
    // The address section is often outside the card's <form>: look at the whole page.
    if (c.billing) n += fillBilling(c.billing, document);
    return n;
  }

  /** A billing box of the payment form: autocomplete="billing …", or an address box next to the card number. */
  function billingRole(b: HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement): AddrRole | null {
    if (b.disabled || (b as HTMLInputElement).readOnly || cardRole(b) || !visible(b)) return null;
    if (b instanceof HTMLInputElement && !["text", "tel", "email", "number", ""].includes(b.type)) return null;
    const r = addrHint(b as CardBox);
    if (!r || !["street", "line2", "city", "province", "district", "postal", "country", "tel"].includes(r)) return null;
    // Only asked for while filling a card the user picked: every address / phone box of the page counts
    // (checkouts put the billing / shipping / contact sections far from the card, deep in wrappers).
    return r;
  }

  /** This frame has billing boxes to fill: marked billing ones, or a street box (an address section). */
  const hasBillingBoxes = () =>
    streetBoxes().length > 0 ||
    [...document.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select")].some((b) => billingRole(b) && /\bbilling\b/i.test(b.getAttribute("autocomplete") ?? ""));

  /** Fill the card's billing address into the empty billing boxes. Returns how many were filled. */
  function fillBilling(a: Billing, scope: ParentNode): number {
    const value: Partial<Record<AddrRole, string>> = {
      street: a.street, city: a.city, province: a.province, postal: a.postal_code, country: a.country, tel: a.phone,
    };
    let n = 0;
    for (const b of scope.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea")) {
      const r = billingRole(b);
      const v = r ? value[r] : "";
      if (!r || !v || (b.value && !(b instanceof HTMLSelectElement))) continue;
      if (b instanceof HTMLSelectElement) {
        if (b.value) continue;
        const names = r === "country" ? countryNames(v) : [v];
        if (names.some((x) => selectText(b, x, true)) || names.some((x) => x.length >= 3 && selectText(b, x))) n++;
      } else if (b instanceof HTMLTextAreaElement) {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(b, v);
        b.dispatchEvent(new Event("input", { bubbles: true }));
        b.dispatchEvent(new Event("change", { bubbles: true }));
        n++;
      } else {
        setValue(b, v);
        n++;
      }
    }
    return n;
  }

  // ---------- addresses ----------

  type AddrRole = "name" | "given" | "family" | "tel" | "email" | "country" | "province" | "city" | "district" | "street" | "line2" | "postal";
  type AddrData = Record<"name" | "given" | "family" | "phone" | "email" | "country" | "province" | "city" | "district" | "street" | "line2" | "postal_code", string>;
  const AUTOCOMPLETE_ADDR: Record<string, AddrRole> = {
    name: "name",
    "given-name": "given",
    "family-name": "family",
    tel: "tel",
    "tel-national": "tel",
    email: "email",
    country: "country",
    "country-name": "country",
    "address-level1": "province",
    "address-level2": "city",
    "address-level3": "district",
    "street-address": "street",
    "address-line1": "street",
    "address-line2": "line2",
    "postal-code": "postal",
  };
  // Order matters: "email address" is an e-mail box, "address line 2" is not the street.
  const ADDR_HINTS: [AddrRole, RegExp][] = [
    ["email", /e-?mail|邮箱|メール/i],
    ["postal", /zip|postal|post.?code|邮编|邮政编码|郵便番号/i],
    ["tel", /phone|mobile|\btel\b|手机|电话|電話/i],
    ["country", /country|国家|国\/地区/i],
    ["line2", /address.?line.?2|address.?2|addr.?2|apartment|\bapt\b|suite|建物/i],
    ["province", /province|\bstate\b|region|省|都道府県/i],
    ["district", /district|county|区县|区\/县|县\/区|所在区/i],
    ["city", /\bcity\b|town|城市|所在市|市区町村/i],
    ["street", /详细地址|收货地址|街道|门牌|street|address.?line.?1|address.?1|\baddress\b|\baddr\b|地址|住所|番地/i],
    ["given", /first.?name|given.?name|\bfname\b/i],
    ["family", /last.?name|family.?name|surname|\blname\b/i],
    ["name", /收货人|收件人|consignee|recipient|full.?name|\bname\b|姓名|氏名|お名前/i],
  ];
  // Never address boxes: searches, logins, coupons, web addresses.
  const NOT_ADDR = /search|搜索|query|keyword|login|user|password|密码|coupon|promo|优惠|captcha|验证码|url|网址|website|\bip\b|card|卡号|company|公司/i;

  function addrHint(b: CardBox): AddrRole | null {
    const ac = (b.getAttribute("autocomplete") ?? "").toLowerCase().split(/\s+/);
    for (const a of ac) if (AUTOCOMPLETE_ADDR[a]) return AUTOCOMPLETE_ADDR[a];
    const h = boxHint(b);
    if (NOT_ADDR.test(h)) return null;
    for (const [role, re] of ADDR_HINTS) if (re.test(h)) return role;
    return null;
  }

  /** Street boxes in this frame (cached briefly): an address form is one that has one. */
  let streetsAt = 0;
  let streets: CardBox[] = [];
  function streetBoxes(): CardBox[] {
    if (Date.now() - streetsAt > 500) {
      streetsAt = Date.now();
      streets = [...document.querySelectorAll<CardBox>("input, textarea")].filter(
        (b) => cardTyped(b as Element) || b instanceof HTMLTextAreaElement,
      ).filter((b) => visible(b) && !cardRole(b) && addrHint(b) === "street");
    }
    return streets;
  }

  /** The box sits in the same form / container as a street box, next to at least one more address part. */
  function inAddressForm(b: CardBox): boolean {
    const st = streetBoxes();
    if (!st.length) return false;
    const scopeOf = (x: Element): ParentNode | null => {
      if ((x as CardBox).form) return (x as CardBox).form;
      let n: HTMLElement | null = x.parentElement;
      for (let d = 0; d < 6 && n; d++, n = n.parentElement) if (st.some((s) => n!.contains(s)) && n.querySelectorAll("input, select, textarea").length >= 3) return n;
      return null;
    };
    const scope = scopeOf(b);
    if (!scope || !st.some((s) => scope.contains(s))) return false;
    // A lone "地址" box (a feedback form) is not an address form: it needs one more address part.
    const parts = new Set([...scope.querySelectorAll<CardBox>("input, select, textarea")].filter(visible).map((x) => addrHint(x)).filter(Boolean));
    return parts.size >= 2 && [...parts].some((r) => r !== "street" && r !== "email" && r !== "name");
  }

  /** What a box is in an address form (null outside one, and for card boxes). */
  function addrRole(b: EventTarget | null): AddrRole | null {
    if (!(b instanceof HTMLInputElement || b instanceof HTMLSelectElement || b instanceof HTMLTextAreaElement)) return null;
    if (b instanceof HTMLInputElement && !["text", "tel", "email", "number", "search", ""].includes(b.type)) return null;
    if (b.disabled || (b as HTMLInputElement).readOnly || cardRole(b)) return null;
    const r = addrHint(b as CardBox);
    return r && inAddressForm(b as CardBox) ? r : null;
  }
  const isAddrField = (b: EventTarget | null) => addrRole(b) != null;

  /** Pick a <select> option by its text or value: "中国" / "China" / "CN", "北京" for "北京市". */
  function selectText(sel: HTMLSelectElement, want: string, exactOnly = false) {
    const w = want.trim().toLowerCase();
    if (!w) return false;
    const opts = [...sel.options].filter((o) => o.value !== "");
    const t = (o: HTMLOptionElement) => o.text.trim().toLowerCase();
    const opt =
      opts.find((o) => t(o) === w || o.value.toLowerCase() === w) ??
      (exactOnly ? undefined : opts.find((o) => t(o).length >= 2 && (w.startsWith(t(o)) || t(o).startsWith(w))));
    if (!opt) return false;
    sel.value = opt.value;
    sel.dispatchEvent(new Event("input", { bubbles: true }));
    sel.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  // Country names as people write them, for country selects that use another language or the ISO code.
  const COUNTRIES = [
    ["cn", "china", "中国", "中国大陆", "中华人民共和国", "中国（大陆）"],
    ["us", "usa", "united states", "united states of america", "美国", "アメリカ", "アメリカ合衆国"],
    ["jp", "japan", "日本"],
    ["hk", "hong kong", "香港", "中国香港"],
    ["tw", "taiwan", "台湾", "中国台湾"],
    ["mo", "macau", "macao", "澳门", "中国澳门"],
    ["gb", "uk", "united kingdom", "great britain", "英国", "イギリス"],
    ["sg", "singapore", "新加坡", "シンガポール"],
    ["kr", "korea", "south korea", "韩国", "韓国"],
    ["ca", "canada", "加拿大", "カナダ"],
    ["au", "australia", "澳大利亚", "オーストラリア"],
    ["de", "germany", "德国", "ドイツ"],
    ["fr", "france", "法国", "フランス"],
  ];
  const countryNames = (c: string) => COUNTRIES.find((names) => names.includes(c.trim().toLowerCase())) ?? [c];

  /** Fill an address into the address form of `near` (or this frame). Returns how many boxes were filled. */
  function fillAddress(a: AddrData, near?: Element): number {
    const scope: ParentNode = (near && (near as CardBox).form) || document;
    const value: Record<AddrRole, string> = {
      name: a.name, given: a.given, family: a.family, tel: a.phone, email: a.email, country: a.country,
      province: a.province, city: a.city, district: a.district, street: a.street, line2: a.line2, postal: a.postal_code,
    };
    // A form without a district / line-2 box gets them folded into the street line.
    const roles = new Set<AddrRole>();
    const boxes: [AddrRole, HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement][] = [];
    for (const b of scope.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>("input, select, textarea")) {
      const r = visible(b) ? addrRole(b) : null;
      if (r) {
        roles.add(r);
        boxes.push([r, b]);
      }
    }
    if (!roles.has("line2") && a.line2) value.street = `${value.street} ${a.line2}`.trim();
    if (!roles.has("given") && !roles.has("family") && !value.name) value.name = `${a.given} ${a.family}`.trim();
    let n = 0;
    for (const [r, b] of boxes) {
      const v = value[r];
      if (!v) continue;
      if (b instanceof HTMLSelectElement) {
        // Countries: any exact name or code first, so "au" never lands on "Austria" by prefix.
        const names = r === "country" ? countryNames(v) : [v];
        if (names.some((name) => selectText(b, name, true)) || names.some((name) => name.length >= 3 && selectText(b, name))) n++;
      } else if (b instanceof HTMLTextAreaElement) {
        b.focus();
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(b, v);
        b.dispatchEvent(new Event("input", { bubbles: true }));
        b.dispatchEvent(new Event("change", { bubbles: true }));
        n++;
      } else {
        setValue(b, v);
        n++;
      }
    }
    return n;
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
        hint(t("content.hintNoTotp"));
        return null;
      }
      const box = fillOtp(creds.totp, near, anyBox);
      if (!box) hint(t("content.hintNoCodeField"));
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
    .toast.top { top: 12px; bottom: auto; white-space: normal; max-width: min(560px, calc(100vw - 32px)); line-height: 1.5; }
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
      menu.append(el("div", "head", t("common.brandName")));
      const b = el("button", "item");
      b.append(el("div", "t", t("common.lockedTitle")), el("div", "s", t("content.clickToUnlock")));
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
      menu.append(el("div", "head", otp ? t("content.pickOtp") : t("content.pickLogin")));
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
        b.append(el("div", "t", it.title || t("common.untitled")), el("div", "s", otp ? t("content.codeFor", { user: it.username || "" }) : it.username || ""));
        pick(b, it, otp ? "totp" : "login");
        if (otp || !it.has_totp) {
          menu.append(b);
          continue;
        }
        // Accounts with 2FA: a 验证码 button, so the code can be chosen on any field.
        const row = el("div", "row2");
        const code = el("button", "side", t("content.codeButton"));
        code.title = t("content.codeButtonTitle");
        pick(code, it, "totp");
        row.append(b, code);
        menu.append(row);
      }
    }
    mountHost();
    root.append(menu);
    positionMenu(menu, field);
  }

  /**
   * The in-field menu on a card box (the vault's cards) or an address box (identities); picking one fills
   * the whole payment / address form.
   */
  async function openCardMenu(field: Element, kind: "card" | "address" = "card") {
    if (menuFor === field) return;
    closeMenu();
    const token = menuToken;
    menuFor = field as HTMLInputElement;
    const r = await send<{ ok: boolean; error?: string; items?: CardItem[] }>({ type: kind === "card" ? "cards" : "identities" }).catch(() => null);
    if (token !== menuToken || !r) return;
    const menu = el("div", "menu");
    if (!r.ok) {
      if (r.error !== "locked") return closeMenu();
      menu.append(el("div", "head", t("common.brandName")));
      const b = el("button", "item");
      b.append(el("div", "t", t("common.lockedTitle")), el("div", "s", t("content.clickToUnlock")));
      b.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        send({ type: "show" });
        closeMenu();
      });
      menu.append(b);
    } else {
      const items = r.items ?? [];
      if (items.length === 0) return closeMenu();
      menu.append(el("div", "head", t(kind === "card" ? "content.pickCard" : "content.pickAddress")));
      for (const it of items.slice(0, 8)) {
        const b = el("button", "item");
        b.append(el("div", "t", it.title || t("common.untitled")), el("div", "s", it.username || ""));
        b.addEventListener("mousedown", (e) => e.preventDefault());
        b.addEventListener("click", async (e) => {
          if (!e.isTrusted) return;
          closeMenu();
          // Through the background: Stripe-style forms keep number, expiry and CVV in separate iframes.
          const res = await send<{ ok: boolean; error?: string }>({ type: kind === "card" ? "fill-card" : "fill-address", id: it.id }).catch(() => null);
          if (res && !res.ok && res.error === "no_card_field") hint(t(kind === "card" ? "content.hintNoCardField" : "content.hintNoAddressField"));
        });
        menu.append(b);
      }
    }
    mountHost();
    root.append(menu);
    positionMenu(menu, field as HTMLInputElement);
  }

  /**
   * Does focusing this box open the 百密 menu? Only sign-in boxes: a password box, a 2FA box, a box marked
   * autocomplete=username / current-password / new-password / one-time-code, a username box in a form that has
   * a password box, or a username box with a log-in / next button beside it (two-step logins). Ordinary boxes
   * (流程名称, 关键词, 查询条件 …) never do, even when their name contains "name" or "code". Search and
   * subscribe boxes are excluded first.
   */
  function isLoginField(t: EventTarget | null): t is HTMLInputElement {
    if (!(t instanceof HTMLInputElement) || !visible(t) || isCardField(t) || isAddrField(t)) return false;
    if (isBusinessForm(t)) return false;
    if (t.type === "password") return true;
    if (t.readOnly || t.disabled || NOT_USER.test(attrs(t)) || t.closest("[role=search], search")) return false;
    const ac = (t.autocomplete ?? "").toLowerCase();
    if (["username", "current-password", "new-password", "one-time-code"].includes(ac)) return true;
    // A 2FA box: its own hint says so, or it is one digit of a split code, or the page is talking about 2FA.
    if (isOtpField(t) && (OTP_STRONG.test(hintText(t)) || digitGroup(t) != null || pageTalksOtp())) return true;
    if (!isTextLike(t)) return false;
    return passwordFields(t.form ?? document).some((pw) => usernameFor(pw) === t) || usernameStep(t);
  }

  document.addEventListener(
    "focusin",
    (e) => {
      if (isCardField(e.target)) openCardMenu(e.target as CardBox);
      else if (isAddrField(e.target)) openCardMenu(e.target as Element, "address");
      else if (isLoginField(e.target)) openMenu(e.target);
    },
    true,
  );
  document.addEventListener(
    "mousedown",
    (e) => {
      if (e.composedPath().includes(host)) return;
      if (isCardField(e.target)) {
        if (menuFor !== e.target) openCardMenu(e.target as CardBox);
      } else if (isAddrField(e.target)) {
        if (menuFor !== e.target) openCardMenu(e.target as Element, "address");
      } else if (isLoginField(e.target)) {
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
  if (isCardField(document.activeElement)) openCardMenu(document.activeElement as CardBox);
  else if (isLoginField(document.activeElement)) openMenu(document.activeElement);

  // ---------- login forms: tell the background, which decides whether to offer the card ----------

  let reportTimer = 0;
  let lastSig = "";
  function loginSignature(): string {
    const pw = passwordFields().filter((p) => shown(p) && !isBusinessForm(p));
    const otp = otpFields().filter(shown);
    // A username box alone counts only as a real first login step; next to a password box any counts.
    return [...document.querySelectorAll<HTMLInputElement>("input")]
      .filter((i) => pw.includes(i) || otp.includes(i) || (shown(i) && looksLikeUsername(i) && !isOtpField(i) && !isBusinessForm(i) && (pw.length > 0 || usernameStep(i))))
      .map((i) => `${i.type}:${i.name}:${i.id}:${isOtpField(i) ? "otp" : ""}`)
      .join("|");
  }
  let lastCardSig = "";
  /** A payment form appeared (or changed): the background offers the vault's cards in the top frame. */
  function reportCard() {
    const sig = [...document.querySelectorAll("input")]
      .filter((i) => cardRole(i) === "number" && cardShown(i))
      .map((i) => `${i.name}:${i.id}`)
      .join("|");
    if (sig === lastCardSig) return;
    lastCardSig = sig;
    if (sig) send({ type: "card-seen" }).catch(() => {});
  }
  let addrReported = false;
  /** An address form is on screen: the popup lists identities first. Reported once per page. */
  function reportAddr() {
    if (addrReported) return;
    if (streetBoxes().some((b) => cardShown(b as CardBox) && isAddrField(b))) {
      addrReported = true;
      send({ type: "addr-seen" }).catch(() => {});
    }
  }
  function reportLogin() {
    reportCard();
    reportAddr();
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
      if (!(await submitFrom(box, OTP_SUBMIT_RE, OTP_EXACT_RE))) hint(t("content.hintCodeFilled"));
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
      if (!next) return hint(t("content.hintUsernameFilled"));
      await settle();
      clickEl(next);
      target = await waitForPassword(5000);
      if (!target) return hint(t("content.hintEnterPassword"));
      setValue(target, creds.password ?? "");
    }
    await settle();
    const pw = target;
    if (!pw || !pw.value) return; // never submit an empty password
    if (hasPendingCaptcha(pw)) return hint(t("content.hintCaptcha"));
    autoSubmit = { username: usernameFor(pw)?.value ?? creds.username ?? "", password: pw.value, until: Date.now() + 20000 };
    if (!(await submitFrom(pw))) hint(t("content.hintClickLogin"));
  }

  /** Show a hint where the user looks: the top frame (a login iframe can be too small to show it). */
  function hint(text: string) {
    if (isTop) toast(text);
    else send({ type: "hint", text }).catch(() => toast(text));
  }

  function toast(text: string, ms = 3000, top = false) {
    root.querySelector(".toast")?.remove();
    mountHost();
    const t = el("div", top ? "toast top" : "toast", text);
    root.append(t);
    setTimeout(() => t.remove(), ms);
  }

  // ---------- floating card (top frame only) ----------

  function showCard(items: CardItem[], locked: boolean, otp = false) {
    if (!isTop) return;
    removeCard();
    const c = el("div", "card");
    // Same place as 1Password's card is top-right; ours stays top-centre (visible next to theirs), and on narrow
    // windows where the two would overlap it drops below theirs.
    if (cardNeedsShift() && innerWidth < 1000) c.classList.add("shift");
    c.append(el("div", "logo", t("content.logo")));
    if (locked) {
      const meta = el("div", "meta");
      meta.append(el("div", "t", t("common.lockedTitle")), el("div", "s", t("content.unlockToLogin")));
      const unlock = el("button", "link unlock", t("common.unlock"));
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
      meta.append(el("div", "t", best.title || t("common.untitled")), el("div", "s", otp ? t("content.otpFor", { user: best.username || "" }) : best.username || ""));
      const only = el("button", "link only", otp ? t("common.fillCode") : t("common.fillOnly"));
      const login = el("button", "link login", otp ? t("common.verify") : t("common.login"));
      act(best, false, only, t("content.filled"));
      act(best, true, login, otp ? t("content.submitted") : t("content.loggedIn"));
      c.append(meta);
      if (others.length) {
        const more = el("button", "link", t("content.otherAccounts"));
        const wrap = el("div", "rel");
        const list = el("div", "menu others");
        list.hidden = true;
        for (const it of others) {
          const b = el("button", "item");
          b.append(el("div", "t", it.title || t("common.untitled")), el("div", "s", it.username || ""));
          act(it, true, b, otp ? t("content.submitted") : t("content.loggedIn"));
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
    x.title = t("content.closeTitle");
    x.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      send({ type: "card-dismiss" });
      removeCard();
      toast(t("content.mutedToast"), 5000, true);
    });
    c.append(x);
    card = c;
    mountHost();
    root.append(c);
  }

  /** The floating card on a payment page: fill only (paying is always the user's own click). */
  function showPayCard(items: CardItem[], locked: boolean) {
    if (!isTop) return;
    removeCard();
    const c = el("div", "card");
    if (cardNeedsShift() && innerWidth < 1000) c.classList.add("shift");
    c.append(el("div", "logo", t("content.logo")));
    if (locked) {
      const meta = el("div", "meta");
      meta.append(el("div", "t", t("common.lockedTitle")), el("div", "s", t("content.clickToUnlock")));
      const unlock = el("button", "link unlock", t("common.unlock"));
      unlock.addEventListener("click", (e) => {
        if (!e.isTrusted) return;
        send({ type: "show" });
        removeCard();
      });
      c.append(meta, unlock);
    } else {
      const best = items[0];
      if (!best) return;
      const act = (item: CardItem, btn: HTMLElement) =>
        btn.addEventListener("click", async (e) => {
          if (!e.isTrusted) return;
          const r = await send<{ ok: boolean; error?: string }>({ type: "fill-card", id: item.id }).catch(() => null);
          if (r?.ok) {
            btn.textContent = t("content.filled");
            setTimeout(removeCard, 1200);
          } else if (r?.error === "no_card_field") hint(t("content.hintNoCardField"));
        });
      const meta = el("div", "meta");
      meta.append(el("div", "t", best.title || t("common.untitled")), el("div", "s", best.username || ""));
      c.append(meta);
      const others = items.slice(1);
      if (others.length) {
        const more = el("button", "link", t("content.otherCards"));
        const wrap = el("div", "rel");
        const list = el("div", "menu others");
        list.hidden = true;
        for (const it of others) {
          const b = el("button", "item");
          b.append(el("div", "t", it.title || t("common.untitled")), el("div", "s", it.username || ""));
          act(it, b);
          list.append(b);
        }
        more.addEventListener("click", (e) => {
          if (!e.isTrusted) return;
          list.hidden = !list.hidden;
        });
        wrap.append(more, list);
        c.append(wrap);
      }
      const fill = el("button", "link login", t("popup.fillCard"));
      act(best, fill);
      c.append(fill);
    }
    const x = el("button", "x", "✕");
    x.title = t("content.closeTitle");
    x.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      send({ type: "card-dismiss", pay: true });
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
    if (!pw || isBusinessForm(pw)) return;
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
        if (isOtpField(t) || isCardField(t) || isBusinessForm(t)) return;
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
      el("div", "t", p.action === "update" ? t("save.updateTitle") : t("save.saveTitle")),
      el("div", "s", `${p.username || t("save.noUsername")} · ${p.site}`),
    );
    if (p.locked) bar.append(el("div", "s", t("save.lockedQueued")));
    const row = el("div", "row");
    const no = el("button", "btn", p.action === "update" ? t("save.noUpdate") : t("save.noSave"));
    const yes = el("button", "btn p", p.action === "update" ? t("save.update") : t("save.save"));
    no.addEventListener("click", (e) => {
      if (!e.isTrusted) return;
      send({ type: "save-dismiss" });
      bar.remove();
      if (p.action === "create") toast(t("save.mutedToast"), 5000);
    });
    yes.addEventListener("click", async (e) => {
      if (!e.isTrusted) return;
      const r = await send<{ ok: boolean; action?: string; error?: string }>({ type: "save-confirm" });
      bar.replaceChildren(el("div", "t", r?.ok ? (r.action === "queued" ? t("save.queued") : t("save.saved")) : r?.error === "locked" ? t("save.lockedRetry") : t("save.failed")));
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
      case "show-pay-card":
        showPayCard(msg.items ?? [], !!msg.locked);
        break;
      case "card-probe":
        // Every frame with card boxes on screen answers (Stripe-style forms: one iframe per field).
        // Also frames that only hold billing boxes (Stripe puts the ZIP in its own iframe).
        if (
          [...cardBoxes().values()].flat().some(cardShown) ||
          // and frames with an address section (card in an iframe, address on the page itself).
          hasBillingBoxes()
        )
          send({ type: "card-here", id: msg.id, probe: msg.probe }).catch(() => {});
        break;
      case "addr-probe":
        if ([...document.querySelectorAll("input, select, textarea")].some((b) => visible(b as HTMLElement) && isAddrField(b)))
          send({ type: "addr-here", id: msg.id, probe: msg.probe }).catch(() => {});
        break;
      case "do-addr-fill": {
        const focused = isAddrField(document.activeElement) ? (document.activeElement as Element) : undefined;
        if (fillAddress(msg.address, focused) > 0) hint(t("content.hintAddressFilled"));
        break;
      }
      case "do-card-fill": {
        const focused = isCardField(document.activeElement) ? (document.activeElement as CardBox) : undefined;
        const n = fillCard(msg.card, focused);
        if (n > 0) hint(t("content.hintCardFilled"));
        break;
      }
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
