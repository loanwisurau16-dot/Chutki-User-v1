import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const worker = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
const workflow = readFileSync(new URL("../../.github/workflows/build-apk.yml", import.meta.url), "utf8");
const start = worker.indexOf("// Public Customer updater endpoints.");
const end = worker.indexOf("// Public Rider updater endpoints.", start);
assert.ok(start >= 0 && end > start, "Customer public updater routes must be present before Rider routes");
const routes = worker.slice(start, end);

test("Customer update manifest is package-scoped, checksums its APK and returns the Worker URL", () => {
  assert.ok(routes.includes('/api/app-updates/customer/manifest'));
  assert.ok(routes.includes('releases/latest/download/update.json'));
  assert.ok(routes.includes('manifest?.app !== "customer"'));
  assert.ok(routes.includes('manifest?.packageName !== "com.chutki.user"'));
  assert.ok(routes.includes('manifest?.downloadUrl !== expectedDownloadUrl'));
  assert.ok(routes.includes('manifest?.sha256 || ""'));
  assert.ok(routes.includes('manifest.downloadUrl = url.origin + "/api/app-updates/customer/download"'));
  assert.ok(routes.includes('"Cache-Control", "no-store"'));
});

test("Customer APK is streamed through the Worker and rejects HTML responses", () => {
  assert.ok(routes.includes('/api/app-updates/customer/download'));
  assert.ok(routes.includes('api.github.com/repos/loanwisurau16-dot/Chutki-User-v1/releases/latest'));
  assert.ok(routes.includes('item?.name === "Chutki-Customer.apk"'));
  assert.ok(routes.includes('item?.state === "uploaded"'));
  assert.ok(routes.includes('release?.draft !== false'));
  assert.ok(routes.includes('release?.prerelease === true'));
  assert.ok(routes.includes('contentType.includes("text/html")'));
  assert.ok(routes.includes('new Response(upstream.body'));
  assert.ok(routes.includes('filename="Chutki-Customer.apk"'));
  assert.ok(routes.includes('"application/vnd.android.package-archive"'));
  assert.ok(!routes.includes("Location"), "Worker must not redirect the Customer app to GitHub");
});

test("Customer Android updater uses the public Worker manifest and strict download allow-list", () => {
  assert.ok(workflow.includes("https://chutki-api.nurhussainpramanik15.workers.dev/api/app-updates/customer/manifest"));
  assert.ok(workflow.includes('"chutki-api.nurhussainpramanik15.workers.dev".equalsIgnoreCase(downloadUri.getHost())'));
  assert.ok(workflow.includes('"/api/app-updates/customer/download".equals(downloadUri.getPath())'));
  assert.ok(!workflow.includes('String manifestUrl = "https://github.com/loanwisurau16-dot/Chutki-User-v1/releases/latest/download/update.json";'));
});


test("Customer release-tag validation accepts the published numeric production tag", () => {
  const match = routes.match(/!\/(\^customer-v\\d\+\$)\/\.test/);
  assert.ok(match, "Customer production release tag must use a numeric version pattern");
  const releaseTagPattern = new RegExp(match[1]);
  assert.equal(releaseTagPattern.test("customer-v636"), true, "The latest published Customer release must pass validation");
  assert.equal(releaseTagPattern.test("customer-v634"), true, "Previously published numeric Customer releases must pass validation");
  assert.equal(releaseTagPattern.test("customer-vbeta"), false, "Non-numeric release tags must be rejected");
  assert.equal(releaseTagPattern.test("rider-v636"), false, "Other app release tags must be rejected");
});

test("Customer APK proxy parses numeric content lengths", () => {
  assert.ok(
    routes.includes('if (contentLength && /^\\d+$/.test(contentLength) && Number(contentLength) > 0)'),
    "Content-Length validation must recognize decimal digit strings"
  );
});
