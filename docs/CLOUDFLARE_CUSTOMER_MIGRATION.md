# Chutki Customer — shared Cloudflare D1 migration

## Shared production infrastructure
- Worker source snapshot: `cloudflare-worker/src/index.js` (current production `chutki-api` source plus un-deployed customer additions).
- Customer API base: `https://chutki-api.nurhussainpramanik15.workers.dev`.
- Shared D1 binding: `DB` -> existing `chutki-production` database.
- The Worker source is version-controlled here but is not deployed automatically.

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
- No production Worker deployment was performed.
- No production D1 schema migration, reset, seed, or historical Firebase data import was performed.
- Customer frontend was not deployed and PR remains draft.
- Do not deploy this Worker snapshot until the Admin/Rider endpoint compatibility and the known gaps above are reviewed.


## Admin shared-D1 support follow-up
- The Admin dashboard-data endpoint now projects Customer feedback documents, Customer refund requests, and wallet deposit screenshot metadata from `admin_documents`.
- Customer feedback remains in `feedbacks/{id}`; Admin resolution writes the reply/status back to that same D1 document.
- Admin Customer refund review uses `customer-refund-review`. Approval credits the customer's D1 wallet, creates a wallet transaction and writes an Admin audit record. Rejection records the decision without a credit.
- Matching Admin frontend integration is in the separate draft PR in `loanwisurau16-dot/chutki-admin-upgrade-`.
- These Worker source changes are not deployed. Admin and Customer production traffic continues to use the current deployed Worker until an explicitly approved deployment.
