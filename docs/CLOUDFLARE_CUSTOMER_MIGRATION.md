# Chutki Customer — shared Cloudflare D1 migration

## Shared production infrastructure
- Worker source snapshot: `cloudflare-worker/src/index.js` (canonical shared `chutki-api` source). Cloudflare inspection on 2026-12-03 confirmed the deployed Worker code exactly matches this file.
- Customer API base: `https://chutki-api.nurhussainpramanik15.workers.dev`.
- Shared D1 binding: `DB` -> existing `chutki-production` database.
- The Worker source is version-controlled here; GitHub changes do not deploy automatically. Cloudflare inspection confirmed the current deployed script was last modified at 2026-12-03 03:09:30 UTC and its code matched this file byte-for-byte.

## Implemented in this branch
- Removed Firebase initialization module, Firebase SDK dependency, Firebase RTDB rules file, and Firebase Messaging integration.
- Replaced Customer email/password login and signup with the shared Worker JWT session.
- Added D1-backed customer registration, zero-balance wallet initialization, and referral bonus ledger writes.
- Replaced Firebase realtime listeners with authenticated D1 bootstrap polling (15-second interval).
- Bootstrap reads customer profile, approved stores/products, order history and items, wallet ledger, rider availability, customer feedback and app settings.
- Added authenticated profile/location, favorite product/store, account deletion request scheduling/cancellation, Chutki Plus wallet debit, deposit request, withdrawal request, refund request, feedback, order cancellation, rider tip, and multi-store checkout APIs.
- Multi-store checkout re-reads product/store prices and stock from D1, validates availability, reserves stock, conditionally debits wallet, rejects duplicate UPI UTRs, creates order/order-item/payment records, and generates a server-side delivery PIN whose hash is stored on the order.
- Added D1 metadata records for order delivery details, tips, feedback, refunds and wallet deposit proof.
- Customer push behavior now uses local/browser notifications only; Firebase Cloud Messaging token registration was removed.
- Added CI for TypeScript, Vite production build and Worker syntax validation.

## Verification
- Latest checked CI run: https://github.com/loanwisurau16-dot/Chutki-User-v1/actions/runs/46823477365
- TypeScript check: passed.
- Vite production build: passed.
- Worker JavaScript syntax check: passed.
- No authenticated customer browser/device session or production API runtime test has been performed.

## Known gaps before production release
- Google sign-in is disabled until a Google identity-token exchange endpoint is implemented in the shared Worker.
- Customer password-reset email is not configured; UI explicitly tells the user to contact support rather than claiming a reset email was sent.
- Remote push delivery is not implemented; only local/browser notifications work.
- Admin panel must be updated to display and review customer refund/feedback metadata and wallet deposit proof documents; these are persisted in D1 `admin_documents`, while wallet requests and payment records use their D1 tables.
- Store-specific discounts are not represented in the current production D1 store schema. If the client-displayed total includes unsupported discounts, checkout rejects the mismatch instead of trusting a client price.
- Automatic 30-day account erasure is not implemented. The customer can submit/cancel a deletion request; final erasure needs a reviewed server-side retention job that preserves required financial audit records.
- Payment gateway capture/verification is not implemented. UPI orders remain pending manual Admin verification; CARD checkout is disabled.
- Rider assignment and live remote notification delivery remain dependent on the existing Admin/Rider workflows.

## Production safety
- The shared production Worker is deployed; its code was read back and compared with this repository's source during the 2026-12-03 audit.
- No production D1 schema migration, reset, seed, or historical Firebase data import was performed. Read-only D1 schema inspection was performed; no production rows were written during the audit.
- Customer frontend was not deployed and PR remains draft.
- Do not deploy further Worker changes until Admin/Rider endpoint compatibility and the known gaps above are reviewed and device-level tests pass.


## Admin shared-D1 support follow-up
- The Admin dashboard-data endpoint now projects Customer feedback documents, Customer refund requests, and wallet deposit screenshot metadata from `admin_documents`.
- Customer feedback remains in `feedbacks/{id}`; Admin resolution writes the reply/status back to that same D1 document.
- Admin Customer refund review uses `customer-refund-review`. Approval credits the customer's D1 wallet, creates a wallet transaction and writes an Admin audit record. Rejection records the decision without a credit.
- Matching Admin frontend integration is in the separate draft PR in `loanwisurau16-dot/chutki-admin-upgrade-`.
- The deployed shared Worker code was verified against this source snapshot during the 2026-12-03 audit. Admin and Customer production traffic uses the shared `chutki-api`; device-level end-to-end behavior remains unverified.

## Follow-up checkout and catalog correctness fixes (2026-12-02)

- Customer bootstrap now includes stores with `approved=1`, `suspended=0`, and status `active` or `approved`. The Admin approval handler sets an approved store's status to `active`; the old bootstrap filter required `approved` and therefore hid approved stores.
- Order metadata is hydrated before order records are assembled, so batch group, delivery address/phone, delivery PIN, and rider tip metadata can be mapped into the customer order history.
- Checkout now requires a client idempotency key, records it in the existing `customer_checkout_requests` table, and links each store order to that checkout request. A replay with the same key returns the already-created order IDs rather than placing the order again.
- Multi-store UPI checkout now attaches the unique UTR to the first order only. The checkout-level request and payment record retain the UTR; child orders no longer violate the unique UPI transaction index by repeating the same UTR.
- The client persists a checkout key for the same cart/payment payload until a successful response, so retrying after an uncertain network failure reuses the same key.

Validation:
- GitHub Actions run `46917550541` passed TypeScript, Vite production build, and Worker syntax for the store visibility and order metadata fixes.
- Production D1 was queried read-only to confirm the `customer_checkout_requests` unique constraint, allowed payment methods, `orders.checkout_request_id`, and unique UPI transaction index. `EXPLAIN` checks for the checkout request and order insert statements passed. No production rows were written.
- The additional idempotency and multi-store UPI fixes were committed after that CI run and still require a fresh CI run before release.
