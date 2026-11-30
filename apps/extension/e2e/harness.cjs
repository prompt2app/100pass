// Shared launcher for the 百密 autofill e2e harness.
// Everything runs under a throwaway HOME: the mock desktop bridge, the native-messaging manifest
// and the Chromium profile all live there. The user's real vault and real browser profile are never touched.
// Requires playwright-core (installed outside the repo, see e2e/README in run.cjs header).
const { chromium } = require("playwright-core");
const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const EXT_DIR = path.join(__dirname, "../.output/chrome-mv3");
const EXT_ID = "ihaebfmobnipfhaioohlaajnlmbloajm"; // fixed by the "key" in wxt.config.ts
// The cargo target dir is "target" or "target.noindex" depending on the machine setup.
const NATIVE_HOST_BIN =
  process.env.NATIVE_HOST_BIN ||
  ["target", "target.noindex"].map((d) => path.join(__dirname, "../../..", d, "debug/pass100-native-host")).find((p) => fs.existsSync(p)) ||
  path.join(__dirname, "../../../target/debug/pass100-native-host");
const CHROME = path.join(
  os.homedir(),
  "Library/Caches/ms-playwright/chromium-1255/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
);
const FIXTURE_PORT = Number(process.env.FIXTURE_PORT || 8790);
const HOST = "blog.pass100test.localhost";

function waitForLine(proc, re, ms = 10000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout waiting for " + re)), ms);
    proc.stdout.on("data", (d) => {
      if (re.test(d.toString())) {
        clearTimeout(t);
        resolve();
      }
    });
    proc.stderr.on("data", (d) => process.env.HARNESS_DEBUG && process.stderr.write(d));
  });
}

async function startEnv({ locked = false } = {}) {
  // Short path on purpose: AF_UNIX socket paths are limited to ~104 bytes and os.tmpdir() is under /var/folders.
  const home = fs.mkdtempSync("/tmp/p100e2e-");
  const userData = path.join(home, "chrome-profile");
  const logFile = path.join(home, "mock-desktop.log");
  const env = { ...process.env, HOME: home, MOCK_LOCKED: locked ? "1" : "0" };

  const mock = spawn("python3", ["-I", path.join(__dirname, "mock-desktop.py"), logFile], { env });
  await waitForLine(mock, /listening/);

  const fixtures = spawn("node", [path.join(__dirname, "fixtures-server.cjs"), String(FIXTURE_PORT)], { env });
  await waitForLine(fixtures, /fixtures on/);

  // Native-messaging manifest for the throwaway profile. Chrome reads <user-data-dir>/NativeMessagingHosts.
  const nmDir = path.join(userData, "NativeMessagingHosts");
  fs.mkdirSync(nmDir, { recursive: true });
  fs.writeFileSync(
    path.join(nmDir, "com.pass100.native.json"),
    JSON.stringify(
      {
        name: "com.pass100.native",
        description: "e2e test host",
        path: NATIVE_HOST_BIN,
        type: "stdio",
        allowed_origins: [`chrome-extension://${EXT_ID}/`],
      },
      null,
      2,
    ),
  );

  const context = await chromium.launchPersistentContext(userData, {
    executablePath: CHROME,
    headless: true,
    env,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: [
      `--disable-extensions-except=${EXT_DIR}`,
      `--load-extension=${EXT_DIR}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--remote-debugging-port=0",
    ],
    viewport: { width: 1200, height: 800 },
  });

  let [sw] = context.serviceWorkers();
  if (!sw) sw = await context.waitForEvent("serviceworker", { timeout: 15000 });
  const extId = new URL(sw.url()).host;
  if (extId !== EXT_ID) throw new Error(`unexpected extension id ${extId}`);

  const close = async () => {
    await context.close().catch(() => {});
    mock.kill();
    fixtures.kill();
    if (!process.env.KEEP_HOME) fs.rmSync(home, { recursive: true, force: true });
  };
  return { context, extId, logFile, home, userData, close, base: `http://${HOST}:${FIXTURE_PORT}`, fixtureHost: HOST };
}

function readLog(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs
    .readFileSync(logFile, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

module.exports = { startEnv, readLog, EXT_ID, FIXTURE_PORT, HOST };
