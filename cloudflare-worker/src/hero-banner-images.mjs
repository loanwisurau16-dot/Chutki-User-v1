export function decodeHeroBannerDataUrl(dataUrl, maxBytes = 1024 * 1024) {
  const match = String(dataUrl || "").match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/]+={0,2})$/i);
  if (!match) throw new Error("Only JPEG, PNG or WebP hero banner images are supported");

  const mime = match[1].toLowerCase() === "jpg" ? "jpeg" : match[1].toLowerCase();
  const encoded = match[2];
  if (encoded.length > Math.ceil(maxBytes / 3) * 4 + 4) {
    throw new Error("Hero banner image must be 1 MB or smaller after compression");
  }

  const binary = atob(encoded);
  if (!binary.length || binary.length > maxBytes) {
    throw new Error("Hero banner image must be 1 MB or smaller after compression");
  }

  const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
  const isJpeg = mime === "jpeg" && bytes.length >= 3 &&
    bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
  const isPng = mime === "png" && bytes.length >= 8 &&
    bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 &&
    bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a;
  const isWebp = mime === "webp" && bytes.length >= 12 &&
    String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...bytes.slice(8, 12)) === "WEBP";

  if (!isJpeg && !isPng && !isWebp) {
    throw new Error("Image file contents do not match the selected image format");
  }

  return {
    bytes,
    mime: "image/" + mime,
    extension: mime === "jpeg" ? "jpg" : mime
  };
}

export function getHeroBannerObjectKey(pathname) {
  const match = String(pathname || "").match(/^\/api\/cms-images\/hero\/([0-9a-f-]{36})\.(jpg|png|webp)$/i);
  if (!match) return null;
  return "banners/hero/" + match[1] + "." + match[2].toLowerCase();
}
