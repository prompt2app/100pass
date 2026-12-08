# 百密 100pass

**中文** · [English](README.en.md) · [日本語](README.ja.md)

**1Password 免费开源的替代品**：本地加密的密码管理器，一个主密码管住你所有的账号。

- **桌面 App**（macOS / Windows）：存密码、搜索、生成强密码、两步验证码、密码检查、导入导出
- **浏览器插件**（Chrome / Edge）：在网页上自动填充，登录后提示保存
- **本地加密**：主密码 + 账户密钥双重派生（Argon2id + HKDF），每个条目单独用 XChaCha20-Poly1305 加密；明文只在解锁时存在于内存

> 当前版本 0.1.16（浏览器插件 0.1.12），是开发预览版，还没有经过第三方安全审计。多设备同步还在开发中。

> ✨ 本项目通过 **[Prompt2App](https://prompt2app.dev)** 在线生成：一句话描述想要的软件，AI 自动写出完整工程并打包。想要类似的软件？[一句话生成一个 →](https://prompt2app.dev/create)
> <br/>
> Generated online with **[Prompt2App](https://prompt2app.dev)** — describe the app you want in one sentence and AI builds it.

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
