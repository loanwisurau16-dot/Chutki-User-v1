# Cloudflare Customer Migration — Backend Contract Audit

Audited against the deployed `chutki-api` Worker and the production D1 schema on 2026-12-02.

## Confirmed customer routes

| Route | Method | Current behavior |
|---|---|---|
| `/api/auth/register` | POST | Creates a customer user + customer profile, returns JWT |
| `/api/auth/login` | POST | Validates password hash and returns JWT |
| `/api/auth/me` | GET | Returns authenticated user identity |
| `/api/catalog` | GET | Returns approved active stores and products |
| `/api/public-settings` | GET | Returns public settings projection |
| `/api/orders` | POST | Creates an order and order items |
| `/api/orders` | GET | Returns the authenticated customer's order history |
| `/api/orders/rider-rating` | POST | Customer rates a completed rider delivery |

## D1 tables already present

Customer-related tables include `customer_profiles`, `customer_favorites`, `customer_store_favorites`, `customer_feedback`, `customer_memberships`, `customer_checkout_requests`, `customer_auth_tokens`, `wallet_accounts`, `wallet_requests`, `wallet_transactions`, `refund_requests`, `orders`, `order_items`, and `payments`.

The presence of a table does not mean a Worker API exists or that the customer app is connected to it.

## Customer API routes added on the migration branch (not deployed)

The following authenticated routes have now been added to `cloudflare/worker.js` on branch `migration/cloudflare-d1-customer-phase1`, with matching typed wrappers in `src/lib/cloudflareApi.ts`:

- `GET/PUT /api/customer/profile`
- `GET/POST/DELETE /api/customer/favorites` (product and store favorites)
- `GET /api/customer/wallet` (read-only balance, ledger and request history)
- `POST /api/customer/wallet/requests` (Admin-reviewed deposit/withdrawal request; never directly changes balance)
- `GET/POST /api/customer/feedback`
- `GET/POST /api/customer/refunds` (only paid delivered/cancelled orders; never pays a refund)
- `GET /api/customer/membership`

Important: these are branch-only code changes. They are not active on the deployed production Worker until reviewed and deliberately deployed. SQL statements were syntax-probed against production D1 using read-only `SELECT` and `EXPLAIN` requests; no customer rows were inserted or modified.

## Checkout blockers that must be fixed before frontend cutover

The current `POST /api/orders` implementation:
- Accepts store ID, item IDs/quantities, and delivery coordinates only.
- Does not accept or persist `cod` / `upi` payment selection.
- Always sets delivery fee to zero.
- Inserts orders with `payment_status='pending'` and `payment_method=NULL`.
- Does not use the existing `customer_checkout_requests` idempotency table.
- Checks the store's `status='active'` but does not enforce `approved=1` and `suspended=0` like the public catalog route does.
- Checks product `active=1`, but does not enforce `available=1`, `admin_approved=1`, `approval_status='approved'`, or stock decrement in the same transaction.

These are backend correctness/security gaps, not frontend issues. Do not wire the current create-order route directly into production checkout until those checks, payment method handling, delivery-fee calculation, stock reservation/decrement, and idempotency are implemented and tested.

## Frontend migration status

The customer app still imports Firebase Auth and Realtime Database in `src/App.tsx`, `src/components/AuthScreen.tsx`, and `src/firebase.ts`. The Cloudflare API client currently exists as a foundation only. The app runtime has not been switched to Cloudflare.

The deployed registration endpoint requires a password of at least 10 characters. The current AuthScreen validation and UI copy should be aligned before enabling Cloudflare registration. The Worker does not currently implement the existing referral bonus flow.


## Validation results

GitHub Actions passed the following checks for this migration branch:
- Worker JavaScript syntax validation
- Required customer API route declaration checks
- TypeScript check (`bun run lint`)
- Vite production build (`bun run build`)

The checks validate compilation and route declarations, not live API behavior. Customer endpoint SQL query shapes were separately checked with read-only `SELECT` and `EXPLAIN` requests against production D1. No insert/update/delete was executed against production.

## Safety boundary

The production Worker and D1 remain unchanged. All new route code is only in the GitHub migration branch. Read-only SQL probes and `EXPLAIN` statements were used against production D1 to validate query shapes; no customer data was inserted or modified. Firebase imports and runtime listeners still remain in the customer frontend, so this is not a completed migration.

## Checkout schema audit (2026-12-02)

Read-only audit of the currently bound production D1 schema confirmed:

- `orders` has `checkout_request_id`, `payment_method`, `transaction_id`, `customer_address`, `customer_phone`, `delivery_slot`, `discount_paise`, `handling_fee_paise`, and `rider_tip_paise` columns.
- `customer_checkout_requests` enforces `UNIQUE(customer_id, idempotency_key)`; allowed payment methods in the table constraint are `cod`, `upi`, and `wallet`.
- A unique partial index prevents duplicate order rows for the same `checkout_request_id` and store.
- A unique partial index prevents duplicate non-empty UPI transaction IDs.
- `payments` supports a gateway identifier, gateway payment ID, amount, and pending status.
- Product approval fields are `available`, `admin_approved`, and `approval_status`; store eligibility fields are `status`, `approved`, and `suspended`.

The current production sample rows are not valid checkout fixtures: the sample store is not approved and is closed; the sample product is not admin-approved and remains pending. These are observations from read-only queries, not changes to production.

### Implementation guardrails

Do not trust client-supplied prices, totals, delivery fees, payment success, stock, store approval, or product approval. UPI orders must remain unpaid/pending until a trusted payment verification process confirms them; a customer-entered UTR is not proof of payment. COD orders may be created as pending payment, but must still pass all stock and eligibility checks. Checkout must use the existing idempotency constraints and handle concurrent stock changes safely. The current `POST /api/orders` handler does not yet meet these requirements and must not be treated as production-ready.

### Latest branch validation

GitHub Actions run `46915369873` for commit `a2d51eb99c47b653c611dc4f4cbaeb75485a5b40` completed with conclusion `success`. This validates the branch's configured build checks; it does not certify live checkout behavior.

## Customer authentication frontend cutover (branch-only)

The customer AuthScreen now calls the Cloudflare JWT `/api/auth/login` and `/api/auth/register` APIs. The app restores and validates its saved session through `GET /api/auth/me`, listens for the app's auth-changed event, and clears the Cloudflare session on logout. Registration validation now matches the Worker requirement of a 10-character minimum password. Google sign-in is intentionally disabled because there is no Cloudflare Google-token exchange endpoint. Customer password reset is also not offered in this cutover because the existing Worker forgot-password handler is rider-only and must not be reused for customer accounts.

**This is not a deployable full Firebase removal yet.** `src/App.tsx` still imports Firebase Realtime Database and still uses RTDB listeners/writes for catalog, profile, orders, wallet, settings, and other customer state. Switching the login identity to Cloudflare while those paths remain Firebase-backed would leave the customer runtime partially disconnected. Keep this branch in review; do not deploy it as a completed migration. Next work must migrate the RTDB data flows to the corresponding D1 APIs and remove `src/firebase.ts` and the Firebase dependency only after the last import is gone.
