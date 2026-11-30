import { defineConfig } from "wxt";

// The fixed public key keeps the extension ID stable in development
// (ihaebfmobnipfhaioohlaajnlmbloajm), so the desktop app can allow-list it.
// Store builds get their ID from the store; add that ID to bridge.rs ALLOWED_EXTENSION_IDS.
const DEV_KEY = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEApowjO6HKBpSeIvw1ajKUpWijRb2v1qubZ02Cw97ty7MfYt76k9SBOJUJ2g0naROcNKJmGwHuEE+GL0Hjpv2kIIqYMcG28+59B0c2ISitBSEM4FurTJRsW4gsYlOHoelQhW0lFSZN9DKbiq/obvuvMnQjcPZNc0PHzbfw8i3ezgDbKpbsgLQP8klhzHQXq1EPQ5O3nxMtLIhPv4KtejpKupAvmVsrD2UKWlCOMP+mrbW/Icsp+yv0TWIyLAbpQj96HdhBrjarVzLmCfQpQbAUo4Ihk+B+1fQZv/JIqgkPzuDoxyNvmV67fn/wczPnqc/Gexm+FIQ0jMi5Z5DHJlGG4QIDAQAB";

export default defineConfig({
  manifest: {
    name: "百密 100pass",
    description: "百密密码管理器的浏览器插件：在网页上自动填充和保存密码。需要配合百密桌面 App 使用。",
    version: "0.1.1",
    permissions: ["nativeMessaging", "storage", "activeTab", "tabs"],
    action: { default_title: "百密" },
    // Remove before uploading to a store (stores assign their own key).
    key: DEV_KEY,
  },
});
