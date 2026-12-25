import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = source.indexOf("// Public Rider updater endpoints.");
const end = source.indexOf("// Public Store updater endpoints.", start);
assert.ok(start >= 0 && end > start, "Rider public updater routes must be present");
const routes = source.slice(start, end);

test("Rider update manifest is public, package-scoped and served through the Worker", () => {
  assert.ok(routes.includes('/api/app-updates/rider/manifest'));
  assert.ok(routes.includes('manifest?.app !== "rider"'));
  assert.ok(routes.includes('manifest?.packageName !== "com.aistudio.gossaigaonfleet.rx7k2m"'));
  assert.ok(routes.includes('manifest.downloadUrl = url.origin + "/api/app-updates/rider/download"'));
  assert.ok(routes.includes('"Cache-Control", "no-store"'));
});

test("Rider APK download streams the exact published GitHub release asset and rejects HTML", () => {
  assert.ok(routes.includes('/api/app-updates/rider/download'));
  assert.ok(routes.includes('api.github.com/repos/loanwisurau16-dot/chutki-rider-d1/releases/latest'));
  assert.ok(routes.includes('item?.name === "Chutki-Rider.apk"'));
  assert.ok(routes.includes('item?.state === "uploaded"'));
  assert.ok(routes.includes('release?.draft !== false'));
  assert.ok(routes.includes('release?.prerelease === true'));
  assert.ok(routes.includes('contentType.includes("text/html")'));
  assert.ok(routes.includes('"application/vnd.android.package-archive"'));
});
