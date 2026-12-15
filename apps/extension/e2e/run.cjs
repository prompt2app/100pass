// End-to-end autofill harness for 百密 (MV3 extension + native host + desktop bridge stub).
//
// Setup (once, outside the repo):  npm i --prefix ~/.cache/pass100-e2e playwright-core@1.65.1
// Run:  cd apps/extension && pnpm build && NODE_PATH=~/.cache/pass100-e2e/node_modules node e2e/run.cjs [scenario...]
// Needs the Playwright Chromium build in ~/Library/Caches/ms-playwright (see harness.cjs).
const { startEnv, readLog, EXT_ID, HOST, FIXTURE_PORT } = require("./harness.cjs");
const { trustedClick, texts, queryAll, waitFor } = require("./cdp.cjs");
const rawcdp = require("./rawcdp.cjs");

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}${detail ? "  -- " + detail : ""}`);
};

// CDP handle for the UI of a page or frame. Same-process frames are reached through the page session
// (filtered by document URL); out-of-process (cross-site) frames need their own session.
async function ui(target) {
  const page = target.page ? target.page() : target;
  const url = target.url();
  if (target.parentFrame && target.parentFrame()) {
    try {
      return { cdp: await page.context().newCDPSession(target), url };
    } catch {
      /* same-process frame: fall through to the page session */
    }
  }
  return { cdp: await page.context().newCDPSession(page), url };
}

const frameByHost = (page, host) => page.frames().find((f) => new URL(f.url()).hostname === host);
const valueOf = (frame, sel) => frame.evaluate((s) => document.querySelector(s)?.value ?? null, sel);

async function menuCount(target) {
  const u = await ui(target);
  return (await queryAll(u.cdp, ".menu .item", u.url)).length;
}
const waitMenu = (target) => waitFor(async () => (await menuCount(target)) > 0, 5000);
async function clickMenuItem(target) {
  const u = await ui(target);
  await trustedClick(u.cdp, ".menu .item", 0, u.url);
}
async function uiTexts(target, sel) {
  const u = await ui(target);
  return texts(u.cdp, sel, u.url);
}
async function uiClick(target, sel, index = 0) {
  const u = await ui(target);
  await trustedClick(u.cdp, sel, index, u.url);
}

const fillsOk = (env) => readLog(env.logFile).filter((l) => l.cmd === "fill" && l.ok);

// ---------------- scenarios ----------------

// 1. plain form, click into username -> inline menu -> click item -> both fields filled.
async function plainForm(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/plain`);
  await page.click("#u");
  check("plain: inline menu opens on click", await waitMenu(page.mainFrame()));
  await clickMenuItem(page.mainFrame());
  const ok = await waitFor(async () => (await valueOf(page.mainFrame(), "#u")) === "zhangdaiscott@163.com", 3000);
  check("plain: username filled", !!ok, `got ${await valueOf(page.mainFrame(), "#u")}`);
  check("plain: password filled", (await valueOf(page.mainFrame(), "#p")) === "Csdn-Test-Pw-1");
  await page.close();
}

// 2. React-controlled form: value must go through the native setter + input events, and React state must update.
async function reactForm(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/react`);
  await page.waitForSelector("#rsubmit");
  await page.click("#ru");
  check("react: inline menu opens", await waitMenu(page.mainFrame()));
  await clickMenuItem(page.mainFrame());
  const ok = await waitFor(async () => (await page.mainFrame().evaluate(() => document.querySelector("#status").textContent)) === "ready", 3000);
  check("react: React state updated (submit enabled)", !!ok);
  check("react: DOM values match", (await valueOf(page.mainFrame(), "#ru")) === "zhangdaiscott@163.com" && (await valueOf(page.mainFrame(), "#rp")) === "Csdn-Test-Pw-1");
  await page.close();
}

// 3. login modal in a cross-origin, same-site iframe (passport host). Menu must open inside the iframe and fill it.
async function crossOriginModal(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/modal`);
  const frame = await waitFor(async () => frameByHost(page, "passport.pass100test.localhost"), 5000);
  check("modal: iframe present", !!frame);
  await frame.waitForSelector("#pu");
  await frame.click("#pu");
  check("modal: inline menu opens inside iframe", await waitMenu(frame));
  await clickMenuItem(frame);
  const ok = await waitFor(async () => (await valueOf(frame, "#pu")) === "zhangdaiscott@163.com", 3000);
  check("modal: iframe username filled", !!ok);
  check("modal: iframe password filled", (await valueOf(frame, "#pp")) === "Csdn-Test-Pw-1");
  check("modal: fill request used the iframe URL", fillsOk(env).some((f) => f.url.includes("passport.pass100test.localhost")));
  await page.close();
}

// 3b. login modal in a cross-SITE iframe (out-of-process). Same flow as 3.
async function crossSiteModal(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/modal-xsite`);
  const frame = await waitFor(async () => frameByHost(page, "login.xsite.localhost"), 5000);
  check("xsite: iframe present", !!frame);
  await frame.waitForSelector("#pu");
  await frame.click("#pu");
  check("xsite: inline menu opens inside out-of-process iframe", await waitMenu(frame));
  await clickMenuItem(frame);
  check("xsite: iframe password filled", !!(await waitFor(async () => (await valueOf(frame, "#pp")) === "Xsite-Pw-3", 3000)));
  await page.close();
}

// 4. two-step: username first; password field appears after 下一步; menu on password must fill it.
async function twoStep(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/two-step`);
  await page.click("#u");
  check("two-step: menu on username", await waitMenu(page.mainFrame()));
  await clickMenuItem(page.mainFrame());
  check("two-step: username filled", !!(await waitFor(async () => (await valueOf(page.mainFrame(), "#u")) === "zhangdaiscott@163.com", 3000)));
  await page.click("#next");
  await page.click("#p");
  check("two-step: menu on password field", await waitMenu(page.mainFrame()));
  await clickMenuItem(page.mainFrame());
  check("two-step: password filled", !!(await waitFor(async () => (await valueOf(page.mainFrame(), "#p")) === "Csdn-Test-Pw-1", 3000)));
  await page.close();
}

// 5. username autofocused by HTML before the content script runs: menu must appear without a click.
async function autofocus(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/autofocus`);
  check("autofocus: menu opens without user click", await waitMenu(page.mainFrame()));
  await page.close();
}

// 6. popup 填充 path with the form inside an iframe; a third-party frame must stay empty.
async function popupFill(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/mixed`);
  await page.bringToFront();
  const passport = await waitFor(async () => frameByHost(page, "passport.pass100test.localhost"), 5000);
  const evil = frameByHost(page, "evil.localhost");
  await passport.waitForSelector("#pu");
  const [sw] = env.context.serviceWorkers();
  await sw.evaluate(() => chrome.action.openPopup());
  const bcdp = await rawcdp.connect(env.userData);
  const popupReady = await waitFor(async () => (await rawcdp.evalIn(bcdp, "popup.html", "document.readyState")) === "complete", 5000);
  check("popup: popup opened", !!popupReady);
  await waitFor(async () => (await rawcdp.evalIn(bcdp, "popup.html", "[...document.querySelectorAll('button')].some(b=>b.textContent==='登录')")) === true, 5000);
  const notice = await rawcdp.evalIn(bcdp, "popup.html", "document.querySelector('.update')?.textContent ?? ''");
  check("popup: newer extension version announced", String(notice).includes("插件有新版本 99.0.0"), String(notice));
  const hasOnly = await rawcdp.evalIn(bcdp, "popup.html", "[...document.querySelectorAll('button')].some(b=>b.textContent==='只填充')");
  check("popup: 只填充 offered next to 登录", hasOnly === true);
  const clicked = await rawcdp.evalIn(
    bcdp,
    "popup.html",
    "(() => { const b=[...document.querySelectorAll('button')].find(b=>b.textContent==='登录'); if(!b) return false; b.click(); return true; })()",
  );
  check("popup: 登录 button present", clicked === true);
  const ok = await waitFor(async () => (await valueOf(passport, "#pu")) === "zhangdaiscott@163.com", 4000);
  check("popup: iframe username filled by 登录", !!ok);
  check("popup: iframe password filled by 登录", (await valueOf(passport, "#pp")) === "Csdn-Test-Pw-1");
  check("popup: 登录 submitted the iframe login", !!(await waitFor(async () => (await passport.evaluate(() => document.querySelector("#result").textContent)) === "登录成功", 4000)));
  check("popup: bridge refused the third-party frame's URL", readLog(env.logFile).some((l) => l.cmd === "fill" && l.url.includes("evil.localhost") && !l.ok));
  check("popup: third-party frame not filled", (await valueOf(evil, "input[type=password]")) === "" && (await valueOf(evil, "input[name=username]")) === "");
  bcdp.close();
  await page.close();
}

// 7. top-page card (1Password-style) for a login form that lives in an iframe.
async function topCard(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/modal`);
  await page.bringToFront();
  const top = page.mainFrame();
  const shown = await waitFor(async () => (await uiTexts(top, ".card .t")).length > 0, 6000);
  check("card: shown in top frame for iframe login", !!shown);
  if (shown) {
    const t = await uiTexts(top, ".card .t");
    check("card: shows matched item title", t.some((x) => x.includes("csdn")), JSON.stringify(t));
    const frame = frameByHost(page, "passport.pass100test.localhost");
    await uiClick(top, ".card .login", 0);
    const ok = await waitFor(async () => (await valueOf(frame, "#pu")) === "zhangdaiscott@163.com", 4000);
    check("card: 登录 fills the iframe form", !!ok);
    check("card: iframe password filled", (await valueOf(frame, "#pp")) === "Csdn-Test-Pw-1");
    check("card: 登录 submits the iframe login", !!(await waitFor(async () => (await frame.evaluate(() => document.querySelector("#result").textContent)) === "登录成功", 4000)));
  }
  await page.close();
}

// 8. save after an SPA login (no submit, no navigation) in the top frame.
async function saveSpa(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/spa`);
  await page.fill("#u", "newuser@example.com");
  await page.fill("#p", "Brand-New-Pw-9");
  await page.click("#go");
  const bar = await waitFor(async () => (await uiTexts(page.mainFrame(), ".bar .t")).length > 0, 6000);
  check("save-spa: save bar appears", !!bar);
  if (bar) {
    await uiClick(page.mainFrame(), ".bar .btn.p", 0);
    check("save-spa: save reaches the desktop bridge", !!(await waitFor(() => readLog(env.logFile).some((l) => l.cmd === "save"), 4000)));
  }
  await page.close();
}

// 8b. afdian-style: no form, div login button, page hashes the password box before logging in.
async function saveDivButton(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/div-login`);
  await page.click("input[name=account]");
  await page.keyboard.type("fan@example.com");
  await page.click("input[name=password]");
  await page.keyboard.type("Typed-Pw-12345");
  await page.click("#divgo");
  const bar = await waitFor(async () => (await uiTexts(page.mainFrame(), ".bar .t")).length > 0, 6000);
  check("save-div: save bar appears", !!bar);
  if (bar) {
    await uiClick(page.mainFrame(), ".bar .btn.p", 0);
    const saved = await waitFor(() => readLog(env.logFile).find((l) => l.cmd === "save"), 4000);
    check("save-div: saves the typed password, not the page's hash", !!saved && saved.pwlen === 14 && saved.username === "fan@example.com", JSON.stringify(saved));
  }
  await page.close();
}

// 8c. the user types a login and the page leaves without any recognised button press.
async function saveOnLeave(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/div-login-leave`);
  await page.click("input[name=account]");
  await page.keyboard.type("leaver@example.com");
  await page.click("input[name=password]");
  await page.keyboard.type("Leave-Pw-777");
  await page.evaluate(() => { location.href = "/plain"; });
  await page.waitForURL(/\/plain$/);
  const bar = await waitFor(async () => (await uiTexts(page.mainFrame(), ".bar .t")).length > 0, 6000);
  check("save-leave: save bar appears on the next page", !!bar);
  await page.close();
}

// 9. save after login inside the cross-origin iframe.
async function saveIframe(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/modal`);
  await page.bringToFront();
  const frame = await waitFor(async () => frameByHost(page, "passport.pass100test.localhost"), 5000);
  await frame.waitForSelector("#pu");
  await frame.fill("#pu", "iframe-new@example.com");
  await frame.fill("#pp", "Iframe-New-Pw-7");
  await frame.click("#pbtn");
  const bar = await waitFor(async () => (await uiTexts(page.mainFrame(), ".bar .t")).length > 0, 6000);
  check("save-iframe: save bar appears in top frame", !!bar);
  if (bar) {
    await uiClick(page.mainFrame(), ".bar .btn.p", 0);
    check("save-iframe: save reaches the desktop bridge", !!(await waitFor(() => readLog(env.logFile).some((l) => l.cmd === "save"), 4000)));
  }
  await page.close();
}

// 10. the open menu must not block the page: it sits above the field, and typing dismisses it.
async function menuDoesNotBlockPage(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/plain`);
  await page.click("#u");
  check("menu: opens for username", await waitMenu(page.mainFrame()));
  // Login button is below the fields and must stay clickable while the menu is up.
  await page.click("#submit", { timeout: 3000 }).then(
    () => check("menu: login button clickable while menu open", true),
    (e) => check("menu: login button clickable while menu open", false, e.message.split("\n")[0]),
  );
  await page.close();
  const page2 = await env.context.newPage();
  await page2.goto(`${env.base}/plain`);
  await page2.click("#u");
  await waitMenu(page2.mainFrame());
  await page2.keyboard.type("zz");
  check("menu: typing dismisses the menu", (await waitFor(async () => (await menuCount(page2.mainFrame())) === 0, 2000)) === true);
  await page2.click("#submit", { timeout: 3000 }).then(
    () => check("menu: login button clickable after typing", true),
    (e) => check("menu: login button clickable after typing", false, e.message.split("\n")[0]),
  );
  await page2.close();
}

// 11. security: a third-party frame gets no menu and no fill.
async function thirdPartyNoMenu(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/mixed`);
  const evil = await waitFor(async () => frameByHost(page, "evil.localhost"), 5000);
  await evil.waitForSelector("#u");
  await evil.click("#u");
  await new Promise((r) => setTimeout(r, 800));
  check("third-party: no menu in unrelated frame", (await menuCount(evil)) === 0);
  check("third-party: no matching items fetched for it", !readLog(env.logFile).some((l) => l.cmd === "find" && l.url.includes("evil.localhost") && l.count > 0));
  await page.close();
}

// 12. late SPA modal: the login form is inserted after a click; the card must appear for it.
async function lateModal(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/late`);
  await page.click("#open");
  const shown = await waitFor(async () => (await uiTexts(page.mainFrame(), ".card .t")).length > 0, 6000);
  check("late-modal: card appears for a form inserted later", !!shown);
  await page.close();
}

// 12b. an ordinary page (search / subscribe / comment boxes, a hidden pre-rendered login modal, an off-screen
// form) must not get the card; opening the modal must.
async function noLoginPage(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/no-login`);
  await page.bringToFront();
  await new Promise((r) => setTimeout(r, 5000));
  const top = page.mainFrame();
  check("no-login page: no card for search/subscribe/comment boxes or hidden login forms", (await uiTexts(top, ".card .t")).length === 0);
  await page.evaluate(() => (document.getElementById("lm").style.opacity = "1"));
  const shown = await waitFor(async () => (await uiTexts(top, ".card .t")).length > 0, 6000);
  check("no-login page: card appears once the hidden login modal is shown", !!shown);
  await page.close();
}

// 35. An ordinary query form (流程名称 / 流程编码 / 用户名 query / 关键词 / type=search) never opens the menu on focus;
//     only a box the page marks as a login (autocomplete=username) does.
async function queryFormNoMenu(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/query-form`);
  await page.bringToFront();
  const top = page.mainFrame();
  for (const [sel, label] of [["#flow-name", "流程名称"], ["#flow-code", "流程编码"], ["#user-q", "用户名查询"], ["#kw", "关键词"], ["#q-search", "type=search"]]) {
    await page.click(sel);
    await new Promise((r) => setTimeout(r, 700));
    check(`query-form: no menu on ${label}`, (await menuCount(top)) === 0, `items=${await menuCount(top)}`);
  }
  await page.click("#login-acu");
  check("query-form: autocomplete=username box still opens the menu", await waitMenu(top));
  await page.close();
}

// 13. two matches: best item on the card, the rest behind 其他账号 ▾.
async function cardOthers(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/modal`);
  await page.bringToFront();
  const top = page.mainFrame();
  await waitFor(async () => (await uiTexts(top, ".card .t")).length > 0, 6000);
  const more = await uiTexts(top, ".card .link");
  const idx = more.findIndex((t) => t.includes("其他账号"));
  check("card: 其他账号 dropdown offered when several match", idx >= 0, JSON.stringify(more));
  await uiClick(top, ".card .link", idx);
  const others = await uiTexts(top, ".others .item");
  check("card: dropdown lists the other matching item", others.length === 1 && others[0].includes("csdn 小号"), JSON.stringify(others));
  await page.close();
}

// 14. ✕ hides the card and it is not offered again on that page.
async function cardDismiss(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/modal`);
  await page.bringToFront();
  const top = page.mainFrame();
  await waitFor(async () => (await uiTexts(top, ".card .t")).length > 0, 6000);
  await uiClick(top, ".card .x", 0);
  check("card: ✕ removes the card", !!(await waitFor(async () => (await uiTexts(top, ".card .t")).length === 0, 2000)));
  const tip = await waitFor(async () => (await uiTexts(top, ".toast")).join(""), 2000);
  check("card: ✕ says the site won't be prompted again", String(tip).includes("这个页面以后不再弹登录卡片"), String(tip));
  await page.goto(`${env.base}/modal`);
  await page.bringToFront();
  await new Promise((r) => setTimeout(r, 2500));
  check("card: not offered again on the same page", (await uiTexts(page.mainFrame(), ".card .t")).length === 0);
  await page.close();
  // ✕ turns the card off for this site for good: a new tab (no per-tab cooldown) shows no card either.
  const page2 = await env.context.newPage();
  await page2.goto(`${env.base}/modal`);
  await page2.bringToFront();
  await new Promise((r) => setTimeout(r, 2500));
  check("card: ✕ keeps the site muted in a new tab", (await uiTexts(page2.mainFrame(), ".card .t")).length === 0);
  // The popup says so and 恢复提示 turns the card back on.
  const [sw] = env.context.serviceWorkers();
  await sw.evaluate(() => chrome.action.openPopup());
  const bcdp = await rawcdp.connect(env.userData);
  const has = await waitFor(async () => (await rawcdp.evalIn(bcdp, "popup.html", "[...document.querySelectorAll('button')].some(b=>b.textContent==='恢复提示')")) === true, 5000);
  check("card: popup offers 恢复提示 on the muted site", !!has);
  await rawcdp.evalIn(bcdp, "popup.html", "[...document.querySelectorAll('button')].find(b=>b.textContent==='恢复提示')?.click()");
  const off = await waitFor(async () => ((await sw.evaluate(() => chrome.storage.local.get("mute:login")))["mute:login"] ?? []).length === 0, 3000);
  check("card: 恢复提示 clears the mute", !!off);
  await rawcdp.evalIn(bcdp, "popup.html", "window.close()").catch(() => {});
  await page2.reload();
  await page2.bringToFront();
  check("card: offered again after 恢复提示", !!(await waitFor(async () => (await uiTexts(page2.mainFrame(), ".card .t")).length > 0, 6000)));
  await page2.close();
}

// 14c. business forms (data source, 新增用户): no card, no save prompt; ✕ elsewhere leaves the login page alone.
async function businessForms(env) {
  for (const path of ["/datasource", "/add-user"]) {
    const page = await env.context.newPage();
    await page.goto(`${env.base}${path}`);
    await page.bringToFront();
    await new Promise((r) => setTimeout(r, 2500));
    check(`business ${path}: no login card`, (await uiTexts(page.mainFrame(), ".card .t")).length === 0);
    await page.fill("#u", "root");
    await page.fill("#p", "Db-Password-1");
    await page.click("#ok");
    await new Promise((r) => setTimeout(r, 2500));
    check(`business ${path}: no save prompt`, (await uiTexts(page.mainFrame(), ".bar .t")).length === 0);
    await page.close();
  }
  // ✕ on one page of the site, then its login page in the same tab: the card is still offered there.
  const page = await env.context.newPage();
  await page.goto(`${env.base}/modal`);
  await page.bringToFront();
  await waitFor(async () => (await uiTexts(page.mainFrame(), ".card .t")).length > 0, 6000);
  await uiClick(page.mainFrame(), ".card .x", 0);
  await page.goto(`${env.base}/plain`);
  await page.bringToFront();
  check("mute: ✕ on another page leaves the login page's card", !!(await waitFor(async () => (await uiTexts(page.mainFrame(), ".card .t")).length > 0, 6000)));
  await page.close();
  const [sw] = env.context.serviceWorkers();
  await sw.evaluate(() => chrome.storage.local.remove(["mute:save", "mute:login"]));
}

// 14b. 不保存 on a new login: this site never offers to save again.
async function saveNever(env) {
  const tryLogin = async (user) => {
    const page = await env.context.newPage();
    await page.goto(`${env.base}/spa`);
    await page.fill("#u", user);
    await page.fill("#p", "Brand-New-Pw-9");
    await page.click("#go");
    return page;
  };
  const page = await tryLogin("never1@example.com");
  const bar = await waitFor(async () => (await uiTexts(page.mainFrame(), ".bar .t")).length > 0, 6000);
  check("save-never: save bar appears", !!bar);
  if (bar) {
    await uiClick(page.mainFrame(), ".bar .btn", 0);
    const tip = await waitFor(async () => (await uiTexts(page.mainFrame(), ".toast")).join(""), 2000);
    check("save-never: 不保存 says it won't ask again", String(tip).includes("不再询问保存密码"), String(tip));
  }
  await page.close();
  const page2 = await tryLogin("never2@example.com");
  await new Promise((r) => setTimeout(r, 3000));
  check("save-never: no save bar after 不保存", (await uiTexts(page2.mainFrame(), ".bar .t")).length === 0);
  await page2.close();
  const [sw] = env.context.serviceWorkers();
  await sw.evaluate(() => chrome.storage.local.remove(["mute:save", "mute:login"]));
}

// 15. locked vault: the card says so and 解锁 opens the desktop app.
async function cardLocked(env) {
  {
    const page = await env.context.newPage();
    await page.goto(`${env.base}/modal`);
    await page.bringToFront();
    const top = page.mainFrame();
    const shown = await waitFor(async () => (await uiTexts(top, ".card .t")).length > 0, 6000);
    const t = shown ? await uiTexts(top, ".card .t") : [];
    check("locked: card says 100Pass 已锁定", t.some((x) => x.includes("100Pass 已锁定")), JSON.stringify(t));
    await uiClick(top, ".card .unlock", 0);
    check("locked: 解锁 asks the desktop app to show", !!(await waitFor(() => readLog(env.logFile).some((l) => l.cmd === "show"), 3000)));
    await page.close();
  }
}

// 16. lookups are rate-limited: many DOM changes produce only a few desktop requests.
async function noHammer(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/plain`);
  // Wait out the 3 s lookup throttle so the page-load lookup doesn't mask the one we want to measure.
  await new Promise((r) => setTimeout(r, 3500));
  const before = readLog(env.logFile).filter((l) => l.cmd === "find").length;
  await page.evaluate(() => {
    for (let i = 0; i < 40; i++) {
      const d = document.createElement("div");
      d.innerHTML = '<input type="text" name="user' + i + '"><input type="password" name="pw' + i + '">';
      document.body.appendChild(d);
    }
  });
  await new Promise((r) => setTimeout(r, 2500));
  const after = readLog(env.logFile).filter((l) => l.cmd === "find").length;
  check("rate: 40 DOM insertions cause exactly one extra lookup", after - before === 1, `extra=${after - before}`);
  await page.close();
}

// 17. plain form: 登录 from the card fills and submits (navigates to /done). Nothing submits before the click.
async function submitPlain(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/plain`);
  await page.bringToFront();
  await waitFor(async () => (await uiTexts(page.mainFrame(), ".card .t")).length > 0, 6000);
  check("submit-plain: no submit before a click", new URL(page.url()).pathname === "/plain");
  await uiClick(page.mainFrame(), ".card .login", 0);
  const navigated = await waitFor(async () => new URL(page.url()).pathname === "/done", 5000);
  check("submit-plain: form submitted (navigated to /done)", !!navigated, page.url());
  await page.close();
}

// 18. React SPA login without <form>: fill settles, then the button click enables/handles login.
async function submitReactNoForm(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/react-nofrom`);
  await page.bringToFront();
  await waitFor(async () => (await uiTexts(page.mainFrame(), ".card .t")).length > 0, 6000);
  await uiClick(page.mainFrame(), ".card .login", 0);
  const clicked = await waitFor(async () => (await page.mainFrame().evaluate(() => window.__clicks || 0)) === 1, 5000);
  check("submit-react: login button clicked once after React state settled", !!clicked);
  check("submit-react: no save prompt for the credentials we just used", (await uiTexts(page.mainFrame(), ".bar .t")).length === 0);
  await page.close();
}

// 19. two-step: username -> 下一步 -> password page appears -> filled and submitted.
async function submitTwoStep(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/two-step`);
  await page.bringToFront();
  await waitFor(async () => (await uiTexts(page.mainFrame(), ".card .t")).length > 0, 6000);
  await uiClick(page.mainFrame(), ".card .login", 0);
  const done = await waitFor(async () => (await page.mainFrame().evaluate(() => document.body.dataset.submitted)) === "1", 8000);
  check("two-step: password step reached and login submitted", !!done);
  check("two-step: username filled", (await valueOf(page.mainFrame(), "#u")) === "zhangdaiscott@163.com");
  check("two-step: password filled", (await valueOf(page.mainFrame(), "#p")) === "Csdn-Test-Pw-1");
  await page.close();
}

// 20. captcha present and empty: fill, do NOT submit, show the hint.
async function captchaNoSubmit(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/captcha`);
  await page.bringToFront();
  await waitFor(async () => (await uiTexts(page.mainFrame(), ".card .t")).length > 0, 6000);
  await uiClick(page.mainFrame(), ".card .login", 0);
  check("captcha: password filled", !!(await waitFor(async () => (await valueOf(page.mainFrame(), "#cp")) === "Csdn-Test-Pw-1", 4000)));
  const hint = await waitFor(async () => (await uiTexts(page.mainFrame(), ".toast")).some((t) => t.includes("请完成验证")), 4000);
  check("captcha: hint shown", !!hint);
  await new Promise((r) => setTimeout(r, 1200));
  check("captcha: login NOT submitted", (await page.mainFrame().evaluate(() => document.body.dataset.submitted)) === undefined);
  await page.close();
}

// 21. CSDN-like modal: cross-origin iframe, <form>-less Vue-style button disabled until input events, inactive
// captcha / slider containers in the DOM, and a stray username-like input on the host page. 登录 must submit.
async function csdnLikeSubmit(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/modal-csdn`);
  await page.bringToFront();
  const frame = await waitFor(async () => frameByHost(page, "passport.pass100test.localhost"), 5000);
  await frame.waitForSelector("#cu");
  const top = page.mainFrame();
  check("csdn-like: card shown in top frame", !!(await waitFor(async () => (await uiTexts(top, ".card .t")).length > 0, 6000)));
  check("csdn-like: button starts disabled", await frame.evaluate(() => document.querySelector("#cgo").hasAttribute("disabled")));
  await uiClick(top, ".card .login", 0);
  check("csdn-like: username + password filled", !!(await waitFor(async () => (await valueOf(frame, "#cu")) === "zhangdaiscott@163.com" && (await valueOf(frame, "#cp")) === "Csdn-Test-Pw-1", 4000)));
  check("csdn-like: login request fired (button enabled, then clicked)", !!(await waitFor(async () => (await frame.evaluate(() => document.querySelector("#result").textContent)) === "登录请求已发出", 5000)));
  check("csdn-like: stray host input not filled", (await valueOf(top, "#stray")) === "");
  await page.close();
}

// 21b. same, popup path (toolbar popup 登录), button rendered as a styled <div>.
async function csdnLikePopupDiv(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/modal-csdn?btn=div`);
  await page.bringToFront();
  const frame = await waitFor(async () => frameByHost(page, "passport.pass100test.localhost"), 5000);
  await frame.waitForSelector("#cu");
  const [sw] = env.context.serviceWorkers();
  await sw.evaluate(() => chrome.action.openPopup());
  const bcdp = await rawcdp.connect(env.userData);
  await waitFor(async () => (await rawcdp.evalIn(bcdp, "popup.html", "[...document.querySelectorAll('button')].some(b=>b.textContent==='登录')")) === true, 5000);
  // Two-pane popup: this site's logins come first; the selected one offers 只填充 + 登录 and nothing to copy into the page.
  const labels = await rawcdp.evalIn(bcdp, "popup.html", "[...document.querySelectorAll('.dtop button')].map(b=>b.textContent).join(',')");
  check("popup: selected site login offers only 只填充 + 登录", labels === "只填充,登录", labels);
  await rawcdp.evalIn(bcdp, "popup.html", "(() => { [...document.querySelectorAll('button')].find(b=>b.textContent==='登录').click(); return true; })()");
  check("csdn-like div button: login request fired from popup 登录", !!(await waitFor(async () => (await frame.evaluate(() => document.querySelector("#result").textContent)) === "登录请求已发出", 6000)));
  bcdp.close();
  await page.close();
}

// 21c. a really visible, unsolved slider in the iframe: fill, do NOT submit, and the hint shows in the TOP frame.
async function csdnLikeCaptchaHint(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/modal-csdn?captcha=1`);
  await page.bringToFront();
  const frame = await waitFor(async () => frameByHost(page, "passport.pass100test.localhost"), 5000);
  await frame.waitForSelector("#cu");
  const top = page.mainFrame();
  await waitFor(async () => (await uiTexts(top, ".card .t")).length > 0, 6000);
  await uiClick(top, ".card .login", 0);
  check("csdn-captcha: password filled", !!(await waitFor(async () => (await valueOf(frame, "#cp")) === "Csdn-Test-Pw-1", 4000)));
  check("csdn-captcha: hint visible in the top frame", !!(await waitFor(async () => (await uiTexts(top, ".toast")).some((t) => t.includes("请完成验证")), 4000)));
  await new Promise((r) => setTimeout(r, 1500));
  check("csdn-captcha: login NOT submitted", (await frame.evaluate(() => document.querySelector("#result").textContent)) === "");
  await page.close();
}

// Optional (needs network, not in the default run): the real passport.csdn.net login page. Every non-GET
// request to csdn is aborted and logged, so no credential ever leaves the machine.
//   node e2e/run.cjs csdnReal
async function csdnReal(env) {
  const blocked = [];
  await env.context.route(/csdn/, (route) => {
    const r = route.request();
    if (r.url() === "https://blog.csdn.net/p100-fixture") {
      return route.fulfill({
        status: 200,
        contentType: "text/html",
        body: '<!doctype html><title>host</title><h3>blog host</h3><div style="position:fixed;left:200px;top:20px;z-index:9"><iframe id="login" src="https://passport.csdn.net/login" width="460" height="640"></iframe></div>',
      });
    }
    if (r.method() !== "GET" && r.method() !== "OPTIONS") {
      blocked.push(`${r.method()} ${r.url().slice(0, 100)}`);
      return route.abort();
    }
    return route.continue();
  });
  const page = await env.context.newPage();
  await page.goto("https://blog.csdn.net/p100-fixture");
  await page.bringToFront();
  const frame = await waitFor(async () => page.frames().find((f) => /passport\.csdn\.net/.test(f.url())), 10000);
  await new Promise((r) => setTimeout(r, 3500));
  await frame.click(".login-third-passwd");
  const top = page.mainFrame();
  await waitFor(async () => (await uiTexts(top, ".card .t")).length > 0, 6000);
  await uiClick(top, ".card .login", 0);
  check("csdn-real: login request was triggered (and aborted)", !!(await waitFor(async () => blocked.some((b) => /doLogin/.test(b)), 8000)), JSON.stringify(blocked.filter((b) => !/eva2|createQr|cdn_cgi/.test(b))));
  check("csdn-real: account filled", (await valueOf(frame, "input[type=text].base-input-text")) === "test@example.com");
  await page.close();
}

// 22. bastion host: 登录 from the card fills user + password; the 2FA step (type=password 动态口令 box) must get
// the TOTP code from the card, never the password, and 验证 presses 确认 (not 重新发送).
const BASTION = `http://jump.bastion.localhost:${FIXTURE_PORT}/bastion`;
async function bastionCard(env) {
  const page = await env.context.newPage();
  await page.goto(BASTION);
  await page.bringToFront();
  const top = page.mainFrame();
  check("bastion: card shown on password step", !!(await waitFor(async () => (await uiTexts(top, ".card .t")).length > 0, 6000)));
  await uiClick(top, ".card .login", 0);
  check("bastion: password step filled + submitted", !!(await waitFor(async () => page.evaluate(() => getComputedStyle(document.querySelector("#s2")).display !== "none"), 5000)));
  check("bastion: 2FA box NOT filled with the password", (await valueOf(top, "#otp")) === "");
  check("bastion: card switches to the 2FA code", !!(await waitFor(async () => (await uiTexts(top, ".card .only")).includes("填验证码"), 8000)), JSON.stringify(await uiTexts(top, ".card button")));
  const subs = await uiTexts(top, ".card .s");
  check("bastion: 2FA card offers the account just used (with 2FA)", subs.some((t) => t.includes("ops@example.com")), JSON.stringify(subs));
  await uiClick(top, ".card .login", 0);
  check("bastion: TOTP filled into the 2FA box", !!(await waitFor(async () => (await valueOf(top, "#otp")) === "613593", 4000)), `got ${await valueOf(top, "#otp")}`);
  check("bastion: 确认 pressed (not 重新发送)", !!(await waitFor(async () => (await page.evaluate(() => document.querySelector("#result").textContent)) === "MFA:613593", 4000)), await page.evaluate(() => document.querySelector("#result").textContent));
  check("bastion: no save prompt for the code", (await uiTexts(top, ".bar .t")).length === 0);
  await page.close();
}

// 22b. 2FA step, user clicks into the 2FA box: menu lists only accounts with 2FA and fills the code.
async function bastionMenu(env) {
  const page = await env.context.newPage();
  await page.goto(`${BASTION}?step=2`);
  await page.click("#otp");
  const top = page.mainFrame();
  check("bastion-menu: menu opens on the 2FA box", await waitMenu(top));
  const heads = await uiTexts(top, ".menu .head");
  check("bastion-menu: menu says it fills the 验证码", heads.some((t) => t.includes("验证码")), JSON.stringify(heads));
  check("bastion-menu: only accounts with 2FA listed", (await menuCount(top)) === 1);
  await clickMenuItem(top);
  check("bastion-menu: TOTP filled", !!(await waitFor(async () => (await valueOf(top, "#otp")) === "613593", 3000)), `got ${await valueOf(top, "#otp")}`);
  await page.close();
}

// 22b2. 2FA box labelled only "手机令牌" (a phone authenticator app): it is a TOTP box, while "手机验证码" (SMS) is not.
async function bastionPhoneToken(env) {
  const page = await env.context.newPage();
  await page.goto(`${BASTION}?step=2&phone=1`);
  const top = page.mainFrame();
  await page.click("#sms");
  await new Promise((r) => setTimeout(r, 800));
  check("bastion-phone: no 验证码 menu on the 手机验证码 (SMS) box", !(await uiTexts(top, ".menu .head")).some((t) => t.includes("验证码")));
  await page.click("#otp");
  check("bastion-phone: menu opens on the 手机令牌 box", await waitMenu(top));
  await clickMenuItem(top);
  check("bastion-phone: TOTP filled", !!(await waitFor(async () => (await valueOf(top, "#otp")) === "613593", 3000)), `got ${await valueOf(top, "#otp")}`);
  check("bastion-phone: SMS box untouched", (await valueOf(top, "#sms")) === "");
  await page.close();
}

// 22c. password step: the menu on the username field has a 验证码 button for accounts with 2FA; the plain
// item still fills username + password.
async function bastionMenuChoice(env) {
  const page = await env.context.newPage();
  await page.goto(BASTION);
  await page.click("#u");
  const top = page.mainFrame();
  check("bastion-choice: menu opens", await waitMenu(top));
  const side = await uiTexts(top, ".menu .side");
  check("bastion-choice: 验证码 button only on the account with 2FA", side.length === 1 && side[0] === "验证码", JSON.stringify(side));
  await clickMenuItem(top);
  check("bastion-choice: item fills username + password", !!(await waitFor(async () => (await valueOf(top, "#p")) === "Bastion-Pw-5", 3000)));
  await page.click("#u");
  await waitMenu(top);
  await uiClick(top, ".menu .side", 0);
  check("bastion-choice: 验证码 button fills the code into the chosen field", !!(await waitFor(async () => (await valueOf(top, "#u")) === "613593", 3000)), `got ${await valueOf(top, "#u")}`);
  await page.close();
}

// 22d. one box per digit: each box gets one digit, then 验证.
async function bastionSplit(env) {
  const page = await env.context.newPage();
  await page.goto(`${BASTION}?step=2&split=1`);
  await page.bringToFront();
  const top = page.mainFrame();
  check("bastion-split: 2FA card shown", !!(await waitFor(async () => (await uiTexts(top, ".card .only")).includes("填验证码"), 6000)));
  await uiClick(top, ".card .login", 0);
  check("bastion-split: digits filled and 确认 pressed", !!(await waitFor(async () => (await page.evaluate(() => document.querySelector("#result").textContent)) === "MFA:613593", 4000)), await page.evaluate(() => document.querySelector("#result").textContent));
  await page.close();
}

// 22e. popup: accounts with 2FA get a 填验证码 button that fills only the code.
async function bastionPopup(env) {
  const page = await env.context.newPage();
  await page.goto(`${BASTION}?step=2`);
  await page.bringToFront();
  const [sw] = env.context.serviceWorkers();
  await sw.evaluate(() => chrome.action.openPopup());
  const bcdp = await rawcdp.connect(env.userData);
  await waitFor(async () => (await rawcdp.evalIn(bcdp, "popup.html", "document.querySelectorAll('.row').length >= 2")) === true, 5000);
  // Click each of this site's two logins and read the actions offered for it.
  const labels = await rawcdp.evalIn(
    bcdp,
    "popup.html",
    "[0,1].map(i => { document.querySelectorAll('.row')[i].click(); return [...document.querySelectorAll('.dtop button')].map(b=>b.textContent).join(','); }).sort().join(' | ')",
  );
  check("bastion-popup: 填验证码 only on the account with 2FA", labels === "只填充,登录 | 填验证码,只填充,登录", labels);
  await rawcdp.evalIn(
    bcdp,
    "popup.html",
    "(() => { for (const r of [...document.querySelectorAll('.row')].slice(0, 2)) { r.click(); const b = [...document.querySelectorAll('.dtop button')].find(b=>b.textContent==='填验证码'); if (b) { b.click(); return true; } } return false; })()",
  );
  check("bastion-popup: TOTP filled", !!(await waitFor(async () => (await valueOf(page.mainFrame(), "#otp")) === "613593", 4000)), `got ${await valueOf(page.mainFrame(), "#otp")}`);
  check("bastion-popup: 只填充 mode did not submit", (await page.evaluate(() => document.querySelector("#result").textContent)) === "");
  bcdp.close();
  await page.close();
}

// ---------------- payment cards ----------------
const SHOP = `http://shop.paytest.localhost:${FIXTURE_PORT}`;
const cardFills = (env) => readLog(env.logFile).filter((l) => l.cmd === "fill_card" && l.ok);

// 30. English checkout (autocomplete="cc-*"): menu on the card box lists cards, picking one fills all four
// boxes (expiry as MM/YY, CVC in a password box); no login menu, no save-password prompt, never submits.
async function cardMenu(env) {
  const page = await env.context.newPage();
  await page.goto(`${SHOP}/checkout`);
  await page.click("#cn");
  const top = page.mainFrame();
  check("card-menu: menu opens on the card number box", await waitMenu(top));
  const heads = await uiTexts(top, ".menu .head");
  check("card-menu: menu lists cards", heads.some((t) => t.includes("银行卡")), JSON.stringify(heads));
  const items = await uiTexts(top, ".menu .item .t");
  check("card-menu: both cards listed", items.length === 2 && items[0] === "招行 Visa", JSON.stringify(items));
  await clickMenuItem(top);
  check("card-menu: number filled", !!(await waitFor(async () => (await valueOf(top, "#cn")) === "4111111111111111", 4000)), `got ${await valueOf(top, "#cn")}`);
  check("card-menu: holder filled", (await valueOf(top, "#ch")) === "SCOTT LEE");
  check("card-menu: expiry MM/YY", (await valueOf(top, "#ce")) === "08/29", `got ${await valueOf(top, "#ce")}`);
  check("card-menu: CVC filled", (await valueOf(top, "#cv")) === "123");
  check("card-menu: email untouched", (await valueOf(top, "#em")) === "");
  check("card-menu: not submitted", page.url().endsWith("/checkout"));
  // The CVC is a password box: focusing it opens the card menu, not the login menu.
  await page.click("#em");
  await page.click("#cv");
  await waitMenu(top);
  const heads2 = await uiTexts(top, ".menu .head");
  check("card-menu: CVC box gets the card menu", heads2.some((t) => t.includes("银行卡")), JSON.stringify(heads2));
  check("card-menu: no login lookups on a pay page", !readLog(env.logFile).some((l) => l.cmd === "fill"));
  await page.close();
}

// 31. Floating card on a pay page: 填充 fills, and typing a CVC by hand never offers to save a password.
async function cardFloating(env) {
  const page = await env.context.newPage();
  await page.goto(`${SHOP}/checkout`);
  await page.bringToFront();
  const top = page.mainFrame();
  const shown = await waitFor(async () => (await uiTexts(top, ".card .t")).length > 0, 6000);
  check("card-float: card shown on a pay page", !!shown);
  check("card-float: shows the first card", (await uiTexts(top, ".card .t")).includes("招行 Visa"));
  const others = await uiTexts(top, ".card .link");
  check("card-float: other cards offered", others.some((t) => t.includes("其他卡")), JSON.stringify(others));
  await uiClick(top, ".card .login", 0);
  check("card-float: 填充 fills the number", !!(await waitFor(async () => (await valueOf(top, "#cn")) === "4111111111111111", 4000)));
  check("card-float: CVC filled", (await valueOf(top, "#cv")) === "123");
  await page.close();

  const p2 = await env.context.newPage();
  await p2.goto(`${SHOP}/checkout`);
  await p2.fill("#cn", "4000056655665556");
  await p2.fill("#cv", "999");
  await p2.click("#paybtn");
  await new Promise((r) => setTimeout(r, 2000));
  check("card-float: typed CVC not offered as a password", !readLog(env.logFile).some((l) => l.cmd === "check_save"));
  await p2.close();
}

// 32. Chinese bind-card page: labels only, month / year selects.
async function cardCn(env) {
  const page = await env.context.newPage();
  await page.goto(`${SHOP}/checkout-cn`);
  await page.click("#k");
  const top = page.mainFrame();
  check("card-cn: menu opens on 银行卡号", await waitMenu(top));
  await uiClick(top, ".menu .item", 1);
  check("card-cn: number filled", !!(await waitFor(async () => (await valueOf(top, "#k")) === "6222020000000004", 4000)), `got ${await valueOf(top, "#k")}`);
  check("card-cn: 持卡人 filled", (await valueOf(top, "#hn")) === "张三");
  check("card-cn: month select", (await valueOf(top, "#m")) === "12", `got ${await valueOf(top, "#m")}`);
  check("card-cn: year select", (await valueOf(top, "#y")) === "2031", `got ${await valueOf(top, "#y")}`);
  check("card-cn: 安全码 filled", (await valueOf(top, "#sc")) === "456");
  check("card-cn: not paid", (await page.evaluate(() => document.querySelector("#result").textContent)) === "");
  await page.close();
}

// 33. Stripe-style: number / expiry / CVC each in a small cross-site iframe; the popup lists cards first and fills all three.
async function cardFramesPopup(env) {
  const page = await env.context.newPage();
  await page.goto(`${SHOP}/checkout-frames`);
  await page.bringToFront();
  const fr = async (k) => waitFor(async () => page.frames().find((f) => f.url().includes(`f=${k}`)), 5000);
  const [fn, fe, fc] = [await fr("number"), await fr("exp"), await fr("cvc")];
  await fn.waitForSelector("#x");
  await new Promise((r) => setTimeout(r, 1500)); // let the frames report the card form
  const [sw] = env.context.serviceWorkers();
  await sw.evaluate(() => chrome.action.openPopup());
  const bcdp = await rawcdp.connect(env.userData);
  await waitFor(async () => (await rawcdp.evalIn(bcdp, "popup.html", "document.querySelectorAll('.row').length >= 2")) === true, 5000);
  const group = await rawcdp.evalIn(bcdp, "popup.html", "document.querySelector('.group')?.textContent ?? ''");
  check("card-popup: cards listed first on a pay page", group === "银行卡", String(group));
  const btns = await rawcdp.evalIn(bcdp, "popup.html", "[...document.querySelectorAll('.dtop button')].map(b=>b.textContent).join(',')");
  check("card-popup: 填充 button for the card", btns === "填充", String(btns));
  const rows = await rawcdp.evalIn(bcdp, "popup.html", "[...document.querySelectorAll('.frow .fl')].map(b=>b.textContent).join(',')");
  check("card-popup: card number and security code rows", rows === "卡号,安全码", String(rows));
  await rawcdp.evalIn(bcdp, "popup.html", "document.querySelector('.dtop button').click()");
  check("card-popup: number iframe filled", !!(await waitFor(async () => (await valueOf(fn, "#x")) === "4111111111111111", 4000)), `got ${await valueOf(fn, "#x")}`);
  check("card-popup: expiry iframe filled", (await valueOf(fe, "#x")) === "08/29", `got ${await valueOf(fe, "#x")}`);
  check("card-popup: CVC iframe filled", (await valueOf(fc, "#x")) === "123");
  const fz = await fr("zip");
  check("card-popup: billing ZIP iframe filled", !!(await waitFor(async () => (await valueOf(fz, "#x")) === "19801", 3000)), `got ${await valueOf(fz, "#x")}`);
  bcdp.close();
  await page.close();
}

// 33b. CVV boxes with only a Chinese hint, or no label at all; the SMS-code box next to them stays empty.
async function cardCvvHints(env) {
  for (const v of ["back", "bare"]) {
    const page = await env.context.newPage();
    await page.goto(`${SHOP}/checkout-cvv?v=${v}`);
    await page.click("#k");
    const top = page.mainFrame();
    check(`card-cvv(${v}): menu opens`, await waitMenu(top));
    await clickMenuItem(top);
    check(`card-cvv(${v}): number filled`, !!(await waitFor(async () => (await valueOf(top, "#k")) === "4111111111111111", 4000)));
    check(`card-cvv(${v}): expiry filled`, (await valueOf(top, "#e")) === "08/29", `got ${await valueOf(top, "#e")}`);
    check(`card-cvv(${v}): CVV filled`, (await valueOf(top, "#c")) === "123", `got ${await valueOf(top, "#c")}`);
    check(`card-cvv(${v}): SMS box untouched`, (await valueOf(top, "#sms")) === "");
    await page.close();
  }
}

// ---------------- addresses ----------------

// 35. Chinese shipping form: menu on 收货人 lists identities; picking one fills name, phone, province / city
// selects, district, textarea street and postal code.
async function addressCn(env) {
  const page = await env.context.newPage();
  await page.goto(`${SHOP}/address-cn`);
  await page.click("#n");
  const top = page.mainFrame();
  check("addr-cn: menu opens on 收货人", await waitMenu(top));
  const heads = await uiTexts(top, ".menu .head");
  check("addr-cn: menu lists addresses", heads.some((t) => t.includes("地址")), JSON.stringify(heads));
  await clickMenuItem(top);
  check("addr-cn: name filled", !!(await waitFor(async () => (await valueOf(top, "#n")) === "张三", 4000)), `got ${await valueOf(top, "#n")}`);
  check("addr-cn: phone", (await valueOf(top, "#t")) === "13800000000");
  check("addr-cn: province select (北京市 → 北京)", (await valueOf(top, "#pv")) === "11", `got ${await valueOf(top, "#pv")}`);
  check("addr-cn: city select", (await valueOf(top, "#ct")) === "1101", `got ${await valueOf(top, "#ct")}`);
  check("addr-cn: district", (await valueOf(top, "#ds")) === "海淀区");
  check("addr-cn: street textarea", (await valueOf(top, "#st")) === "中关村大街 1 号", `got ${await valueOf(top, "#st")}`);
  check("addr-cn: postal code", (await valueOf(top, "#pc")) === "100080");
  check("addr-cn: no login lookup for the phone box", !readLog(env.logFile).some((l) => l.cmd === "find"));
  await page.close();
}

// 36. English shipping form via the popup: identities listed first, autocomplete tokens, country select.
async function addressEnPopup(env) {
  const page = await env.context.newPage();
  await page.goto(`${SHOP}/address-en`);
  await page.bringToFront();
  await new Promise((r) => setTimeout(r, 1500));
  const [sw] = env.context.serviceWorkers();
  await sw.evaluate(() => chrome.action.openPopup());
  const bcdp = await rawcdp.connect(env.userData);
  await waitFor(async () => (await rawcdp.evalIn(bcdp, "popup.html", "document.querySelectorAll('.row').length >= 2")) === true, 5000);
  const group = await rawcdp.evalIn(bcdp, "popup.html", "document.querySelector('.group')?.textContent ?? ''");
  check("addr-popup: addresses listed first", group === "地址", String(group));
  // Pick the US identity (second row) and fill.
  await rawcdp.evalIn(bcdp, "popup.html", "[...document.querySelectorAll('.row')].find(r=>r.textContent.includes('US office')).click()");
  await rawcdp.evalIn(bcdp, "popup.html", "document.querySelector('.dtop button').click()");
  const top = page.mainFrame();
  check("addr-popup: first name", !!(await waitFor(async () => (await valueOf(top, "#fn")) === "Scott", 4000)), `got ${await valueOf(top, "#fn")}`);
  check("addr-popup: last name", (await valueOf(top, "#ln")) === "Lee");
  check("addr-popup: country select", (await valueOf(top, "#co")) === "US", `got ${await valueOf(top, "#co")}`);
  check("addr-popup: line 1 / line 2", (await valueOf(top, "#a1")) === "1 Main St" && (await valueOf(top, "#a2")) === "Suite 200");
  check("addr-popup: city / state / zip", (await valueOf(top, "#ci")) === "Austin" && (await valueOf(top, "#sp")) === "TX" && (await valueOf(top, "#zp")) === "73301");
  check("addr-popup: phone / email", (await valueOf(top, "#ph")) === "512-555-0100" && (await valueOf(top, "#em")) === "scott@example.com");
  // The Chinese identity says 中国: the English select picks China.
  await page.evaluate(() => (document.querySelector("#co").value = ""));
  await page.click("#a1");
  await waitMenu(top);
  await clickMenuItem(top);
  check("addr-popup: 中国 → China in an English select", !!(await waitFor(async () => (await valueOf(top, "#co")) === "CN", 4000)), `got ${await valueOf(top, "#co")}`);
  bcdp.close();
  await page.close();
}

// 37. A feedback form (姓名 + 地址 + 内容) is not an address form: no menu.
async function addressNotFeedback(env) {
  const page = await env.context.newPage();
  await page.goto(`${SHOP}/feedback`);
  await page.click("#a");
  await new Promise((r) => setTimeout(r, 1200));
  check("addr-feedback: no address menu", (await menuCount(page.mainFrame())) === 0);
  check("addr-feedback: no identity lookup", !readLog(env.logFile).some((l) => l.cmd === "identities"));
  await page.close();
}

// 33c. The card's billing address goes into the billing boxes of the same payment form; a prefilled box stays.
async function cardBilling(env) {
  const page = await env.context.newPage();
  await page.goto(`${SHOP}/checkout-billing`);
  await page.click("#cn");
  const top = page.mainFrame();
  check("card-billing: menu opens", await waitMenu(top));
  await clickMenuItem(top);
  check("card-billing: card filled", !!(await waitFor(async () => (await valueOf(top, "#cn")) === "4111111111111111", 4000)));
  check("card-billing: street", (await valueOf(top, "#b1")) === "123 River Road", `got ${await valueOf(top, "#b1")}`);
  check("card-billing: prefilled city kept", (await valueOf(top, "#bc")) === "Prefilled City", `got ${await valueOf(top, "#bc")}`);
  check("card-billing: state select Delaware → DE", (await valueOf(top, "#bs")) === "DE", `got ${await valueOf(top, "#bs")}`);
  check("card-billing: ZIP", (await valueOf(top, "#bz")) === "19801");
  check("card-billing: country select", (await valueOf(top, "#bk")) === "US", `got ${await valueOf(top, "#bk")}`);
  check("card-billing: phone", (await valueOf(top, "#bp")) === "302-555-1234");
  await page.close();
}

// 33b. The address / contact section is apart from the card (no form, placeholders only): filling the card
// also fills it with the card's mailing address; the ZIP sets "City, State"; email stays empty.
async function cardAddressSection(env) {
  const page = await env.context.newPage();
  await page.goto(`${SHOP}/checkout-sections`);
  await page.click("#cn");
  const top = page.mainFrame();
  check("card-section: menu opens", await waitMenu(top));
  await clickMenuItem(top);
  check("card-section: card filled", !!(await waitFor(async () => (await valueOf(top, "#cn")) === "4111111111111111", 4000)));
  check("card-section: street", (await valueOf(top, "#s1")) === "123 River Road", `got ${await valueOf(top, "#s1")}`);
  check("card-section: apartment left empty", (await valueOf(top, "#s2")) === "");
  check("card-section: zip", (await valueOf(top, "#sz")) === "19801", `got ${await valueOf(top, "#sz")}`);
  check("card-section: city/state from zip", (await valueOf(top, "#scs")) === "Wilmington, DE", `got ${await valueOf(top, "#scs")}`);
  check("card-section: phone", (await valueOf(top, "#sp")) === "302-555-1234", `got ${await valueOf(top, "#sp")}`);
  check("card-section: email left empty", (await valueOf(top, "#se")) === "");
  await page.close();
}

// 33c. Same, card boxes in Stripe-style iframes and the address on the page: the popup's 填充 fills both.
async function cardAddressSectionFrames(env) {
  const page = await env.context.newPage();
  await page.goto(`${SHOP}/checkout-sections?frames=1`);
  await page.bringToFront();
  const fn = await waitFor(async () => page.frames().find((f) => f.url().includes("f=number")), 5000);
  await fn.waitForSelector("#x");
  await new Promise((r) => setTimeout(r, 1500)); // let the frames report the card form
  const [sw] = env.context.serviceWorkers();
  await sw.evaluate(() => chrome.action.openPopup());
  const bcdp = await rawcdp.connect(env.userData);
  await waitFor(async () => (await rawcdp.evalIn(bcdp, "popup.html", "document.querySelectorAll('.row').length >= 2")) === true, 5000);
  await rawcdp.evalIn(bcdp, "popup.html", "document.querySelector('.dtop button').click()");
  check("card-section-frames: card filled", !!(await waitFor(async () => (await valueOf(fn, "#x")) === "4111111111111111", 4000)), `got ${await valueOf(fn, "#x")}`);
  const top = page.mainFrame();
  check("card-section-frames: street", !!(await waitFor(async () => (await valueOf(top, "#s1")) === "123 River Road", 3000)), `got ${await valueOf(top, "#s1")}`);
  check("card-section-frames: zip", (await valueOf(top, "#sz")) === "19801");
  check("card-section-frames: phone", (await valueOf(top, "#sp")) === "302-555-1234");
  bcdp.close();
  await page.close();
}

// 34. A login page with a 校验码 box is still a login page (no card menu), and card items never fill logins.
async function cardNotOnLogin(env) {
  const page = await env.context.newPage();
  await page.goto(`${env.base}/plain`);
  await page.click("#u");
  const top = page.mainFrame();
  await waitMenu(top);
  const heads = await uiTexts(top, ".menu .head");
  check("card-login: login page shows the login menu", heads.some((t) => t.includes("账号")), JSON.stringify(heads));
  check("card-login: no card lookups on a login page", !readLog(env.logFile).some((l) => l.cmd === "cards"));
  await page.close();
}

const ALL = { queryFormNoMenu, cardBilling, cardAddressSection, cardAddressSectionFrames, addressCn, addressEnPopup, addressNotFeedback, cardMenu, cardFloating, cardCn, cardCvvHints, cardFramesPopup, cardNotOnLogin, bastionCard, bastionMenu, bastionPhoneToken, bastionMenuChoice, bastionSplit, bastionPopup,  csdnLikeSubmit, csdnLikePopupDiv, csdnLikeCaptchaHint, submitPlain, submitReactNoForm, submitTwoStep, captchaNoSubmit, plainForm, reactForm, crossOriginModal, crossSiteModal, twoStep, autofocus, popupFill, topCard, cardOthers, cardDismiss, saveNever, businessForms, cardLocked, lateModal, noLoginPage, noHammer, saveSpa, saveDivButton, saveOnLeave, saveIframe, menuDoesNotBlockPage, thirdPartyNoMenu };
const OPTIONAL = { csdnReal };

(async () => {
  const want = process.argv.slice(2);
  const names = want.length ? want : Object.keys(ALL);
  Object.assign(ALL, OPTIONAL);
  for (const name of names) {
    console.log(`\n# ${name}`);
    const env = await startEnv({ locked: name === "cardLocked" });
    try {
      await ALL[name](env);
    } catch (e) {
      check(`${name}: no exception`, false, e.message.split("\n")[0]);
    } finally {
      await env.close();
    }
  }
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
})();
