// Fixture site for the 百密 autofill harness. Hostnames are *.localhost (resolve to 127.0.0.1 in Chromium):
//   blog.pass100test.localhost   top-level "host" pages (like blog.csdn.net)
//   passport.pass100test.localhost  cross-origin login iframe (like passport.csdn.net); same site as blog
//   evil.localhost               unrelated third-party frame with a password form (must never be filled)
// Run: node fixtures-server.cjs <port>
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = Number(process.argv[2] || 8790);
const DESKTOP_NM = path.join(__dirname, "../../desktop/node_modules");
const REACT_DIR = path.join(DESKTOP_NM, "react/cjs");
const RDOM_DIR = path.join(DESKTOP_NM, "react-dom/cjs");
const SCHED = path.join(DESKTOP_NM, ".pnpm/scheduler@0.28.0/node_modules/scheduler/cjs/scheduler.development.js");

// Real React 19 build, loaded through a tiny CJS shim (no bundler needed).
function reactBundle() {
  const src = {
    scheduler: fs.readFileSync(SCHED, "utf8"),
    react: fs.readFileSync(path.join(REACT_DIR, "react.development.js"), "utf8"),
    "react-dom": fs.readFileSync(path.join(RDOM_DIR, "react-dom.development.js"), "utf8"),
    "react-dom-client": fs.readFileSync(path.join(RDOM_DIR, "react-dom-client.development.js"), "utf8"),
  };
  return `(function(){
var modules = {};
function req(n){ if(!(n in modules)) throw new Error("no module " + n); return modules[n]; }
function def(name, code){
  var module = { exports: {} }; var exports = module.exports; var process = { env: { NODE_ENV: "development" } };
  new Function("module", "exports", "require", "process", code)(module, exports, req, process);
  modules[name] = module.exports;
}
def("scheduler", ${JSON.stringify(src.scheduler)});
def("react", ${JSON.stringify(src.react)});
def("react-dom", ${JSON.stringify(src["react-dom"])});
def("react-dom-client", ${JSON.stringify(src["react-dom-client"])});
window.React = modules.react;
window.ReactDOMClient = modules["react-dom-client"];
})();`;
}

const page = (title, body, extraHead = "") => `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>${title}</title>
<style>body{font:14px sans-serif;margin:24px} input{display:block;margin:8px 0;padding:6px;width:240px}
button{padding:6px 14px} iframe{border:1px solid #888}
.overlay{position:fixed;left:50%;top:60px;transform:translateX(-50%);background:#fff;padding:12px;box-shadow:0 2px 12px #0006;z-index:10}</style>
${extraHead}</head><body>${body}</body></html>`;

const LOGIN_FORM = `<form id="f" action="/done" method="post">
  <input name="username" id="u" placeholder="用户名" autocomplete="username">
  <input type="password" name="password" id="p" placeholder="密码" autocomplete="current-password">
  <button id="submit">登录</button></form>`;

// Login UI used inside the passport iframe: password tab visible, a hidden QR tab also has a password box.
const PASSPORT_LOGIN = `<div id="pw-tab">
  <input id="pu" placeholder="手机号/邮箱/用户名" autocomplete="username">
  <input id="pp" type="password" placeholder="请输入密码">
  <button id="pbtn" type="button">登录</button>
  <div id="result"></div>
</div>
<div style="display:none"><input id="qrpw" type="password" placeholder="扫码 tab 密码（隐藏）"></div>
<script>
document.getElementById("pbtn").onclick = async function () {
  // SPA login: no form submit, no navigation.
  await fetch("/api/login", { method: "POST", body: JSON.stringify({ u: document.getElementById("pu").value }) });
  document.getElementById("result").textContent = "登录成功";
};
</script>`;

// afdian.com-style login: no <form>, the login "button" is a div, and the page swaps the password box's
// value for a hash on mousedown before its click handler logs in (SPA, no navigation).
const DIV_LOGIN = `<div class="login">
  <input name="account" type="text" placeholder="邮箱 / 手机号码">
  <input name="password" type="password" autocomplete="current-password" placeholder="密码">
  <div class="vm-btn" id="divgo" style="cursor:pointer;display:inline-block;padding:8px 20px;background:#946ce6;color:#fff">登录</div>
  <div id="result"></div>
</div>
<script>
const pwBox = document.querySelector("input[name=password]");
document.getElementById("divgo").addEventListener("mousedown", () => { pwBox.value = "0123456789abcdef0123456789abcdef"; });
document.getElementById("divgo").addEventListener("click", async () => {
  await fetch("/api/login", { method: "POST", body: "x" });
  document.querySelector(".login").innerHTML = "<p>登录成功</p>";
});
</script>`;

const routes = {
  "/div-login": () => page("div-login", `<h3>div button login</h3>${DIV_LOGIN}`),
  // Same page, but the user leaves by a plain link right after typing (pagehide fallback).
  "/div-login-leave": () => page("div-login-leave", `<h3>leave</h3>${DIV_LOGIN}<a id="away" href="/plain">去别处</a>`),
  // ----- top-level pages on blog.pass100test.localhost -----
  "/plain": (h) => page("plain", `<h3>plain form</h3>${LOGIN_FORM}`),
  "/react": () =>
    page(
      "react",
      `<h3>React controlled form</h3><div id="root"></div>
<script src="/vendor/react.js"></script>
<script>
  var h = React.createElement;
  function App() {
    var st = React.useState({ u: "", p: "" }); var s = st[0], set = st[1];
    var ready = s.u !== "" && s.p !== "";
    return h("form", { id: "rf", onSubmit: function (e) { e.preventDefault(); } },
      h("input", { id: "ru", placeholder: "用户名", autoComplete: "username", value: s.u,
        onChange: function (e) { set({ u: e.target.value, p: s.p }); } }),
      h("input", { id: "rp", type: "password", placeholder: "密码", autoComplete: "current-password", value: s.p,
        onChange: function (e) { set({ u: s.u, p: e.target.value }); } }),
      h("button", { id: "rsubmit", type: "submit", disabled: !ready }, "登录"),
      h("div", { id: "status" }, ready ? "ready" : "not-ready"));
  }
  ReactDOMClient.createRoot(document.getElementById("root")).render(h(App));
</script>`,
      ""
    ),
  "/modal": (h) =>
    page(
      "modal",
      `<h3>blog host page</h3><p>login modal below is a cross-origin iframe</p>
<div class="overlay"><iframe id="login" src="http://passport.pass100test.localhost:${h.port}/embed-login" width="320" height="260"></iframe></div>`
    ),
  // A logged-in admin page: "新增数据源" modal with the database's user name and password (not a login).
  "/datasource": () =>
    page(
      "datasource",
      `<h3>数据源管理</h3><button>退出</button>
<div class="ant-modal" role="dialog"><div class="ant-modal-title">新增数据源</div>
<form id="ds">
<label>数据源名称 <input id="dn" placeholder="请输入自定义名字"></label>
<label>数据源类型 <select id="dt"><option>MySQL</option></select></label>
<label>驱动类 <input id="dd" placeholder="请填写驱动类"></label>
<label>数据源地址 <input id="da" placeholder="请填写数据源地址"></label>
<label>用户名 <input id="u" placeholder="请填写用户名"></label>
<label>密码 <input id="p" type="password" placeholder="请填写密码"></label>
<button type="button">测试连接</button><button id="ok" type="button">确定</button>
</form></div>`
    ),
  // Admin "新增用户": many boxes and a password for someone else's account (not a login).
  "/add-user": () =>
    page(
      "add-user",
      `<h3>用户管理</h3>
<div role="dialog"><h4>新增用户</h4>
<input id="u" placeholder="用户账号"><input placeholder="用户姓名"><input placeholder="手机号码">
<input placeholder="电子邮箱"><input placeholder="工号"><input placeholder="部门">
<input id="p" type="password" placeholder="密码"><button id="ok" type="button">确定</button>
</div>`
    ),
  "/two-step": () =>
    page(
      "two-step",
      `<h3>two step</h3><input id="u" placeholder="用户名" autocomplete="username">
<button id="next" type="button">下一步</button>
<div id="pwbox" style="display:none"><input id="p" type="password" placeholder="密码"><button id="go" type="button">登录</button></div>
<script>document.getElementById("next").onclick = function(){ document.getElementById("pwbox").style.display = "block"; document.getElementById("p").focus(); };
document.getElementById("go").onclick = function(){ document.body.dataset.submitted = "1"; };</script>`
    ),
  "/spa": () =>
    page(
      "spa",
      `<h3>SPA login, no form submit</h3><input id="u" placeholder="用户名" autocomplete="username">
<input id="p" type="password" placeholder="密码" autocomplete="current-password">
<button id="go" type="button">登录</button><div id="msg"></div>
<script>document.getElementById("go").onclick = async function(){
  await fetch("/api/login", { method: "POST", body: "x" });
  document.getElementById("msg").textContent = "signed in";
};</script>`
    ),
  "/autofocus": () =>
    page(
      "autofocus",
      `<h3>autofocus username before content script</h3>
<input id="u" name="username" autofocus placeholder="用户名" autocomplete="username">
<input id="p" type="password" placeholder="密码" autocomplete="current-password">`
    ),
  // Cross-SITE iframe (login.xsite.localhost is a different registrable domain) -> out-of-process frame.
  "/modal-xsite": (h) =>
    page(
      "modal-xsite",
      `<h3>blog host page, cross-site login iframe</h3>
<div class="overlay"><iframe id="login" src="http://login.xsite.localhost:${h.port}/embed-login" width="320" height="260"></iframe></div>`
    ),
  "/mixed": (h) =>
    page(
      "mixed",
      `<h3>page with passport + third-party frames</h3>
<iframe id="login" src="http://passport.pass100test.localhost:${h.port}/embed-login" width="320" height="260"></iframe>
<iframe id="evil" src="http://evil.localhost:${h.port}/frame-form" width="320" height="200"></iframe>`
    ),
  "/late": () =>
    page(
      "late",
      `<h3>login modal appears later (SPA)</h3><button id="open" type="button">登录</button>
<script>document.getElementById("open").onclick = function(){
  setTimeout(function(){
    var d = document.createElement("div"); d.className = "overlay"; d.id = "late-modal";
    d.innerHTML = '<input id="lu" placeholder="手机号/邮箱/用户名" autocomplete="username"><input id="lp" type="password" placeholder="密码">';
    document.body.appendChild(d);
  }, 700);
};</script>`
    ),
  // Captcha present and empty: the login must be filled but NOT submitted.
  "/captcha": () =>
    page(
      "captcha",
      `<h3>login with empty captcha</h3>
<input id="cu" placeholder="用户名" autocomplete="username">
<input id="cp" type="password" placeholder="密码" autocomplete="current-password">
<input id="cc" placeholder="验证码">
<button id="cgo" type="button">登录</button>
<script>document.getElementById("cgo").onclick = function(){ document.body.dataset.submitted = "1"; };</script>`
    ),
  // React SPA login without any <form>: the button is disabled until both fields are set.
  "/react-nofrom": () =>
    page(
      "react-nofrom",
      `<h3>React login, no form</h3><div id="root"></div>
<script src="/vendor/react.js"></script>
<script>
  var h = React.createElement;
  function App() {
    var st = React.useState({ u: "", p: "" }); var s = st[0], set = st[1];
    var ready = s.u !== "" && s.p !== "";
    return h("div", { id: "box" },
      h("input", { id: "ru", placeholder: "用户名", autoComplete: "username", value: s.u,
        onChange: function (e) { set({ u: e.target.value, p: s.p }); } }),
      h("input", { id: "rp", type: "password", placeholder: "密码", autoComplete: "current-password", value: s.p,
        onChange: function (e) { set({ u: s.u, p: e.target.value }); } }),
      h("button", { id: "rgo", type: "button", disabled: !ready,
        onClick: function () { window.__clicks = (window.__clicks || 0) + 1; } }, "登录"));
  }
  ReactDOMClient.createRoot(document.getElementById("root")).render(h(App));
</script>`
    ),
  // CSDN-like login modal: host page (with a stray username-like input) + cross-origin iframe whose login
  // button is disabled until input events update "state" (Vue-style), is not inside a <form>, and which has
  // inactive captcha / slider containers in the DOM. ?btn=div renders the button as a styled <div>;
  // ?captcha=1 makes a real, visible, unsolved slider appear.
  "/modal-csdn": (h) =>
    page(
      "modal-csdn",
      `<h3>blog host page</h3><input name="nickname" placeholder="昵称" id="stray">
<div class="overlay"><iframe id="login" src="http://passport.pass100test.localhost:${h.port}/embed-csdn${h.search}" width="400" height="520"></iframe></div>`
    ),
  "/embed-csdn": (h) => {
    const useDiv = h.search.includes("btn=div");
    const captcha = h.search.includes("captcha=1");
    return page(
      "csdn-embed",
      `<div class="login-box"><div class="tabs"><span class="tabs-active">密码登录</span><span>验证码登录</span><span>APP登录</span></div>
<div class="login-form">
  <div class="login-form-item"><div class="base-input"><input id="cu" class="base-input-text" autocomplete="username" placeholder="手机号/邮箱/用户名" type="text"></div></div>
  <div class="login-form-item"><div class="base-input"><input id="cp" class="base-input-text" autocomplete="current-password" placeholder="密码" type="password"><span class="base-input-icon-password">👁</span></div></div>
  <div class="login-form-item-tips"><a href="/forget" class="login-form-link">忘记密码</a></div>
  <div class="login-form-item">${useDiv ? '<div id="cgo" class="base-button disabled" style="cursor:pointer;background:#f60;color:#fff;text-align:center;padding:8px"><span>登录</span></div>' : '<button id="cgo" class="base-button" disabled="disabled" type="button">登录</button>'}</div>
  <div id="result"></div>
  <!-- inactive things that must NOT block submit -->
  <div class="captcha-box" style="display:none"><div class="nc-container" id="nc_1_wrapper"><input class="captcha-code" placeholder="验证码"></div></div>
  <div class="slider-verify" style="visibility:hidden;width:300px;height:40px">滑块验证 <span class="slider-btn" style="display:inline-block;width:40px;height:40px">&gt;</span></div>
  <div class="geetest_holder" style="position:absolute;left:-9999px;width:300px;height:40px"></div>
  <div class="aliyun-slider" style="opacity:0;width:300px;height:40px">滑块</div>
  ${captcha ? '<div class="nc-container slider" id="nc_2_wrapper" style="width:300px;height:40px;background:#ddd">请按住滑块，拖动到最右边</div>' : ""}
</div></div>
<script>
// Vue-style: the button only becomes enabled after the framework has seen "input" events, one tick later.
var st = { u: "", p: "" };
var btn = document.getElementById("cgo");
function sync() {
  var ok = st.u !== "" && st.p !== "";
  setTimeout(function () {
    if (ok) { btn.removeAttribute("disabled"); btn.classList.remove("disabled"); }
    else { btn.setAttribute("disabled", "disabled"); btn.classList.add("disabled"); }
  }, 250);
}
document.getElementById("cu").addEventListener("input", function (e) { st.u = e.target.value; sync(); });
document.getElementById("cp").addEventListener("input", function (e) { st.p = e.target.value; sync(); });
btn.addEventListener("click", async function () {
  if (btn.hasAttribute("disabled") || btn.classList.contains("disabled")) return;
  await fetch("/api/login", { method: "POST", body: JSON.stringify({ u: st.u }) });
  document.getElementById("result").textContent = "登录请求已发出";
});
</script>`
    );
  },
  // Real passport.csdn.net login embedded cross-origin (only used by the optional csdn-real scenario).
  "/csdn-real-embed": () =>
    page("csdn-embed", `<h3>blog host page</h3><div class="overlay" style="top:20px"><iframe id="login" src="https://passport.csdn.net/login" width="460" height="640"></iframe></div>`),
  // An ordinary (logged-in) page: search box, subscribe box, comment box, a login modal pre-rendered at
  // opacity 0, and a form parked off-screen. No card may appear until the modal is really opened.
  "/no-login": () =>
    page(
      "no-login",
      `<h3>blog article</h3>
<div role="search"><input id="q" name="q" placeholder="claude 封号规则"><button>搜索</button></div>
<input id="sub" type="email" name="email" placeholder="邮箱订阅"><button>订阅</button>
<input id="nick" name="nickname" placeholder="昵称"><textarea placeholder="写评论"></textarea><button>发表评论</button>
<div id="lm" style="opacity:0;transition:opacity .2s"><input id="lu" name="username" placeholder="手机号/邮箱"><input id="lp" type="password" placeholder="密码"><button id="lb">登录</button></div>
<div style="position:absolute;left:-9999px;top:0"><input name="user"><input type="password" name="pw"><button>登录</button></div>
<button id="openlm" onclick="document.getElementById('lm').style.opacity='1'">打开登录</button>`
    ),
  // An ordinary JeecgBoot-style query form (no password box anywhere). Focusing its text boxes must never open the
  // menu. #login-acu (autocomplete=username, no password box) is the positive control and comes last in the test.
  "/query-form": () =>
    page(
      "query-form",
      `<h3>流程管理</h3>
<form onsubmit="return false" style="display:flex;gap:12px;align-items:center">
  <label>流程名称:<input id="flow-name" name="name" placeholder="请输入流程名称"></label>
  <label>流程编码:<input id="flow-code" name="processCode" placeholder="请输入流程编码"></label>
  <label>用户名:<input id="user-q" name="userName" placeholder="请输入用户名"></label>
  <label>关键词:<input id="kw" name="keyword" placeholder="关键词"></label>
  <label>搜索:<input id="q-search" type="search" name="q" placeholder="搜索"></label>
  <button type="button">查询</button><button type="button">重置</button>
</form>
<textarea placeholder="备注" style="width:300px;height:60px"></textarea>
<h3>账号</h3>
<input id="login-acu" name="x1" autocomplete="username" placeholder="账号">`
    ),
  "/done": () => page("done", "<p>submitted</p>"),

  // ----- bastion host (jump.bastion.localhost): password step, then a 2FA step in the same page -----
  // ?step=2 starts on the 2FA step; ?split=1 uses one box per digit. The 2FA box is type=password (动态口令).
  "/bastion": (h) => {
    const q = new URLSearchParams(h.search);
    const split = q.get("split") === "1";
    // ?phone=1: the 2FA box says only "手机令牌" (an authenticator app), next to a "手机验证码" (SMS) box.
    const phone = q.get("phone") === "1";
    const otpBox = phone
      ? `<input id="otp" name="dyn" placeholder="手机令牌"><input id="sms" name="vc" placeholder="手机验证码">`
      : split
      ? `<div id="digits">${[0, 1, 2, 3, 4, 5].map((k) => `<input class="d" id="d${k}" maxlength="1" inputmode="numeric" style="display:inline-block;width:28px">`).join("")}</div>`
      : `<label for="otp">MFA 动态口令</label><input type="password" id="otp" name="otp_code" placeholder="请输入 6 位动态口令" autocomplete="off">`;
    return page(
      "bastion",
      `<div id="s1" ${q.get("step") === "2" ? 'style="display:none"' : ""}>
  <h3>堡垒机登录</h3>
  <input id="u" placeholder="用户名" autocomplete="username">
  <input id="p" type="password" placeholder="密码">
  <button id="login" type="button">登录</button>
</div>
<div id="s2" ${q.get("step") === "2" ? "" : 'style="display:none"'}>
  <h3>两步验证（MFA）</h3><p>请打开身份验证器 App，输入其中的 6 位验证码</p>
  ${otpBox}
  <button id="resend" type="button">重新发送</button>
  <button id="ok" type="button">确认</button>
</div>
<div id="result"></div>
<script>
document.getElementById("login").onclick = function () {
  if (!document.getElementById("u").value || !document.getElementById("p").value) return;
  document.getElementById("s1").style.display = "none";
  document.getElementById("s2").style.display = "";
};
document.getElementById("resend").onclick = function () { document.getElementById("result").textContent = "WRONG: resend"; };
document.getElementById("ok").onclick = function () {
  var code = ${split ? '[...document.querySelectorAll(".d")].map(function (d) { return d.value; }).join("")' : 'document.getElementById("otp").value'};
  document.getElementById("result").textContent = "MFA:" + code;
};
</script>`,
    );
  },

  // ----- payment pages (shop.paytest.localhost) -----
  // English checkout with autocomplete="cc-*", one MM / YY box, CVC in a password box.
  "/checkout": () =>
    page(
      "checkout",
      `<h3>Checkout</h3><form id="pay" action="/done" method="post">
  <label>Email<input id="em" name="email" autocomplete="email"></label>
  <label>Card number<input id="cn" name="cardnumber" autocomplete="cc-number" placeholder="1234 1234 1234 1234"></label>
  <label>Name on card<input id="ch" name="ccname" autocomplete="cc-name"></label>
  <input id="ce" name="exp-date" placeholder="MM / YY" autocomplete="cc-exp">
  <input id="cv" type="password" name="cvc" placeholder="CVC" autocomplete="cc-csc">
  <button id="paybtn">Pay</button></form>`,
    ),
  // Chinese bind-card page: no autocomplete, labels only, month / year selects, 安全码 in a password box.
  "/checkout-cn": () => {
    const opt = (vals) => vals.map((v) => `<option value="${v}">${v}</option>`).join("");
    const months = Array.from({ length: 12 }, (_, i) => String(i + 1).padStart(2, "0"));
    const years = Array.from({ length: 10 }, (_, i) => String(2026 + i));
    return page(
      "checkout-cn",
      `<h3>绑定银行卡</h3><div class="pay">
  <label for="k">银行卡号</label><input id="k" name="bankCardNo">
  <label for="hn">持卡人</label><input id="hn" name="holderName">
  <label for="m">有效期 月</label><select id="m" name="expMonth"><option value="">月</option>${opt(months)}</select>
  <label for="y">年</label><select id="y" name="expYear"><option value="">年</option>${opt(years)}</select>
  <label for="sc">安全码</label><input id="sc" name="safeCode" type="password" maxlength="3">
  <div id="paybtn" style="cursor:pointer;display:inline-block;padding:8px 20px;background:#2f6fed;color:#fff">确认支付</div>
  <div id="result"></div></div>
<script>document.getElementById("paybtn").onclick = function () { document.getElementById("result").textContent = "PAID"; };</script>`,
    );
  },
  // CVV labelled only "卡背面后三位" (?v=back) or not labelled at all, just maxlength=3 (?v=bare); an SMS-code box nearby.
  "/checkout-cvv": (h) => {
    const bare = new URLSearchParams(h.search).get("v") === "bare";
    return page(
      "checkout-cvv",
      `<h3>信用卡支付</h3><div class="pay">
  <label for="k">信用卡号</label><input id="k" name="cardNo">
  <label for="e">有效期</label><input id="e" name="validDate" placeholder="MM/YY">
  ${bare ? '<input id="c" name="f3" maxlength="3">' : '<label for="c">卡背面后三位</label><input id="c" name="backNum" type="password">'}
  <label for="sms">短信验证码</label><input id="sms" name="smsCode" maxlength="4">
  </div>`,
    );
  },
  // Chinese shipping address: no autocomplete, province / city selects, street in a textarea.
  "/address-cn": () =>
    page(
      "address-cn",
      `<h3>新增收货地址</h3><form id="addr" onsubmit="return false">
  <label for="n">收货人</label><input id="n" name="consignee">
  <label for="t">手机号码</label><input id="t" name="mobile">
  <label for="pv">所在省</label><select id="pv" name="province"><option value="">请选择</option><option value="11">北京</option><option value="31">上海</option></select>
  <label for="ct">城市</label><select id="ct" name="city"><option value="">请选择</option><option value="1101">北京市</option><option value="3101">上海市</option></select>
  <label for="ds">区县</label><input id="ds" name="district">
  <label for="st">详细地址</label><textarea id="st" name="detail"></textarea>
  <label for="pc">邮编</label><input id="pc" name="zip">
  <button id="save">保存</button></form>`,
    ),
  // English checkout with autocomplete="shipping ..." and a country select.
  "/address-en": () =>
    page(
      "address-en",
      `<h3>Shipping</h3><form id="ship" onsubmit="return false">
  <input id="em" type="email" autocomplete="email" placeholder="Email">
  <input id="fn" autocomplete="shipping given-name" placeholder="First name">
  <input id="ln" autocomplete="shipping family-name" placeholder="Last name">
  <select id="co" autocomplete="shipping country"><option value="">Country</option><option value="CN">China</option><option value="US">United States</option></select>
  <input id="a1" autocomplete="shipping address-line1" placeholder="Address">
  <input id="a2" autocomplete="shipping address-line2" placeholder="Apartment, suite, etc.">
  <input id="ci" autocomplete="shipping address-level2" placeholder="City">
  <input id="sp" autocomplete="shipping address-level1" placeholder="State">
  <input id="zp" autocomplete="shipping postal-code" placeholder="ZIP code">
  <input id="ph" type="tel" autocomplete="shipping tel" placeholder="Phone">
  <button>Continue</button></form>`,
    ),
  // A feedback form with 姓名 and 地址 is not an address form.
  "/feedback": () =>
    page(
      "feedback",
      `<h3>意见反馈</h3><form onsubmit="return false"><label for="n">姓名</label><input id="n" name="name">
  <label for="a">地址</label><input id="a" name="address"><label for="c">内容</label><textarea id="c" name="content"></textarea><button>提交</button></form>`,
    ),
  // Checkout with a billing address next to the card (autocomplete "billing …"); the city box is prefilled.
  "/checkout-billing": () =>
    page(
      "checkout-billing",
      `<h3>Payment</h3><form id="pay" onsubmit="return false">
  <input id="cn" autocomplete="cc-number" placeholder="Card number">
  <input id="ce" autocomplete="cc-exp" placeholder="MM / YY">
  <input id="cv" autocomplete="cc-csc" placeholder="CVC">
  <h4>Billing address</h4>
  <input id="b1" autocomplete="billing address-line1" placeholder="Address">
  <input id="bc" autocomplete="billing address-level2" placeholder="City" value="Prefilled City">
  <select id="bs" autocomplete="billing address-level1"><option value="">State</option><option value="CA">California</option><option value="DE">Delaware</option></select>
  <input id="bz" autocomplete="billing postal-code" placeholder="ZIP">
  <select id="bk" autocomplete="billing country"><option value="">Country</option><option value="CN">China</option><option value="US">United States</option></select>
  <input id="bp" type="tel" autocomplete="billing tel" placeholder="Phone">
  <button>Pay</button></form>`,
    ),
  // A checkout whose address / contact section is separate from the card (no form, placeholders only,
  // "City, State" a select filled from the ZIP), as on some US stores.
  "/checkout-sections": (h) => {
    // Every box deep in wrapper divs, as on big stores' checkouts.
    const deep = (x) => "<div><div><div><div><div><div><div><div>" + x + "</div></div></div></div></div></div></div></div>";
    const card = new URLSearchParams(h.search).get("frames")
      ? ["number", "exp", "cvc"].map((k) => `<iframe id="f-${k}" src="http://js.payframe.localhost:${h.port}/pf?f=${k}" style="width:320px;height:46px"></iframe>`).join("")
      : deep(`<input id="cn" placeholder="Card Number">`) + deep(`<input id="ce" placeholder="Expiration MM/YY">`) + deep(`<input id="cv" placeholder="Security Code">`);
    return page(
      "checkout-sections",
      `<main><div class="section"><h3>Payment</h3>${card}</div>
  <div class="section"><h3>Billing Address</h3>
  ${deep('<label>Country/Region<input id="sk" value="United States" readonly></label>')}
  ${deep('<label>First Name<input id="sf" value="Scott"></label>')}
  ${deep('<label>Last Name<input id="sl" value="Lee"></label>')}
  ${deep('<input id="s1" placeholder="Street Address">')}
  ${deep('<input id="s2" placeholder="Apartment, Suite, Building (Optional)">')}
  ${deep(`<input id="sz" placeholder="Zip Code" oninput="var c=document.getElementById('scs');if(this.value==='19801'){c.disabled=false;c.value='Wilmington, DE'}">`)}
  ${deep('<select id="scs" disabled><option value="">City, State</option><option>Wilmington, DE</option></select>')}
  <h3>Contact Information</h3>
  ${deep('<input id="se" type="email" placeholder="Email Address">')}
  ${deep('<input id="sp" type="tel" placeholder="Phone Number">')}</div>
  <button>Place order</button></main>`,
    );
  },
  // Stripe-style: every card box in its own small cross-site iframe.
  "/checkout-frames": (h) => {
    const f = (k) => `<iframe id="f-${k}" src="http://js.payframe.localhost:${h.port}/pf?f=${k}" style="width:320px;height:46px"></iframe>`;
    return page("checkout-frames", `<h3>Pay with card</h3>${f("number")}${f("exp")}${f("cvc")}${f("zip")}<button id="paybtn">Pay</button>`);
  },
  "/pf": (h) => {
    const k = new URLSearchParams(h.search).get("f");
    const box = {
      number: '<input id="x" name="cardnumber" autocomplete="cc-number" placeholder="Card number">',
      exp: '<input id="x" name="exp-date" autocomplete="cc-exp" placeholder="MM / YY">',
      cvc: '<input id="x" name="cvc" autocomplete="cc-csc" placeholder="CVC">',
      zip: '<input id="x" name="postal" autocomplete="billing postal-code" placeholder="ZIP">',
    }[k];
    return `<!doctype html><html><head><meta charset="utf-8"><style>body{margin:4px} input{width:280px;padding:4px}</style></head><body>${box}</body></html>`;
  },

  // ----- passport host (cross-origin iframe) -----
  "/embed-login": () => page("embed", PASSPORT_LOGIN),

  // ----- third-party frame, must never receive creds -----
  "/frame-form": () => page("evil", `<h4>third party</h4>${LOGIN_FORM}`),

  "/vendor/react.js": null, // filled below
};

const server = http.createServer((req, res) => {
  const host = (req.headers.host || "").replace(/:\d+$/, "");
  const url = new URL(req.url, `http://${req.headers.host}`);
  if (url.pathname === "/vendor/react.js") {
    res.writeHead(200, { "content-type": "application/javascript" });
    return res.end(reactBundle());
  }
  if (url.pathname === "/api/login") {
    res.writeHead(200, { "content-type": "application/json" });
    return res.end('{"ok":true}');
  }
  const h = { port: PORT, host, search: url.search };
  const fn = routes[url.pathname];
  if (!fn) {
    res.writeHead(404);
    return res.end("not found");
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  res.end(fn(h));
});
server.listen(PORT, "127.0.0.1", () => console.log("fixtures on", PORT));
