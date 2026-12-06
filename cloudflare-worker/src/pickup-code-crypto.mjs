const encoder = new TextEncoder();

function toBase64Url(bytes) {
  let binary = "";
  for (const value of bytes) binary += String.fromCharCode(value);
  return btoa(binary).replace(/=/g, "").replace(/\\+/g, "-").replace(/\\//g, "_");
}

function fromBase64Url(value) {
  const normalized = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
  return Uint8Array.from(binary, character => character.charCodeAt(0));
}

async function derivePickupCodeKey(secret, orderId) {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    encoder.encode(String(secret || "")),
    "HKDF",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: encoder.encode("chutki-pickup-code-envelope-v1"),
      info: encoder.encode("order:" + String(orderId))
    },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

export async function encryptPickupCode(secret, orderId, code) {
  if (!String(secret || "").trim()) throw new Error("PICKUP_CODE_ENCRYPTION_SECRET_MISSING");
  if (!String(orderId || "").trim() || !/^\\d{4}$/.test(String(code || ""))) {
    throw new Error("INVALID_PICKUP_CODE_ENVELOPE_INPUT");
  }
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await derivePickupCodeKey(secret, orderId);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: encoder.encode(String(orderId)) },
    key,
    encoder.encode(String(code))
  );
  return { version: 1, iv: toBase64Url(iv), ciphertext: toBase64Url(new Uint8Array(ciphertext)) };
}

export async function decryptPickupCode(secret, orderId, envelope) {
  if (!String(secret || "").trim() || !String(orderId || "").trim() ||
      !envelope || Number(envelope.version) !== 1 ||
      !envelope.iv || !envelope.ciphertext) {
    throw new Error("INVALID_PICKUP_CODE_ENVELOPE");
  }
  const key = await derivePickupCodeKey(secret, orderId);
  const plaintext = await crypto.subtle.decrypt(
    {
      name: "AES-GCM",
      iv: fromBase64Url(envelope.iv),
      additionalData: encoder.encode(String(orderId))
    },
    key,
    fromBase64Url(envelope.ciphertext)
  );
  const code = new TextDecoder().decode(plaintext);
  if (!/^\\d{4}$/.test(code)) throw new Error("INVALID_PICKUP_CODE_PLAINTEXT");
  return code;
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(String(value)));
  return Array.from(new Uint8Array(digest)).map(byte => byte.toString(16).padStart(2, "0")).join("");
}
