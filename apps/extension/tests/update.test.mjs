// Unit tests for utils/update.ts. Run: pnpm test (Node 23.6+ reads the .ts file directly).
import { test } from "node:test";
import assert from "node:assert/strict";
import { newer, extensionUpdateFrom, allowedOverride, offer, DOWNLOAD_PAGE } from "../utils/update.ts";

test("versions compare numerically", () => {
  assert.ok(newer("0.1.10", "0.1.9"));
  assert.ok(newer("0.2", "0.1.9"));
  assert.ok(newer("v1.0.0", "0.9.9"));
  assert.ok(newer("0.1.12", "0.1.11"));
  assert.ok(newer("0.1.11.1", "0.1.11"));
  assert.ok(!newer("0.1.11", "0.1.11"));
  assert.ok(!newer("0.1.11.0", "0.1.11"));
  assert.ok(!newer("0.1.10", "0.1.11"));
  assert.ok(!newer("", "0.1.11"));
  assert.ok(!newer("junk", "0.1.11"));
});

test("reads parts.extension from the current layout", () => {
  const zip = "https://prompt2app.dev/downloads/100pass-extension-0.1.12.zip";
  assert.deepEqual(
    extensionUpdateFrom({ version: "0.1.16", downloads: { extension: "https://x/other.zip" }, parts: { extension: { version: "0.1.12", download: zip } } }),
    { version: "0.1.12", download: zip },
  );
  // download missing: downloads.extension, then the product page
  assert.deepEqual(extensionUpdateFrom({ downloads: { extension: zip }, parts: { extension: { version: "v0.1.12" } } }), { version: "0.1.12", download: zip });
  assert.deepEqual(extensionUpdateFrom({ parts: { extension: { version: "0.1.12", download: "http://insecure/x.zip" } } }), { version: "0.1.12", download: DOWNLOAD_PAGE });
});

test("reads the old layout and rejects junk", () => {
  assert.deepEqual(extensionUpdateFrom({ version: "0.1.9", extension: "0.1.7", notes: ["a"], url: "https://prompt2app.dev/apps/100pass/" }), { version: "0.1.7", download: DOWNLOAD_PAGE });
  assert.equal(extensionUpdateFrom({ version: "0.1.16" }), null);
  assert.equal(extensionUpdateFrom(null), null);
  assert.equal(extensionUpdateFrom("<html>"), null);
  assert.equal(extensionUpdateFrom({ parts: { extension: { version: 12 } } }), null);
});

test("test URL override must be https or local", () => {
  assert.equal(allowedOverride("http://127.0.0.1:8765/latest.json"), "http://127.0.0.1:8765/latest.json");
  assert.equal(allowedOverride("https://example.com/l.json"), "https://example.com/l.json");
  assert.equal(allowedOverride("http://evil.example/l.json"), null);
  assert.equal(allowedOverride("file:///etc/passwd"), null);
  assert.equal(allowedOverride(42), null);
});

test("offer: newest known, newer than mine, not skipped", () => {
  const a = { version: "0.1.12", download: "https://a" };
  const b = { version: "0.1.13", download: "https://b" };
  assert.deepEqual(offer("0.1.11", [a, b]), b);
  assert.deepEqual(offer("0.1.11", [null, a, undefined]), a);
  assert.equal(offer("0.1.13", [a, b]), null);
  assert.equal(offer("0.1.11", [a, b], "0.1.13"), null);
  assert.deepEqual(offer("0.1.11", [a], "0.1.10"), a);
  assert.equal(offer("0.1.11", []), null);
});
