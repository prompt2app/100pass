// Build the native-messaging host and place it where Tauri's `externalBin` expects it:
// apps/desktop/src-tauri/binaries/pass100-native-host-<target-triple>[.exe]
import { execSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const hostTriple = execSync("rustc -vV").toString().match(/host: (\S+)/)[1];
const triple = process.env.TAURI_ENV_TARGET_TRIPLE || hostTriple;
const release = process.argv.includes("--debug") ? false : true;
const ext = triple.includes("windows") ? ".exe" : "";

const args = ["build", "-p", "pass100-native-host", release ? "--release" : "", triple !== hostTriple ? `--target ${triple}` : ""];
console.log(`building native host for ${triple}`);
// Cross-building Windows from macOS/Linux needs cargo-xwin (MSVC headers + lld-link).
const cargo = triple.includes("windows-msvc") && !hostTriple.includes("windows") ? "cargo xwin" : "cargo";
execSync(`${cargo} ${args.filter(Boolean).join(" ")}`, { cwd: root, stdio: "inherit" });

const profile = release ? "release" : "debug";
const built = join(root, "target.noindex", triple !== hostTriple ? triple : "", profile, `pass100-native-host${ext}`);
const outDir = join(root, "apps/desktop/src-tauri/binaries");
mkdirSync(outDir, { recursive: true });
copyFileSync(built, join(outDir, `pass100-native-host-${triple}${ext}`));
console.log("native host ready");
