# 100Pass 百密

**中文** · [English](README.en.md) · [日本語](README.ja.md)

**1Password 免费开源的替代品**：本地加密的密码管理器，一个主密码管住你所有的账号。

- **桌面 App**（macOS / Windows）：存密码、搜索、生成强密码、两步验证码、密码检查、导入导出
- **浏览器插件**（Chrome / Edge）：在网页上自动填充，登录后提示保存
- **本地加密**：主密码 + 账户密钥双重派生（Argon2id + HKDF），每个条目单独用 XChaCha20-Poly1305 加密；明文只在解锁时存在于内存

> 当前版本 0.1.21（浏览器插件 0.1.15），还没有经过第三方安全审计。多设备同步还在开发中。

> ✨ 本项目通过 **[Prompt2App](https://prompt2app.dev)** 在线生成：一句话描述想要的软件，AI 自动写出完整工程并打包。想要类似的软件？[一句话生成一个 →](https://prompt2app.dev/create)
> <br/>
> Generated online with **[Prompt2App](https://prompt2app.dev)** — describe the app you want in one sentence and AI builds it.

<!-- guide:start -->
## 使用说明

### 一个主密码，管住所有账号
**记住一个主密码，就够了。** `⌘F` `⌘N` `收藏`

![一个主密码，管住所有账号](screenshots/100pass-main.png)

账号、银行卡、身份信息、安全笔记都存在这里，支持收藏、标签和全文搜索。验证码会自动刷新，复制一下就能用。

1. 在 Mac 上下载 dmg，把 100Pass 拖进「应用程序」；在 Windows 上下载 setup.exe 运行
2. 打开 100Pass，设置主密码，并保存好「应急包」，换电脑时要用
3. 左侧按分类或标签找条目，点开看详情，点「复制」就能用

### 浏览器一键填充
**点一下，账号密码自动填好。** `浏览器插件`

![浏览器一键填充](screenshots/100pass-autofill.png)

打开登录页，点进登录框，就会弹出这个网站存过的账号，选一个就填好。登录成功后，插件会提示你保存或更新密码。

1. 下载浏览器插件 zip，先双击解压成文件夹
2. 在 Chrome 里打开 chrome://extensions（Edge 打开 edge://extensions），开启「开发者模式」，点「加载未打包的扩展程序」，选中解压出来的文件夹
3. 回到 100Pass「设置 → 浏览器插件」，点「连接浏览器」，重启浏览器

### 随机强密码，一键生成
**不用再想密码怎么起。** `生成` `使用这个密码`

![随机强密码，一键生成](screenshots/100pass-generator.png)

新建条目时直接生成强密码，可以调长度，选大写、小写、数字、符号，也可以用单词组合，还能排除容易看混的字符。

1. 点右上角「＋」新建条目
2. 在密码框旁点「生成」，不满意就点「换一个」
3. 满意了点「使用这个密码」，最后保存

### 密码检查
**弱密码、重复密码，一查就出来。** `密码检查`

![密码检查](screenshots/100pass-audit.png)

自动找出弱密码、重复使用的密码和不安全的 http 网址。只在本机检查，不上传任何数据。

1. 左侧「工具」里点「密码检查」
2. 点进有问题的条目，换一个强密码
3. 改完保存，再回来看一眼

## 更多实用功能

| 功能 | 怎么用 | 快捷键 |
|---|---|---|
| 两步验证码 | 存好两步验证密钥后，直接显示 6 位验证码，一键复制。堡垒机等二次验证页面，插件会自动填入。 | `验证码` |
| 指纹解锁 | 在 Mac 上用触控 ID，在 Windows 上用 Windows Hello。输过一次主密码后，之后锁定都可以用指纹打开。 | `触控 ID` `Windows Hello` |
| 银行卡自动填 | 插件能识别付款页的卡号、有效期和安全码，点输入框选卡就能填。只填不付款。 | `银行卡` |
| 从别的软件导入 | 可以导入 Chrome、Edge、1Password、Bitwarden、KeePassXC、Firefox 导出的密码，也可以导入自己整理的账号表：Excel、Word、PDF 里带「名称、账号、密码、网址」表头的表格，或写成「账号：…」「密码：…」的文字。导入前会先预览。 | `导入` |
| 标签管理 | 鼠标移到左侧标签上点「⋯」（或右键），可以重命名、删除标签，所有条目一起改；改成已有的名字会合并成一个。 | `重命名` `删除标签` |
| 自动锁定 | 设置里可以选自动锁定的时间，也可以选「从不」。随时按 ⌘L 手动锁定。 | `锁定` `⌘L` |
| 界面语言和大小 | 设置里可以切换界面语言，也可以调界面大小，快捷键 ⌘+、⌘-、⌘0 同样有效。 | `⌘+` `⌘-` `⌘0` |
| 命令行和 AI 助手 | 用 100pass 命令在终端和脚本里读取账号密码，Claude Code 等 AI 助手也能按需读取。第一次读取时，要在桌面 App 里点「允许」。 | `100pass` |

## 快捷键一览

| 操作 | 快捷键 |
|---|---|
| 搜索 | `⌘F` |
| 新建条目 | `⌘N` |
| 锁定 | `⌘L` |
| 放大 / 缩小界面 | `⌘+` / `⌘-` |
| 恢复默认大小 | `⌘0` |
| 退出（退出时自动锁定） | `⌘Q` |

<!-- guide:end -->

## 架构

```
浏览器插件 (WXT, MV3)
   │  浏览器原生消息 → pass100-native-host（只转发，不持有密钥）
   │  本机通道（macOS: 仅本用户可访问的 Unix socket；Windows: 命名管道）
桌面 App (Tauri 2 + React)
   └─ vault-core (Rust)：密钥、加解密、SQLite 本地库（只存密文）
```

| 目录 | 说明 |
|------|------|
| `crates/vault-core` | 核心：账户密钥、密钥派生、加密、本地库、生成器、TOTP、密码检查、导入 |
| `crates/native-host` | 浏览器原生消息宿主，转发插件请求到桌面 App |
| `apps/desktop` | 桌面 App（Tauri 2） |
| `apps/extension` | 浏览器插件（WXT） |

## 安全要点

- 主密码和账户密钥都不会离开你的电脑；账户密钥保存在系统钥匙串里，并印在应急包上
- 插件拿不到条目列表里的密码；只有当条目网址和当前网页匹配时，桌面 App 才把这一条交给插件填充
- 银行卡不绑定网址（任何商店都能付款）：只在你点了「填充」后，桌面 App 才把这张卡交给页面上有卡号等输入框的那个框架；只填不付款
- 只在用户真实点击时填充；插件界面放在封闭的 Shadow DOM 里
- 复制的密码 30 秒后自动从剪贴板清除；闲置自动锁定

## 开发

需要 Rust（stable）、Node 22+、pnpm。

```bash
cargo test -p vault-core                 # 核心测试
node scripts/build-sidecar.mjs --debug   # 构建插件连接程序

cd apps/desktop && pnpm install && pnpm tauri dev      # 运行桌面 App
cd apps/extension && pnpm install && pnpm build        # 构建插件 → .output/chrome-mv3
```

在 Chrome / Edge 打开 `chrome://extensions`，开启开发者模式，「加载已解压的扩展程序」选 `apps/extension/.output/chrome-mv3`；然后在桌面 App「设置 → 浏览器插件」点「连接浏览器」，重启浏览器。

打包：`cd apps/desktop && pnpm tauri build`（macOS 出 .app / .dmg，Windows 出 .exe / .msi）。推送 `v*` 标签时 GitHub Actions 会自动打包三个平台。

## 许可证

AGPL-3.0
