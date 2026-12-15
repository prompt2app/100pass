// Interface language for the extension: 中文 / English / 日本語.
//
// Which language is used:
//  - the desktop app's language, when it is connected (it sends "lang" in its status reply, and the
//    background stores it in chrome.storage.local); older desktop apps send no "lang", so the browser is used;
//  - otherwise the browser's UI language (chrome.i18n.getUILanguage()), with English for other languages.
//
// Every table has the same keys (the type checks it), so a missing translation is a compile error.

export type Lang = "zh" | "en" | "ja";

/** chrome.storage.local key where the background keeps the desktop app's language ("zh" | "en" | "ja"). */
export const DESKTOP_LANG_KEY = "desktopLang";

const zh = {
  "common.copy": "复制",
  "common.brandName": "100Pass 百密",
  "common.untitled": "（无标题）",
  "common.unlock": "解锁",
  "common.lockedTitle": "100Pass 已锁定",
  "common.fillCode": "填验证码",
  "common.fillOnly": "只填充",
  "common.login": "登录",
  "common.verify": "验证",
  "fields.username": "用户名",
  "fields.password": "密码",
  "fields.website": "网站",

  "popup.generator": "密码生成器",
  "popup.gen.length": "长度 {n}",
  "popup.gen.uppercase": "大写",
  "popup.gen.lowercase": "小写",
  "popup.gen.digits": "数字",
  "popup.gen.symbols": "符号",
  "popup.gen.avoidAmbiguous": "排除易混字符",
  "popup.gen.symbolsLabel": "可用符号",
  "popup.gen.excludeLabel": "不使用的字符",
  "popup.gen.symbolsHint": "默认 {symbols}",
  "popup.gen.excludeHint": "例如 {}[]<>",
  "popup.gen.reset": "恢复默认",
  "popup.gen.regenerate": "换一个",
  "popup.gen.failed": "生成失败",
  "popup.gen.noCharset": "至少要有一种可用字符",
  "popup.copied": "已复制",
  "popup.copiedField": "已复制{field}，30 秒后清除",
  "popup.copyFailed": "复制失败",
  "popup.fillFailed": "填充失败",
  "popup.clickToCopy": "点击复制",
  "popup.notes": "备注",
  "popup.showField": "显示",
  "popup.hideField": "隐藏",
  "popup.copiedText": "已复制，30 秒后清除",
  "popup.showPassword": "显示密码",
  "popup.hidePassword": "隐藏密码",
  "popup.revealFailed": "无法显示密码，请把桌面版更新到最新版本",
  "popup.nonLoginHint": "这类条目请在桌面 App 里查看。",
  "popup.openSite": "打开网站",
  "popup.updateAvailable": "插件有新版本 {latest}（当前 {mine}）",
  "popup.download": "下载新版插件",
  "popup.skip": "跳过",
  "popup.mutedHere": "这里已设为不提示{what}（{site}）",
  "popup.mutedLogin": "登录",
  "popup.mutedSave": "保存密码",
  "popup.mutedBoth": "登录和保存密码",
  "popup.unmute": "恢复提示",
  "popup.unmuted": "已恢复提示",
  "popup.updateHow": "下载后解压，替换原来的插件文件夹，再到浏览器的扩展程序页面对 100Pass 点「重新加载」。",
  "popup.notConnected": "未连接",
  "popup.notSetUp": "未设置",
  "popup.lockedState": "🔒 已锁定",
  "popup.appNotRunning": "100Pass 桌面 App 没有运行。",
  "popup.connectHelp": "还没连上 100Pass 桌面 App。请先安装并打开桌面 App，在「设置 → 浏览器插件」里点「连接浏览器」，然后重启浏览器。",
  "popup.createAccount": "请先在 100Pass 桌面 App 里创建账户。",
  "popup.lockedMessage": "100Pass 已锁定。请在桌面 App 里输入主密码解锁。",
  "popup.openToUnlock": "打开 100Pass 解锁",
  "popup.openApp": "打开 100Pass",
  "popup.feedback": "反馈问题",
  "feedback.title": "反馈问题 · 100Pass 百密",
  "popup.searchPlaceholder": "搜索 100Pass",
  "popup.groupThisSite": "当前网站",
  "popup.groupAll": "所有条目",
  "popup.groupResults": "搜索结果",
  "popup.noResults": "没有找到",

  "content.updated": "100Pass 插件已更新，请刷新页面后再试",
  "content.logo": "百",
  "content.unlockToLogin": "解锁后即可自动登录",
  "content.clickToUnlock": "点击打开桌面 App 解锁",
  "content.pickOtp": "100Pass · 选择要填入验证码的账号",
  "content.pickLogin": "100Pass · 选择要填充的账号",
  "content.codeFor": "验证码 · {user}",
  "content.codeButton": "验证码",
  "content.codeButtonTitle": "在这个输入框填入两步验证码",
  "content.otpFor": "两步验证码 · {user}",
  "content.filled": "已填充",
  "content.submitted": "已提交",
  "content.loggedIn": "已登录",
  "content.otherAccounts": "其他账号 ▾",
  "content.mutedToast": "好的，这个页面以后不再弹登录卡片（登录页照常提示）。想恢复：点浏览器右上角的 100Pass 图标 →「恢复提示」",
  "content.closeTitle": "关闭，以后这个页面不再提示（可在插件弹窗里恢复）",
  "content.hintNoTotp": "这个账号没有设置两步验证（验证码）",
  "content.hintNoCodeField": "没找到验证码输入框，请先点一下验证码输入框",
  "content.hintCodeFilled": "已填好验证码，请手动点击确认",
  "content.hintUsernameFilled": "已填好用户名，请手动继续",
  "content.hintEnterPassword": "请输入密码后点登录",
  "content.hintCaptcha": "已填好，请完成验证后点登录",
  "content.hintClickLogin": "已填好，请手动点击页面上的登录",
  "content.pickCard": "100Pass · 选择要填充的银行卡",
  "content.otherCards": "其他卡 ▾",
  "content.hintCardFilled": "已填好银行卡信息，请核对后自己点支付",
  "content.hintNoCardField": "没找到银行卡输入框，请先点一下卡号输入框",
  "fields.cardNumber": "卡号",
  "fields.cvv": "安全码",
  "popup.groupCards": "银行卡",
  "popup.groupAddresses": "地址",
  "popup.fillCard": "填充",
  "popup.cardHint": "在付款页面点「填充」，卡号、有效期、持卡人和安全码会一起填好。",
  "content.pickAddress": "100Pass · 选择要填入的地址",
  "content.hintAddressFilled": "已填好地址，请核对",
  "content.hintNoAddressField": "没找到地址输入框，请先点一下地址输入框",
  "popup.addressHint": "在填写收货地址的页面点「填充」，收货人、电话、省市区、详细地址和邮编会一起填好。",

  "save.updateTitle": "更新 100Pass 里的密码？",
  "save.saveTitle": "保存到 100Pass？",
  "save.noUsername": "（无用户名）",
  "save.lockedQueued": "100Pass 已锁定，先暂存，解锁后自动保存",
  "save.noUpdate": "不更新",
  "save.noSave": "不保存",
  "save.mutedToast": "好的，这个网址以后不再询问保存密码。想恢复：点浏览器右上角的 100Pass 图标 →「恢复提示」",
  "save.update": "更新",
  "save.save": "保存",
  "save.queued": "已暂存，解锁 100Pass 后自动保存",
  "save.saved": "已保存到 100Pass",
  "save.lockedRetry": "100Pass 已锁定，请先解锁再保存",
  "save.failed": "保存失败",
} as const;

export type Key = keyof typeof zh;

const en: Record<Key, string> = {
  "common.copy": "Copy",
  "common.brandName": "100Pass",
  "common.untitled": "(Untitled)",
  "common.unlock": "Unlock",
  "common.lockedTitle": "100Pass is locked",
  "common.fillCode": "Fill code",
  "common.fillOnly": "Fill only",
  "common.login": "Log in",
  "common.verify": "Verify",
  "fields.username": "Username",
  "fields.password": "Password",
  "fields.website": "Website",

  "popup.generator": "Password generator",
  "popup.gen.length": "Length {n}",
  "popup.gen.uppercase": "Uppercase",
  "popup.gen.lowercase": "Lowercase",
  "popup.gen.digits": "Digits",
  "popup.gen.symbols": "Symbols",
  "popup.gen.avoidAmbiguous": "Avoid ambiguous characters",
  "popup.gen.symbolsLabel": "Allowed symbols",
  "popup.gen.excludeLabel": "Excluded characters",
  "popup.gen.symbolsHint": "Default {symbols}",
  "popup.gen.excludeHint": "e.g. {}[]<>",
  "popup.gen.reset": "Restore defaults",
  "popup.gen.regenerate": "Regenerate",
  "popup.gen.failed": "Couldn't generate a password",
  "popup.gen.noCharset": "Choose at least one character type",
  "popup.copied": "Copied",
  "popup.copiedField": "{field} copied. It will be cleared in 30 seconds.",
  "popup.copyFailed": "Copy failed",
  "popup.fillFailed": "Fill failed",
  "popup.clickToCopy": "Click to copy",
  "popup.notes": "Notes",
  "popup.showField": "Show",
  "popup.hideField": "Hide",
  "popup.copiedText": "Copied. It will be cleared in 30 seconds.",
  "popup.showPassword": "Show password",
  "popup.hidePassword": "Hide password",
  "popup.revealFailed": "Can't show the password. Please update the desktop app to the latest version.",
  "popup.nonLoginHint": "View this item in the 100Pass desktop app.",
  "popup.openSite": "Open website",
  "popup.updateAvailable": "A new extension version {latest} is available (you have {mine}).",
  "popup.download": "Download new version",
  "popup.skip": "Skip",
  "popup.mutedHere": "{what} prompts are turned off here ({site})",
  "popup.mutedLogin": "login",
  "popup.mutedSave": "save-password",
  "popup.mutedBoth": "login and save-password",
  "popup.unmute": "Turn back on",
  "popup.unmuted": "Prompts turned back on",
  "popup.updateHow": "Unzip it over the old extension folder, then click Reload for 100Pass on the browser's extensions page.",
  "popup.notConnected": "Not connected",
  "popup.notSetUp": "Not set up",
  "popup.lockedState": "🔒 Locked",
  "popup.appNotRunning": "The 100Pass desktop app is not running.",
  "popup.connectHelp": "Not connected to the 100Pass desktop app. Install and open the app, click \"Connect browser\" under Settings → Browser extension, then restart your browser.",
  "popup.createAccount": "Create an account in the 100Pass desktop app first.",
  "popup.lockedMessage": "100Pass is locked. Enter your master password in the desktop app to unlock it.",
  "popup.openToUnlock": "Open 100Pass to unlock",
  "popup.openApp": "Open 100Pass",
  "popup.feedback": "Send feedback",
  "feedback.title": "Send feedback · 100Pass",
  "popup.searchPlaceholder": "Search 100Pass",
  "popup.groupThisSite": "This site",
  "popup.groupAll": "All items",
  "popup.groupResults": "Search results",
  "popup.noResults": "No results",

  "content.updated": "100Pass was updated. Reload the page and try again.",
  "content.logo": "1",
  "content.unlockToLogin": "Unlock to sign in automatically",
  "content.clickToUnlock": "Click to open the desktop app and unlock",
  "content.pickOtp": "100Pass · Choose the account to fill the code for",
  "content.pickLogin": "100Pass · Choose the account to fill",
  "content.codeFor": "Code · {user}",
  "content.codeButton": "Code",
  "content.codeButtonTitle": "Fill the two-step code into this field",
  "content.otpFor": "Two-step code · {user}",
  "content.filled": "Filled",
  "content.submitted": "Submitted",
  "content.loggedIn": "Logged in",
  "content.otherAccounts": "Other accounts ▾",
  "content.mutedToast": "OK, this page won't show the login card again (login pages still will). To undo: click the 100Pass icon in the toolbar → \"Turn back on\"",
  "content.closeTitle": "Close and stop prompting on this page (turn back on in the extension popup)",
  "content.hintNoTotp": "This account has no two-step verification code set up.",
  "content.hintNoCodeField": "No code field found. Click the code field first.",
  "content.hintCodeFilled": "Code filled in. Click Confirm yourself.",
  "content.hintUsernameFilled": "Username filled in. Continue manually.",
  "content.hintEnterPassword": "Enter your password, then click Log in.",
  "content.hintCaptcha": "Filled in. Complete the verification, then click Log in.",
  "content.hintClickLogin": "Filled in. Click Log in on the page yourself.",
  "content.pickCard": "100Pass · Choose the card to fill",
  "content.otherCards": "Other cards ▾",
  "content.hintCardFilled": "Card details filled in. Check them, then pay yourself.",
  "content.hintNoCardField": "No card field found. Click the card number field first.",
  "fields.cardNumber": "Card number",
  "fields.cvv": "Security code",
  "popup.groupCards": "Cards",
  "popup.groupAddresses": "Addresses",
  "popup.fillCard": "Fill",
  "popup.cardHint": "On a checkout page, click Fill to enter the number, expiry, cardholder and security code at once.",
  "content.pickAddress": "100Pass · Choose the address to fill",
  "content.hintAddressFilled": "Address filled in. Please check it.",
  "content.hintNoAddressField": "No address field found. Click an address field first.",
  "popup.addressHint": "On a page that asks for a shipping address, click Fill to enter the name, phone, region, street and postal code at once.",

  "save.updateTitle": "Update the password in 100Pass?",
  "save.saveTitle": "Save to 100Pass?",
  "save.noUsername": "(No username)",
  "save.lockedQueued": "100Pass is locked. Held for now and saved after you unlock it.",
  "save.noUpdate": "Don't update",
  "save.noSave": "Don't save",
  "save.mutedToast": "OK, this site won't ask to save passwords again. To undo: click the 100Pass icon in the toolbar → \"Turn back on\"",
  "save.update": "Update",
  "save.save": "Save",
  "save.queued": "Saved for later. It will be saved after you unlock 100Pass.",
  "save.saved": "Saved to 100Pass",
  "save.lockedRetry": "100Pass is locked. Unlock it before saving.",
  "save.failed": "Save failed",
};

const ja: Record<Key, string> = {
  "common.copy": "コピー",
  "common.brandName": "100Pass",
  "common.untitled": "（無題）",
  "common.unlock": "ロック解除",
  "common.lockedTitle": "100Pass はロックされています",
  "common.fillCode": "コードを入力",
  "common.fillOnly": "入力のみ",
  "common.login": "ログイン",
  "common.verify": "確認",
  "fields.username": "ユーザー名",
  "fields.password": "パスワード",
  "fields.website": "ウェブサイト",

  "popup.generator": "パスワード生成",
  "popup.gen.length": "長さ {n}",
  "popup.gen.uppercase": "大文字",
  "popup.gen.lowercase": "小文字",
  "popup.gen.digits": "数字",
  "popup.gen.symbols": "記号",
  "popup.gen.avoidAmbiguous": "紛らわしい文字を除く",
  "popup.gen.symbolsLabel": "使用できる記号",
  "popup.gen.excludeLabel": "使用しない文字",
  "popup.gen.symbolsHint": "既定値 {symbols}",
  "popup.gen.excludeHint": "例：{}[]<>",
  "popup.gen.reset": "既定値に戻す",
  "popup.gen.regenerate": "再生成",
  "popup.gen.failed": "生成に失敗しました",
  "popup.gen.noCharset": "文字の種類を 1 つ以上選択してください",
  "popup.copied": "コピーしました",
  "popup.copiedField": "{field}をコピーしました。30 秒後に消去されます。",
  "popup.copyFailed": "コピーに失敗しました",
  "popup.fillFailed": "入力に失敗しました",
  "popup.clickToCopy": "クリックでコピー",
  "popup.notes": "メモ",
  "popup.showField": "表示",
  "popup.hideField": "隠す",
  "popup.copiedText": "コピーしました。30 秒後に消去されます。",
  "popup.showPassword": "パスワードを表示",
  "popup.hidePassword": "パスワードを隠す",
  "popup.revealFailed": "パスワードを表示できません。デスクトップアプリを最新版に更新してください。",
  "popup.nonLoginHint": "この項目は 100Pass デスクトップアプリで確認してください。",
  "popup.openSite": "サイトを開く",
  "popup.updateAvailable": "拡張機能の新しいバージョン {latest} があります（現在 {mine}）",
  "popup.download": "新しいバージョンをダウンロード",
  "popup.skip": "スキップ",
  "popup.mutedHere": "ここでは{what}の提案をオフにしています（{site}）",
  "popup.mutedLogin": "ログイン",
  "popup.mutedSave": "パスワード保存",
  "popup.mutedBoth": "ログインとパスワード保存",
  "popup.unmute": "元に戻す",
  "popup.unmuted": "提案をオンに戻しました",
  "popup.updateHow": "展開して元の拡張機能フォルダを置き換え、ブラウザの拡張機能ページで 100Pass の「再読み込み」をクリックしてください。",
  "popup.notConnected": "未接続",
  "popup.notSetUp": "未設定",
  "popup.lockedState": "🔒 ロック中",
  "popup.appNotRunning": "100Pass デスクトップアプリが起動していません。",
  "popup.connectHelp": "100Pass デスクトップアプリに接続できていません。アプリをインストールして起動し、「設定 → ブラウザ拡張機能」で「ブラウザに接続」を押してから、ブラウザを再起動してください。",
  "popup.createAccount": "先に 100Pass デスクトップアプリでアカウントを作成してください。",
  "popup.lockedMessage": "100Pass はロックされています。デスクトップアプリでマスターパスワードを入力してロックを解除してください。",
  "popup.openToUnlock": "100Pass を開いてロック解除",
  "popup.openApp": "100Pass を開く",
  "popup.feedback": "フィードバック",
  "feedback.title": "フィードバック · 100Pass",
  "popup.searchPlaceholder": "100Pass を検索",
  "popup.groupThisSite": "このサイト",
  "popup.groupAll": "すべてのアイテム",
  "popup.groupResults": "検索結果",
  "popup.noResults": "見つかりません",

  "content.updated": "100Pass が更新されました。ページを再読み込みしてからもう一度お試しください。",
  "content.logo": "1",
  "content.unlockToLogin": "ロック解除すると自動でログインできます",
  "content.clickToUnlock": "クリックしてデスクトップアプリを開き、ロックを解除",
  "content.pickOtp": "100Pass · コードを入力するアカウントを選択",
  "content.pickLogin": "100Pass · 入力するアカウントを選択",
  "content.codeFor": "コード · {user}",
  "content.codeButton": "コード",
  "content.codeButtonTitle": "このフィールドに二段階認証コードを入力",
  "content.otpFor": "二段階認証コード · {user}",
  "content.filled": "入力しました",
  "content.submitted": "送信しました",
  "content.loggedIn": "ログインしました",
  "content.otherAccounts": "他のアカウント ▾",
  "content.mutedToast": "このページでは今後ログインカードを表示しません（ログインページでは表示します）。元に戻すには：ツールバーの 100Pass アイコン →「元に戻す」",
  "content.closeTitle": "閉じて、今後このページでは表示しない（拡張機能のポップアップで元に戻せます）",
  "content.hintNoTotp": "このアカウントには二段階認証コードが設定されていません。",
  "content.hintNoCodeField": "コード入力欄が見つかりません。先にコード入力欄をクリックしてください。",
  "content.hintCodeFilled": "コードを入力しました。確認ボタンを手動で押してください。",
  "content.hintUsernameFilled": "ユーザー名を入力しました。手動で次に進んでください。",
  "content.hintEnterPassword": "パスワードを入力してからログインを押してください。",
  "content.hintCaptcha": "入力しました。認証を完了してからログインを押してください。",
  "content.hintClickLogin": "入力しました。ページのログインボタンを手動で押してください。",
  "content.pickCard": "100Pass · 入力するカードを選択",
  "content.otherCards": "他のカード ▾",
  "content.hintCardFilled": "カード情報を入力しました。内容を確認してから、ご自身で支払いを完了してください。",
  "content.hintNoCardField": "カード入力欄が見つかりません。先にカード番号の欄をクリックしてください。",
  "fields.cardNumber": "カード番号",
  "fields.cvv": "セキュリティコード",
  "popup.groupCards": "カード",
  "popup.groupAddresses": "住所",
  "popup.fillCard": "入力",
  "popup.cardHint": "支払いページで「入力」を押すと、カード番号・有効期限・名義人・セキュリティコードをまとめて入力します。",
  "content.pickAddress": "100Pass · 入力する住所を選択",
  "content.hintAddressFilled": "住所を入力しました。内容をご確認ください。",
  "content.hintNoAddressField": "住所の入力欄が見つかりません。先に住所の欄をクリックしてください。",
  "popup.addressHint": "配送先住所を入力するページで「入力」を押すと、氏名・電話番号・都道府県・市区町村・番地・郵便番号をまとめて入力します。",

  "save.updateTitle": "100Pass のパスワードを更新しますか？",
  "save.saveTitle": "100Pass に保存しますか？",
  "save.noUsername": "（ユーザー名なし）",
  "save.lockedQueued": "100Pass はロックされています。一時保存され、ロック解除後に自動で保存されます。",
  "save.noUpdate": "更新しない",
  "save.noSave": "保存しない",
  "save.mutedToast": "このサイトでは今後パスワード保存を提案しません。元に戻すには：ツールバーの 100Pass アイコン →「元に戻す」",
  "save.update": "更新",
  "save.save": "保存",
  "save.queued": "一時保存しました。100Pass のロック解除後に自動保存されます。",
  "save.saved": "100Pass に保存しました",
  "save.lockedRetry": "100Pass はロックされています。保存する前にロックを解除してください。",
  "save.failed": "保存に失敗しました",
};

const TABLES: Record<Lang, Record<Key, string>> = { zh, en, ja };

/** "zh-CN", "zh", "ja_JP", "en-US", or the desktop's "zh" / "en" / "ja" -> one of the three. Others get English. */
export function langFromTag(tag: unknown): Lang {
  const s = typeof tag === "string" ? tag.trim().toLowerCase() : "";
  if (s.startsWith("zh")) return "zh";
  if (s.startsWith("ja")) return "ja";
  return "en";
}

/** The browser's UI language. */
export function browserLang(): Lang {
  try {
    return langFromTag(chrome.i18n.getUILanguage());
  } catch {
    return "en";
  }
}

let current: Lang = browserLang();

export function getLang(): Lang {
  return current;
}

/** Load the language to use: the desktop app's (if it was connected last time), else the browser's. */
export async function loadLang(): Promise<Lang> {
  // Never throws: a content script can be cut off from the extension ("context invalidated").
  let d: unknown;
  try {
    d = (await chrome.storage.local.get(DESKTOP_LANG_KEY))[DESKTOP_LANG_KEY];
  } catch {
    d = undefined;
  }
  current = typeof d === "string" ? langFromTag(d) : browserLang();
  return current;
}

let watching = false;
/** Keep the language up to date when the background learns a new desktop language. Call once per context. */
export function watchLang() {
  if (watching) return;
  watching = true;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && DESKTOP_LANG_KEY in changes) void loadLang();
  });
}

/** Remember the desktop app's language (its code, "zh" | "en" | "ja"), or forget it when the desktop app is unavailable or old. */
export async function setDesktopLang(code: unknown): Promise<void> {
  if (typeof code === "string") await chrome.storage.local.set({ [DESKTOP_LANG_KEY]: code });
  else await chrome.storage.local.remove(DESKTOP_LANG_KEY);
}

/** Text for `key` in the current language. `{name}` placeholders are filled from `vars`. */
export function t(key: Key, vars?: Record<string, string | number>): string {
  let s = TABLES[current][key];
  if (vars) s = s.replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? String(vars[k]) : m));
  return s;
}
