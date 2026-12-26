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

test("Customer APK proxy resolves the published numeric release tag", () => {
  assert.ok(routes.includes('https://github.com/loanwisurau16-dot/Chutki-User-v1/releases/latest'));
  assert.ok(routes.includes('const tagMatch = releaseUrl'));
  assert.ok(routes.includes('customer-v[0-9]+)$").exec(releaseUrl.pathname)'));
  const releaseTagPattern = /^customer-v[0-9]+$/;
  assert.equal(releaseTagPattern.test("customer-v636"), true);
  assert.equal(releaseTagPattern.test("customer-v634"), true);
  assert.equal(releaseTagPattern.test("customer-vbeta"), false);
  assert.equal(releaseTagPattern.test("rider-v636"), false);
});

test("Customer APK proxy follows only trusted GitHub release asset redirects", () => {
  assert.ok(routes.includes('redirect: "manual"'));
  assert.ok(routes.includes('/releases/download/" + releaseTag + "/Chutki-Customer.apk'));
  assert.ok(routes.includes('"release-assets.githubusercontent.com"'));
  assert.ok(routes.includes('"objects.githubusercontent.com"'));
  assert.ok(routes.includes('redirect: "follow"'));
  assert.ok(routes.includes('contentType.includes("text/html")'));
  assert.ok(routes.includes('new Response(upstream.body'));
  assert.ok(routes.includes('filename="Chutki-Customer.apk"'));
  assert.ok(routes.includes('"application/vnd.android.package-archive"'));
  assert.ok(routes.includes('CUSTOMER_APK_PROXY_FAILED'));
  assert.ok(!routes.includes('headers.set("Location"'), "Worker must stream the APK instead of returning a redirect");
});

test("Customer Android updater uses the public Worker manifest and strict download allow-list", () => {
  assert.ok(workflow.includes("https://chutki-api.nurhussainpramanik15.workers.dev/api/app-updates/customer/manifest"));
  assert.ok(workflow.includes('"chutki-api.nurhussainpramanik15.workers.dev".equalsIgnoreCase(downloadUri.getHost())'));
  assert.ok(workflow.includes('"/api/app-updates/customer/download".equals(downloadUri.getPath())'));
  assert.ok(!workflow.includes('String manifestUrl = "https://github.com/loanwisurau16-dot/Chutki-User-v1/releases/latest/download/update.json";'));
});


test("Customer native updater trusts the Cloudflare APK stream host", () => {
  assert.ok(
    workflow.includes('"chutki-api.nurhussainpramanik15.workers.dev".equalsIgnoreCase(finalHost)'),
    "Native updater must allow the Worker host because it streams the APK without redirecting to GitHub"
  );
  assert.ok(
    workflow.includes('APK download redirected to an untrusted host'),
    "Native updater must retain rejection for unexpected download hosts"
  );
});
