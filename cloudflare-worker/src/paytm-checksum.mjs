const encoder = new TextEncoder();
const decoder = new TextDecoder();
const IV = encoder.encode("@@@@&&&&####$$$$");

function bytesToBase64(bytes) {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(String(value || ""));
  return Uint8Array.from(binary, ch => ch.charCodeAt(0));
}

function toPaytmParameterString(params) {
  return Object.keys(params || {})
    .filter(key => key !== "CHECKSUMHASH")
    .sort()
    .map(key => params[key] == null ? "" : String(params[key]))
    .join("|");
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(value));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

async function aesKey(merchantKey, usage) {
  const keyBytes = encoder.encode(String(merchantKey || ""));
  if (keyBytes.length !== 16) throw new Error("PAYTM_MERCHANT_KEY must be exactly 16 bytes");
  return crypto.subtle.importKey("raw", keyBytes, { name: "AES-CBC" }, false, [usage]);
}

function constantTimeEqual(left, right) {
  const a = String(left || "");
  const b = String(right || "");
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

/**
 * Paytm's official Node checksum utility format:
 * AES-128-CBC(SHA256(parameterString + "|" + salt) + salt), base64 encoded.
 * For API requests, parameterString is the exact JSON.stringify(body) string.
 * For callback form parameters, it is sorted key/value pairs separated by '|'.
 */
export async function generatePaytmSignature(params, merchantKey) {
  const parameterString = typeof params === "string" ? params : toPaytmParameterString(params);
  const saltBytes = crypto.getRandomValues(new Uint8Array(3));
  const salt = bytesToBase64(saltBytes);
  const hash = await sha256Hex(parameterString + "|" + salt);
  const key = await aesKey(merchantKey, "encrypt");
  const encrypted = await crypto.subtle.encrypt(
    { name: "AES-CBC", iv: IV },
    key,
    encoder.encode(hash + salt)
  );
  return bytesToBase64(new Uint8Array(encrypted));
}

export async function verifyPaytmSignature(params, merchantKey, signature) {
  try {
    const parameterString = typeof params === "string" ? params : toPaytmParameterString(params);
    const encrypted = base64ToBytes(signature);
    const key = await aesKey(merchantKey, "decrypt");
    const decrypted = await crypto.subtle.decrypt(
      { name: "AES-CBC", iv: IV },
      key,
      encrypted
    );
    const plaintext = decoder.decode(decrypted);
    if (plaintext.length < 68) return false;
    const salt = plaintext.slice(-4);
    const expectedHash = await sha256Hex(parameterString + "|" + salt);
    return constantTimeEqual(plaintext, expectedHash + salt);
  } catch {
    return false;
  }
}

export async function verifyPaytmCallback(params, merchantKey) {
  if (!params || typeof params !== "object") return false;
  const signature = params.CHECKSUMHASH;
  if (typeof signature !== "string" || !signature) return false;
  const signedParams = { ...params };
  delete signedParams.CHECKSUMHASH;
  return verifyPaytmSignature(signedParams, merchantKey, signature);
}
