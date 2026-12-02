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

## Missing customer API routes

No deployed Worker routes were found for:
- Reading/updating customer address and profile details
- Customer product/store favorites
- Wallet balance and transaction history
- Wallet deposit/withdrawal requests
- UPI payment verification or payment status
- Customer refund requests and refund status
- Customer feedback submission/history
- Account deletion request/cancellation
- Membership/Chutki Plus status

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

## Safety boundary

This audit made read-only requests to inspect the Worker and D1 schema. It did not write to production D1, change Worker code, delete Firebase code, or claim the app is migrated.
