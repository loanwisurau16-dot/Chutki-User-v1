/**
 * Transactional email transport for Chutki auth codes.
 *
 * Brevo is opt-in through BREVO_API_KEY. BREVO_FROM_EMAIL can be omitted;
 * the existing verified Gmail sender is then used as the sender identity.
 * Gmail SMTP remains the fallback when Brevo is unavailable or rejects a send.
 *
 * No OTP, token, password, or provider API key is written to logs.
 */

function failure(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

function isEmail(value) {
  return /^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$/.test(String(value || "").trim());
}

export async function sendBrevoEmail(env, recipient, subject, plainText, fetchImpl = fetch) {
  const apiKey = String(env?.BREVO_API_KEY || "").trim();
  const senderEmail = String(env?.BREVO_FROM_EMAIL || env?.GMAIL_SMTP_USER || "").trim();
  const to = String(recipient || "").trim();

  if (!apiKey || !isEmail(senderEmail) || !isEmail(to)) {
    throw failure("brevo_configuration_missing");
  }
  if (typeof fetchImpl !== "function") {
    throw failure("brevo_fetch_unavailable");
  }

  let response;
  try {
    response = await fetchImpl("https://api.brevo.com/v3/smtp/email", {
      method: "POST",
      headers: {
        accept: "application/json",
        "api-key": apiKey,
        "content-type": "application/json"
      },
      body: JSON.stringify({
        sender: { name: "Chutki", email: senderEmail },
        to: [{ email: to }],
        subject: String(subject || "Chutki notification").replace(/[\\r\\n]+/g, " ").slice(0, 180),
        textContent: String(plainText || "")
      })
    });
  } catch {
    // A network failure is ambiguous: Brevo might have accepted the request.
    // Gmail fallback is retained for availability; duplicate delivery is possible.
    throw failure("brevo_network_error");
  }

  if (!response?.ok) {
    const status = Number(response?.status || 0);
    throw failure(status > 0 ? "brevo_http_" + status : "brevo_http_error");
  }

  let payload = null;
  try { payload = await response.json(); } catch {}
  if (typeof payload?.messageId !== "string" || !payload.messageId.trim()) {
    throw failure("brevo_response_invalid");
  }

  return { provider: "brevo", messageId: payload.messageId };
}

export async function sendAuthEmail(env, recipient, subject, plainText, gmailSend, brevoSend = sendBrevoEmail) {
  if (typeof gmailSend !== "function") throw failure("gmail_fallback_unavailable");

  const apiKey = String(env?.BREVO_API_KEY || "").trim();
  if (!apiKey) {
    await gmailSend();
    return { provider: "gmail", fallbackReason: "brevo_not_configured" };
  }

  try {
    const result = await brevoSend(env, recipient, subject, plainText);
    return { provider: "brevo", messageId: result?.messageId || "" };
  } catch (error) {
    const rawCode = String(error?.code || "brevo_transport_error");
    const fallbackReason = /^[a-z0-9_]{1,48}$/.test(rawCode)
      ? rawCode
      : "brevo_transport_error";

    try {
      await gmailSend();
      return { provider: "gmail", fallbackReason };
    } catch {
      throw failure("email_delivery_failed");
    }
  }
}
