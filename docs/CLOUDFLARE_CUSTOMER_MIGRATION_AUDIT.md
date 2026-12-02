# Chutki Customer Panel — Cloudflare D1 Migration Audit

## Scope
- Repository: `loanwisurau16-dot/Chutki-User-v1`
- Base: `main`
- Migration branch: `cloudflare-d1-customer-migration`
- Target: existing shared Cloudflare Worker API and the same production D1 database used by Admin, Store, and Rider.
- Data policy: fresh Cloudflare D1 only; do not import legacy Firebase records.

## Verified current state
The current customer app is still Firebase-backed. The default branch imports Firebase Auth and Realtime Database in `src/App.tsx`, `src/components/AuthScreen.tsx`, `src/firebase.ts`, and `src/hooks/usePushNotifications.ts`. The package manifest still includes `firebase`.

The auth screen currently calls Firebase email/password and Google auth, writes customer profiles and referral wallet credits to RTDB, and sends Firebase password-reset/verification emails. The main app reads and writes catalog, stores, orders, riders, wallet transactions, feedback, and settings using RTDB. Push notification token registration also writes customer records to RTDB.

The Rider D1 repository confirms a shared Worker REST pattern:
- Base URL supplied by deployment configuration (not hard-coded).
- Bearer JWT authentication.
- Public settings endpoint: `GET /api/public/settings`.
- Rider sync endpoint: `GET /api/rider/sync`.
- The Rider repository uses `CLOUDFLARE_API_BASE_URL`, but this is not a deployable URL and the source uses a placeholder host when unconfigured.

## Required before replacing Firebase calls
The customer app cannot safely be switched to D1 until the actual deployed Worker source/API contract is available. The Rider client proves two endpoints only; it does not define customer auth, customer profile, catalog, checkout, wallet, refunds, referrals, or notification endpoints.

Required backend contract:
1. Auth: signup, login, logout/session refresh, password reset, Google OAuth/token exchange; JWT claims and customer role.
2. Customer profile: read/update own profile; never accept arbitrary customer IDs from the client as authorization.
3. Catalog: public store/product/category queries and availability/stock rules.
4. Cart/checkout: server-side price, stock, delivery fee, coupon and multi-store validation; idempotent order creation.
5. Orders: customer-scoped list/detail/status timeline and cancellation policy.
6. Wallet: read-only balance/ledger; deposits, refunds, withdrawals and referral credits must be server-authorized.
7. Payments: server-side payment verification; never trust client UTR/payment success flags.
8. Notifications: device-token registration and customer-scoped inbox.
9. Feedback/refunds: validated customer-owned order references and server-side state transitions.

## Safety constraints
- Do not remove Firebase dependencies or code until every Firebase-backed feature has a tested replacement.
- Do not put Cloudflare API tokens, D1 credentials, JWT signing secrets, or payment secrets in Vite/client environment variables.
- Do not connect directly from the browser to D1. All reads/writes go through the Worker.
- Do not create a second D1 database. Reuse the production database binding already used by the other panels.
- Do not reset, migrate, or delete production D1 data.
- Keep the UI and existing customer workflows unchanged during the backend replacement.

## Next implementation gate
Obtain the deployed Worker repository/source and confirm the production API base URL plus D1 binding/database identity. Then implement the typed customer API client, migrate one feature group at a time, remove Firebase only after the final Firebase import/reference is gone, and run build/tests plus endpoint integration checks.
