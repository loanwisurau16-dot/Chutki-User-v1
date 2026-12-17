# Chutki Brevo Beta Email Setup

This integration is opt-in. If `BREVO_API_KEY` is absent, Chutki continues using the existing Gmail SMTP transport. If Brevo is enabled, it is attempted first and Gmail SMTP is used as the fallback.

## Important: no Chutki-owned domain

Brevo documents a temporary sender rewrite for free/un-authenticated sender domains. For transactional email, a sender such as `name@gmail.com` is rewritten to an address in the form `name@<brevo-account-id>.t-sender-sib.com`. This is a temporary workaround, not a permanent branded sending identity. Recipients may see the Brevo-owned address, and it does not guarantee Inbox placement.

## Configure Brevo

1. Create a Brevo account and complete its sender/account approval. The Free plan currently allows 300 email sends per day; Brevo branding is included on Free messages.
2. Activate Transactional Email in the Brevo account.
3. In **Settings → Senders, Domains, IPs → Senders**, add a sender named `Chutki` using the existing `GMAIL_SMTP_USER` address. Complete the 6-digit sender verification sent to that Gmail inbox.
4. Create a Brevo API key. Keep it private; do not commit it or paste it into chat.
5. Add the API key as the `BREVO_API_KEY` secret on the isolated Beta Worker only. Do not add it to the production Worker during beta testing.
6. `BREVO_FROM_EMAIL` is optional. When absent, the Worker uses the existing `GMAIL_SMTP_USER` as the Brevo sender identity, allowing Brevo's documented temporary rewrite to apply.
7. Send test OTPs only to controlled test inboxes. Inspect the actual From address, SPF/DKIM/DMARC and Inbox/Spam placement in Gmail **Show original**.

## Behavior and safety

- Brevo first, Gmail SMTP fallback.
- If Brevo is not configured, Gmail remains the only transport.
- If Brevo rejects or cannot complete a send, Gmail is attempted.
- A network timeout is ambiguous: the provider might have accepted the email before the connection failed, so fallback may occasionally produce a duplicate message.
- OTP generation, hashed token storage, D1 schema, 10-minute expiry, one-minute resend cooldown, five-per-hour send cap and five-attempt verification limit are unchanged.
- Do not promote this branch to production until an approved Brevo account is configured and real recipient tests show acceptable delivery.
