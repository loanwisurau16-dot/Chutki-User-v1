import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const worker = fs.readFileSync(path.join(root, "src/index.js"), "utf8");

function updateRoutes() {
  const manifestPath = 'url.pathname === "/api/app-updates/store/manifest"';
  const downloadPath = 'url.pathname === "/api/app-updates/store/download"';
  const start = worker.indexOf(manifestPath);
  const end = worker.indexOf("// Public, read-only rider configuration", start);
  assert.ok(start >= 0 && end > start, "Public Store update proxy routes must exist before other API routes");
  const block = worker.slice(start, end);
  assert.ok(block.includes(downloadPath), "Store APK download proxy route must exist");
  return block;
}

test("Store update manifest exposes only the Cloudflare download URL", () => {
  const routes = updateRoutes();
  assert.ok(routes.includes("releases/latest/download/update.json"));
  assert.ok(routes.includes('manifest.downloadUrl = url.origin + "/api/app-updates/store/download"'));
  assert.ok(routes.includes('manifest?.packageName !== "com.chutki.store"'));
  assert.ok(routes.includes('manifest.versionCode'));
});

test("Store APK is streamed through the Worker without a GitHub redirect", () => {
  const routes = updateRoutes();
  assert.ok(routes.includes("releases/latest/download/Chutki-Store.apk"));
  assert.ok(routes.includes("new Response(upstream.body"), "APK must be streamed, not buffered into Worker memory");
  assert.ok(routes.includes('"Content-Disposition":'));
  assert.ok(routes.includes('filename="Chutki-Store.apk"'));
  assert.ok(routes.includes("application/vnd.android.package-archive"));
  assert.ok(!routes.includes("Location"), "Worker must not redirect the device to GitHub");
});

test("Store Beta manifest resolves only the newest strict-tagged prerelease", () => {
  const manifestPath = 'url.pathname === "/api/app-updates/store/beta/manifest"';
  const start = worker.indexOf(manifestPath);
  const end = worker.indexOf('url.pathname === "/api/app-updates/store/beta/download"', start);
  assert.ok(start >= 0 && end > start, "Store Beta manifest route must exist before its download route");
  const block = worker.slice(start, end);
  assert.ok(block.includes("releases?per_page=30"));
  assert.ok(block.includes("release?.prerelease === true"));
  assert.ok(block.includes("/^store-beta-v\\d+$/"));
  assert.ok(block.includes('asset?.name === "beta-update.json"'));
  assert.ok(block.includes('manifest?.channel !== "beta"'));
  assert.ok(block.includes('manifest?.packageName !== "com.chutki.store"'));
  assert.ok(block.includes('"/api/app-updates/store/beta/download"'));
});

test("Store Beta APK is streamed only from a tagged prerelease asset", () => {
  const route = 'url.pathname === "/api/app-updates/store/beta/download"';
  const start = worker.indexOf(route);
  const end = worker.indexOf("// Public, read-only rider configuration", start);
  assert.ok(start >= 0 && end > start, "Store Beta download route must exist");
  const block = worker.slice(start, end);
  assert.ok(block.includes("release?.prerelease === true"));
  assert.ok(block.includes("/^store-beta-v\\d+$/"));
  assert.ok(block.includes('asset?.name === "Chutki-Store-Beta.apk"'));
  assert.ok(block.includes("new Response(upstream.body"));
  assert.ok(block.includes('filename="Chutki-Store-Beta.apk"'));
  assert.ok(block.includes("application/vnd.android.package-archive"));
});
