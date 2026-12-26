export const DISPOSABLE_EMAIL_LIST_URL =
  "https://disposable.github.io/disposable-email-domains/domains.txt";

export const FALLBACK_DISPOSABLE_EMAIL_DOMAINS = new Set([
  "10minutemail.com",
  "10minutemail.net",
  "20minutemail.com",
  "dispostable.com",
  "emailondeck.com",
  "fakeinbox.com",
  "getnada.com",
  "guerrillamail.com",
  "guerrillamail.net",
  "maildrop.cc",
  "mailinator.com",
  "mailnesia.com",
  "mohmal.com",
  "sharklasers.com",
  "temp-mail.org",
  "temp-mail.io",
  "tempmail.com",
  "tempmail.net",
  "throwawaymail.com",
  "trashmail.com",
  "yopmail.com"
]);

const DOMAIN_PATTERN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

export function normalizeEmailDomain(emailOrDomain) {
  const value = String(emailOrDomain || "").trim().toLowerCase();
  const at = value.lastIndexOf("@");
  const domain = (at >= 0 ? value.slice(at + 1) : value).replace(/^\.+|\.+$/g, "");
  return DOMAIN_PATTERN.test(domain) ? domain : "";
}

export function parseDisposableEmailDomains(source) {
  const input = Array.isArray(source)
    ? source
    : String(source || "").split(/[\r\n,;\s]+/);
  const domains = new Set();
  for (const value of input) {
    const domain = normalizeEmailDomain(value);
    if (domain) domains.add(domain);
    if (domains.size >= 300000) break;
  }
  return domains;
}

export function isDisposableEmailDomain(emailOrDomain, domains) {
  const domain = normalizeEmailDomain(emailOrDomain);
  if (!domain || !(domains instanceof Set)) return false;
  let candidate = domain;
  while (candidate) {
    if (domains.has(candidate)) return true;
    const dot = candidate.indexOf(".");
    if (dot < 0) break;
    candidate = candidate.slice(dot + 1);
  }
  return false;
}

export function normalizeIndianPhone(value) {
  let digits = String(value || "").replace(/\D/g, "");
  if (digits.startsWith("0091")) digits = digits.slice(4);
  else if (digits.startsWith("91") && digits.length === 12) digits = digits.slice(2);
  else if (digits.startsWith("0") && digits.length === 11) digits = digits.slice(1);
  return /^[6-9]\d{9}$/.test(digits) ? digits : "";
}

export function assessReferralRisk({
  disposableEmail = false,
  blocklistAvailable = true,
  phoneAlreadyUsed = false,
  deviceAlreadyUsed = false,
  recentIpReferralCount = 0
} = {}) {
  const reasons = [];
  let score = 0;

  if (disposableEmail) {
    reasons.push("DISPOSABLE_EMAIL_DOMAIN");
    score += 100;
  }
  if (phoneAlreadyUsed) {
    reasons.push("PHONE_ALREADY_USED");
    score += 60;
  }
  if (deviceAlreadyUsed) {
    reasons.push("DEVICE_ALREADY_USED");
    score += 60;
  }
  if (Number(recentIpReferralCount) >= 4) {
    reasons.push("IP_REFERRAL_BURST");
    score += 50;
  }
  if (!blocklistAvailable) {
    reasons.push("DISPOSABLE_BLOCKLIST_UNAVAILABLE");
    score += 30;
  }

  const status = disposableEmail
    ? "rejected"
    : (!blocklistAvailable || score >= 50 ? "pending" : "clear");

  return { status, score, reasons };
}

export function isEligibleReferralPaymentStatus(value) {
  return ["cod", "verified", "paid", "completed"]
    .includes(String(value || "").trim().toLowerCase());
}
