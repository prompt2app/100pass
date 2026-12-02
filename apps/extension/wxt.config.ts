import { defineConfig } from "wxt";

// The fixed public key keeps the extension ID stable in development
// (ihaebfmobnipfhaioohlaajnlmbloajm), so the desktop app can allow-list it.
// Store builds get their ID from the store; add that ID to bridge.rs ALLOWED_EXTENSION_IDS.
const DEV_KEY = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEApowjO6HKBpSeIvw1ajKUpWijRb2v1qubZ02Cw97ty7MfYt76k9SBOJUJ2g0naROcNKJmGwHuEE+GL0Hjpv2kIIqYMcG28+59B0c2ISitBSEM4FurTJRsW4gsYlOHoelQhW0lFSZN9DKbiq/obvuvMnQjcPZNc0PHzbfw8i3ezgDbKpbsgLQP8klhzHQXq1EPQ5O3nxMtLIhPv4KtejpKupAvmVsrD2UKWlCOMP+mrbW/Icsp+yv0TWIyLAbpQj96HdhBrjarVzLmCfQpQbAUo4Ihk+B+1fQZv/JIqgkPzuDoxyNvmV67fn/wczPnqc/Gexm+FIQ0jMi5Z5DHJlGG4QIDAQAB";

export default defineConfig({
  manifest: {
    name: "100Pass",
    description: "100Pass 密码管理器的浏览器插件：在网页上自动填充和保存密码。需要配合 100Pass 桌面 App 使用。",
    version: "0.1.8",
    permissions: ["nativeMessaging", "storage", "activeTab", "tabs"],
    action: { default_title: "100Pass" },
    // Stores refuse a "key" and assign their own ID: `pnpm zip:store` builds without it.
    ...(process.env.STORE ? {} : { key: DEV_KEY }),
  },
});
