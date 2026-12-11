import { defineConfig } from "wxt";

// This file runs in Node (not in the extension), so read the build environment directly.
declare const process: { env: Record<string, string | undefined> };

// The fixed public key keeps the extension ID stable in development
// (ihaebfmobnipfhaioohlaajnlmbloajm), so the desktop app can allow-list it.
// Store builds get their ID from the store; add that ID to bridge.rs ALLOWED_EXTENSION_IDS.
const DEV_KEY = "MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEApowjO6HKBpSeIvw1ajKUpWijRb2v1qubZ02Cw97ty7MfYt76k9SBOJUJ2g0naROcNKJmGwHuEE+GL0Hjpv2kIIqYMcG28+59B0c2ISitBSEM4FurTJRsW4gsYlOHoelQhW0lFSZN9DKbiq/obvuvMnQjcPZNc0PHzbfw8i3ezgDbKpbsgLQP8klhzHQXq1EPQ5O3nxMtLIhPv4KtejpKupAvmVsrD2UKWlCOMP+mrbW/Icsp+yv0TWIyLAbpQj96HdhBrjarVzLmCfQpQbAUo4Ihk+B+1fQZv/JIqgkPzuDoxyNvmV67fn/wczPnqc/Gexm+FIQ0jMi5Z5DHJlGG4QIDAQAB";

export default defineConfig({
  manifest: {
    // Name and description come from public/_locales (zh_CN, en, ja); the browser picks the matching one.
    default_locale: "en",
    name: "__MSG_extName__",
    description: "__MSG_extDescription__",
    version: "0.1.15",
    // "alarms": the once-a-day new-version check (no install prompt). Reading the version file on
    // prompt2app.dev needs no extra host permission: the content script's <all_urls> already covers it.
    // Store builds leave "alarms" out: the store updates them, so they never run the daily check.
    permissions: ["nativeMessaging", "storage", "activeTab", "tabs", ...(process.env.STORE ? [] : ["alarms"])],
    action: { default_title: "100Pass" },
    // Stores refuse a "key" and assign their own ID: `pnpm zip:store` builds without it.
    ...(process.env.STORE ? {} : { key: DEV_KEY }),
  },
});
