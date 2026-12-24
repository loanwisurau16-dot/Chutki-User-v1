import test from "node:test";
import assert from "node:assert/strict";
import { decodeHeroBannerDataUrl, getHeroBannerObjectKey } from "../src/hero-banner-images.mjs";

const dataUrl = (mime, bytes) => `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;

test("accepts JPEG banner data and returns R2 metadata", () => {
  const decoded = decodeHeroBannerDataUrl(dataUrl("image/jpeg", [0xff, 0xd8, 0xff, 0x00, 0x01]));
  assert.equal(decoded.mime, "image/jpeg");
  assert.equal(decoded.extension, "jpg");
  assert.deepEqual([...decoded.bytes], [0xff, 0xd8, 0xff, 0x00, 0x01]);
});

test("accepts PNG and WebP signatures", () => {
  const png = decodeHeroBannerDataUrl(dataUrl("image/png", [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00]));
  assert.equal(png.extension, "png");

  const webp = decodeHeroBannerDataUrl(dataUrl("image/webp", [
    0x52, 0x49, 0x46, 0x46, 0x00, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50
  ]));
  assert.equal(webp.extension, "webp");
});

test("rejects unsupported MIME types and mismatched file signatures", () => {
  assert.throws(() => decodeHeroBannerDataUrl("data:image/gif;base64,R0lGODlh"));
  assert.throws(() => decodeHeroBannerDataUrl(dataUrl("image/png", [0xff, 0xd8, 0xff])));
});

test("rejects images larger than the configured limit", () => {
  const bytes = new Uint8Array(1024 * 1024 + 1);
  bytes.set([0xff, 0xd8, 0xff]);
  assert.throws(() => decodeHeroBannerDataUrl(dataUrl("image/jpeg", bytes)), /1 MB or smaller/);
});

test("maps only a UUID hero image route to its fixed R2 prefix", () => {
  const id = "0f3c3c8e-7e30-4c29-9bb5-6df38b9e1462";
  assert.equal(
    getHeroBannerObjectKey(`/api/cms-images/hero/${id}.webp`),
    `banners/hero/${id}.webp`
  );
  assert.equal(getHeroBannerObjectKey("/api/cms-images/hero/../../secret.jpg"), null);
  assert.equal(getHeroBannerObjectKey("/api/cms-images/products/not-a-uuid.jpg"), null);
});
