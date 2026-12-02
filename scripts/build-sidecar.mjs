// Build the sidecar programs and place them where Tauri's `externalBin` expects them:
// apps/desktop/src-tauri/binaries/<name>-<target-triple>[.exe]
//   pass100-native-host  browser extension bridge
//   pass100-cli          the `100pass` command-line tool
import { execSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const hostTriple = execSync("rustc -vV").toString().match(/host: (\S+)/)[1];
const triple = process.env.TAURI_ENV_TARGET_TRIPLE || hostTriple;
const release = process.argv.includes("--debug") ? false : true;
const ext = triple.includes("windows") ? ".exe" : "";

const args = ["build", "-p", "pass100-native-host", "-p", "pass100-cli", release ? "--release" : "", triple !== hostTriple ? `--target ${triple}` : ""];
console.log(`building native host and CLI for ${triple}`);
// Cross-building Windows from macOS/Linux needs cargo-xwin (MSVC headers + lld-link).
const cargo = triple.includes("windows-msvc") && !hostTriple.includes("windows") ? "cargo xwin" : "cargo";
execSync(`${cargo} ${args.filter(Boolean).join(" ")}`, { cwd: root, stdio: "inherit" });

const profile = release ? "release" : "debug";
const outDir = join(root, "apps/desktop/src-tauri/binaries");
mkdirSync(outDir, { recursive: true });
for (const name of ["pass100-native-host", "pass100-cli"]) {
  const built = join(root, "target.noindex", triple !== hostTriple ? triple : "", profile, `${name}${ext}`);
  copyFileSync(built, join(outDir, `${name}-${triple}${ext}`));
}
console.log("sidecars ready");
