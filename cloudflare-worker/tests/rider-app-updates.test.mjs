import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const start = source.indexOf("// Public Rider updater endpoints.");
const end = source.indexOf("// Public Store updater endpoints.", start);
assert.ok(start >= 0 && end > start, "Rider public updater routes must be present");
const routes = source.slice(start, end);

test("Rider update manifest resolves the latest strict-tagged release without the REST API", () => {
  const manifestStart = routes.indexOf('url.pathname === "/api/app-updates/rider/manifest"');
  const downloadStart = routes.indexOf('url.pathname === "/api/app-updates/rider/download"');
  assert.ok(manifestStart >= 0 && downloadStart > manifestStart);
  const manifestRoute = routes.slice(manifestStart, downloadStart);
  assert.ok(manifestRoute.includes("github.com/loanwisurau16-dot/chutki-rider-d1/releases/latest"));
  assert.ok(manifestRoute.includes("/releases/download/"));
  assert.ok(manifestRoute.includes("rider-v[0-9]+"));
  assert.ok(manifestRoute.includes('manifest?.app !== "rider"'));
  assert.ok(manifestRoute.includes('manifest?.packageName !== "com.aistudio.gossaigaonfleet.rx7k2m"'));
  assert.ok(manifestRoute.includes("Number(manifest.versionCode) !== releaseVersion"));
  assert.ok(manifestRoute.includes('manifest?.apkSha256 || ""'));
  assert.ok(manifestRoute.includes('manifest.downloadUrl = url.origin + "/api/app-updates/rider/download"'));
  assert.ok(manifestRoute.includes('"Cache-Control", "no-store"'));
  assert.ok(!manifestRoute.includes("api.github.com/repos/loanwisurau16-dot/chutki-rider-d1"));
});

test("Rider APK uses the exact latest production release tag and streams from a trusted asset host", () => {
  const downloadStart = routes.indexOf('url.pathname === "/api/app-updates/rider/download"');
  assert.ok(downloadStart >= 0);
  const downloadRoute = routes.slice(downloadStart);
  assert.ok(downloadRoute.includes("github.com/loanwisurau16-dot/chutki-rider-d1/releases/latest"));
  assert.ok(downloadRoute.includes("/releases/download/"));
  assert.ok(downloadRoute.includes("rider-v[0-9]+"));
  assert.ok(downloadRoute.includes('redirect: "manual"'));
  assert.ok(downloadRoute.includes("release-assets.githubusercontent.com"));
  assert.ok(downloadRoute.includes('item?.name === "Chutki-Rider.apk"') === false,
    "Stable Rider download must use its exact tagged release asset, not the REST API");
  assert.ok(downloadRoute.includes("new Response(upstream.body"), "APK must be streamed without buffering into Worker memory");
  assert.ok(downloadRoute.includes('filename="Chutki-Rider.apk"'));
  assert.ok(downloadRoute.includes("application/vnd.android.package-archive"));
  assert.ok(!downloadRoute.includes("api.github.com/repos/loanwisurau16-dot/chutki-rider-d1"));
  assert.ok(downloadRoute.includes("RIDER_APK_PROXY_FAILED"));
});
