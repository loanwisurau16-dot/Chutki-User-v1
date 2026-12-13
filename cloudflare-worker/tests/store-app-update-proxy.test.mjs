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
