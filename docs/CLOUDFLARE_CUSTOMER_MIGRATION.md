# Chutki Customer — Shared Cloudflare D1 migration

## Fixed infrastructure
- All panels use the same production D1 database: `chutki-production`.
- Shared production Worker: `chutki-api`.
- Customer frontend branch: `feature/cloudflare-d1-customer-migration`.
- The Worker source in this folder was exported from the current production Worker and versioned here as a development baseline. This does not deploy it.

## Implemented in this branch
- Versioned the current shared Worker source at `cloudflare-worker/src/index.js`.
- Customer registration now creates a JWT session and initializes the wallet account plus customer profile document in the existing D1 tables.
- Added authenticated `GET /api/customer/bootstrap` read model for the current customer's profile, stores, products/menus, orders/order-items, wallet transactions and app settings.
- Added authenticated `PUT /api/customer/profile` for the customer's own profile document and location fields.
- Added a typed frontend API/session client at `src/services/cloudflareApi.ts`.

## Important limitations — not yet complete
- The React app still contains Firebase Auth and Realtime Database calls in `src/App.tsx`, `src/components/AuthScreen.tsx`, and `src/hooks/usePushNotifications.ts`. Firebase package removal is intentionally deferred until every call site is migrated.
- Existing customer password-reset/email-verification and Google sign-in flows do not yet have compatible production Worker endpoints.
- Multi-store checkout, wallet debit/credit, deposit/withdrawal requests, UPI UTR uniqueness, refund requests, tips, referral bonuses, feedback and notification-token registration still need dedicated server-authoritative endpoints.
- The existing Worker order API is not a safe drop-in replacement for the current multi-store checkout. Do not route checkout or wallet mutations through it yet.
- Catalog/bootstrap mapping is a first API read model; it has not yet been validated against a running customer browser session.

## Production safety
- No production D1 schema or data was changed by this migration work.
- No production Worker deployment was performed.
- No customer frontend deployment or PR merge was performed.
- Do not run schema seed/reset scripts against the production database.
