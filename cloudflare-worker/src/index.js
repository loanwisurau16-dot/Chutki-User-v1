import { generatePaytmSignature, verifyPaytmSignature, verifyPaytmCallback } from "./paytm-checksum.mjs";
import { aggregateCheckoutQuantities, buildStoreOrderTotals, calculateStoreDiscountPaise, resolveFirstOrderFeeOffer } from "./checkout-math.mjs";
import { chooseRiderCandidate, isWithinStorePickupGeofence } from "./rider-dispatch.mjs";
import { encryptPickupCode, decryptPickupCode, sha256Hex } from "./pickup-code-crypto.mjs";
import { calculateCheckoutTripEarning } from "./trip-earnings.mjs";
import { calculatePendingStorePayment, classifyStoreEarningsLedgerStatus } from "./store-earnings-ledger.mjs";
import { resolveStorePayoutLimits } from "./store-payout-limits.mjs";
import { resolveDeliveryPricing } from "./delivery-pricing.mjs";
import {
  getEffectiveStoreOpen,
  getStoreStatusOverrideExpiry,
  isStoreIconPreset,
  parseStoreOperatingHours
} from "./store-schedule.mjs";
import { ensureAutomaticCustomerCodRestriction, isCustomerCodRestricted, resolveCustomerSpamScore } from "./customer-cod-restriction.mjs";
import { isMaintenanceCustomerAllowed } from "./maintenance-access.mjs";
import { decodeHeroBannerDataUrl, getHeroBannerObjectKey } from "./hero-banner-images.mjs";
import {
  DISPOSABLE_EMAIL_LIST_URL,
  FALLBACK_DISPOSABLE_EMAIL_DOMAINS,
  assessReferralRisk,
  isDisposableEmailDomain,
  normalizeEmailDomain,
  normalizeIndianPhone,
  parseDisposableEmailDomains
} from "./referral-abuse.mjs";
// Paytm initiate, callback checksum validation and server-side status verification
// are implemented below. Live payments still require merchant credentials.
const PAYTM_SERVER_SIDE_FLOW_IMPLEMENTED = true;
const encoder = new TextEncoder();

function b64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function unb64(value) {
  const s = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(s + "=".repeat((4 - s.length % 4) % 4));
  return Uint8Array.from(binary, c => c.charCodeAt(0));
}


/**
 * Optimistic D1 write for automatic COD state.
 * An auto-rule calculation must never overwrite a newer Admin ALLOW/RESTRICT
 * action or a more recent automatic risk snapshot computed concurrently.
 */
async function persistAutomaticCustomerCodRestriction(env, uid, previousValueJson, restriction, actorId) {
  const path = "customer/" + uid + "/cod-restriction";
  const now = new Date().toISOString();
  const valueJson = JSON.stringify(restriction);
  const insert = "INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?) ";
  const statement = previousValueJson == null
    ? env.DB.prepare(insert + "ON CONFLICT(path) DO NOTHING")
        .bind(path, valueJson, actorId || uid, now, now)
    : env.DB.prepare(
        insert +
        "ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at " +
        "WHERE admin_documents.value_json = ?"
      ).bind(path, valueJson, actorId || uid, now, now, previousValueJson);
  const result = await statement.run();
  return Number(result?.meta?.changes || 0) === 1;
}

async function saveEncryptedPickupCode(env, orderId, code, actorId, now) {
  const envelope = await encryptPickupCode(env.JWT_SECRET, orderId, code);
  await env.DB.prepare(
    "INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?) " +
    "ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at"
  ).bind("pickup_codes/" + orderId, JSON.stringify(envelope), actorId || null, now, now).run();
  return envelope;
}

async function ensureStorePickupCode(env, order, storeId, actorId) {
  const orderId = String(order?.id || "").trim();
  const status = String(order?.status || "").toLowerCase();
  if (!orderId || !["confirmed", "preparing", "ready_for_pickup"].includes(status) ||
      order?.pickup_verified_at != null || Number(order?.cancellation_locked || 0) === 1) {
    return null;
  }

  // Existing one-time code is reusable only when both encrypted envelope and
  // stored hash agree. A hash without an envelope is unrecoverable, so rotate it.
  const existingCode = order.pickup_code_hash
    ? await getEncryptedPickupCode(env, orderId, order.pickup_code_hash)
    : null;
  if (existingCode) return existingCode;

  const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 9000 + 1000);
  const codeHash = await sha256Hex(code);
  const envelope = await encryptPickupCode(env.JWT_SECRET, orderId, code);
  const now = new Date().toISOString();
  const path = "pickup_codes/" + orderId;
  const note = "Store recovered a missing encrypted one-time pickup code; previous hash invalidated";

  try {
    const results = await env.DB.batch([
      env.DB.prepare(
        "UPDATE orders SET pickup_code_hash=?,updated_at=? " +
        "WHERE id=? AND store_id=? AND status=? AND pickup_code_hash IS ? " +
        "AND pickup_verified_at IS NULL AND COALESCE(cancellation_locked,0)=0"
      ).bind(codeHash, now, orderId, storeId, status, order.pickup_code_hash ?? null),
      env.DB.prepare(
        "INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at) " +
        "SELECT ?,?,?,status,status,?,? FROM orders " +
        "WHERE id=? AND store_id=? AND status=? AND pickup_code_hash=? AND updated_at=? " +
        "AND pickup_verified_at IS NULL AND COALESCE(cancellation_locked,0)=0"
      ).bind(crypto.randomUUID(), orderId, actorId, note, now, orderId, storeId, status, codeHash, now),
      env.DB.prepare(
        "INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) " +
        "SELECT ?,?,?,?,? WHERE EXISTS (" +
        "SELECT 1 FROM orders WHERE id=? AND store_id=? AND status=? AND pickup_code_hash=? AND updated_at=? " +
        "AND pickup_verified_at IS NULL AND COALESCE(cancellation_locked,0)=0) " +
        "ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at"
      ).bind(path, JSON.stringify(envelope), actorId || "", now, now, orderId, storeId, status, codeHash, now)
    ]);

    const orderChanged = Number(results?.[0]?.meta?.changes || 0) === 1;
    const eventWritten = Number(results?.[1]?.meta?.changes || 0) === 1;
    const envelopeWritten = Number(results?.[2]?.meta?.changes || 0) === 1;
    if (orderChanged && eventWritten && envelopeWritten) return code;
  } catch (error) {
    console.warn("STORE_PICKUP_CODE_RECOVERY_FAILED", String(error?.message || error).slice(0, 160));
  }

  // Another Store poll may have won the optimistic-lock race. Return only the
  // code currently matching the final D1 hash; never return an orphan code.
  const latest = await env.DB.prepare(
    "SELECT pickup_code_hash,pickup_verified_at,cancellation_locked,status FROM orders WHERE id=? AND store_id=? LIMIT 1"
  ).bind(orderId, storeId).first();
  if (!latest || latest.pickup_verified_at != null || Number(latest.cancellation_locked || 0) === 1 ||
      !["confirmed", "preparing", "ready_for_pickup"].includes(String(latest.status || "").toLowerCase())) return null;
  return await getEncryptedPickupCode(env, orderId, latest.pickup_code_hash);
}

function isRiderAtStoreForPickup(order, nowMs = Date.now()) {
  return isWithinStorePickupGeofence(order, nowMs);
}

async function getEncryptedPickupCode(env, orderId, expectedHash) {
  if (!orderId || !expectedHash) return null;
  const row = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1")
    .bind("pickup_codes/" + orderId).first();
  if (!row?.value_json) return null;
  try {
    const envelope = JSON.parse(row.value_json);
    const code = await decryptPickupCode(env.JWT_SECRET, orderId, envelope);
    return await sha256Hex(code) === String(expectedHash) ? code : null;
  } catch {
    return null;
  }
}

function getPaytmConfig(env) {
  const production = String(env.PAYTM_ENVIRONMENT || "staging").trim().toLowerCase() === "production";
  const pgDomain = production ? "https://secure.paytmpayments.com" : "https://securestage.paytmpayments.com";
  const mid = String(env.PAYTM_MID || "").trim();
  const merchantKey = String(env.PAYTM_MERCHANT_KEY || "").trim();
  const websiteName = String(env.PAYTM_WEBSITE_NAME || (production ? "DEFAULT" : "WEBSTAGING")).trim();
  const callbackUrl = String(env.PAYTM_CALLBACK_URL || "https://chutki-api.nurhussainpramanik15.workers.dev/api/payments/paytm/callback").trim();
  return { production, pgDomain, mid, merchantKey, websiteName, callbackUrl };
}

function isPaytmConfigured(env) {
  if (!PAYTM_SERVER_SIDE_FLOW_IMPLEMENTED) return false;
  const config = getPaytmConfig(env);
  return !!config.mid && encoder.encode(config.merchantKey).length === 16 &&
    !!config.websiteName && /^https:\/\//i.test(config.callbackUrl);
}

async function paytmApiRequest(env, path, body) {
  const config = getPaytmConfig(env);
  if (!isPaytmConfigured(env)) throw new Error("PAYTM_NOT_CONFIGURED");
  const bodyJson = JSON.stringify(body);
  const signature = await generatePaytmSignature(bodyJson, config.merchantKey);
  const payload = JSON.stringify({ head: { signature }, body });
  let upstream;
  try {
    upstream = await fetch(config.pgDomain + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: payload
    });
  } catch {
    throw new Error("PAYTM_UPSTREAM_UNAVAILABLE");
  }
  const raw = await upstream.text();
  let json;
  try { json = JSON.parse(raw); } catch { throw new Error("PAYTM_INVALID_RESPONSE"); }
  if (!upstream.ok || !json?.body) throw new Error("PAYTM_UPSTREAM_REJECTED");
  if (!json?.head?.signature ||
      !await verifyPaytmSignature(JSON.stringify(json.body), config.merchantKey, json.head.signature)) {
    throw new Error("PAYTM_RESPONSE_SIGNATURE_INVALID");
  }
  return json.body;
}

function paytmAmountString(amountPaise) {
  const value = Number(amountPaise);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error("INVALID_PAYMENT_AMOUNT");
  return (value / 100).toFixed(2);
}

async function getPaytmOrderStatus(env, gatewayOrderId) {
  const config = getPaytmConfig(env);
  return paytmApiRequest(env, "/v3/order/status", { mid: config.mid, orderId: gatewayOrderId });
}

async function buildPaytmCashbackStatements(env, order, now) {
  const checkout = order.checkout_request_id
    ? await env.DB.prepare("SELECT cashback_paise FROM customer_checkout_requests WHERE id=? AND customer_id=? LIMIT 1")
        .bind(order.checkout_request_id, order.customer_id).first()
    : null;
  const cashbackPaise = Math.max(0, Math.floor(Number(checkout?.cashback_paise || 0)));
  if (cashbackPaise <= 0 || !order.batch_group_id) return [];
  const claimId = crypto.randomUUID();
  const claimPath = "paytm_cashback/" + order.batch_group_id;
  const profilePath = "customer/" + order.customer_id + "/profile";
  const marker = JSON.stringify({ claimId, customerId: order.customer_id, amountPaise: cashbackPaise, createdAt: now });
  return [
    env.DB.prepare("INSERT OR IGNORE INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)")
      .bind(claimPath, marker, order.customer_id, now, now),
    env.DB.prepare("INSERT INTO wallet_accounts(customer_id,balance_paise,updated_at) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM admin_documents WHERE path=? AND json_extract(value_json,'$.claimId')=?) ON CONFLICT(customer_id) DO UPDATE SET balance_paise=wallet_accounts.balance_paise+excluded.balance_paise,updated_at=excluded.updated_at")
      .bind(order.customer_id,cashbackPaise,now,claimPath,claimId),
    env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,'CREDIT',?,'Paytm order cashback','CASHBACK',?,?,? WHERE EXISTS(SELECT 1 FROM admin_documents WHERE path=? AND json_extract(value_json,'$.claimId')=?)")
      .bind(crypto.randomUUID(), order.customer_id, cashbackPaise, order.batch_group_id, order.customer_id, now, claimPath, claimId),
    env.DB.prepare("UPDATE admin_documents SET value_json=json_set(json_set(value_json,'$.walletBalance',COALESCE(CAST(json_extract(value_json,'$.walletBalance') AS REAL),0)+?),'$.totalCashbackEarned',COALESCE(CAST(json_extract(value_json,'$.totalCashbackEarned') AS REAL),0)+?),updated_at=? WHERE path=? AND EXISTS(SELECT 1 FROM admin_documents WHERE path=? AND json_extract(value_json,'$.claimId')=?)")
      .bind(cashbackPaise / 100, cashbackPaise / 100, now, profilePath, claimPath, claimId)
  ];
}

async function syncPaytmPayment(env, gatewayOrderId) {
  const payment = await env.DB.prepare(
    "SELECT id,order_id,gateway,gateway_payment_id,amount_paise,status FROM payments WHERE gateway='PAYTM' AND gateway_payment_id=? LIMIT 1"
  ).bind(gatewayOrderId).first();
  if (!payment) return { found: false, status: "NOT_FOUND" };
  const order = await env.DB.prepare(
    "SELECT id,customer_id,batch_group_id,checkout_request_id FROM orders WHERE id=? LIMIT 1"
  ).bind(payment.order_id).first();
  if (!order) throw new Error("PAYTM_LOCAL_ORDER_NOT_FOUND");
  if (payment.status === "success") {
    // Recover a legacy success where the payment was marked paid but the old
    // separate cashback batch had failed. The unique claim makes this retry safe.
    const now = new Date().toISOString();
    const cashbackStatements = await buildPaytmCashbackStatements(env, order, now);
    if (cashbackStatements.length) await env.DB.batch(cashbackStatements);
    await dispatchUnassignedOrders(env);
    return { found: true, status: "TXN_SUCCESS", orderId: payment.order_id, alreadyVerified: true };
  }
  const config = getPaytmConfig(env);
  const result = await getPaytmOrderStatus(env, gatewayOrderId);
  const info = result.resultInfo || {};
  const state = String(info.resultStatus || "").toUpperCase();
  if (String(result.mid || "") !== config.mid || String(result.orderId || "") !== gatewayOrderId) {
    throw new Error("PAYTM_STATUS_IDENTITY_MISMATCH");
  }
  const returnedPaise = Math.round(Number(result.txnAmount) * 100);
  if (state === "TXN_SUCCESS" &&
      (!Number.isSafeInteger(returnedPaise) || returnedPaise !== Number(payment.amount_paise))) {
    await env.DB.prepare("UPDATE payments SET status='amount_mismatch' WHERE id=? AND status!='success'").bind(payment.id).run();
    await env.DB.prepare("INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?,?)")
      .bind(crypto.randomUUID(), order.customer_id, "", "PAYTM_AMOUNT_MISMATCH", "payment", payment.id,
        JSON.stringify({ gatewayOrderId, expectedPaise: Number(payment.amount_paise), returnedPaise: Number.isFinite(returnedPaise) ? returnedPaise : null })).run();
    return { found: true, status: "AMOUNT_MISMATCH", orderId: payment.order_id };
  }
  if (state === "TXN_SUCCESS") {
    const now = new Date().toISOString();
    const txnId = String(result.txnId || "").slice(0, 100);
    const groupCount = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM orders WHERE customer_id=? AND batch_group_id=? AND payment_method='PAYTM'"
    ).bind(order.customer_id, order.batch_group_id).first();
    const cashbackStatements = await buildPaytmCashbackStatements(env, order, now);
    const statements = [
      env.DB.prepare("UPDATE payments SET status='success' WHERE id=? AND status!='success'").bind(payment.id),
      env.DB.prepare("UPDATE orders SET payment_status='verified',transaction_id=?,payment_reference=?,updated_at=? WHERE customer_id=? AND batch_group_id=? AND payment_method='PAYTM' AND LOWER(COALESCE(payment_status,'')) NOT IN ('verified','refunded')")
        .bind(txnId, txnId, now, order.customer_id, order.batch_group_id),
      env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise) SELECT 'PAYTM_VERIFY_GUARD',NULL,NULL,NULL WHERE (SELECT COUNT(*) FROM orders WHERE customer_id=? AND batch_group_id=? AND payment_method='PAYTM' AND LOWER(COALESCE(payment_status,'')) IN ('verified','refunded')) != ?")
        .bind(order.customer_id, order.batch_group_id, Number(groupCount?.count || 0)),
      env.DB.prepare("INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?,?)")
        .bind(crypto.randomUUID(), order.customer_id, "", "PAYTM_PAYMENT_VERIFIED", "order_group", order.batch_group_id,
          JSON.stringify({ gatewayOrderId, txnId, amountPaise: Number(payment.amount_paise) })),
      ...cashbackStatements
    ];
    await env.DB.batch(statements);
    await dispatchUnassignedOrders(env);
    return { found: true, status: "TXN_SUCCESS", orderId: payment.order_id, txnId, amountPaise: returnedPaise };
  }
  if (state === "TXN_FAILURE") {
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare("UPDATE payments SET status='failed' WHERE id=? AND status NOT IN ('success','amount_mismatch','utr_conflict')").bind(payment.id),
      env.DB.prepare("UPDATE orders SET payment_status='failed',updated_at=? WHERE customer_id=? AND batch_group_id=? AND payment_method='PAYTM' AND LOWER(COALESCE(payment_status,'')) NOT IN ('verified','refunded')")
        .bind(now, order.customer_id, order.batch_group_id)
    ]);
    return { found: true, status: "TXN_FAILURE", orderId: payment.order_id, message: String(info.resultMsg || "Payment failed").slice(0, 180) };
  }
  await env.DB.prepare("UPDATE payments SET status='pending' WHERE id=? AND status NOT IN ('success','failed','amount_mismatch')").bind(payment.id).run();
  return { found: true, status: "PENDING", orderId: payment.order_id };
}

async function createPaytmTransaction(env, uid, body) {
  if (!isPaytmConfigured(env)) return response({ success: false, code: "PAYTM_NOT_CONFIGURED", message: "Paytm Merchant API credentials are not configured on the secure Worker." }, 503);
  const publicRow = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path='publicSettings' LIMIT 1").first();
  let settings = {};
  try { settings = publicRow?.value_json ? JSON.parse(publicRow.value_json) : {}; } catch {}
  if (settings.allowPaytmGateway !== true) return response({ success: false, message: "Paytm Gateway is disabled by Admin." }, 403);
  const groupId = String(body.groupId || "").trim().slice(0, 100);
  if (!groupId) return response({ success: false, message: "Order group is required." }, 400);
  const orders = await env.DB.prepare(
    "SELECT id,customer_id,batch_group_id,total_paise,payment_method,payment_status,status,checkout_request_id FROM orders WHERE customer_id=? AND batch_group_id=? ORDER BY created_at ASC"
  ).bind(uid, groupId).all();
  if (!orders.results?.length || orders.results.some(row => row.payment_method !== "PAYTM" || ["cancelled","rejected","delivered"].includes(String(row.status).toLowerCase()))) {
    return response({ success: false, message: "Paytm payment order is invalid or unavailable." }, 404);
  }
  if (orders.results.every(row => ["verified","paid"].includes(String(row.payment_status || "").toLowerCase()))) {
    return response({ success: true, alreadyPaid: true, paymentStatus: "verified", groupId });
  }
  const settledRows = orders.results.filter(row => ["verified","paid","refunded"].includes(String(row.payment_status || "").toLowerCase()));
  if (settledRows.length > 0) {
    return response({success:false,code:"PAYMENT_GROUP_INCONSISTENT",message:"This checkout has a partially settled or refunded payment. Admin reconciliation is required before retrying payment."},409);
  }
  const totalPaise = orders.results.reduce((sum, row) => sum + Number(row.total_paise || 0), 0);
  if (!Number.isSafeInteger(totalPaise) || totalPaise <= 0) return response({ success: false, message: "Invalid payment amount." }, 400);
  const primaryOrder = orders.results[0];
  const customer = await env.DB.prepare("SELECT id,email,phone,name FROM users WHERE id=? AND role='customer' AND status='active'").bind(uid).first();
  if (!customer) return response({ success: false, message: "Customer account is not active." }, 403);
  const activeAttempt = await env.DB.prepare(
    "SELECT id,gateway_payment_id,status,created_at FROM payments WHERE order_id=? AND gateway='PAYTM' AND status IN ('initiating','initiated','pending') ORDER BY created_at DESC LIMIT 1"
  ).bind(primaryOrder.id).first();
  if (activeAttempt) return response({ success: false, code: "PAYTM_ATTEMPT_PENDING", message: "A Paytm payment attempt is already pending. Check its status before starting another attempt." }, 409);
  const disputedAttempt = await env.DB.prepare(
    "SELECT id,status FROM payments WHERE order_id=? AND gateway='PAYTM' AND status IN ('amount_mismatch','utr_conflict') ORDER BY created_at DESC LIMIT 1"
  ).bind(primaryOrder.id).first();
  if (disputedAttempt) return response({success:false,code:"PAYMENT_ATTEMPT_REVIEW",message:"A previous Paytm payment has an amount mismatch and needs Admin reconciliation. Do not pay again."},409);
  const config = getPaytmConfig(env);
  const gatewayOrderId = "CTK_" + Date.now().toString(36).toUpperCase() + "_" + crypto.randomUUID().replace(/-/g, "").slice(0, 16).toUpperCase();
  const paymentId = crypto.randomUUID();
  const amount = paytmAmountString(totalPaise);
  const paytmBody = {
    requestType: "Payment",
    mid: config.mid,
    websiteName: config.websiteName,
    orderId: gatewayOrderId,
    callbackUrl: config.callbackUrl,
    txnAmount: { value: amount, currency: "INR" },
    userInfo: { custId: uid, ...(customer.phone ? { mobile: String(customer.phone).replace(/\D/g, "").slice(-10) } : {}), ...(customer.email ? { email: String(customer.email).slice(0, 120) } : {}) }
  };
  const now = new Date().toISOString();
  try {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO payments(id,order_id,gateway,gateway_payment_id,amount_paise,status,created_at) VALUES(?,?,'PAYTM',?,?, 'initiating',?)")
        .bind(paymentId, primaryOrder.id, gatewayOrderId, totalPaise, now),
      env.DB.prepare("UPDATE orders SET transaction_id=?,payment_reference=?,payment_status='pending_verification',updated_at=? WHERE customer_id=? AND batch_group_id=? AND payment_method='PAYTM' AND LOWER(COALESCE(payment_status,'')) NOT IN ('verified','paid','refunded') AND LOWER(status) NOT IN ('cancelled','rejected','delivered')")
        .bind(gatewayOrderId, gatewayOrderId, now, uid, groupId),
      env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise) SELECT 'PAYTM_INIT_GROUP_GUARD',NULL,NULL,NULL WHERE (SELECT COUNT(*) FROM orders WHERE customer_id=? AND batch_group_id=? AND payment_method='PAYTM' AND transaction_id=? AND payment_reference=? AND updated_at=?) != ?")
        .bind(uid,groupId,gatewayOrderId,gatewayOrderId,now,orders.results.length)
    ]);
  } catch(error) {
    if(String(error?.message||error).toLowerCase().includes("unique")) {
      return response({success:false,code:"PAYTM_ATTEMPT_PENDING",message:"A Paytm payment attempt is already active for this checkout. Check its status before retrying."},409);
    }
    const dbError = String(error?.message||error).toLowerCase();
    if(dbError.includes("payments.") || dbError.includes("not null constraint failed")) {
      return response({success:false,code:"PAYTM_ORDER_CHANGED",message:"Checkout changed while payment was starting. Refresh Orders and retry only after checking payment status."},409);
    }
    throw error;
  }
  try {
    const result = await paytmApiRequest(env, "/theia/api/v1/initiateTransaction?mid=" + encodeURIComponent(config.mid) + "&orderId=" + encodeURIComponent(gatewayOrderId), paytmBody);
    if (String(result.resultInfo?.resultStatus || "") !== "S" || !result.txnToken) throw new Error("PAYTM_INITIATE_FAILED");
    await env.DB.prepare("UPDATE payments SET status='initiated' WHERE id=? AND status='initiating'").bind(paymentId).run();
    return response({ success: true, groupId, gatewayOrderId, txnToken: String(result.txnToken), tokenType: "TXN_TOKEN", amount, mid: config.mid, pgDomain: config.pgDomain });
  } catch (error) {
    const failedAt = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare("UPDATE payments SET status='failed' WHERE id=? AND status='initiating'").bind(paymentId),
      env.DB.prepare("UPDATE orders SET payment_status='failed',updated_at=? WHERE customer_id=? AND batch_group_id=? AND payment_method='PAYTM' AND transaction_id=? AND payment_status='pending_verification'")
        .bind(failedAt,uid,groupId,gatewayOrderId)
    ]);
    const safeCode = String(error?.message || "").startsWith("PAYTM_") ? String(error.message) : "PAYTM_INITIATE_FAILED";
    return response({ success: false, code: safeCode, message: "Paytm could not start this payment. No payment was confirmed; retry or use Manual UPI." }, 502);
  }
}


function getFamGatewayApiKey(env) {
  return String(env.FAMGATEWAY_API_KEY || "").trim();
}
function isFamGatewayConfigured(env) {
  return getFamGatewayApiKey(env).length >= 16;
}
async function famGatewayApiRequest(env, path, init, allowedStatuses = []) {
  const apiKey = getFamGatewayApiKey(env);
  if (!apiKey) throw new Error("FAMGATEWAY_NOT_CONFIGURED");
  let upstream;
  try {
    upstream = await fetch("https://famgateway.in" + path, {
      ...(init || {}),
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Api-Key": apiKey,
        ...((init && init.headers) || {})
      }
    });
  } catch {
    throw new Error("FAMGATEWAY_UPSTREAM_UNAVAILABLE");
  }
  const raw = await upstream.text();
  let json;
  try { json = JSON.parse(raw); } catch { throw new Error("FAMGATEWAY_INVALID_RESPONSE"); }
  const state = String(json.status || "").toLowerCase();
  if (!upstream.ok || (state !== "success" && !allowedStatuses.includes(state))) {
    throw new Error(upstream.status === 401 ? "FAMGATEWAY_AUTH_FAILED" :
      upstream.status === 429 ? "FAMGATEWAY_RATE_LIMITED" : "FAMGATEWAY_UPSTREAM_REJECTED");
  }
  return json;
}
function validFamGatewayUrl(value, checkout) {
  try {
    const u = new URL(String(value || ""));
    return u.protocol === "https:" &&
      (u.hostname === "famgateway.in" || u.hostname === "www.famgateway.in") &&
      (checkout ? u.pathname === "/pay.php" : u.pathname === "/api/qr-image.php");
  } catch { return false; }
}
async function createFamGatewayTransaction(env, uid, body) {
  if (!isFamGatewayConfigured(env)) return response({success:false,code:"FAMGATEWAY_NOT_CONFIGURED",message:"FamGateway API key is not configured on the secure Worker."},503);
  const publicRow = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path='publicSettings' LIMIT 1").first();
  let settings = {};
  try { settings = publicRow && publicRow.value_json ? JSON.parse(publicRow.value_json) : {}; } catch {}
  if (settings.allowFamGateway !== true) return response({success:false,message:"FamGateway is disabled by Admin."},403);

  const groupId = String(body.groupId || "").trim().slice(0,100);
  if (!groupId) return response({success:false,message:"Order group is required."},400);
  const orders = await env.DB.prepare(
    "SELECT id,customer_id,batch_group_id,total_paise,payment_method,payment_status,status,checkout_request_id FROM orders WHERE customer_id=? AND batch_group_id=? ORDER BY created_at ASC"
  ).bind(uid,groupId).all();
  if (!orders.results || !orders.results.length ||
      orders.results.some(row => row.payment_method !== "FAMGATEWAY" ||
        ["cancelled","rejected","delivered"].includes(String(row.status || "").toLowerCase()))) {
    return response({success:false,message:"FamGateway payment order is invalid or unavailable."},404);
  }
  if (orders.results.every(row => ["verified","paid"].includes(String(row.payment_status || "").toLowerCase()))) {
    return response({success:true,alreadyPaid:true,paymentStatus:"verified",groupId});
  }
  const settledRows = orders.results.filter(row => ["verified","paid","refunded"].includes(String(row.payment_status || "").toLowerCase()));
  if (settledRows.length > 0) {
    return response({success:false,code:"PAYMENT_GROUP_INCONSISTENT",message:"This checkout has a partially settled or refunded payment. Admin reconciliation is required before retrying payment."},409);
  }
  const primaryOrder = orders.results[0];
  const totalPaise = orders.results.reduce((sum,row) => sum + Number(row.total_paise || 0),0);
  if (!Number.isSafeInteger(totalPaise) || totalPaise < 100) return response({success:false,message:"Invalid payment amount."},400);

  const activeAttempt = await env.DB.prepare(
    "SELECT id,gateway_payment_id,status FROM payments WHERE order_id=? AND gateway='FAMGATEWAY' AND status IN ('initiating','pending','initiated') ORDER BY created_at DESC LIMIT 1"
  ).bind(primaryOrder.id).first();
  if (activeAttempt && activeAttempt.gateway_payment_id) {
    const metaRow = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1")
      .bind("famgateway_order/" + activeAttempt.gateway_payment_id).first();
    let meta = {};
    try { meta = metaRow && metaRow.value_json ? JSON.parse(metaRow.value_json) : {}; } catch {}
    if (meta.checkoutUrl && Number(meta.expiresAtMs || 0) > Date.now()) return response({success:true,...meta,resumed:true});
    return response({success:false,code:"FAMGATEWAY_ATTEMPT_PENDING",message:"A FamGateway payment attempt is pending. Check its status before creating another payment."},409);
  }
  if (activeAttempt) {
    return response({success:false,code:"FAMGATEWAY_ATTEMPT_STARTING",message:"FamGateway is already starting this checkout. Do not retry until the first attempt status is known."},409);
  }
  const disputedAttempt = await env.DB.prepare(
    "SELECT id,status FROM payments WHERE order_id=? AND gateway='FAMGATEWAY' AND status IN ('amount_mismatch','utr_conflict') ORDER BY created_at DESC LIMIT 1"
  ).bind(primaryOrder.id).first();
  if (disputedAttempt) return response({success:false,code:"PAYMENT_ATTEMPT_REVIEW",message:"A previous FamGateway payment has an amount mismatch or UTR conflict and needs Admin reconciliation. Do not pay again."},409);

  const customer = await env.DB.prepare("SELECT id,email,phone,name FROM users WHERE id=? AND role='customer' AND status='active'").bind(uid).first();
  if (!customer) return response({success:false,message:"Customer account is not active."},403);

  const paymentId = crypto.randomUUID();
  const now = new Date().toISOString();
  try {
    await env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise,status,created_at) VALUES(?,?,'FAMGATEWAY',?,'initiating',?)")
      .bind(paymentId,primaryOrder.id,totalPaise,now).run();
  } catch(error) {
    if(String(error?.message||error).toLowerCase().includes("unique")) {
      return response({success:false,code:"FAMGATEWAY_ATTEMPT_PENDING",message:"A FamGateway payment attempt is already active for this checkout."},409);
    }
    throw error;
  }

  let created;
  try {
    const result = await famGatewayApiRequest(env,"/api/create-order",{
      method:"POST",
      body:JSON.stringify({
        amount:Number((totalPaise/100).toFixed(2)),
        customer_name:String(customer.name || "Chutki Customer").slice(0,100),
        customer_email:String(customer.email || "").slice(0,120),
        customer_phone:String(customer.phone || "").replace(/\D/g,"").slice(-10),
        webhook_url:"https://chutki-api.nurhussainpramanik15.workers.dev/api/payments/famgateway/webhook"
      })
    });
    created = result.data || result;
  } catch (error) {
    await env.DB.prepare("UPDATE payments SET status='failed' WHERE id=? AND status='initiating'").bind(paymentId).run().catch(()=>{});
    const code = String(error && error.message || "").startsWith("FAMGATEWAY_") ? String(error.message) : "FAMGATEWAY_CREATE_FAILED";
    return response({success:false,code,message:"FamGateway could not create a payment session. No payment was confirmed; use Manual UPI or retry after checking Orders."},502);
  }

  const gatewayOrderId = String(created.order_id || "").trim().slice(0,100);
  const basePaise = Math.round(Number(created.amount) * 100);
  const payableAmount = Number(created.payable_amount !== undefined ? created.payable_amount : created.amount);
  const payablePaise = Math.round(payableAmount * 100);
  const checkoutUrl = String(created.checkout_url || "");
  const qrUrl = String(created.qr_url || "");
  const upiIntent = String(created.upi_intent || "");
  if (!/^[A-Za-z0-9_-]{5,100}$/.test(gatewayOrderId) ||
      basePaise !== totalPaise || !Number.isSafeInteger(payablePaise) ||
      payablePaise < totalPaise || payablePaise > totalPaise + 1 ||
      !validFamGatewayUrl(checkoutUrl,true) || !validFamGatewayUrl(qrUrl,false) ||
      !/^upi:\/\/pay\?/i.test(upiIntent)) {
    await env.DB.prepare("UPDATE payments SET status='failed' WHERE id=? AND status='initiating'").bind(paymentId).run();
    return response({success:false,code:"FAMGATEWAY_RESPONSE_INVALID",message:"FamGateway returned an invalid order, amount, QR or checkout link. Chutki has not marked the order paid."},502);
  }

  const paymentMeta = {
    groupId,gatewayOrderId,checkoutUrl,qrUrl,upiIntent,
    payableAmount:payableAmount.toFixed(2),amountPaise:payablePaise,
    expiresAt:String(created.expires_at_ist || ""),
    expiresAtMs:Date.now()+5*60*1000,status:"pending"
  };
  try {
    await env.DB.batch([
      env.DB.prepare("UPDATE payments SET gateway_payment_id=?,amount_paise=?,status='pending' WHERE id=? AND status='initiating'")
        .bind(gatewayOrderId,payablePaise,paymentId),
      env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise) SELECT 'FAMGATEWAY_CREATE_GUARD',NULL,NULL,NULL WHERE changes()!=1"),
      env.DB.prepare("UPDATE orders SET transaction_id=?,payment_reference=?,payment_status='pending_verification',updated_at=? WHERE customer_id=? AND batch_group_id=? AND payment_method='FAMGATEWAY' AND LOWER(COALESCE(payment_status,'')) NOT IN ('verified','paid','refunded') AND LOWER(status) NOT IN ('cancelled','rejected','delivered')")
        .bind(gatewayOrderId,gatewayOrderId,now,uid,groupId),
      env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise) SELECT 'FAMGATEWAY_GROUP_GUARD',NULL,NULL,NULL WHERE (SELECT COUNT(*) FROM orders WHERE customer_id=? AND batch_group_id=? AND payment_method='FAMGATEWAY' AND transaction_id=? AND payment_reference=? AND payment_status='pending_verification' AND updated_at=?) != ?")
        .bind(uid,groupId,gatewayOrderId,gatewayOrderId,now,orders.results.length),
      env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at")
        .bind("famgateway_order/"+gatewayOrderId,JSON.stringify({...paymentMeta,customerId:uid,paymentId}),uid,now,now)
    ]);
  } catch(error) {
    await env.DB.prepare("UPDATE payments SET status='failed' WHERE id=? AND status='initiating'").bind(paymentId).run().catch(()=>{});
    const detail=String(error?.message||error).toLowerCase();
    if(detail.includes("payments.") || detail.includes("not null constraint failed")) {
      return response({success:false,code:"FAMGATEWAY_ORDER_CHANGED",message:"The checkout changed while payment was starting. The payment attempt was closed; refresh Orders before retrying."},409);
    }
    return response({success:false,code:"FAMGATEWAY_LOCAL_SAVE_FAILED",message:"FamGateway created a session but Chutki could not save it. Do not pay again; contact support before retrying."},500);
  }
  return response({success:true,...paymentMeta});
}
async function buildFamGatewayCashbackStatements(env,payment,now) {
  const checkout = payment.checkout_request_id
    ? await env.DB.prepare("SELECT cashback_paise FROM customer_checkout_requests WHERE id=? AND customer_id=? LIMIT 1")
        .bind(payment.checkout_request_id,payment.customer_id).first()
    : null;
  const cashbackPaise = Math.max(0,Math.floor(Number(checkout && checkout.cashback_paise || 0)));
  if (cashbackPaise <= 0 || !payment.batch_group_id) return [];
  const claimId = crypto.randomUUID();
  const claimPath = "famgateway_cashback/" + payment.batch_group_id;
  const profilePath = "customer/" + payment.customer_id + "/profile";
  const marker = JSON.stringify({claimId,customerId:payment.customer_id,amountPaise:cashbackPaise,createdAt:now});
  return [
    env.DB.prepare("INSERT OR IGNORE INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)")
      .bind(claimPath,marker,payment.customer_id,now,now),
    env.DB.prepare("INSERT INTO wallet_accounts(customer_id,balance_paise,updated_at) SELECT ?,?,? WHERE EXISTS(SELECT 1 FROM admin_documents WHERE path=? AND json_extract(value_json,'$.claimId')=?) ON CONFLICT(customer_id) DO UPDATE SET balance_paise=wallet_accounts.balance_paise+excluded.balance_paise,updated_at=excluded.updated_at")
      .bind(payment.customer_id,cashbackPaise,now,claimPath,claimId),
    env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,'CREDIT',?,'FamGateway order cashback','CASHBACK',?,?,? WHERE EXISTS(SELECT 1 FROM admin_documents WHERE path=? AND json_extract(value_json,'$.claimId')=?)")
      .bind(crypto.randomUUID(),payment.customer_id,cashbackPaise,payment.batch_group_id,payment.customer_id,now,claimPath,claimId),
    env.DB.prepare("UPDATE admin_documents SET value_json=json_set(json_set(value_json,'$.walletBalance',COALESCE(CAST(json_extract(value_json,'$.walletBalance') AS REAL),0)+?),'$.totalCashbackEarned',COALESCE(CAST(json_extract(value_json,'$.totalCashbackEarned') AS REAL),0)+?),updated_at=? WHERE path=? AND EXISTS(SELECT 1 FROM admin_documents WHERE path=? AND json_extract(value_json,'$.claimId')=?)")
      .bind(cashbackPaise/100,cashbackPaise/100,now,profilePath,claimPath,claimId)
  ];
}

async function syncFamGatewayPayment(env,gatewayOrderId) {
  const payment = await env.DB.prepare(
    "SELECT p.id,p.order_id,p.gateway_payment_id,p.amount_paise,p.status,o.customer_id,o.batch_group_id,o.checkout_request_id FROM payments p JOIN orders o ON o.id=p.order_id WHERE p.gateway='FAMGATEWAY' AND p.gateway_payment_id=? LIMIT 1"
  ).bind(gatewayOrderId).first();
  if (!payment) return {found:false,status:"NOT_FOUND"};
  if (payment.status === "success") {
    // Recover any legacy successful payment where cashback had not yet been credited.
    const retryNow = new Date().toISOString();
    const retryStatements = await buildFamGatewayCashbackStatements(env,payment,retryNow);
    if (retryStatements.length) await env.DB.batch(retryStatements);
    await dispatchUnassignedOrders(env);
    return {found:true,status:"TXN_SUCCESS",orderId:payment.order_id,alreadyVerified:true};
  }

  const result = await famGatewayApiRequest(env,"/api/verify-order.php?order_id="+encodeURIComponent(gatewayOrderId),{method:"GET"},["pending","expired"]);
  const data = result.data || result;
  const state = String(result.status || data.status || "").toLowerCase();
  const returnedId = String(data.order_id || result.order_id || "");
  if (returnedId && returnedId !== gatewayOrderId) throw new Error("FAMGATEWAY_ORDER_IDENTITY_MISMATCH");
  const metaPath = "famgateway_order/" + gatewayOrderId;

  if (state === "expired") {
    const now = new Date().toISOString();
    await env.DB.prepare("UPDATE payments SET status='expired' WHERE id=? AND status NOT IN ('success','amount_mismatch','utr_conflict')").bind(payment.id).run();
    const row = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1").bind(metaPath).first();
    let meta = {};
    try { meta = row && row.value_json ? JSON.parse(row.value_json) : {}; } catch {}
    await env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_at=excluded.updated_at")
      .bind(metaPath,JSON.stringify({...meta,status:"expired"}),payment.customer_id,now,now).run();
    return {found:true,status:"EXPIRED",orderId:payment.order_id};
  }
  if (state !== "success") {
    await env.DB.prepare("UPDATE payments SET status='pending' WHERE id=? AND status NOT IN ('success','amount_mismatch','utr_conflict')").bind(payment.id).run();
    return {found:true,status:"PENDING",orderId:payment.order_id};
  }

  const amountPaise = Math.round(Number(data.amount)*100);
  const utr = String(data.utr || "").replace(/\s/g,"");
  const transactionId = String(data.transaction_id || "").slice(0,100);
  if (!Number.isSafeInteger(amountPaise) || amountPaise !== Number(payment.amount_paise)) {
    await env.DB.prepare("UPDATE payments SET status='amount_mismatch' WHERE id=? AND status!='success'").bind(payment.id).run();
    await env.DB.prepare("INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?,?)")
      .bind(crypto.randomUUID(),payment.customer_id,"","FAMGATEWAY_AMOUNT_MISMATCH","payment",payment.id,JSON.stringify({gatewayOrderId,expectedPaise:Number(payment.amount_paise),returnedPaise:Number.isFinite(amountPaise)?amountPaise:null})).run();
    return {found:true,status:"AMOUNT_MISMATCH",orderId:payment.order_id};
  }
  if (!/^\d{12}$/.test(utr) || !transactionId) return {found:true,status:"PENDING",orderId:payment.order_id};

  const now = new Date().toISOString();
  const usedUtrPath = "used_utr/" + utr;
  await env.DB.prepare("INSERT OR IGNORE INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)")
    .bind(usedUtrPath,JSON.stringify({customerId:payment.customer_id,createdAt:now,gateway:"FAMGATEWAY",gatewayOrderId,groupId:payment.batch_group_id,transactionId}),payment.customer_id,now,now).run();
  const usedRow = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1").bind(usedUtrPath).first();
  let used = {};
  try { used = usedRow && usedRow.value_json ? JSON.parse(usedRow.value_json) : {}; } catch {}
  if (used.gatewayOrderId !== gatewayOrderId) {
    await env.DB.prepare("UPDATE payments SET status='utr_conflict' WHERE id=? AND status!='success'").bind(payment.id).run();
    await env.DB.prepare("INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?,?)")
      .bind(crypto.randomUUID(),payment.customer_id,"","FAMGATEWAY_DUPLICATE_UTR","payment",payment.id,JSON.stringify({gatewayOrderId,utr,conflictingGatewayOrderId:String(used.gatewayOrderId || "")})).run();
    return {found:true,status:"UTR_CONFLICT",orderId:payment.order_id};
  }

  const groupCount = await env.DB.prepare("SELECT COUNT(*) AS count FROM orders WHERE customer_id=? AND batch_group_id=? AND payment_method='FAMGATEWAY'")
    .bind(payment.customer_id,payment.batch_group_id).first();
  const cashbackStatements = await buildFamGatewayCashbackStatements(env,payment,now);
  await env.DB.batch([
    env.DB.prepare("UPDATE payments SET status='success' WHERE id=? AND status!='success'").bind(payment.id),
    env.DB.prepare("UPDATE orders SET payment_status='verified',transaction_id=?,payment_reference=?,updated_at=? WHERE customer_id=? AND batch_group_id=? AND payment_method='FAMGATEWAY' AND LOWER(COALESCE(payment_status,'')) NOT IN ('verified','refunded')")
      .bind(transactionId,utr,now,payment.customer_id,payment.batch_group_id),
    env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise) SELECT 'FAMGATEWAY_VERIFY_GUARD',NULL,NULL,NULL WHERE (SELECT COUNT(*) FROM orders WHERE customer_id=? AND batch_group_id=? AND payment_method='FAMGATEWAY' AND LOWER(COALESCE(payment_status,'')) IN ('verified','refunded')) != ?")
      .bind(payment.customer_id,payment.batch_group_id,Number(groupCount?.count||0)),
    env.DB.prepare("INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?,?)")
      .bind(crypto.randomUUID(),payment.customer_id,"","FAMGATEWAY_PAYMENT_VERIFIED","order_group",payment.batch_group_id,JSON.stringify({gatewayOrderId,transactionId,utr,amountPaise})),
    ...cashbackStatements
  ]);
  await dispatchUnassignedOrders(env);

  const latest = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1").bind(metaPath).first();
  let meta = {};
  try { meta = latest && latest.value_json ? JSON.parse(latest.value_json) : {}; } catch {}
  await env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at")
    .bind(metaPath,JSON.stringify({...meta,status:"verified",transactionId,utr,senderName:String(data.sender_name || "").slice(0,100)}),payment.customer_id,now,now).run();
  return {found:true,status:"TXN_SUCCESS",orderId:payment.order_id,transactionId,utr,amountPaise};
}
async function verifyFamGatewayWebhookSignature(rawBody,signature,apiKey) {
  if (!signature || !apiKey) return false;
  const key = await crypto.subtle.importKey("raw",encoder.encode(apiKey),{name:"HMAC",hash:"SHA-256"},false,["sign"]);
  const digest = new Uint8Array(await crypto.subtle.sign("HMAC",key,encoder.encode(rawBody)));
  const expected = Array.from(digest).map(v=>v.toString(16).padStart(2,"0")).join("");
  const supplied = String(signature).trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(supplied) || supplied.length !== expected.length) return false;
  let mismatch = 0;
  for (let i=0;i<expected.length;i++) mismatch |= expected.charCodeAt(i) ^ supplied.charCodeAt(i);
  return mismatch === 0;
}
async function handleFamGatewayWebhook(request,env) {
  const apiKey = getFamGatewayApiKey(env);
  if (!apiKey) return response({success:false,message:"FamGateway webhook is not configured."},503);
  const rawBody = await request.text();
  const signature = request.headers.get("X-FamGateway-Signature") || "";
  if (!await verifyFamGatewayWebhookSignature(rawBody,signature,apiKey)) return response({success:false,message:"Invalid FamGateway webhook signature."},401);
  let payload;
  try { payload = JSON.parse(rawBody); } catch { return response({success:false,message:"Invalid webhook payload."},400); }
  if (String(payload.event || "").toLowerCase() !== "payment.success" || String(payload.status || "").toLowerCase() !== "success") {
    return response({success:true,ignored:true});
  }
  const gatewayOrderId = String(payload.order_id || "").trim().slice(0,100);
  if (!gatewayOrderId) return response({success:false,message:"FamGateway order id is missing."},400);
  try {
    const verified = await syncFamGatewayPayment(env,gatewayOrderId);
    if (!verified.found || verified.status === "NOT_FOUND") return response({success:false,message:"FamGateway order is not registered in Chutki."},404);
    if (verified.status === "PENDING") return response({success:false,message:"FamGateway server-side verification is pending."},409);
    return response({success:true,status:verified.status});
  } catch {
    return response({success:false,message:"FamGateway server-side verification failed."},502);
  }
}

function paytmCallbackPage(status) {
  const safe = String(status || "Payment status received").replace(/[<>\r\n]/g, " ").slice(0, 160);
  const html = "<!doctype html><html><head><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>Chutki payment</title></head><body style=\"font-family:system-ui;padding:28px;text-align:center\"><h2>Chutki payment update</h2><p>" + safe + "</p><p>Return to the Chutki app to view your order status. Do not pay again while status is pending.</p></body></html>";
  return new Response(html, { status: 200, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}

async function handlePaytmCallback(request, env) {
  if (!isPaytmConfigured(env)) return paytmCallbackPage("Payment service is not configured. Contact Chutki support.");
  const config = getPaytmConfig(env);
  let params = {};
  if (request.method === "POST") {
    const contentType = String(request.headers.get("Content-Type") || "").toLowerCase();
    if (contentType.includes("application/json")) {
      const json = await request.json().catch(() => ({}));
      if (json && typeof json === "object" && !Array.isArray(json)) {
        for (const [key, value] of Object.entries(json)) {
          if (value !== null && value !== undefined && typeof value !== "object") params[key] = String(value);
        }
      }
    } else {
      const raw = await request.text().catch(() => "");
      for (const [key, value] of new URLSearchParams(raw)) params[key] = value;
    }
  } else {
    for (const [key, value] of new URL(request.url).searchParams) params[key] = value;
  }
  if (!await verifyPaytmCallback(params, config.merchantKey)) return paytmCallbackPage("Payment response could not be verified. Please check your order in Chutki.");
  const gatewayOrderId = String(params.ORDERID || "").trim();
  if (!gatewayOrderId || String(params.MID || "") !== config.mid) return paytmCallbackPage("Payment response did not match this merchant.");
  try {
    const result = await syncPaytmPayment(env, gatewayOrderId);
    const label = result.status === "TXN_SUCCESS" ? "Payment verified successfully." : result.status === "TXN_FAILURE" ? "Payment failed. Check your order before retrying." : result.status === "AMOUNT_MISMATCH" ? "Payment amount mismatch. Contact Chutki support." : "Payment is pending confirmation. Return to Chutki and check Orders.";
    return paytmCallbackPage(label);
  } catch {
    return paytmCallbackPage("Payment status is still being checked. Return to Chutki and check Orders shortly.");
  }
}

async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]
  );

  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt,
    iterations: 100000,
    hash: "SHA-256"
  }, key, 256);

  return new Uint8Array(bits);
}


async function sha256TokenHash(secret, value) {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false, ["sign"]
  );
  const digest = await crypto.subtle.sign("HMAC", key, encoder.encode(value));
  return b64(new Uint8Array(digest));
}
function constantTimeTextEqual(a, b) {
  const left = String(a || ""), right = String(b || "");
  if (left.length !== right.length) return false;
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return mismatch === 0;
}
function randomSixDigitCode() {
  return String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, "0");
}
async function sendResendEmail(env, recipient, subject, plainText) {
  const apiKey = String(env.RESEND_API_KEY || "").trim();
  const to = String(recipient || "").trim().toLowerCase();
  if (!apiKey || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) {
    throw new Error("email_configuration_missing");
  }

  const safeSubject = String(subject || "Chutki notification")
    .replace(/[\r\n]+/g, " ")
    .slice(0, 180);

  let response;
  try {
    response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + apiKey,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        from: "Chutki <verify@gossaigaonbazzar.in>",
        to: [to],
        subject: safeSubject,
        text: String(plainText || "")
      })
    });
  } catch {
    throw new Error("resend_network_error");
  }

  if (!response.ok) {
    throw new Error("resend_api_http_" + response.status);
  }

  const result = await response.json().catch(() => null);
  const messageId = String(result?.id || "").trim();
  if (!messageId) throw new Error("resend_api_invalid_response");
  return messageId;
}
async function issueCustomerAuthCode(env, account, purpose) {
  const nowMs = Date.now(), now = new Date(nowMs).toISOString();
  const oneHourAgo = new Date(nowMs - 60 * 60 * 1000).toISOString();
  const oneMinuteAgo = new Date(nowMs - 60 * 1000).toISOString();
  const count = await env.DB.prepare(
    "SELECT COUNT(*) AS total FROM customer_auth_tokens WHERE user_id=? AND purpose=? AND created_at>=?"
  ).bind(account.id, purpose, oneHourAgo).first();
  if (Number(count?.total || 0) >= 5) return { sent: false, limited: true };
  const recent = await env.DB.prepare(
    "SELECT id FROM customer_auth_tokens WHERE user_id=? AND purpose=? AND created_at>=? ORDER BY created_at DESC LIMIT 1"
  ).bind(account.id, purpose, oneMinuteAgo).first();
  if (recent) return { sent: false, limited: true };

  const code = randomSixDigitCode(), tokenId = crypto.randomUUID();
  const tokenHash = await sha256TokenHash(env.JWT_SECRET, account.id + ":" + purpose + ":" + code);
  const expiresAt = new Date(nowMs + 10 * 60 * 1000).toISOString();
  await env.DB.prepare(
    "INSERT INTO customer_auth_tokens(id,user_id,purpose,token_hash,expires_at,created_at,attempts) VALUES(?,?,?,?,?,?,0)"
  ).bind(tokenId, account.id, purpose, tokenHash, expiresAt, now).run();

  const isVerification = purpose === "VERIFY_EMAIL";
  const subject = isVerification
    ? "Your Chutki verification code"
    : "Your Chutki password reset code";
  const text = isVerification
    ? "Hello,\n\nWe received a request to verify this email address for your Chutki account.\n\nYour Chutki verification code is:\n\n" + code + "\n\nThis code expires in 10 minutes. Enter it only in the Chutki app. Chutki support will never ask you to share this code.\n\nIf you did not create a Chutki account, you can ignore this email.\n\nChutki Team"
    : "Hello,\n\nWe received a request to reset the password for your Chutki account.\n\nYour password reset code is:\n\n" + code + "\n\nThis code expires in 10 minutes. Enter it only in the Chutki app. Never share it with anyone.\n\nIf you did not request a password reset, ignore this email. Your password will not change unless this code is entered.\n\nChutki Team";
  try {
    const emailId = await sendResendEmail(env, account.email, subject, text);
    // A successful Resend API response means the provider accepted the message;
    // it does not prove final Inbox placement or delivery.
    console.log("chutki_account_auth_email_accepted_by_resend", {
      purpose,
      provider: "resend",
      emailId
    });
  } catch (error) {
    const resendReason = String(error?.message || "unknown_error");
    const safeReason = /^(email_configuration_missing|resend_(network_error|api_invalid_response|api_http_[0-9]{3}))$/.test(resendReason)
      ? resendReason
      : "resend_transport_error";
    console.error("chutki_account_auth_email_delivery_failed", {
      purpose,
      provider: "resend",
      reason: safeReason
    });
    await env.DB.prepare("UPDATE customer_auth_tokens SET used_at=? WHERE id=? AND used_at IS NULL")
      .bind(now, tokenId).run();
    throw new Error("email_delivery_failed");
  }
  try {
    await env.DB.prepare(
      "UPDATE customer_auth_tokens SET used_at=? WHERE user_id=? AND purpose=? AND id<>? AND used_at IS NULL"
    ).bind(now, account.id, purpose, tokenId).run();
  } catch {
    // The newly sent OTP remains valid; it is the newest token and supersedes older codes.
  }
  return { sent: true, limited: false };
}
async function verifyCustomerAuthCode(env, userId, purpose, code) {
  const row = await env.DB.prepare(
    "SELECT id,token_hash,expires_at,attempts FROM customer_auth_tokens WHERE user_id=? AND purpose=? AND used_at IS NULL ORDER BY created_at DESC LIMIT 1"
  ).bind(userId, purpose).first();
  if (!row) return null;
  const now = new Date().toISOString();
  if (Date.parse(row.expires_at) <= Date.now() || Number(row.attempts || 0) >= 5) {
    await env.DB.prepare("UPDATE customer_auth_tokens SET used_at=? WHERE id=? AND used_at IS NULL")
      .bind(now, row.id).run();
    return null;
  }
  const expected = await sha256TokenHash(env.JWT_SECRET, userId + ":" + purpose + ":" + code);
  if (!constantTimeTextEqual(expected, row.token_hash)) {
    await env.DB.prepare(
      "UPDATE customer_auth_tokens SET attempts=attempts+1, used_at=CASE WHEN attempts+1>=5 THEN ? ELSE used_at END WHERE id=? AND used_at IS NULL"
    ).bind(now, row.id).run();
    return null;
  }
  return row;
}


let disposableEmailDomainMemoryCache = null;
let disposableEmailDomainMemoryCacheAt = 0;

async function loadDisposableEmailDomainList() {
  const now = Date.now();
  if (disposableEmailDomainMemoryCache && now - disposableEmailDomainMemoryCacheAt < 60 * 60 * 1000) return disposableEmailDomainMemoryCache;
  const cacheKey = new Request("https://chutki-api.nurhussainpramanik15.workers.dev/__internal/referral-disposable-domains-v1");
  try {
    const edgeCache = globalThis.caches?.default;
    const cached = edgeCache ? await edgeCache.match(cacheKey) : null;
    if (cached) {
      const domains = parseDisposableEmailDomains(await cached.text());
      if (domains.size >= 1000) {
        disposableEmailDomainMemoryCache = { domains, available: true };
        disposableEmailDomainMemoryCacheAt = now;
        return disposableEmailDomainMemoryCache;
      }
    }
  } catch {}
  try {
    const upstream = await fetch(DISPOSABLE_EMAIL_LIST_URL, {
      headers: { Accept: "text/plain", "User-Agent": "Chutki-Referral-Protection" },
      cf: { cacheTtl: 86400, cacheEverything: true }
    });
    if (!upstream.ok) throw new Error("disposable_domain_feed_http_" + upstream.status);
    const text = await upstream.text();
    if (text.length > 5 * 1024 * 1024) throw new Error("disposable_domain_feed_too_large");
    const domains = parseDisposableEmailDomains(text);
    if (domains.size < 1000) throw new Error("disposable_domain_feed_incomplete");
    const edgeCache = globalThis.caches?.default;
    if (edgeCache) {
      try {
        await edgeCache.put(cacheKey, new Response(text, {
          headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "public, max-age=86400" }
        }));
      } catch {}
    }
    disposableEmailDomainMemoryCache = { domains, available: true };
    disposableEmailDomainMemoryCacheAt = now;
    return disposableEmailDomainMemoryCache;
  } catch (error) {
    console.warn("REFERRAL_DISPOSABLE_DOMAIN_FEED_UNAVAILABLE", String(error?.message || error).slice(0, 120));
    disposableEmailDomainMemoryCache = { domains: FALLBACK_DISPOSABLE_EMAIL_DOMAINS, available: false };
    disposableEmailDomainMemoryCacheAt = now;
    return disposableEmailDomainMemoryCache;
  }
}

async function hashReferralSignal(env, kind, value) {
  const normalized = String(value || "").trim();
  if (!normalized || !String(env.JWT_SECRET || "")) return null;
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(String(env.JWT_SECRET)),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode("chutki-referral-" + kind + ":" + normalized));
  return Array.from(new Uint8Array(signature)).map(value => value.toString(16).padStart(2, "0")).join("");
}

async function applyDeliveredCustomerReferral(env, userId, customerName) {
  try {
    const profilePath = "customer/" + userId + "/profile";
    const profileRow = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1").bind(profilePath).first();
    const profile = profileRow?.value_json ? JSON.parse(profileRow.value_json) : {};
    const referralCode = String(profile.referredBy || "").trim().toUpperCase();
    if (!referralCode || profile.referralPending === false) return false;
    const allowRow = await env.DB.prepare("SELECT value FROM app_settings WHERE key='allowReferrals'").first();
    let allow = true;
    try { if (allowRow) allow = JSON.parse(allowRow.value) !== false; } catch {}
    if (!allow) return false;

    const riskSignal = await env.DB.prepare("SELECT status FROM referral_risk_signals WHERE referred_customer_id=? LIMIT 1").bind(userId).first();
    if (riskSignal && !["clear", "approved"].includes(String(riskSignal.status || "").toLowerCase())) return false;

    // Re-screen pre-migration referrals too, so an old disposable-email signup
    // cannot receive a bonus simply because it predates the risk-signal table.
    if (!riskSignal) {
      const blocklist = await loadDisposableEmailDomainList();
      if (!blocklist.available || isDisposableEmailDomain(profile.email, blocklist.domains)) return false;
      const legacyPhone = normalizeIndianPhone(profile.phone);
      if (legacyPhone) {
        const duplicatePhone = await env.DB.prepare(
          "SELECT id FROM users WHERE role='customer' AND id<>? AND " +
          "substr(replace(replace(replace(replace(replace(COALESCE(phone,''),'+',''),' ',''),'-',''),'(',''),')',''),-10)=? LIMIT 1"
        ).bind(userId, legacyPhone).first();
        if (duplicatePhone) return false;
      }
    }

    const qualifyingGroup = await env.DB.prepare(
      "SELECT COALESCE(NULLIF(batch_group_id,''),id) AS group_id, COUNT(*) AS delivered_orders, " +
      "SUM(CASE WHEN LOWER(COALESCE(payment_status,'')) IN ('cod','verified','paid','completed') THEN 1 ELSE 0 END) AS eligible_payment_orders " +
      "FROM orders WHERE customer_id=? AND LOWER(status)='delivered' " +
      "GROUP BY COALESCE(NULLIF(batch_group_id,''),id) " +
      "HAVING COUNT(*)>0 AND COUNT(*)=SUM(CASE WHEN LOWER(COALESCE(payment_status,'')) IN ('cod','verified','paid','completed') THEN 1 ELSE 0 END) " +
      "ORDER BY MIN(updated_at) ASC LIMIT 1"
    ).bind(userId).first();
    if (!qualifyingGroup?.group_id) return false;

    const referrer = await env.DB.prepare(
      "SELECT path FROM admin_documents WHERE path LIKE 'customer/%/profile' AND json_extract(value_json,'$.referralCode')=? LIMIT 1"
    ).bind(referralCode).first();
    if (!referrer?.path) return false;
    const referrerId = String(referrer.path).split("/")[1];
    if (!referrerId || referrerId === userId) return false;

    const loadBonus = async (key) => {
      const row = await env.DB.prepare("SELECT value FROM app_settings WHERE key=?").bind(key).first();
      try {
        const amount = Number(JSON.parse(row?.value || "25"));
        return Number.isFinite(amount) ? Math.max(0, Math.round(amount * 100)) : 2500;
      } catch { return 2500; }
    };
    const [referrerBonus, refereeBonus] = await Promise.all([loadBonus("referrerBonus"), loadBonus("refereeBonus")]);
    if (referrerBonus <= 0 && refereeBonus <= 0) return false;

    const now = new Date().toISOString();
    const rewardId = crypto.randomUUID();
    const rewardPath = "referral_rewards/" + userId;
    const rewardValue = JSON.stringify({
      id: rewardId, referrerId, refereeId: userId,
      referrerBonusPaise: referrerBonus, refereeBonusPaise: refereeBonus,
      createdAt: now, qualification: "FIRST_DELIVERED_PAID_CHECKOUT",
      qualifiedCheckoutGroupId: String(qualifyingGroup.group_id),
      creditedAfterEmailVerification: true, creditedAfterFirstDeliveredOrder: true
    });
    const batch = [
      env.DB.prepare("INSERT OR IGNORE INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)")
        .bind(rewardPath, rewardValue, userId, now, now)
    ];
    const rewardExists = "EXISTS (SELECT 1 FROM admin_documents WHERE path=? AND json_extract(value_json,'$.id')=?)";
    if (refereeBonus > 0) {
      batch.push(env.DB.prepare(
        "UPDATE wallet_accounts SET balance_paise=balance_paise+?,updated_at=? WHERE customer_id=? AND " + rewardExists
      ).bind(refereeBonus, now, userId, rewardPath, rewardId));
      batch.push(env.DB.prepare(
        "INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) " +
        "SELECT ?,?,'CREDIT',?,'Welcome referral bonus after first delivered order','REFERRAL',?,?,? WHERE " + rewardExists
      ).bind(crypto.randomUUID(), userId, refereeBonus, referrerId, userId, now, rewardPath, rewardId));
      batch.push(env.DB.prepare(
        "UPDATE admin_documents SET value_json=json_set(value_json,'$.walletBalance',COALESCE(CAST(json_extract(value_json,'$.walletBalance') AS REAL),0)+?),updated_at=? WHERE path=? AND " + rewardExists
      ).bind(refereeBonus / 100, now, profilePath, rewardPath, rewardId));
    }
    if (referrerBonus > 0) {
      batch.push(env.DB.prepare(
        "UPDATE wallet_accounts SET balance_paise=balance_paise+?,updated_at=? WHERE customer_id=? AND " + rewardExists
      ).bind(referrerBonus, now, referrerId, rewardPath, rewardId));
      batch.push(env.DB.prepare(
        "INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) " +
        "SELECT ?,?,'CREDIT',?,?,'REFERRAL',?,?,? WHERE " + rewardExists
      ).bind(crypto.randomUUID(), referrerId, referrerBonus, "Referral bonus for " + String(customerName || "Customer"), userId, userId, now, rewardPath, rewardId));
      batch.push(env.DB.prepare(
        "UPDATE admin_documents SET value_json=json_set(value_json,'$.walletBalance',COALESCE(CAST(json_extract(value_json,'$.walletBalance') AS REAL),0)+?),updated_at=? WHERE path=? AND " + rewardExists
      ).bind(referrerBonus / 100, now, referrer.path, rewardPath, rewardId));
    }
    batch.push(env.DB.prepare(
      "UPDATE admin_documents SET value_json=json_set(value_json,'$.referralPending',false,'$.referralStatus','rewarded','$.referralRewardedAt',?),updated_at=? WHERE path=? AND " + rewardExists
    ).bind(now, now, profilePath, rewardPath, rewardId));
    const results = await env.DB.batch(batch);
    if (Number(results?.[0]?.meta?.changes || 0) !== 1) return false;
    await env.DB.prepare(
      "UPDATE referral_risk_signals SET status='rewarded' WHERE referred_customer_id=? AND status IN ('clear','approved')"
    ).bind(userId).run();
    return true;
  } catch (error) {
    console.warn("REFERRAL_FIRST_DELIVERY_REWARD_FAILED", String(error?.message || error).slice(0, 180));
    return false;
  }
}


const ACCESS_TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const SESSION_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

async function makeToken(user, secret, sessionIssuedAt = Math.floor(Date.now() / 1000)) {
  const now = Math.floor(Date.now() / 1000);
  const issuedAt = Number(sessionIssuedAt) || now;
  const header = b64(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = b64(encoder.encode(JSON.stringify({
    sub: user.id,
    role: user.role,
    tv: Number(user.token_version || 0),
    iat: issuedAt,
    max_exp: issuedAt + SESSION_MAX_AGE_SECONDS,
    exp: now + ACCESS_TOKEN_TTL_SECONDS
  })));

  const input = header + "." + payload;

  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false, ["sign"]
  );

  const signature = await crypto.subtle.sign(
    "HMAC", key, encoder.encode(input)
  );

  return input + "." + b64(new Uint8Array(signature));
}

async function verifyToken(token, secret, allowExpired = false) {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;

    const header = JSON.parse(new TextDecoder().decode(unb64(parts[0])));
    if (header.alg !== "HS256" || header.typ !== "JWT") return null;

    const key = await crypto.subtle.importKey(
      "raw", encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false, ["verify"]
    );

    const valid = await crypto.subtle.verify(
      "HMAC", key, unb64(parts[2]),
      encoder.encode(parts[0] + "." + parts[1])
    );

    if (!valid) return null;

    const payload = JSON.parse(new TextDecoder().decode(unb64(parts[1])));

    if (!payload.sub || !payload.exp ||
        (!allowExpired && payload.exp <= Math.floor(Date.now() / 1000))) {
      return null;
    }

    return payload;
  } catch {
    return null;
  }
}

const GOOGLE_WEB_CLIENT_ID = "396740286096-qpdnc5g4ja1jv7p7i04dns4or9dvpc3n.apps.googleusercontent.com";
let googleJwksCache = null;
let googleJwksCacheUntil = 0;

async function verifyGoogleIdToken(idToken) {
  try {
    const raw = String(idToken || "");
    if (raw.length < 100 || raw.length > 10000) return null;
    const parts = raw.split(".");
    if (parts.length !== 3) return null;
    const header = JSON.parse(new TextDecoder().decode(unb64(parts[0])));
    const claims = JSON.parse(new TextDecoder().decode(unb64(parts[1])));
    if (header.alg !== "RS256" || !header.kid) return null;
    const now = Math.floor(Date.now() / 1000);
    if (!claims.sub || !claims.email || !claims.exp || Number(claims.exp) <= now ||
        Number(claims.iat || 0) > now + 300 ||
        !["accounts.google.com", "https://accounts.google.com"].includes(String(claims.iss || ""))) return null;
    const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (!aud.includes(GOOGLE_WEB_CLIENT_ID) ||
        (claims.azp && claims.azp !== GOOGLE_WEB_CLIENT_ID) ||
        claims.email_verified !== true) return null;

    if (!googleJwksCache || Date.now() >= googleJwksCacheUntil) {
      const response = await fetch("https://www.googleapis.com/oauth2/v3/certs", {
        headers: { "Accept": "application/json" }
      });
      if (!response.ok) return null;
      const cacheControl = response.headers.get("Cache-Control") || "";
      const maxAgeMatch = cacheControl.match(/max-age=(\d+)/i);
      const maxAgeSeconds = maxAgeMatch ? Math.min(3600, Math.max(60, Number(maxAgeMatch[1]))) : 300;
      const keySet = await response.json();
      if (!Array.isArray(keySet.keys)) return null;
      googleJwksCache = keySet.keys;
      googleJwksCacheUntil = Date.now() + maxAgeSeconds * 1000;
    }

    const jwk = googleJwksCache.find(key => key.kid === header.kid && key.kty === "RSA" && key.use === "sig");
    if (!jwk) {
      googleJwksCacheUntil = 0;
      return null;
    }
    const publicKey = await crypto.subtle.importKey(
      "jwk", jwk,
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false, ["verify"]
    );
    const valid = await crypto.subtle.verify(
      { name: "RSASSA-PKCS1-v1_5" },
      publicKey,
      unb64(parts[2]),
      encoder.encode(parts[0] + "." + parts[1])
    );
    if (!valid) return null;

    const email = String(claims.email).trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) return null;
    return {
      sub: String(claims.sub),
      email,
      name: String(claims.name || email.split("@")[0]).replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100),
      hd: String(claims.hd || "")
    };
  } catch {
    return null;
  }
}

const responseHeaders = {
  "Content-Type": "application/json",
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
  "Cache-Control": "no-store, no-cache, must-revalidate, private"
};

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: responseHeaders
  });
}

async function getCustomerMaintenanceAccess(env, uid) {
  try {
    const row = await env.DB.prepare(
      "SELECT value_json FROM admin_documents WHERE path='admin/settings' LIMIT 1"
    ).first();
    const adminSettings = row?.value_json ? JSON.parse(row.value_json) : {};
    return isMaintenanceCustomerAllowed(adminSettings.maintenanceAllowedCustomerIds, uid);
  } catch (error) {
    console.warn("CUSTOMER_MAINTENANCE_ACCESS_READ_FAILED", String(error?.message || error).slice(0, 120));
    return false;
  }
}

async function getCustomerMaintenanceState(env, uid) {
  try {
    const row = await env.DB.prepare(
      "SELECT value_json FROM admin_documents WHERE path='publicSettings' LIMIT 1"
    ).first();
    const publicSettings = row?.value_json ? JSON.parse(row.value_json) : {};
    const maintenanceMode = publicSettings?.maintenanceMode === true;
    const maintenanceAccessGranted = maintenanceMode
      ? await getCustomerMaintenanceAccess(env, uid)
      : false;
    return {
      maintenanceMode,
      maintenanceAccessGranted,
      maintenanceMessage: String(publicSettings?.maintenanceMessage || "Chutki is currently closed for scheduled maintenance.").slice(0, 300)
    };
  } catch (error) {
    console.error("CUSTOMER_MAINTENANCE_STATE_READ_FAILED", String(error?.message || error).slice(0, 120));
    // Fail closed if the maintenance gate cannot be read reliably.
    return {
      maintenanceMode: true,
      maintenanceAccessGranted: false,
      maintenanceMessage: "Chutki maintenance status is temporarily unavailable. Please try again shortly."
    };
  }
}

function adminD1ReadFailure(error, fallbackMessage, operation) {
  const detail = String(error?.message || error || "");
  if (/exceeded D1's free tier daily row read limit/i.test(detail)) {
    console.warn("ADMIN_D1_DAILY_READ_LIMIT", { operation });
    return response({
      success: false,
      code: "D1_DAILY_READ_LIMIT",
      message: "Cloudflare D1 daily row-read quota is exhausted. Stored data is safe. Admin data refresh resumes at 00:00 UTC (05:30 IST)."
    }, 503);
  }
  console.error("ADMIN_D1_READ_FAILED", {
    operation,
    error: detail.slice(0, 180)
  });
  return response({
    success: false,
    code: "ADMIN_D1_READ_FAILED",
    message: fallbackMessage
  }, 500);
}
async function getAuthUser(request, env) {
  const auth = request.headers.get("Authorization") || "";

  if (!auth.startsWith("Bearer ")) {
    return { error: response({ success: false, message: "Unauthorized" }, 401) };
  }

  const payload = await verifyToken(auth.slice(7), env.JWT_SECRET);

  if (!payload) {
    return { error: response({ success: false, message: "Invalid token" }, 401) };
  }

  const user = await env.DB.prepare(
    "SELECT id, name, email, phone, role, status, token_version, email_verification_required, email_verified_at FROM users WHERE id = ?"
  ).bind(payload.sub).first();

  if (!user || user.status !== "active") {
    return { error: response({ success: false, message: "Account inactive" }, 403) };
  }

  // Tokens issued before Phase 10 are treated as version 0. Password resets
  // increment the DB version, immediately invalidating previously issued tokens.
  if (Number(payload.tv || 0) !== Number(user.token_version || 0)) {
    return { error: response({ success: false, code: "TOKEN_REVOKED", message: "Session expired. Please sign in again." }, 401) };
  }

  const userRole = String(user.role || "").toLowerCase();
  const requestUrl = new URL(request.url);
  if (userRole === "store" &&
      (Number(user.email_verification_required || 0) === 1 || !user.email_verified_at)) {
    return {
      error: response({
        success:false,
        code:"EMAIL_VERIFICATION_REQUIRED",
        message:"Verify your Store email address before using Store services.",
        email:user.email
      },403)
    };
  }

  // A verified Store may inspect its own approval status and revoke its session,
  // but every operational Store API stays closed until Admin explicitly approves it.
  const isStoreProfileRead = request.method === "GET" && requestUrl.pathname === "/api/store/profile";
  const isAuthProfileRead = request.method === "GET" && requestUrl.pathname === "/api/auth/me";
  const isSessionLogout = request.method === "POST" && requestUrl.pathname === "/api/auth/logout";
  if (userRole === "store" && !isStoreProfileRead && !isAuthProfileRead && !isSessionLogout) {
    const store = await env.DB.prepare(
      "SELECT status,approved,suspended FROM stores WHERE owner_id=? LIMIT 1"
    ).bind(user.id).first();
    if (!store || String(store.status || "").toLowerCase() !== "active" ||
        Number(store.approved) !== 1 || Number(store.suspended) === 1) {
      return {
        error: response({
          success:false,
          code:"STORE_APPROVAL_REQUIRED",
          message:store && Number(store.suspended) === 1
            ? "This Store is suspended by Admin. Contact Admin for review."
            : "Store email verified. Your Store profile is still pending Admin approval; operational access is locked."
        },403)
      };
    }
  }

  return { user };
}

function checkRole(user, allowedRoles) {
  if (!allowedRoles.includes(user.role)) {
    return response({ success: false, message: "Forbidden: insufficient role" }, 403);
  }
  return null;
}

// Admin-configured earning values take precedence; original D1 keys remain the safe fallback.
async function getRiderEarningConfig(env) {
  const [rows, adminRow] = await Promise.all([
    env.DB.prepare("SELECT key,value FROM app_settings WHERE key IN ('rider_earning_minimum_paise','rider_earning_included_km','rider_earning_extra_per_km_paise')").all(),
    env.DB.prepare("SELECT value_json FROM admin_documents WHERE path='admin/settings' LIMIT 1").first()
  ]);
  const stored = {};
  for (const row of rows.results || []) {
    const value = Number(row.value);
    if (Number.isFinite(value)) stored[row.key] = value;
  }
  let admin = {};
  try {
    const parsed = adminRow?.value_json ? JSON.parse(adminRow.value_json) : {};
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) admin = parsed;
  } catch {}

  const minimum = Number(admin.riderMinTripEarning ?? (stored.rider_earning_minimum_paise ?? 2000) / 100);
  const included = Number(admin.riderBaseDistanceKm ?? stored.rider_earning_included_km ?? 2);
  const extra = Number(admin.riderPerKmRate ?? (stored.rider_earning_extra_per_km_paise ?? 600) / 100);
  const multiplier = Number(admin.distanceRoadMultiplier ?? 1);

  return {
    minimumPaise: Math.round((Number.isFinite(minimum) && minimum > 0 ? minimum : 20) * 100),
    includedKm: Number.isFinite(included) && included >= 0 ? included : 2,
    extraPerKmPaise: Math.round((Number.isFinite(extra) && extra >= 0 ? extra : 6) * 100),
    distanceEarningsEnabled: admin.distanceEarningsEnabled !== false,
    distanceRoadMultiplier: Number.isFinite(multiplier) && multiplier >= 0.1 && multiplier <= 5 ? multiplier : 1
  };
}

// Rider payout and COD limits come from the same explicitly published Admin settings
// projection as the Rider app. Safe defaults match the current Kotlin AdminSettings model.
async function getStoreUnpaidBalancePaise(env, storeId) {
  const settingsRow = await env.DB.prepare(
    "SELECT value_json FROM admin_documents WHERE path='admin/settings' LIMIT 1"
  ).first();
  let settings = {};
  try { settings = settingsRow?.value_json ? JSON.parse(settingsRow.value_json) : {}; } catch {}
  const fallbackValue = Number(settings.commissionPercent ?? 5);
  const fallbackRate = Number.isFinite(fallbackValue) && fallbackValue >= 0 && fallbackValue <= 100
    ? fallbackValue : 5;
  const history = (Array.isArray(settings.commissionHistory) ? settings.commissionHistory : [])
    .map(item => ({
      effectiveAt: Number(item?.effectiveAt),
      commissionPercent: Number(item?.commissionPercent)
    }))
    .filter(item => Number.isFinite(item.effectiveAt) && item.effectiveAt >= 0 &&
      Number.isFinite(item.commissionPercent) && item.commissionPercent >= 0 &&
      item.commissionPercent <= 100)
    .sort((a,b) => a.effectiveAt - b.effectiveAt)
    .filter((item,index,all) => index === all.findIndex(x => x.effectiveAt === item.effectiveAt));

  const orders = await env.DB.prepare(`
    SELECT created_at,subtotal_paise,discount_paise
    FROM orders
    WHERE store_id=? AND LOWER(status)='delivered'
      AND LOWER(payment_status) IN ('paid','verified','completed')
  `).bind(storeId).all();
  let grossSalesPaise = 0;
  let commissionPaise = 0;
  let orderCount = 0;
  for (const order of orders.results || []) {
    const gross = Math.max(0, Number(order.subtotal_paise || 0) - Number(order.discount_paise || 0));
    const createdAt = Date.parse(String(order.created_at || ""));
    let rate = fallbackRate;
    if (Number.isFinite(createdAt)) {
      for (const item of history) {
        if (item.effectiveAt <= createdAt) rate = item.commissionPercent;
        else break;
      }
    }
    grossSalesPaise += gross;
    commissionPaise += Math.round(gross * rate / 100);
    orderCount += 1;
  }

  const payout = await env.DB.prepare(`
    SELECT
      COALESCE(SUM(CASE WHEN UPPER(status)='PAID' THEN amount_paise ELSE 0 END),0) AS paid_paise,
      COALESCE(SUM(CASE WHEN UPPER(status) IN ('PENDING','APPROVED','PROCESSING') THEN amount_paise ELSE 0 END),0) AS reserved_paise
    FROM store_payouts WHERE store_id=?
  `).bind(storeId).first();
  const netStoreSharePaise = Math.max(0, grossSalesPaise - commissionPaise);
  const paidPayoutPaise = Number(payout?.paid_paise || 0);
  const reservedPayoutPaise = Number(payout?.reserved_paise || 0);
  return {
    storeId,
    orderCount,
    grossSalesPaise,
    commissionPaise,
    netStoreSharePaise,
    paidPayoutPaise,
    reservedPayoutPaise,
    unpaidBalancePaise: Math.max(0, netStoreSharePaise - paidPayoutPaise - reservedPayoutPaise)
  };
}

// Match Admin's legacy COD interpretation, while excluding any online payment attempt.
// Old delivered orders created before payment_method was persisted may have pending + NULL method.
// They count as COD only when no gateway/payment reference or payments row exists.
function riderCodOrderPredicateSql(alias = "o") {
  const table = alias === "orders" ? "orders" : "o";
  return `(
    LOWER(COALESCE(${table}.payment_status,''))='cod'
    OR UPPER(COALESCE(${table}.payment_method,'')) IN ('COD','CASH','CASH_ON_DELIVERY')
    OR (
      LOWER(COALESCE(${table}.payment_status,''))='pending'
      AND NULLIF(TRIM(COALESCE(${table}.payment_method,'')),'') IS NULL
      AND NULLIF(TRIM(COALESCE(${table}.transaction_id,'')),'') IS NULL
      AND NULLIF(TRIM(COALESCE(${table}.payment_reference,'')),'') IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM payments legacy_payment
        WHERE legacy_payment.order_id=${table}.id
      )
    )
  )`;
}

// Allocate a verified Rider COD handover against the oldest delivered COD orders.
// Partial allocations remain attached to the order; Store revenue becomes payable only
// after the complete customer-collected amount for that order reaches the company.
async function appendCodSettlementAllocationStatements(env, statements, settlementId, riderId, amountPaise, now) {
  const eligible = await env.DB.prepare(`
    SELECT o.id
    FROM orders o
    WHERE o.rider_id=?
      AND LOWER(o.status)='delivered'
      AND ${riderCodOrderPredicateSql("o")}
      AND o.total_paise > COALESCE((
        SELECT SUM(a.amount_paise)
        FROM rider_cod_settlement_allocations a
        WHERE a.order_id=o.id
      ),0)
    ORDER BY o.created_at ASC,o.id ASC
  `).bind(riderId).all();

  for (const order of eligible.results || []) {
    statements.push(env.DB.prepare(`
      INSERT INTO rider_cod_settlement_allocations(
        id,settlement_id,order_id,amount_paise,created_at
      )
      SELECT ?,s.id,o.id,
        MIN(
          MAX(0,o.total_paise-COALESCE((
            SELECT SUM(a.amount_paise)
            FROM rider_cod_settlement_allocations a
            WHERE a.order_id=o.id
          ),0)),
          MAX(0,s.amount_paise-COALESCE((
            SELECT SUM(a.amount_paise)
            FROM rider_cod_settlement_allocations a
            WHERE a.settlement_id=s.id
          ),0))
        ),?
      FROM orders o
      JOIN rider_cod_settlements s ON s.id=?
      WHERE o.id=? AND o.rider_id=? AND s.rider_id=? AND LOWER(s.status)='verified'
        AND LOWER(o.status)='delivered' AND ${riderCodOrderPredicateSql("o")}
      GROUP BY o.id,s.id
      HAVING MIN(
        MAX(0,o.total_paise-COALESCE((
          SELECT SUM(a.amount_paise)
          FROM rider_cod_settlement_allocations a
          WHERE a.order_id=o.id
        ),0)),
        MAX(0,s.amount_paise-COALESCE((
          SELECT SUM(a.amount_paise)
          FROM rider_cod_settlement_allocations a
          WHERE a.settlement_id=s.id
        ),0))
      )>0
    `).bind(
      crypto.randomUUID(),now,settlementId,order.id,riderId,riderId
    ));
  }

  // The settlement and its order allocations must reconcile to the exact paise.
  // A failed guard aborts the entire D1 batch, including the status verification.
  statements.push(env.DB.prepare(`
    INSERT INTO payments(id,order_id,gateway,amount_paise)
    SELECT 'COD_ALLOC_GUARD',NULL,NULL,NULL
    WHERE COALESCE((
      SELECT SUM(amount_paise)
      FROM rider_cod_settlement_allocations
      WHERE settlement_id=?
    ),0) <> COALESCE((
      SELECT amount_paise
      FROM rider_cod_settlements
      WHERE id=? AND LOWER(status)='verified'
    ),-1)
  `).bind(settlementId,settlementId));

  // A COD order only enters Store payable and collected-revenue ledgers after
  // verified handovers have covered its full customer total.
  statements.push(env.DB.prepare(`
    UPDATE orders
    SET payment_status='paid',updated_at=?
    WHERE rider_id=?
      AND LOWER(status)='delivered'
      AND LOWER(COALESCE(payment_status,''))<>'refunded'
      AND ${riderCodOrderPredicateSql("orders")}
      AND total_paise<=COALESCE((
        SELECT SUM(all_alloc.amount_paise)
        FROM rider_cod_settlement_allocations all_alloc
        WHERE all_alloc.order_id=orders.id
      ),0)
  `).bind(now,riderId));
}


function riderCodRemainingBalanceSql() {
  // Use order-level allocations, not lifetime settlement totals. A previously settled
  // legacy COD order remains identifiable after payment_status changes from "cod" to
  // "paid", and is not subtracted again from later newly delivered orders.
  return `MAX(0,
    COALESCE((
      SELECT SUM(MAX(0,o.total_paise-COALESCE((
        SELECT SUM(a.amount_paise)
        FROM rider_cod_settlement_allocations a
        JOIN rider_cod_settlements settled ON settled.id=a.settlement_id
        WHERE a.order_id=o.id AND LOWER(settled.status) IN ('verified','approved')
      ),0)))
      FROM orders o
      WHERE o.rider_id=? AND LOWER(o.status)='delivered'
        AND (
          ${riderCodOrderPredicateSql("o")}
          OR EXISTS(SELECT 1 FROM rider_cod_settlement_allocations linked WHERE linked.order_id=o.id)
        )
    ),0)
    - COALESCE((
      SELECT SUM(MAX(0,c.amount_paise-COALESCE((
        SELECT SUM(a.amount_paise)
        FROM rider_cod_settlement_allocations a
        WHERE a.settlement_id=c.id
      ),0)))
      FROM rider_cod_settlements c
      WHERE c.rider_id=? AND LOWER(c.status) IN ('verified','approved')
    ),0)
    - COALESCE((
      SELECT SUM(amount_paise) FROM rider_cod_settlements
      WHERE rider_id=? AND LOWER(status)='pending'
    ),0)
  )`;
}

async function getRiderPaymentLimits(env) {
  const keys = ["minRiderPayout", "maxRiderPayout", "minRiderCodDeposit", "maxRiderCodDeposit"];
  const placeholders = keys.map(() => "?").join(",");
  const [rows, publishedRow] = await Promise.all([
    env.DB.prepare(`SELECT key,value FROM app_settings WHERE key IN (${placeholders})`).bind(...keys).all(),
    env.DB.prepare("SELECT value_json FROM admin_documents WHERE path='publicSettings' LIMIT 1").first()
  ]);
  const values = {};
  for (const row of rows.results || []) {
    try { values[row.key] = JSON.parse(row.value); }
    catch { values[row.key] = row.value; }
  }
  try {
    const published = publishedRow?.value_json ? JSON.parse(publishedRow.value_json) : {};
    if (published && typeof published === "object" && !Array.isArray(published)) {
      for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(published, key)) values[key] = published[key];
      }
    }
  } catch {}
  const read = (key, fallback, minimum) => {
    const value = Number(values[key]);
    return Number.isFinite(value) && value >= minimum ? value : fallback;
  };
  const minPayoutPaise = Math.round(read("minRiderPayout", 10, 1) * 100);
  const maxPayoutPaise = Math.max(minPayoutPaise, Math.round(read("maxRiderPayout", 10000, 10) * 100));
  const minCodPaise = Math.round(read("minRiderCodDeposit", 10, 1) * 100);
  const maxCodPaise = Math.max(minCodPaise, Math.round(read("maxRiderCodDeposit", 25000, 10) * 100));
  return { minPayoutPaise, maxPayoutPaise, minCodPaise, maxCodPaise };
}

// Rider operational access requires explicit Admin approval.
async function checkRiderOperationalAccess(user, env) {
  const profile = await env.DB.prepare(
    "SELECT approved, suspended FROM rider_profiles WHERE rider_id = ? LIMIT 1"
  ).bind(user.id).first();

  if (!profile) {
    return response({ success: false, code: "RIDER_PROFILE_MISSING", message: "Rider profile not found. Contact Admin." }, 403);
  }
  if (Number(profile.suspended) === 1) {
    return response({ success: false, code: "RIDER_SUSPENDED", message: "Rider account is suspended. Contact Admin." }, 403);
  }
  if (Number(profile.approved) !== 1) {
    return response({ success: false, code: "RIDER_NOT_APPROVED", message: "Rider account is awaiting Admin approval." }, 403);
  }
  if (Number(user.email_verification_required || 0) === 1 || !user.email_verified_at) {
    return response({
      success:false,
      code:"EMAIL_VERIFICATION_REQUIRED",
      message:"Verify your Rider email address before using Rider services.",
      email:user.email
    },403);
  }
  return null;
}

 // AUTOMATIC RIDER DISPATCH.
 // Only confirmed/preparing/ready orders with COD or verified payment are eligible.
 // A Rider must be active, approved, online, email-verified, COD-clear and GPS-fresh.
 async function dispatchUnassignedOrders(env, maxOrders = 50) {
   try {
     const limit = Math.min(100, Math.max(1, Number(maxOrders) || 50));
     const pending = await env.DB.prepare(`
       SELECT o.id,o.status,o.payment_status,o.store_id,
         s.latitude AS store_lat,s.longitude AS store_lng,
         COALESCE(NULLIF(o.batch_group_id,''),o.id) AS dispatch_group_key
       FROM orders o
       LEFT JOIN stores s ON s.id=o.store_id
       WHERE o.rider_id IS NULL
         AND LOWER(o.status) IN ('confirmed','preparing','ready_for_pickup')
         AND LOWER(o.payment_status) IN ('cod','verified','paid','completed')
       ORDER BY o.created_at ASC
       LIMIT ?
     `).bind(limit).all();
     const groups = new Map();
     for (const order of pending.results || []) {
       const key = String(order.dispatch_group_key || order.id);
       if (!groups.has(key)) groups.set(key, []);
       groups.get(key).push(order);
     }
     if (!groups.size) return { assignedCount: 0, assignedOrders: [] };

     // Count active checkout groups, not child Store orders. One multi-Store
     // checkout is one Rider trip and must never be split across Riders.
     const available = await env.DB.prepare(`
       SELECT u.id,u.name,
         u.current_latitude AS latitude,
         u.current_longitude AS longitude,
         rp.last_seen,
         COALESCE(rp.cod_assignment_restricted,0) AS cod_assignment_restricted,
         COALESCE((
           SELECT COUNT(DISTINCT COALESCE(NULLIF(active_order.batch_group_id,''),active_order.id))
           FROM orders active_order
           WHERE active_order.rider_id=u.id
             AND LOWER(active_order.status) NOT IN ('delivered','cancelled','rejected')
         ),0) AS active_order_count
       FROM users u
       JOIN rider_profiles rp ON rp.rider_id=u.id
       WHERE u.role='rider'
         AND LOWER(u.status)='active'
         AND COALESCE(rp.approved,0)=1
         AND COALESCE(rp.suspended,0)=0
         AND COALESCE(rp.online,0)=1
         AND rp.last_seen IS NOT NULL
         AND datetime(rp.last_seen)>=datetime('now','-30 seconds')
         AND u.email_verified_at IS NOT NULL
         AND COALESCE(u.email_verification_required,0)=0
         AND u.current_latitude IS NOT NULL
         AND u.current_longitude IS NOT NULL
     `).all();
     const candidates = (available.results || []).map(rider => ({
       ...rider,
       active_order_count: Math.max(0, Number(rider.active_order_count) || 0)
     }));
     if (!candidates.length) return { assignedCount: 0, assignedOrders: [] };

     const assignedOrders = [];
     for (const [groupKey, orders] of groups) {
       // A previously assigned sibling pins the Rider for the whole checkout,
       // including a sibling that was already delivered. Never silently split
       // a partially completed multi-Store trip.
       const pinned = await env.DB.prepare(`
         SELECT DISTINCT rider_id FROM orders
         WHERE COALESCE(NULLIF(batch_group_id,''),id)=?
           AND rider_id IS NOT NULL AND rider_id<>''
           AND LOWER(status) NOT IN ('cancelled','rejected')
       `).bind(groupKey).all();
       const pinnedIds = (pinned.results || []).map(row => String(row.rider_id));
       if (pinnedIds.length > 1) {
         console.warn("RIDER_DISPATCH_GROUP_CONFLICT", groupKey);
         continue;
       }
       const rider = pinnedIds.length === 1
         ? candidates.find(candidate => String(candidate.id) === pinnedIds[0])
         : chooseRiderCandidate(orders[0], candidates);
       // If the pinned Rider is offline/suspended, wait for Admin intervention
       // instead of assigning remaining Store orders to a different Rider.
       if (!rider) continue;

       const now = new Date().toISOString();
       const eventNote = "Automatically assigned checkout group to Rider " + String(rider.name || rider.id).slice(0, 100);
       const statements = [];
       const ids = orders.map(order => String(order.id));
       for (const order of orders) {
         statements.push(env.DB.prepare(`
           UPDATE orders
           SET rider_id=?,rider_accepted_at=NULL,updated_at=?
           WHERE id=?
             AND COALESCE(NULLIF(batch_group_id,''),id)=?
             AND rider_id IS NULL
             AND LOWER(status)=?
             AND LOWER(status) IN ('confirmed','preparing','ready_for_pickup')
             AND LOWER(payment_status)=?
             AND LOWER(payment_status) IN ('cod','verified','paid','completed')
             AND EXISTS (
               SELECT 1 FROM users u
               JOIN rider_profiles rp ON rp.rider_id=u.id
               WHERE u.id=?
                 AND u.role='rider'
                 AND LOWER(u.status)='active'
                 AND COALESCE(rp.approved,0)=1
                 AND COALESCE(rp.suspended,0)=0
                 AND COALESCE(rp.online,0)=1
                 AND rp.last_seen IS NOT NULL
                 AND datetime(rp.last_seen)>=datetime('now','-30 seconds')
                 AND u.email_verified_at IS NOT NULL
                 AND COALESCE(u.email_verification_required,0)=0
                 AND (LOWER(?)!='cod' OR COALESCE(rp.cod_assignment_restricted,0)=0)
                 AND u.current_latitude IS NOT NULL
                 AND u.current_longitude IS NOT NULL
             )
         `).bind(
           rider.id,now,order.id,groupKey,
           String(order.status || "").toLowerCase(),
           String(order.payment_status || "").toLowerCase(),
           rider.id,String(order.payment_status || "").toLowerCase()
         ));
         statements.push(env.DB.prepare(`
           INSERT INTO order_events
             (id,order_id,actor_id,old_status,new_status,note,created_at)
           SELECT ?,o.id,NULL,o.status,o.status,?,?
           FROM orders o
           WHERE o.id=? AND o.rider_id=? AND o.updated_at=?
         `).bind(crypto.randomUUID(),eventNote,now,order.id,rider.id,now));
       }
       const slots = ids.map(() => "?").join(",");
       statements.push(env.DB.prepare(`
         INSERT INTO payments(id,order_id,gateway,amount_paise)
         SELECT 'RIDER_GROUP_ASSIGN_GUARD',NULL,NULL,NULL
         WHERE (SELECT COUNT(*) FROM orders
           WHERE id IN (${slots}) AND rider_id=? AND updated_at=?) != ?
       `).bind(...ids,rider.id,now,orders.length));
       try {
         const result = await env.DB.batch(statements);
         const orderResults = result.filter((_, index) => index % 2 === 0).slice(0,orders.length);
         const eventResults = result.filter((_, index) => index % 2 === 1).slice(0,orders.length);
         if (orderResults.some(item => Number(item?.meta?.changes || 0) !== 1) ||
             eventResults.some(item => Number(item?.meta?.changes || 0) !== 1)) {
           console.warn("RIDER_DISPATCH_GROUP_CONFLICT", groupKey, "atomic guard rejected");
           continue;
         }
         rider.active_order_count = Number(rider.active_order_count || 0) + 1;
         for (const order of orders) {
           assignedOrders.push({ orderId: order.id, riderId: rider.id, riderName: rider.name || "", groupId: groupKey });
         }
       } catch (error) {
         console.warn("RIDER_DISPATCH_GROUP_FAILED", groupKey, String(error?.message || error).slice(0, 140));
       }
     }
     return { assignedCount: assignedOrders.length, assignedOrders };
   } catch (error) {
     console.warn("RIDER_AUTO_DISPATCH_FAILED", String(error?.message || error).slice(0, 180));
     return { assignedCount: 0, assignedOrders: [], error: true };
   }
 }
export default {
  async fetch(request, env) {
    // Compatibility adapter for the original Kotlin Rider app payload naming.
    const incoming = new URL(request.url);
    const aliases = {
      "/api/rider/duty": "/api/rider/status",
      "/api/rider/kyc": "/api/rider/kyc",
      "/api/rider/agreements/accept": "/api/rider/agreements/accept",
      "/api/payouts": "/api/rider/payouts",
      "/api/settlements": "/api/rider/cod-settlements",
      "/api/orders/accept": "/api/rider/accept-orders",
      "/api/orders/pass": "/api/rider/pass-orders",
      "/api/orders/start-transit": "/api/rider/start-transit",
      "/api/orders/complete": "/api/rider/complete-orders"
    };
    if (aliases[incoming.pathname] && request.method !== "GET") {
      const body = await request.clone().json().catch(() => ({}));
      let target = aliases[incoming.pathname];
      if (incoming.pathname === "/api/rider/duty") {
        body.shiftStartedAt = Number(body.shiftStartedAt || 0);
      } else if (incoming.pathname === "/api/payouts") {
        body.amount_paise = Math.round(Number(body.amount || 0) * 100);
        body.rider_note = "Rider payout request";
      } else if (incoming.pathname === "/api/settlements") {
        body.amount_paise = Math.round(Number(body.amount || 0) * 100);
        const settlementMode = String(body.mode || "UPI").trim().toUpperCase();
        if (settlementMode === "CASH") {
          body.payment_reference = "CASH-" + crypto.randomUUID().replace(/-/g, "").slice(0, 16);
          body.rider_note = "PHYSICAL_CASH_HANDOVER";
        } else {
          body.payment_reference = String(body.utr || "").trim();
          body.rider_note = "UPI_TRANSFER";
        }
      } else if (incoming.pathname === "/api/orders/accept") {
        body.order_ids = body.orderIds || [];
      } else if (incoming.pathname === "/api/orders/pass") {
        body.order_ids = body.orderIds || [];
        body.reason = String(body.reason || "Rider passed trip");
      } else if (incoming.pathname === "/api/orders/start-transit") {
        body.order_ids = body.orderIds || [];
      } else if (incoming.pathname === "/api/orders/complete") {
        body.order_ids = body.orderIds || [];
        body.delivery_pin = body.deliveryPin || body.delivery_pin || "";
        body.delivery_proof_photo = body.deliveryProofPhoto || "";
        body.delivered_at = body.deliveredAt || Date.now();
        body.order_earnings = body.orderEarnings || {};
      }
      const targetUrl = new URL(request.url);
      targetUrl.pathname = target;
      request = new Request(targetUrl.toString(), { method: request.method, headers: request.headers, body: JSON.stringify(body) });
    } else if (incoming.pathname === "/api/rider/profile" && request.method === "PUT") {
      const body = await request.clone().json().catch(() => ({}));
      body.upi_id = body.upi_id || body.upiId || "";
      body.vehicle_type = body.vehicle_type || body.vehicle || "";
      const targetUrl = new URL(request.url);
      request = new Request(targetUrl.toString(), { method: "PUT", headers: request.headers, body: JSON.stringify(body) });
    } else if (incoming.pathname === "/api/rider/location" && request.method === "POST") {
      const body = await request.clone().json().catch(() => ({}));
      body.latitude = body.latitude ?? body.lat;
      body.longitude = body.longitude ?? body.lng;
      const targetUrl = new URL(request.url);
      request = new Request(targetUrl.toString(), { method: "POST", headers: request.headers, body: JSON.stringify(body) });
    } else if (incoming.pathname === "/api/rider/verify-pickup" && request.method === "POST") {
      const body = await request.clone().json().catch(() => ({}));
      body.order_id = body.order_id || body.orderId;
      body.pickup_code = body.pickup_code || body.pickupCode;
      const targetUrl = new URL(request.url);
      request = new Request(targetUrl.toString(), { method: "POST", headers: request.headers, body: JSON.stringify(body) });
    }
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: responseHeaders });
    }

    // Public Customer updater endpoints. The Customer app talks to this Worker,
    // and the Worker validates and proxies the canonical GitHub release assets.
    if (url.pathname === "/api/app-updates/customer/manifest" && request.method === "GET") {
      try {
        const upstream = await fetch(
          "https://github.com/loanwisurau16-dot/Chutki-User-v1/releases/latest/download/update.json",
          { headers: { Accept: "application/json", "Cache-Control": "no-cache" } }
        );
        if (!upstream.ok) {
          return response({ success: false, message: "Customer update manifest is temporarily unavailable" }, 502);
        }

        const manifest = await upstream.json();
        const expectedDownloadUrl =
          "https://github.com/loanwisurau16-dot/Chutki-User-v1/releases/latest/download/Chutki-Customer.apk";
        if (
          manifest?.app !== "customer" ||
          manifest?.packageName !== "com.chutki.user" ||
          !Number.isSafeInteger(Number(manifest?.versionCode)) ||
          Number(manifest.versionCode) < 1 ||
          manifest?.downloadUrl !== expectedDownloadUrl ||
          !/^[a-f0-9]{64}$/i.test(String(manifest?.sha256 || ""))
        ) {
          return response({ success: false, message: "Customer update manifest is invalid" }, 502);
        }

        manifest.downloadUrl = url.origin + "/api/app-updates/customer/download";
        const headers = new Headers(responseHeaders);
        headers.set("Content-Type", "application/json; charset=utf-8");
        headers.set("Cache-Control", "no-store");
        headers.set("X-Content-Type-Options", "nosniff");
        return new Response(JSON.stringify(manifest), { status: 200, headers });
      } catch {
        return response({ success: false, message: "Could not load Customer update information" }, 502);
      }
    }

    if (url.pathname === "/api/app-updates/customer/download" && request.method === "GET") {
      let stage = "latest release lookup";
      let releaseTag = null;
      try {
        // Use the canonical GitHub Releases redirect, then follow the exact APK
        // asset redirect explicitly. The Releases API asset stream is unreliable
        // from some Worker edge locations and can return HTTP 502.
        const latestRelease = await fetch(
          "https://github.com/loanwisurau16-dot/Chutki-User-v1/releases/latest",
          {
            redirect: "manual",
            headers: { Accept: "text/html", "User-Agent": "Chutki-Customer-Updater" }
          }
        );

        let releaseLocation = latestRelease.headers.get("location");
        if (!releaseLocation && latestRelease.status === 200) {
          const html = await latestRelease.text();
          const htmlTag = html.match(new RegExp("/releases/tag/(customer-v[0-9]+)"));
          if (htmlTag) {
            releaseLocation = "https://github.com/loanwisurau16-dot/Chutki-User-v1/releases/tag/" + htmlTag[1];
          }
        }

        let releaseUrl = null;
        try {
          if (releaseLocation) releaseUrl = new URL(releaseLocation, "https://github.com");
          else if (latestRelease.url) releaseUrl = new URL(latestRelease.url);
        } catch {
          releaseUrl = null;
        }
        const tagMatch = releaseUrl
          ? new RegExp("^/loanwisurau16-dot/Chutki-User-v1/releases/tag/(customer-v[0-9]+)$").exec(releaseUrl.pathname)
          : null;
        if (!tagMatch) {
          return response({
            success: false,
            message: "Latest Customer production release could not be resolved",
            diagnostic: { stage, upstreamStatus: latestRelease.status }
          }, 502);
        }

        releaseTag = tagMatch[1];
        stage = "GitHub release APK download";
        let upstream = await fetch(
          "https://github.com/loanwisurau16-dot/Chutki-User-v1/releases/download/" + releaseTag + "/Chutki-Customer.apk",
          {
            redirect: "manual",
            headers: {
              Accept: "application/vnd.android.package-archive",
              "User-Agent": "Chutki-Customer-Updater"
            }
          }
        );

        if ([301, 302, 303, 307, 308].includes(upstream.status)) {
          const location = upstream.headers.get("location");
          if (!location) {
            return response({
              success: false,
              message: "GitHub did not provide a Customer APK download location",
              diagnostic: { stage, upstreamStatus: upstream.status, releaseTag }
            }, 502);
          }

          let redirectUrl;
          try {
            redirectUrl = new URL(location);
          } catch {
            return response({
              success: false,
              message: "GitHub provided an invalid Customer APK download location",
              diagnostic: { stage, upstreamStatus: upstream.status, releaseTag }
            }, 502);
          }

          const allowedRedirectHosts = new Set([
            "release-assets.githubusercontent.com",
            "objects.githubusercontent.com",
            "github.com"
          ]);
          if (redirectUrl.protocol !== "https:" || !allowedRedirectHosts.has(redirectUrl.hostname)) {
            return response({
              success: false,
              message: "GitHub provided an untrusted Customer APK download host",
              diagnostic: { stage, redirectHost: redirectUrl.hostname, releaseTag }
            }, 502);
          }

          stage = "GitHub release asset stream";
          upstream = await fetch(redirectUrl.toString(), {
            redirect: "follow",
            headers: { "User-Agent": "Chutki-Customer-Updater" }
          });
        }

        const contentType = String(upstream.headers.get("content-type") || "").toLowerCase();
        if (!upstream.ok || !upstream.body || contentType.includes("text/html")) {
          return response({
            success: false,
            message: "Customer APK asset stream is temporarily unavailable",
            diagnostic: {
              stage,
              releaseTag,
              upstreamStatus: upstream.status,
              contentType: contentType || null,
              hasBody: Boolean(upstream.body)
            }
          }, 502);
        }

        const headers = new Headers({
          "Content-Type": "application/vnd.android.package-archive",
          "Content-Disposition": 'attachment; filename="Chutki-Customer.apk"',
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff"
        });
        return new Response(upstream.body, { status: 200, headers });
      } catch (error) {
        console.warn("CUSTOMER_APK_PROXY_FAILED", JSON.stringify({
          stage,
          releaseTag,
          error: String(error?.message || error).slice(0, 180)
        }));
        return response({
          success: false,
          message: "Could not download the Customer APK",
          diagnostic: { stage, releaseTag }
        }, 502);
      }
    }

    // Public Rider updater endpoints. Resolve the exact published GitHub release
    // through the normal release-page redirect, not the rate-limited unauthenticated REST API.
    // The Android app talks only to this Worker; GitHub URLs stay server-side.
    if (url.pathname === "/api/app-updates/rider/manifest" && request.method === "GET") {
      try {
        const latestRelease = await fetch(
          "https://github.com/loanwisurau16-dot/chutki-rider-d1/releases/latest",
          {
            redirect: "manual",
            headers: { Accept: "text/html", "User-Agent": "Chutki-Rider-Updater" }
          }
        );

        let releaseLocation = latestRelease.headers.get("location");
        if (!releaseLocation && latestRelease.status === 200) {
          const html = await latestRelease.text();
          const htmlTag = html.match(/\/releases\/tag\/(rider-v[0-9]+)/);
          if (htmlTag) {
            releaseLocation = "https://github.com/loanwisurau16-dot/chutki-rider-d1/releases/tag/" + htmlTag[1];
          }
        }

        let releaseUrl = null;
        try {
          if (releaseLocation) releaseUrl = new URL(releaseLocation, "https://github.com");
          else if (latestRelease.url) releaseUrl = new URL(latestRelease.url);
        } catch {
          releaseUrl = null;
        }
        const tagMatch = releaseUrl
          ? /^\/loanwisurau16-dot\/chutki-rider-d1\/releases\/tag\/(rider-v[0-9]+)$/.exec(releaseUrl.pathname)
          : null;
        if (!tagMatch) {
          return response({
            success: false,
            message: "Latest Rider production release could not be resolved",
            diagnostic: { upstreamStatus: latestRelease.status }
          }, 502);
        }

        const releaseTag = tagMatch[1];
        const releaseVersion = Number(releaseTag.slice("rider-v".length));
        const manifestResponse = await fetch(
          "https://github.com/loanwisurau16-dot/chutki-rider-d1/releases/download/" + releaseTag + "/update.json",
          {
            redirect: "follow",
            headers: { Accept: "application/json", "User-Agent": "Chutki-Rider-Updater" }
          }
        );
        if (!manifestResponse.ok) {
          return response({
            success: false,
            message: "Rider update manifest is temporarily unavailable",
            diagnostic: { releaseTag, upstreamStatus: manifestResponse.status }
          }, 502);
        }

        const manifest = await manifestResponse.json();
        const expectedDownloadUrl =
          "https://github.com/loanwisurau16-dot/chutki-rider-d1/releases/latest/download/Chutki-Rider.apk";
        if (
          manifest?.app !== "rider" ||
          manifest?.packageName !== "com.aistudio.gossaigaonfleet.rx7k2m" ||
          !Number.isSafeInteger(Number(manifest?.versionCode)) ||
          Number(manifest.versionCode) !== releaseVersion ||
          manifest?.downloadUrl !== expectedDownloadUrl ||
          !/^[a-f0-9]{64}$/i.test(String(manifest?.apkSha256 || ""))
        ) {
          return response({
            success: false,
            message: "Rider update manifest is invalid",
            diagnostic: { releaseTag, manifestVersionCode: manifest?.versionCode ?? null }
          }, 502);
        }

        manifest.downloadUrl = url.origin + "/api/app-updates/rider/download";
        const headers = new Headers(responseHeaders);
        headers.set("Content-Type", "application/json; charset=utf-8");
        headers.set("Cache-Control", "no-store");
        headers.set("Pragma", "no-cache");
        headers.set("X-Content-Type-Options", "nosniff");
        return new Response(JSON.stringify(manifest), { status: 200, headers });
      } catch (error) {
        console.warn("RIDER_UPDATE_MANIFEST_PROXY_FAILED", String(error?.message || error).slice(0, 180));
        return response({ success: false, message: "Could not load Rider update information" }, 502);
      }
    }

    if (url.pathname === "/api/app-updates/rider/download" && request.method === "GET") {
      let stage = "latest release lookup";
      try {
        const latestRelease = await fetch(
          "https://github.com/loanwisurau16-dot/chutki-rider-d1/releases/latest",
          {
            redirect: "manual",
            headers: { Accept: "text/html", "User-Agent": "Chutki-Rider-Updater" }
          }
        );

        let releaseLocation = latestRelease.headers.get("location");
        if (!releaseLocation && latestRelease.status === 200) {
          const html = await latestRelease.text();
          const htmlTag = html.match(/\/releases\/tag\/(rider-v[0-9]+)/);
          if (htmlTag) {
            releaseLocation = "https://github.com/loanwisurau16-dot/chutki-rider-d1/releases/tag/" + htmlTag[1];
          }
        }

        let releaseUrl = null;
        try {
          if (releaseLocation) releaseUrl = new URL(releaseLocation, "https://github.com");
          else if (latestRelease.url) releaseUrl = new URL(latestRelease.url);
        } catch {
          releaseUrl = null;
        }
        const tagMatch = releaseUrl
          ? /^\/loanwisurau16-dot\/chutki-rider-d1\/releases\/tag\/(rider-v[0-9]+)$/.exec(releaseUrl.pathname)
          : null;
        if (!tagMatch) {
          return response({
            success: false,
            message: "Latest Rider production release could not be resolved",
            diagnostic: { stage, upstreamStatus: latestRelease.status }
          }, 502);
        }

        const releaseTag = tagMatch[1];
        stage = "GitHub release APK download";
        let upstream = await fetch(
          "https://github.com/loanwisurau16-dot/chutki-rider-d1/releases/download/" + releaseTag + "/Chutki-Rider.apk",
          {
            redirect: "manual",
            headers: {
              Accept: "application/vnd.android.package-archive",
              "User-Agent": "Chutki-Rider-Updater"
            }
          }
        );

        if ([301, 302, 303, 307, 308].includes(upstream.status)) {
          const location = upstream.headers.get("location");
          if (!location) {
            return response({
              success: false,
              message: "GitHub did not provide a Rider APK download location",
              diagnostic: { stage, upstreamStatus: upstream.status, releaseTag }
            }, 502);
          }

          let redirectUrl;
          try {
            redirectUrl = new URL(location);
          } catch {
            return response({
              success: false,
              message: "GitHub provided an invalid Rider APK download location",
              diagnostic: { stage, upstreamStatus: upstream.status, releaseTag }
            }, 502);
          }

          const allowedRedirectHosts = new Set([
            "release-assets.githubusercontent.com",
            "objects.githubusercontent.com",
            "github.com"
          ]);
          if (redirectUrl.protocol !== "https:" || !allowedRedirectHosts.has(redirectUrl.hostname)) {
            return response({
              success: false,
              message: "GitHub provided an untrusted Rider APK download host",
              diagnostic: { stage, redirectHost: redirectUrl.hostname, releaseTag }
            }, 502);
          }

          stage = "GitHub release asset stream";
          upstream = await fetch(redirectUrl.toString(), {
            redirect: "follow",
            headers: { "User-Agent": "Chutki-Rider-Updater" }
          });
        }

        const contentType = String(upstream.headers.get("content-type") || "").toLowerCase();
        if (!upstream.ok || !upstream.body || contentType.includes("text/html")) {
          return response({
            success: false,
            message: "Rider APK asset stream is temporarily unavailable",
            diagnostic: {
              stage,
              releaseTag,
              upstreamStatus: upstream.status,
              contentType: contentType || null,
              hasBody: Boolean(upstream.body)
            }
          }, 502);
        }

        const headers = new Headers({
          "Content-Type": "application/vnd.android.package-archive",
          "Content-Disposition": 'attachment; filename="Chutki-Rider.apk"',
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff"
        });
        return new Response(upstream.body, { status: 200, headers });
      } catch (error) {
        console.warn("RIDER_APK_PROXY_FAILED", JSON.stringify({
          stage,
          error: String(error?.message || error).slice(0, 180)
        }));
        return response({
          success: false,
          message: "Could not download the Rider APK",
          diagnostic: { stage }
        }, 502);
      }
    }

    // Public Store updater endpoints. Resolve the published release and exact assets
    // through GitHub's Releases API instead of the fragile /releases/latest/download
    // redirect, which has returned 502s from some Worker edge locations.
    // The Android client still talks only to this Worker; GitHub URLs stay server-side.
    if (url.pathname === "/api/app-updates/store/manifest" && request.method === "GET") {
      try {
        // Resolve the newest published release with GitHub's normal redirect.
        // Avoid unauthenticated REST API calls and their 60-request/hour limit.
        const latestRelease = await fetch(
          "https://github.com/loanwisurau16-dot/Chutki-store-cloud/releases/latest",
          {
            redirect: "manual",
            headers: { Accept: "text/html", "User-Agent": "Chutki-Store-Updater" }
          }
        );

        let releaseLocation = latestRelease.headers.get("location");
        if (!releaseLocation && latestRelease.status === 200) {
          const html = await latestRelease.text();
          const htmlTag = html.match(/\/releases\/tag\/(store-v[0-9]+)/);
          if (htmlTag) {
            releaseLocation = "https://github.com/loanwisurau16-dot/Chutki-store-cloud/releases/tag/" + htmlTag[1];
          }
        }
        let releaseUrl = null;
        try {
          if (releaseLocation) releaseUrl = new URL(releaseLocation, "https://github.com");
          else if (latestRelease.url) releaseUrl = new URL(latestRelease.url);
        } catch {
          releaseUrl = null;
        }
        const tagMatch = releaseUrl
          ? /^\/loanwisurau16-dot\/Chutki-store-cloud\/releases\/tag\/(store-v[0-9]+)$/.exec(releaseUrl.pathname)
          : null;
        if (!tagMatch) {
          return response({
            success: false,
            message: "Latest Store production release could not be resolved",
            diagnostic: { upstreamStatus: latestRelease.status }
          }, 502);
        }

        const releaseTag = tagMatch[1];
        const releaseVersion = Number(releaseTag.slice("store-v".length));
        const manifestResponse = await fetch(
          "https://github.com/loanwisurau16-dot/Chutki-store-cloud/releases/download/" + releaseTag + "/update.json",
          {
            redirect: "follow",
            headers: { Accept: "application/json", "User-Agent": "Chutki-Store-Updater" }
          }
        );
        if (!manifestResponse.ok) {
          return response({
            success: false,
            message: "Store update manifest is temporarily unavailable",
            diagnostic: { releaseTag, upstreamStatus: manifestResponse.status }
          }, 502);
        }

        const manifest = await manifestResponse.json();
        if (
          manifest?.packageName !== "com.chutki.store" ||
          !Number.isSafeInteger(Number(manifest?.versionCode)) ||
          Number(manifest.versionCode) !== releaseVersion ||
          !/^[a-f0-9]{64}$/i.test(String(manifest?.apkSha256 || ""))
        ) {
          return response({
            success: false,
            message: "Store update manifest is invalid",
            diagnostic: { releaseTag, manifestVersionCode: manifest?.versionCode ?? null }
          }, 502);
        }

        manifest.downloadUrl = url.origin + "/api/app-updates/store/download";
        const headers = new Headers(responseHeaders);
        headers.set("Content-Type", "application/json; charset=utf-8");
        headers.set("Cache-Control", "no-store");
        headers.set("Pragma", "no-cache");
        headers.set("X-Content-Type-Options", "nosniff");
        return new Response(JSON.stringify(manifest), { status: 200, headers });
      } catch (error) {
        console.warn("STORE_UPDATE_MANIFEST_PROXY_FAILED", String(error?.message || error).slice(0, 180));
        return response({ success: false, message: "Could not load Store update information" }, 502);
      }
    }

    if (url.pathname === "/api/app-updates/store/download" && request.method === "GET") {
      let stage = "latest release lookup";
      try {
        const latestRelease = await fetch(
          "https://github.com/loanwisurau16-dot/Chutki-store-cloud/releases/latest",
          {
            redirect: "manual",
            headers: { Accept: "text/html", "User-Agent": "Chutki-Store-Updater" }
          }
        );

        let releaseLocation = latestRelease.headers.get("location");
        if (!releaseLocation && latestRelease.status === 200) {
          const html = await latestRelease.text();
          const htmlTag = html.match(/\/releases\/tag\/(store-v[0-9]+)/);
          if (htmlTag) {
            releaseLocation = "https://github.com/loanwisurau16-dot/Chutki-store-cloud/releases/tag/" + htmlTag[1];
          }
        }
        let releaseUrl = null;
        try {
          if (releaseLocation) releaseUrl = new URL(releaseLocation, "https://github.com");
          else if (latestRelease.url) releaseUrl = new URL(latestRelease.url);
        } catch {
          releaseUrl = null;
        }
        const tagMatch = releaseUrl
          ? /^\/loanwisurau16-dot\/Chutki-store-cloud\/releases\/tag\/(store-v[0-9]+)$/.exec(releaseUrl.pathname)
          : null;
        if (!tagMatch) {
          return response({
            success: false,
            message: "Latest Store production release could not be resolved",
            diagnostic: { stage, upstreamStatus: latestRelease.status }
          }, 502);
        }

        const releaseTag = tagMatch[1];
        stage = "GitHub release APK download";
        let upstream = await fetch(
          "https://github.com/loanwisurau16-dot/Chutki-store-cloud/releases/download/" + releaseTag + "/Chutki-Store.apk",
          {
            redirect: "manual",
            headers: {
              Accept: "application/vnd.android.package-archive",
              "User-Agent": "Chutki-Store-Updater"
            }
          }
        );

        if ([301, 302, 303, 307, 308].includes(upstream.status)) {
          const location = upstream.headers.get("location");
          if (!location) {
            return response({
              success: false,
              message: "GitHub did not provide a Store APK download location",
              diagnostic: { stage, upstreamStatus: upstream.status, releaseTag }
            }, 502);
          }
          let redirectUrl;
          try {
            redirectUrl = new URL(location);
          } catch {
            return response({
              success: false,
              message: "GitHub provided an invalid Store APK download location",
              diagnostic: { stage, upstreamStatus: upstream.status, releaseTag }
            }, 502);
          }
          const allowedRedirectHosts = new Set([
            "release-assets.githubusercontent.com",
            "objects.githubusercontent.com",
            "github.com"
          ]);
          if (redirectUrl.protocol !== "https:" || !allowedRedirectHosts.has(redirectUrl.hostname)) {
            return response({
              success: false,
              message: "GitHub provided an untrusted Store APK download host",
              diagnostic: { stage, redirectHost: redirectUrl.hostname, releaseTag }
            }, 502);
          }
          stage = "GitHub release asset stream";
          upstream = await fetch(redirectUrl.toString(), {
            redirect: "follow",
            headers: { "User-Agent": "Chutki-Store-Updater" }
          });
        }

        const contentType = String(upstream.headers.get("content-type") || "").toLowerCase();
        if (!upstream.ok || !upstream.body || contentType.includes("text/html")) {
          return response({
            success: false,
            message: "Store APK asset stream is temporarily unavailable",
            diagnostic: {
              stage,
              releaseTag,
              upstreamStatus: upstream.status,
              contentType: contentType || null,
              hasBody: Boolean(upstream.body)
            }
          }, 502);
        }

        const headers = new Headers({
          "Content-Type": "application/vnd.android.package-archive",
          "Content-Disposition": 'attachment; filename="Chutki-Store.apk"',
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff"
        });
        return new Response(upstream.body, { status: 200, headers });
      } catch (error) {
        console.warn("STORE_APK_PROXY_FAILED", JSON.stringify({
          stage,
          error: String(error?.message || error).slice(0, 180)
        }));
        return response({
          success: false,
          message: "Could not download the Store APK",
          diagnostic: { stage }
        }, 502);
      }
    }

    // Private Beta Store updater. It only considers prereleases with the
    // strict store-beta-vNNN tag and never changes the public Production feed.
    if (url.pathname === "/api/app-updates/store/beta/manifest" && request.method === "GET") {
      try {
        const releasesResponse = await fetch(
          "https://api.github.com/repos/loanwisurau16-dot/Chutki-store-cloud/releases?per_page=30",
          {
            headers: {
              Accept: "application/vnd.github+json",
              "X-GitHub-Api-Version": "2022-11-28",
              "User-Agent": "Chutki-Store-Updater"
            },
            cf: { cacheTtl: 60, cacheEverything: true }
          }
        );
        if (!releasesResponse.ok) {
          return response({ success: false, message: "Store Beta release list is temporarily unavailable" }, 502);
        }

        const releases = await releasesResponse.json();
        const betaRelease = (Array.isArray(releases) ? releases : [])
          .filter((release) =>
            release?.prerelease === true &&
            /^store-beta-v\d+$/.test(String(release?.tag_name || ""))
          )
          .sort((a, b) =>
            Number(b.tag_name.slice("store-beta-v".length)) -
            Number(a.tag_name.slice("store-beta-v".length))
          )[0];

        if (!betaRelease) {
          return response({ success: false, message: "No Store Beta release is currently published" }, 404);
        }

        const manifestAsset = Array.isArray(betaRelease.assets)
          ? betaRelease.assets.find((asset) =>
              asset?.name === "beta-update.json" &&
              typeof asset?.browser_download_url === "string"
            )
          : null;
        if (!manifestAsset) {
          return response({ success: false, message: "Store Beta manifest asset is missing" }, 502);
        }

        const manifestResponse = await fetch(manifestAsset.browser_download_url, {
          headers: { Accept: "application/json" }
        });
        if (!manifestResponse.ok) {
          return response({ success: false, message: "Store Beta manifest is temporarily unavailable" }, 502);
        }

        const manifest = await manifestResponse.json();
        const tagVersion = Number(betaRelease.tag_name.slice("store-beta-v".length));
        if (
          manifest?.channel !== "beta" ||
          manifest?.packageName !== "com.chutki.store" ||
          !Number.isSafeInteger(Number(manifest?.versionCode)) ||
          Number(manifest.versionCode) !== tagVersion ||
          !/^[a-f0-9]{64}$/i.test(String(manifest?.apkSha256 || ""))
        ) {
          return response({ success: false, message: "Store Beta manifest is invalid" }, 502);
        }

        manifest.downloadUrl = url.origin + "/api/app-updates/store/beta/download";
        const headers = new Headers(responseHeaders);
        headers.set("Content-Type", "application/json; charset=utf-8");
        headers.set("Cache-Control", "public, max-age=60, s-maxage=60");
        headers.set("X-Content-Type-Options", "nosniff");
        return new Response(JSON.stringify(manifest), { status: 200, headers });
      } catch {
        return response({ success: false, message: "Could not load Store Beta update information" }, 502);
      }
    }

    if (url.pathname === "/api/app-updates/store/beta/download" && request.method === "GET") {
      try {
        const releasesResponse = await fetch(
          "https://api.github.com/repos/loanwisurau16-dot/Chutki-store-cloud/releases?per_page=30",
          {
            headers: {
              Accept: "application/vnd.github+json",
              "X-GitHub-Api-Version": "2022-11-28",
              "User-Agent": "Chutki-Store-Updater"
            },
            cf: { cacheTtl: 60, cacheEverything: true }
          }
        );
        if (!releasesResponse.ok) {
          return response({ success: false, message: "Store Beta release list is temporarily unavailable" }, 502);
        }

        const releases = await releasesResponse.json();
        const betaRelease = (Array.isArray(releases) ? releases : [])
          .filter((release) =>
            release?.prerelease === true &&
            /^store-beta-v\d+$/.test(String(release?.tag_name || ""))
          )
          .sort((a, b) =>
            Number(b.tag_name.slice("store-beta-v".length)) -
            Number(a.tag_name.slice("store-beta-v".length))
          )[0];

        if (!betaRelease) {
          return response({ success: false, message: "No Store Beta release is currently published" }, 404);
        }

        const apkAsset = Array.isArray(betaRelease.assets)
          ? betaRelease.assets.find((asset) =>
              asset?.name === "Chutki-Store-Beta.apk" &&
              typeof asset?.browser_download_url === "string"
            )
          : null;
        if (!apkAsset) {
          return response({ success: false, message: "Store Beta APK asset is missing" }, 502);
        }

        const upstream = await fetch(apkAsset.browser_download_url, {
          headers: { Accept: "application/octet-stream" }
        });
        const contentType = String(upstream.headers.get("content-type") || "").toLowerCase();
        if (!upstream.ok || !upstream.body || contentType.includes("text/html")) {
          return response({ success: false, message: "Store Beta APK download is temporarily unavailable" }, 502);
        }

        const headers = new Headers({
          "Content-Type": "application/vnd.android.package-archive",
          "Content-Disposition": 'attachment; filename="Chutki-Store-Beta.apk"',
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff"
        });
        const contentLength = upstream.headers.get("content-length");
        if (contentLength && /^\d+$/.test(contentLength)) headers.set("Content-Length", contentLength);
        return new Response(upstream.body, { status: 200, headers });
      } catch {
        return response({ success: false, message: "Could not download the Store Beta APK" }, 502);
      }
    }

    // Public, read-only rider configuration used before authentication.
    // Only explicitly approved public keys are exposed; never return arbitrary app_settings rows.
    if (url.pathname === "/api/public-settings" && request.method === "GET") {
      try {
        const publicKeys = [
          "rider_earning_minimum_paise",
          "rider_earning_extra_per_km_paise",
          "rider_earning_included_km",
          "riderBaseFee",
          "riderPerKmRate",
          "riderBaseDistanceKm",
          "distanceEarningsEnabled",
          "upiId",
          "deliveryCharge",
          "perKmRate",
          "kmRate",
          "riderDistanceBasePay",
          "riderMinTripEarning",
          "distanceRoadMultiplier",
          "maxRiderCashLimit",
          "riderAcceptTimeoutSec",
          "minRiderPayout",
          "maxRiderPayout",
          "minRiderCodDeposit",
          "maxRiderCodDeposit",
          "allowRiderPassTrip",
          "allowRiderSos",
          "riderAnnouncement",
          "supportPhone",
          "supportWhatsapp",
          "supportHours",
          "agreementVersion",
          "agreementTitle",
          "agreementContent",
          "riderAgreement",
          "privacyPolicyTitle",
          "privacyPolicyContent",
          "privacyPolicy",
          "agreementUrl",
          "privacyPolicyUrl",
          "agreementUpdatedAt",
          "requireAgreementAcceptance",
          "dailyTripTarget",
          "dailyBonusAmount",
          "requireDeliveryPhoto",
          "maintenanceMode",
          "maintenanceMessage",
          "legalDocuments"
        ];
        const placeholders = publicKeys.map(() => "?").join(",");
        const [rows, publishedRow] = await Promise.all([
          env.DB.prepare(
            `SELECT key, value FROM app_settings WHERE key IN (${placeholders})`
          ).bind(...publicKeys).all(),
          env.DB.prepare("SELECT value_json FROM admin_documents WHERE path='publicSettings' LIMIT 1").first()
        ]);
        const settings = {};
        for (const row of rows.results || []) {
          try { settings[row.key] = JSON.parse(row.value); }
          catch { settings[row.key] = Number.isFinite(Number(row.value)) && String(row.value).trim() !== "" ? Number(row.value) : row.value; }
        }
        // Merge only the explicit public allowlist from the Admin-published D1 projection.
        try {
          const published = publishedRow?.value_json ? JSON.parse(publishedRow.value_json) : {};
          if (published && typeof published === "object" && !Array.isArray(published)) {
            for (const key of publicKeys) {
              if (Object.prototype.hasOwnProperty.call(published, key)) settings[key] = published[key];
            }
          }
        } catch {}
        const earningConfig = await getRiderEarningConfig(env);
        settings.riderBaseFee = earningConfig.minimumPaise / 100;
        settings.riderMinTripEarning = earningConfig.minimumPaise / 100;
        settings.riderPerKmRate = earningConfig.extraPerKmPaise / 100;
        settings.riderBaseDistanceKm = earningConfig.includedKm;
        settings.distanceEarningsEnabled = earningConfig.distanceEarningsEnabled;
        settings.distanceRoadMultiplier = earningConfig.distanceRoadMultiplier;
        return response({ success: true, settings, agreement: settings.legalDocuments || {} });
      } catch (error) {
        return response({ success: false, message: "Could not fetch public settings" }, 500);
      }
    }

    if (url.pathname === "/api/health" && request.method === "GET") {
      const startedAt = Date.now();
      try {
        const dbHealth = await env.DB.prepare("SELECT 1 AS ok").first();
        if (Number(dbHealth?.ok) !== 1) throw new Error("D1 health query returned an unexpected result");
        return response({
          success: true,
          service: "Chutki API",
          status: "online",
          database: "connected",
          databaseRoundTripMs: Math.max(0, Date.now() - startedAt)
        });
      } catch {
        return response({
          success: false,
          service: "Chutki API",
          status: "degraded",
          database: "disconnected",
          message: "Database health check failed"
        }, 503);
      }
    }

    if (url.pathname === "/api/db-test" && request.method === "GET") {
      try {
        const result = await env.DB.prepare(
          "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
        ).all();

        return response({
          success: true,
          database: "connected",
          tables: result.results
        });
      } catch {
        return response({ success: false, message: "Database error" }, 500);
      }
    }

    // RIDER REGISTRATION: email verification is required before a Rider session can be created.
    // Admin approval remains a separate, later step after email verification.
    if (url.pathname === "/api/auth/register" && request.method === "POST") {
      const body = await request.clone().json().catch(() => ({}));
      if (body.upiId || body.vehicle || body.agreementAccepted === true) {
        try {
          const name=String(body.name||"").trim().slice(0,100);
          const email=String(body.email||"").trim().toLowerCase();
          const phone=String(body.phone||"").replace(/\D/g,"").slice(-10);
          const password=String(body.password||"");
          const upi=String(body.upiId||"").trim().slice(0,120);
          const vehicle=String(body.vehicle||"").trim().slice(0,80);
          if(!name||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)||phone.length!==10||password.length<10||!upi||!vehicle||body.agreementAccepted!==true||body.privacyPolicyAccepted!==true)
            return response({success:false,message:"Name, email, 10-digit phone, password, UPI, vehicle and accepted agreements are required"},400);
          const id=crypto.randomUUID(),salt=crypto.getRandomValues(new Uint8Array(16));
          const hash=await hashPassword(password,salt),stored=b64(salt)+":"+b64(hash);
          const now=new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare("INSERT INTO users (id,email,password_hash,name,phone,role,status,email_verification_required) VALUES (?,?,?,?,?,'rider','active',1)").bind(id,email,stored,name,phone),
            env.DB.prepare("INSERT INTO rider_profiles (rider_id,vehicle_type,upi_id,approved,online,suspended,kyc_status) VALUES (?,?,?,0,0,0,'pending')").bind(id,vehicle,upi),
            env.DB.prepare("INSERT INTO rider_agreement_acceptances (id,rider_id,agreement_version,agreement_hash,accepted_at) VALUES (?,?,?,?,?)").bind(crypto.randomUUID(),id,String(body.agreementAcceptedVersion||"1.0"),String(body.agreementAcceptedHash||""),now)
          ]);
          let verificationEmailSent = false;
          try {
            const issued = await issueCustomerAuthCode(env, {id,email,name}, "VERIFY_EMAIL");
            verificationEmailSent = Boolean(issued.sent);
          } catch {
            verificationEmailSent = false;
          }
          return response({
            success:true,
            requiresEmailVerification:true,
            verificationEmailSent,
            email,
            message:verificationEmailSent
              ? "Verification code sent to your email."
              : "Rider account created, but verification email was not sent. Use Resend Code."
          },201);
        } catch(error) {
          if(String(error.message||"").toLowerCase().includes("unique")) return response({success:false,message:"Email already registered"},409);
          return response({success:false,message:"Rider registration failed"},500);
        }
      }
    }
    // CUSTOMER REGISTRATION
    if (url.pathname === "/api/auth/register" && request.method === "POST") {
      try {
        const body = await request.json();

        const name = String(body.name || "").trim();
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        const phone = normalizeIndianPhone(body.phone);

        if (!name || !email || password.length < 10 || !phone) {
          return response({
            success: false,
            message: "Name, valid email, 10-digit Indian mobile number and password of at least 10 characters required"
          }, 400);
        }

        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return response({ success: false, message: "Invalid email" }, 400);
        }

        if (name.length > 100 || email.length > 254 || phone.length > 20) {
          return response({ success: false, message: "Input too long" }, 400);
        }

        const id = crypto.randomUUID();
        const salt = crypto.getRandomValues(new Uint8Array(16));
        const passwordHash = await hashPassword(password, salt);

        const storedHash = b64(salt) + ":" + b64(passwordHash);

        const address = String(body.address || "").trim().slice(0, 240);
        const lat = body.lat == null || body.lat === "" ? null : (Number.isFinite(Number(body.lat)) ? Number(body.lat) : null);
        const lng = body.lng == null || body.lng === "" ? null : (Number.isFinite(Number(body.lng)) ? Number(body.lng) : null);
        const now = new Date().toISOString();
        const myReferralCode="GB"+id.slice(0,6).toUpperCase();
        const submittedReferral=String(body.referralCode||"").trim().toUpperCase();
        const emailDomain=normalizeEmailDomain(email);
        let referredBy="", refereeBonus=0, referrerId="", referrerBonus=0;
        let referralStatus="none", referralMessage="";
        let referralSignal=null;
        if(submittedReferral && submittedReferral!==myReferralCode) {
          const allowRow=await env.DB.prepare("SELECT value FROM app_settings WHERE key='allowReferrals'").first();
          let allow=true; try { if(allowRow) allow=JSON.parse(allowRow.value)!==false; } catch {}
          if(allow) {
            const referrer=await env.DB.prepare("SELECT path,value_json FROM admin_documents WHERE path LIKE 'customer/%/profile' AND json_extract(value_json,'$.referralCode')=? LIMIT 1").bind(submittedReferral).first();
            const candidateReferrerId=String(referrer?.path||"").split("/")[1]||"";
            if(candidateReferrerId && candidateReferrerId!==id) {
              const blocklist=await loadDisposableEmailDomainList();
              const disposableEmail=isDisposableEmailDomain(emailDomain,blocklist.domains);
              const existingPhone=await env.DB.prepare(
                "SELECT id FROM users WHERE role='customer' AND " +
                "substr(replace(replace(replace(replace(replace(COALESCE(phone,''),'+',''),' ',''),'-',''),'(',''),')',''),-10)=? LIMIT 1"
              ).bind(phone).first();
              const rawDeviceId=String(body.deviceId||"").trim().slice(0,128);
              const ipAddress=String(request.headers.get("CF-Connecting-IP")||"").trim().slice(0,80);
              const phoneHash=await hashReferralSignal(env,"phone",phone);
              const deviceHash=rawDeviceId.length>=8 ? await hashReferralSignal(env,"device",rawDeviceId) : null;
              const ipHash=ipAddress ? await hashReferralSignal(env,"ip",ipAddress) : null;
              const devicePrior=deviceHash ? await env.DB.prepare(
                "SELECT referred_customer_id FROM referral_risk_signals WHERE device_hash=? AND referred_customer_id<>? " +
                "AND datetime(created_at)>=datetime('now','-30 days') LIMIT 1"
              ).bind(deviceHash,id).first() : null;
              const ipCountRow=ipHash ? await env.DB.prepare(
                "SELECT COUNT(*) AS count FROM referral_risk_signals WHERE ip_hash=? AND datetime(created_at)>=datetime('now','-24 hours')"
              ).bind(ipHash).first() : null;
              const risk=assessReferralRisk({
                disposableEmail,blocklistAvailable:blocklist.available,
                phoneAlreadyUsed:Boolean(existingPhone),deviceAlreadyUsed:Boolean(devicePrior),
                recentIpReferralCount:Number(ipCountRow?.count||0)
              });
              referrerId=candidateReferrerId;
              referralStatus=risk.status;
              if(risk.status!=="rejected") referredBy=submittedReferral;
              const refBonusRow=await env.DB.prepare("SELECT value FROM app_settings WHERE key='referrerBonus'").first();
              const refereeBonusRow=await env.DB.prepare("SELECT value FROM app_settings WHERE key='refereeBonus'").first();
              try { referrerBonus=Math.max(0,Math.round(Number(JSON.parse(refBonusRow?.value||"25"))*100)); } catch { referrerBonus=2500; }
              try { refereeBonus=Math.max(0,Math.round(Number(JSON.parse(refereeBonusRow?.value||"25"))*100)); } catch { refereeBonus=2500; }
              referralSignal={
                id:crypto.randomUUID(),referredCustomerId:id,referrerCustomerId:candidateReferrerId,
                referralCode:submittedReferral,emailDomain:emailDomain||"",phoneHash,deviceHash,ipHash,
                riskScore:risk.score,reasonsJson:JSON.stringify(risk.reasons),status:risk.status
              };
              referralMessage=risk.status==="rejected"
                ? "Temporary email detected. Your account was created, but this referral code was not applied."
                : risk.status==="pending"
                  ? "Your account was created. Referral reward is on hold for a safety review."
                  : "Referral reward unlocks after your first successful delivered order.";
            }
          }
        }
        const profile={
          name,email,phone,address,lat,lng,locationLink:String(body.locationLink||"").slice(0,500),
          referralCode:myReferralCode,referredBy,walletBalance:0,
          referralPending:Boolean(referrerId && referralStatus!=="rejected" && referredBy),
          referralStatus,blocked:false,createdAt:Date.now()
        };
        const registrationBatch=[
          env.DB.prepare("INSERT INTO users (id,email,password_hash,name,phone,role,status,current_latitude,current_longitude,email_verified_at,email_verification_required) VALUES(?,?,?,?,?,'customer','active',?,?,NULL,1)")
            .bind(id,email,storedHash,name,phone,lat,lng),
          env.DB.prepare("INSERT INTO wallet_accounts(customer_id,balance_paise,updated_at) VALUES(?,?,?)").bind(id,0,now),
          env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)")
            .bind("customer/"+id+"/profile",JSON.stringify(profile),id,now,now)
        ];
        if(referralSignal) {
          registrationBatch.push(env.DB.prepare(
            "INSERT INTO referral_risk_signals (id,referred_customer_id,referrer_customer_id,referral_code,email_domain,phone_hash,device_hash,ip_hash,risk_score,reasons_json,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)"
          ).bind(
            referralSignal.id,referralSignal.referredCustomerId,referralSignal.referrerCustomerId,
            referralSignal.referralCode,referralSignal.emailDomain,referralSignal.phoneHash,
            referralSignal.deviceHash,referralSignal.ipHash,referralSignal.riskScore,
            referralSignal.reasonsJson,referralSignal.status,now
          ));
        }
        await env.DB.batch(registrationBatch);
        let verificationEmailSent = false;
        try {
          const issued = await issueCustomerAuthCode(env, {id,email,name}, "VERIFY_EMAIL");
          verificationEmailSent = Boolean(issued.sent);
        } catch {
          verificationEmailSent = false;
        }
        return response({
          success:true,requiresEmailVerification:true,verificationEmailSent,email,
          referralStatus,referralMessage,
          message:verificationEmailSent
            ? "Verification code sent to your email."
            : "Account created, but the verification email could not be sent. Use resend code."
        },201);

      } catch (error) {
        if (error.message && error.message.toLowerCase().includes("unique")) {
          return response({
            success: false,
            message: "Email already registered"
          }, 409);
        }

        return response({
          success: false,
          message: "Registration failed"
        }, 500);
      }
    }

    // CUSTOMER LOGIN
    if (url.pathname === "/api/auth/login" && request.method === "POST") {
      try {
        const body = await request.json();

        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");

        if (!email || !password || password.length > 128) {
          return response({ success: false, message: "Invalid credentials" }, 401);
        }

        const user = await env.DB.prepare(`
          SELECT id, email, password_hash, name, role, status, token_version, email_verification_required, email_verified_at
          FROM users WHERE email = ?
        `).bind(email).first();

        if (!user || !user.password_hash ||
            user.status !== "active") {
          return response({ success: false, message: "Invalid credentials" }, 401);
        }

        const [saltText, hashText] = user.password_hash.split(":");

        if (!saltText || !hashText) {
          return response({ success: false, message: "Invalid credentials" }, 401);
        }

        const calculated = await hashPassword(password, unb64(saltText));
        const stored = unb64(hashText);

        if (calculated.length !== stored.length) {
          return response({ success: false, message: "Invalid credentials" }, 401);
        }

        let difference = 0;
        for (let i = 0; i < calculated.length; i++) {
          difference |= calculated[i] ^ stored[i];
        }

        if (difference !== 0) {
          return response({ success: false, message: "Invalid credentials" }, 401);
        }
        const userRole = String(user.role || "").toLowerCase();
        const riderEmailUnverified = userRole === "rider" &&
          (Number(user.email_verification_required || 0) === 1 || !user.email_verified_at);
        const customerEmailUnverified = userRole === "customer" &&
          Number(user.email_verification_required || 0) === 1;
        const storeEmailUnverified = userRole === "store" &&
          (Number(user.email_verification_required || 0) === 1 || !user.email_verified_at);

        if (riderEmailUnverified) {
          // Older Rider accounts may predate mandatory verification. Their signup
          // could not have sent an OTP, so issue one on the first password login
          // that detects the unverified email. The helper enforces resend/hourly limits.
          let verificationEmailSent = false;
          let verificationRateLimited = false;
          try {
            const issued = await issueCustomerAuthCode(env, user, "VERIFY_EMAIL");
            verificationEmailSent = Boolean(issued.sent);
            verificationRateLimited = Boolean(issued.limited);
          } catch (error) {
            const reason = String(error?.message || "unknown_error");
            const safeReason = /^(email_delivery_failed|email_configuration_missing|resend_(network_error|api_invalid_response|api_http_[0-9]{3}))$/.test(reason)
              ? reason
              : "resend_transport_error";
            console.error("rider_email_verification_send_failed", {
              purpose: "VERIFY_EMAIL",
              reason: safeReason
            });
          }

          const message = verificationEmailSent
            ? "Verify your email address before signing in. A 6-digit code was sent; check your inbox and spam folder."
            : verificationRateLimited
              ? "Verify your email address before signing in. A code was recently requested; check your inbox or try Resend Code after one minute."
              : "Verify your email address before signing in. We could not send the code; check your email settings or tap Resend Code.";

          return response({
            success:false,
            code:"EMAIL_VERIFICATION_REQUIRED",
            message,
            email:user.email,
            verificationEmailSent,
            verificationRateLimited
          },403);
        }

        if (customerEmailUnverified) {
          return response({
            success:false,code:"EMAIL_VERIFICATION_REQUIRED",
            message:"Verify your email address before signing in.",email:user.email
          },403);
        }

        if (storeEmailUnverified) {
          let verificationEmailSent = false;
          let verificationRateLimited = false;
          try {
            await env.DB.prepare(
              "UPDATE users SET email_verification_required=1 WHERE id=? AND role='store' AND email_verified_at IS NULL"
            ).bind(user.id).run();
            const issued = await issueCustomerAuthCode(env, user, "VERIFY_EMAIL");
            verificationEmailSent = Boolean(issued.sent);
            verificationRateLimited = Boolean(issued.limited);
          } catch (error) {
            const reason = String(error?.message || "unknown_error");
            const safeReason = /^(email_delivery_failed|email_configuration_missing|resend_(network_error|api_invalid_response|api_http_[0-9]{3}))$/.test(reason)
              ? reason
              : "resend_transport_error";
            console.error("store_email_verification_send_failed", {
              purpose: "VERIFY_EMAIL",
              reason: safeReason
            });
          }
          const message = verificationEmailSent
            ? "Verify your Store email address before signing in. A 6-digit code was sent; check your inbox and spam folder."
            : verificationRateLimited
              ? "A Store verification code was recently requested. Check your inbox or try Resend Code after one minute."
              : "Store email verification is required before signing in. We could not send the code; tap Resend Code.";
          return response({
            success:false,
            code:"EMAIL_VERIFICATION_REQUIRED",
            message,
            email:user.email,
            verificationEmailSent,
            verificationRateLimited
          },403);
        }

        const token = await makeToken(user, env.JWT_SECRET);
        if (user.role === "customer") {
          await env.DB.prepare("INSERT OR IGNORE INTO wallet_accounts(customer_id,balance_paise,updated_at) VALUES(?,0,CURRENT_TIMESTAMP)").bind(user.id).run();
        }

        return response({
          success: true,
          token,
          expiresIn: ACCESS_TOKEN_TTL_SECONDS,
          sessionMaxAge: SESSION_MAX_AGE_SECONDS,
          user: {
            id: user.id,
            uid: user.id,
            name: user.name,
            email: user.email,
            role: user.role
          }
        });

      } catch {
        return response({ success: false, message: "Login failed" }, 500);
      }
    }


    // RIDER EMAIL VERIFICATION: OTP delivery, resend throttling and one-time verification.
    if (url.pathname === "/api/auth/rider/resend-verification" && request.method === "POST") {
      try {
        const body = await request.json().catch(() => ({}));
        const email = String(body.email || "").trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
          return response({success:false,message:"Enter a valid Rider email address."},400);
        }
        const account = await env.DB.prepare(
          "SELECT id,email,name FROM users WHERE lower(email)=? AND role='rider' AND status='active' AND (email_verification_required=1 OR email_verified_at IS NULL) LIMIT 1"
        ).bind(email).first();
        if (account) {
          await env.DB.prepare(
            "UPDATE users SET email_verification_required=1 WHERE id=? AND role='rider' AND email_verified_at IS NULL"
          ).bind(account.id).run();
          const issued = await issueCustomerAuthCode(env, account, "VERIFY_EMAIL");
          return response({
            success:true,
            sent:Boolean(issued.sent),
            limited:Boolean(issued.limited),
            message:issued.sent
              ? "Verification code sent. Check your inbox and spam folder."
              : "A verification code was recently requested. Check your inbox or try again after one minute."
          });
        }
        return response({success:true,sent:false,message:"If this Rider account needs verification, a code has been sent."});
      } catch (error) {
        console.error("rider_email_verification_send_failed", {
          reason:String(error?.message || "unknown_error").slice(0,80)
        });
        return response({success:false,message:"Verification email could not be sent. Try again later or tap Resend Code."},503);
      }
    }

    if (url.pathname === "/api/auth/rider/verify-email" && request.method === "POST") {
      try {
        const body = await request.json().catch(() => ({}));
        const email = String(body.email || "").trim().toLowerCase();
        const otp = String(body.code || "").trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
            email.length > 254 || !/^\d{6}$/.test(otp)) {
          return response({success:false,message:"Enter the Rider email address and 6-digit verification code."},400);
        }
        const account = await env.DB.prepare(
          "SELECT id,email,name,role,status,token_version,email_verification_required FROM users WHERE lower(email)=? AND role='rider' LIMIT 1"
        ).bind(email).first();
        if (!account || account.status !== "active" ||
            Number(account.email_verification_required || 0) !== 1) {
          return response({success:false,message:"The verification code is invalid or expired."},400);
        }
        const authCode = await verifyCustomerAuthCode(env, account.id, "VERIFY_EMAIL", otp);
        if (!authCode) {
          return response({success:false,message:"The verification code is invalid or expired."},400);
        }
        const now = new Date().toISOString();
        const results = await env.DB.batch([
          env.DB.prepare(
            "UPDATE customer_auth_tokens SET used_at=? WHERE id=? AND user_id=? AND purpose='VERIFY_EMAIL' AND token_hash=? AND used_at IS NULL AND expires_at>? AND attempts<5"
          ).bind(now, authCode.id, account.id, authCode.token_hash, now),
          env.DB.prepare(
            "UPDATE users SET email_verified_at=?,email_verification_required=0 WHERE id=? AND role='rider' AND status='active' AND email_verification_required=1 AND EXISTS (SELECT 1 FROM customer_auth_tokens WHERE id=? AND user_id=? AND purpose='VERIFY_EMAIL' AND token_hash=? AND used_at=?)"
          ).bind(now, account.id, authCode.id, account.id, authCode.token_hash, now)
        ]);
        if (Number(results?.[0]?.meta?.changes || 0) !== 1 ||
            Number(results?.[1]?.meta?.changes || 0) !== 1) {
          return response({success:false,message:"The verification code is invalid or expired."},400);
        }
        const verifiedUser = await env.DB.prepare(
          "SELECT id,email,name,role,status,token_version FROM users WHERE id=? AND role='rider' AND status='active' LIMIT 1"
        ).bind(account.id).first();
        if (!verifiedUser) return response({success:false,message:"Rider account is not active."},403);
        const token = await makeToken(verifiedUser, env.JWT_SECRET);
        return response({
          success:true,token,expiresIn:ACCESS_TOKEN_TTL_SECONDS,sessionMaxAge:SESSION_MAX_AGE_SECONDS,
          user:{id:verifiedUser.id,uid:verifiedUser.id,email:verifiedUser.email,name:verifiedUser.name,role:"rider",approved:false}
        });
      } catch {
        return response({success:false,message:"Rider email verification could not be completed."},500);
      }
    }

    // STORE EMAIL VERIFICATION: one-time 6-digit OTP, shared secure token store and rate limits.
    if (url.pathname === "/api/auth/store/resend-verification" && request.method === "POST") {
      try {
        const body = await request.json().catch(() => ({}));
        const email = String(body.email || "").trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
          return response({success:false,message:"Enter a valid Store email address."},400);
        }
        const account = await env.DB.prepare(
          "SELECT id,email,name FROM users WHERE lower(email)=? AND role='store' AND status='active' AND (email_verification_required=1 OR email_verified_at IS NULL) LIMIT 1"
        ).bind(email).first();
        if (!account) {
          return response({success:true,sent:false,message:"If this Store account needs verification, a code has been sent."});
        }
        await env.DB.prepare(
          "UPDATE users SET email_verification_required=1 WHERE id=? AND role='store' AND email_verified_at IS NULL"
        ).bind(account.id).run();
        const issued = await issueCustomerAuthCode(env, account, "VERIFY_EMAIL");
        return response({
          success:true,
          sent:Boolean(issued.sent),
          limited:Boolean(issued.limited),
          message:issued.sent
            ? "Store verification code sent. Check your inbox and spam folder."
            : "A verification code was recently requested. Check your inbox or try again after one minute."
        });
      } catch (error) {
        console.error("store_email_verification_send_failed", {
          reason:String(error?.message || "unknown_error").slice(0,80)
        });
        return response({success:false,message:"Store verification email could not be sent. Try again later or tap Resend Code."},503);
      }
    }

    if (url.pathname === "/api/auth/store/verify-email" && request.method === "POST") {
      try {
        const body = await request.json().catch(() => ({}));
        const email = String(body.email || "").trim().toLowerCase();
        const otp = String(body.code || "").trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
            email.length > 254 || !/^\d{6}$/.test(otp)) {
          return response({success:false,message:"Enter the Store email address and 6-digit verification code."},400);
        }
        const account = await env.DB.prepare(
          "SELECT id,email,name,role,status,token_version,email_verification_required FROM users WHERE lower(email)=? AND role='store' LIMIT 1"
        ).bind(email).first();
        if (!account || account.status !== "active" ||
            Number(account.email_verification_required || 0) !== 1) {
          return response({success:false,message:"The Store verification code is invalid or expired."},400);
        }
        const authCode = await verifyCustomerAuthCode(env, account.id, "VERIFY_EMAIL", otp);
        if (!authCode) {
          return response({success:false,message:"The Store verification code is invalid or expired."},400);
        }
        const now = new Date().toISOString();
        const results = await env.DB.batch([
          env.DB.prepare(
            "UPDATE customer_auth_tokens SET used_at=? WHERE id=? AND user_id=? AND purpose='VERIFY_EMAIL' AND token_hash=? AND used_at IS NULL AND expires_at>? AND attempts<5"
          ).bind(now, authCode.id, account.id, authCode.token_hash, now),
          env.DB.prepare(
            "UPDATE users SET email_verified_at=?,email_verification_required=0 WHERE id=? AND role='store' AND status='active' AND email_verification_required=1 AND EXISTS (SELECT 1 FROM customer_auth_tokens WHERE id=? AND user_id=? AND purpose='VERIFY_EMAIL' AND token_hash=? AND used_at=?)"
          ).bind(now, account.id, authCode.id, account.id, authCode.token_hash, now)
        ]);
        if (Number(results?.[0]?.meta?.changes || 0) !== 1 ||
            Number(results?.[1]?.meta?.changes || 0) !== 1) {
          return response({success:false,message:"The Store verification code is invalid or expired."},400);
        }
        const verifiedUser = await env.DB.prepare(
          "SELECT id,email,name,role,status,token_version FROM users WHERE id=? AND role='store' AND status='active' LIMIT 1"
        ).bind(account.id).first();
        if (!verifiedUser) return response({success:false,message:"Store account is not active."},403);
        const storeProfile = await env.DB.prepare(
          "SELECT approved,suspended,status FROM stores WHERE owner_id=? LIMIT 1"
        ).bind(account.id).first();
        const token = await makeToken(verifiedUser, env.JWT_SECRET);
        return response({
          success:true,token,expiresIn:ACCESS_TOKEN_TTL_SECONDS,sessionMaxAge:SESSION_MAX_AGE_SECONDS,
          user:{
            id:verifiedUser.id,uid:verifiedUser.id,email:verifiedUser.email,
            name:verifiedUser.name,role:"store",
            approved:Boolean(Number(storeProfile?.approved) === 1 &&
              Number(storeProfile?.suspended) !== 1 &&
              ["active","approved"].includes(String(storeProfile?.status || "").toLowerCase()))
          }
        });
      } catch (error) {
        console.error("store_email_verification_failed", {
          reason:String(error?.message || "unknown_error").slice(0,80)
        });
        return response({success:false,message:"Store email verification could not be completed."},500);
      }
    }

    // CUSTOMER EMAIL VERIFICATION AND PASSWORD RESET OTP ROUTES
    if (url.pathname === "/api/auth/resend-verification" && request.method === "POST") {
      try {
        const body = await request.json().catch(() => ({}));
        const email = String(body.email || "").trim().toLowerCase();
        if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          const account = await env.DB.prepare(
            "SELECT id,email,name FROM users WHERE lower(email)=? AND role='customer' AND status='active' AND email_verification_required=1 LIMIT 1"
          ).bind(email).first();
          if (account) {
            try { await issueCustomerAuthCode(env, account, "VERIFY_EMAIL"); } catch {}
          }
        }
        return response({success:true,message:"If this account needs verification, a code has been sent."});
      } catch {
        return response({success:false,message:"Could not process verification request."},500);
      }
    }

    if (url.pathname === "/api/auth/verify-email" && request.method === "POST") {
      try {
        const body = await request.json().catch(() => ({}));
        const email = String(body.email || "").trim().toLowerCase();
        const otp = String(body.code || "").trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(otp)) {
          return response({success:false,message:"Enter the email address and 6-digit code."},400);
        }
        const account = await env.DB.prepare(
          "SELECT id,email,name,role,status,token_version,email_verification_required FROM users WHERE lower(email)=? AND role='customer' LIMIT 1"
        ).bind(email).first();
        if (!account || account.status !== "active" || Number(account.email_verification_required || 0) !== 1) {
          return response({success:false,message:"The verification code is invalid or expired."},400);
        }
        const authCode = await verifyCustomerAuthCode(env, account.id, "VERIFY_EMAIL", otp);
        if (!authCode) return response({success:false,message:"The verification code is invalid or expired."},400);
        const now = new Date().toISOString();
        const results = await env.DB.batch([
          env.DB.prepare(
            "UPDATE customer_auth_tokens SET used_at=? WHERE id=? AND user_id=? AND purpose='VERIFY_EMAIL' AND token_hash=? AND used_at IS NULL AND expires_at>? AND attempts<5"
          ).bind(now, authCode.id, account.id, authCode.token_hash, now),
          env.DB.prepare(
            "UPDATE users SET email_verified_at=?,email_verification_required=0 WHERE id=? AND role='customer' AND status='active' AND EXISTS (SELECT 1 FROM customer_auth_tokens WHERE id=? AND user_id=? AND purpose='VERIFY_EMAIL' AND token_hash=? AND used_at=?)"
          ).bind(now, account.id, authCode.id, account.id, authCode.token_hash, now)
        ]);
        if (Number(results?.[0]?.meta?.changes || 0) !== 1 ||
            Number(results?.[1]?.meta?.changes || 0) !== 1) {
          return response({success:false,message:"The verification code is invalid or expired."},400);
        }
        const verifiedUser = await env.DB.prepare(
          "SELECT id,email,name,role,status,token_version FROM users WHERE id=? LIMIT 1"
        ).bind(account.id).first();
        const token = await makeToken(verifiedUser, env.JWT_SECRET);
        return response({
          success:true,token,expiresIn:ACCESS_TOKEN_TTL_SECONDS,sessionMaxAge:SESSION_MAX_AGE_SECONDS,
          user:{id:verifiedUser.id,uid:verifiedUser.id,email:verifiedUser.email,name:verifiedUser.name,role:"customer"}
        });
      } catch {
        return response({success:false,message:"Email verification could not be completed."},500);
      }
    }

    if (url.pathname === "/api/auth/reset-password" && request.method === "POST") {
      try {
        const body = await request.json().catch(() => ({}));
        const email = String(body.email || "").trim().toLowerCase();
        const otp = String(body.code || "").trim();
        const newPassword = String(body.newPassword || "");
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^\d{6}$/.test(otp) ||
            newPassword.length < 10 || newPassword.length > 128) {
          return response({success:false,message:"Enter a valid email, 6-digit code and password of at least 10 characters."},400);
        }
        const account = await env.DB.prepare(
          "SELECT id FROM users WHERE lower(email)=? AND role='customer' AND status='active' LIMIT 1"
        ).bind(email).first();
        if (!account) return response({success:false,message:"The reset code is invalid or expired."},400);
        const authCode = await verifyCustomerAuthCode(env, account.id, "RESET_PASSWORD", otp);
        if (!authCode) return response({success:false,message:"The reset code is invalid or expired."},400);

        const salt = crypto.getRandomValues(new Uint8Array(16));
        const passwordHash = b64(salt) + ":" + b64(await hashPassword(newPassword, salt));
        const now = new Date().toISOString();
        const results = await env.DB.batch([
          env.DB.prepare(
            "UPDATE customer_auth_tokens SET used_at=? WHERE id=? AND user_id=? AND purpose='RESET_PASSWORD' AND token_hash=? AND used_at IS NULL AND expires_at>? AND attempts<5"
          ).bind(now, authCode.id, account.id, authCode.token_hash, now),
          env.DB.prepare(
            "UPDATE users SET password_hash=?,token_version=COALESCE(token_version,0)+1 WHERE id=? AND role='customer' AND EXISTS (SELECT 1 FROM customer_auth_tokens WHERE id=? AND user_id=? AND purpose='RESET_PASSWORD' AND token_hash=? AND used_at=?)"
          ).bind(passwordHash, account.id, authCode.id, account.id, authCode.token_hash, now)
        ]);
        if (Number(results?.[0]?.meta?.changes || 0) !== 1 ||
            Number(results?.[1]?.meta?.changes || 0) !== 1) {
          return response({success:false,message:"The reset code is invalid or expired."},400);
        }
        return response({success:true,message:"Password reset successfully. Sign in with your new password."});
      } catch {
        return response({success:false,message:"Password could not be reset."},500);
      }
    }

    // GOOGLE SIGN-IN: accept only Google-signed ID tokens for the configured Web OAuth client.
    // Store accounts must already exist and be Admin-approved; only Customers may self-register.
    if (url.pathname === "/api/auth/google" && request.method === "POST") {
      try {
        const body = await request.json().catch(() => ({}));
        const requestedRole = String(body.role || "customer").trim().toLowerCase();
        if (!["customer", "store"].includes(requestedRole)) {
          return response({success:false,message:"Unsupported Google sign-in role"},400);
        }
        const identity = await verifyGoogleIdToken(body.idToken);
        if (!identity) return response({success:false,message:"Google sign-in token is invalid or expired"},401);

        let user = await env.DB.prepare(
          "SELECT id,email,name,role,status,token_version,google_sub FROM users WHERE google_sub=? LIMIT 1"
        ).bind(identity.sub).first();

        if (user && String(user.email || "").toLowerCase() !== identity.email) {
          return response({success:false,message:"Google account email changed. Contact Admin to relink this account."},409);
        }

        if (!user) {
          user = await env.DB.prepare(
            "SELECT id,email,name,role,status,token_version,google_sub FROM users WHERE lower(email)=? LIMIT 1"
          ).bind(identity.email).first();
        }

        const isAuthoritativeGoogleEmail = identity.email.endsWith("@gmail.com") || Boolean(identity.hd);
        if (!user) {
          if (requestedRole !== "customer") {
            return response({success:false,message:"Store Google sign-in is only available for an existing approved Store account."},403);
          }
          if (!isAuthoritativeGoogleEmail) {
            return response({success:false,message:"For non-Gmail Google accounts, create an account with email/password first, then link Google after verification."},403);
          }
          const id = crypto.randomUUID();
          const now = new Date().toISOString();
          await env.DB.batch([
            env.DB.prepare("INSERT INTO users(id,email,password_hash,name,role,status,token_version,email_verified_at,email_verification_required,google_sub) VALUES(?,?,NULL,?,'customer','active',0,?,0,?)")
              .bind(id,identity.email,identity.name,now,identity.sub),
            env.DB.prepare("INSERT OR IGNORE INTO wallet_accounts(customer_id,balance_paise,updated_at) VALUES(?,0,?)")
              .bind(id,now)
          ]);
          user = await env.DB.prepare(
            "SELECT id,email,name,role,status,token_version,google_sub FROM users WHERE id=? LIMIT 1"
          ).bind(id).first();
        } else {
          if (String(user.role || "").toLowerCase() !== requestedRole) {
            return response({success:false,message:"This Google account is not registered for the selected panel."},403);
          }
          if (user.status !== "active") {
            return response({success:false,message:"This account is not active. Contact Admin."},403);
          }
          if (user.google_sub && user.google_sub !== identity.sub) {
            return response({success:false,message:"A different Google account is already linked to this account."},409);
          }
          if (!user.google_sub && !isAuthoritativeGoogleEmail) {
            return response({success:false,message:"Verify this email with your password before linking Google sign-in."},403);
          }
          const linked = await env.DB.prepare(
            "UPDATE users SET google_sub=?,email_verified_at=COALESCE(email_verified_at,?),email_verification_required=0 WHERE id=? AND role=? AND (google_sub IS NULL OR google_sub=?)"
          ).bind(identity.sub,new Date().toISOString(),user.id,requestedRole,identity.sub).run();
          if (Number(linked.meta?.changes || 0) !== 1) {
            return response({success:false,message:"Google account could not be linked safely. Contact Admin."},409);
          }
          user = await env.DB.prepare(
            "SELECT id,email,name,role,status,token_version,google_sub FROM users WHERE id=? LIMIT 1"
          ).bind(user.id).first();
        }

        if (!user || user.status !== "active" || String(user.role || "").toLowerCase() !== requestedRole) {
          return response({success:false,message:"Account is not eligible for Google sign-in."},403);
        }
        if (requestedRole === "store") {
          const store = await env.DB.prepare(
            "SELECT approved,suspended,status FROM stores WHERE owner_id=? LIMIT 1"
          ).bind(user.id).first();
          const storeStatus = String(store?.status || "").toLowerCase();
          if (!store || Number(store.approved) !== 1 || Number(store.suspended) === 1 ||
              !["active", "approved"].includes(storeStatus)) {
            return response({success:false,message:"Store account is awaiting Admin approval or is suspended."},403);
          }
        } else {
          await env.DB.prepare(
            "INSERT OR IGNORE INTO wallet_accounts(customer_id,balance_paise,updated_at) VALUES(?,0,?)"
          ).bind(user.id,new Date().toISOString()).run();
        }
        const token = await makeToken(user,env.JWT_SECRET);
        return response({
          success:true,token,expiresIn:ACCESS_TOKEN_TTL_SECONDS,sessionMaxAge:SESSION_MAX_AGE_SECONDS,
          user:{id:user.id,uid:user.id,email:user.email,name:user.name,role:user.role}
        });
      } catch (error) {
        if (String(error?.message || "").toLowerCase().includes("unique")) {
          return response({success:false,message:"Google account is already linked to another Chutki account."},409);
        }
        return response({success:false,message:"Google sign-in could not be completed."},500);
      }
    }

    // RIDER PASSWORD RESET REQUEST: Customer OTP reset; preserve Admin verification for Rider and Store.
    if (url.pathname === "/api/auth/forgot-password" && request.method === "POST") {
      try {
        const body = await request.json();
        const email = String(body.email || "").trim().toLowerCase();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          return response({ success: false, message: "Enter a valid email address." }, 400);
        }
        const account = await env.DB.prepare(
          "SELECT id, name, phone, role FROM users WHERE lower(email) = ? AND role IN ('customer','rider','store') LIMIT 1"
        ).bind(email).first();

        if (account?.role === "customer") {
          try { await issueCustomerAuthCode(env, {id:account.id,email,name:account.name}, "RESET_PASSWORD"); } catch {}
        } else if (account?.role === "rider") {
          await env.DB.prepare(
            "INSERT INTO rider_feedback (id,rider_id,name,phone,subject,message,status,created_at) VALUES(?,?,?,?,?,?,'open',CURRENT_TIMESTAMP)"
          ).bind(
            crypto.randomUUID(), account.id, account.name || "Rider", account.phone || "",
            "Password reset request", "Rider requested password reset. Verify identity before Admin reset."
          ).run();
        } else if (account?.role === "store") {
          const id = crypto.randomUUID(), now = new Date().toISOString();
          const value = {id,uid:account.id,role:"STORE",name:account.name||"Store",phone:account.phone||"",
            subject:"Password reset request",message:"Store owner requested password reset. Verify identity before Admin reset.",
            status:"OPEN",adminReply:"",createdAt:now,updatedAt:now};
          await env.DB.prepare(
            "INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)"
          ).bind("feedbacks/"+id,JSON.stringify(value),account.id,now,now).run();
        }
        return response({
          success:true,
          message:"If an eligible Customer account exists, a password reset code has been sent."
        });
      } catch {
        return response({ success: false, message: "Could not process password reset request." }, 500);
      }
    }

    // AUTHENTICATED USER PROFILE
   if (url.pathname === "/api/auth/me" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) {
    return authResult.error;
  }

  const payload = {
    success: true,
    user: authResult.user
  };

  // A Store's verified identity and approval snapshot are returned together.
  // This removes a second round-trip during app startup without bypassing
  // email-verification or Admin-approval checks.
  if (String(authResult.user.role || "").toLowerCase() === "store") {
    const store = await env.DB.prepare(`
      SELECT id, owner_id, name, address, latitude, longitude, status, created_at,
             phone, cuisine, upi_id, hours, image_url, location_link, admin_note,
             approved, is_open, suspended, updated_at
      FROM stores
      WHERE owner_id = ?
      LIMIT 1
    `).bind(authResult.user.id).first();

    if (!store) {
      return response({ success: false, message: "Store profile not found" }, 404);
    }

    const settingsRow = await env.DB.prepare(
      "SELECT value_json FROM admin_documents WHERE path=? LIMIT 1"
    ).bind("store/" + store.id + "/profile_settings").first();
    let profileSettings = {};
    try { profileSettings = settingsRow?.value_json ? JSON.parse(settingsRow.value_json) : {}; } catch {}

    payload.store = {
      ...store,
      store_discount_percent: Math.max(0, Math.min(80, Number(profileSettings.storeDiscountPercent) || 0)),
      store_discount_min_order: Math.max(0, Math.min(10000, Number(profileSettings.storeDiscountMinOrder) || 0))
    };
  }

  return response(payload);
 }


    // AUTHENTICATED SESSION REFRESH: accept an expired but correctly signed access token,
    // then reissue a fresh short-lived token without prompting for credentials. Password reset,
    // Admin revocation and logout still invalidate refresh because token_version must match.
    if (url.pathname === "/api/auth/refresh" && request.method === "POST") {
      const auth = request.headers.get("Authorization") || "";
      if (!auth.startsWith("Bearer ")) {
        return response({ success:false, code:"SESSION_REAUTH_REQUIRED", message:"Sign in again to continue." },401);
      }
      const payload = await verifyToken(auth.slice(7), env.JWT_SECRET, true);
      if (!payload) {
        return response({ success:false, code:"SESSION_REAUTH_REQUIRED", message:"This session cannot be renewed. Sign in again." },401);
      }
      const nowSeconds = Math.floor(Date.now() / 1000);
      // Legacy app tokens had a 2-hour lifetime and no iat/max_exp fields.
      // Their original issue time is safely reconstructed from the signed expiry.
      const issuedAt = Number(payload.iat) || (Number(payload.exp) - 7200);
      const maxExpiry = Number(payload.max_exp) || (issuedAt + SESSION_MAX_AGE_SECONDS);
      if (!Number.isFinite(issuedAt) || issuedAt <= 0 ||
          !Number.isFinite(maxExpiry) || maxExpiry <= nowSeconds ||
          issuedAt > nowSeconds + 300 || maxExpiry - issuedAt > SESSION_MAX_AGE_SECONDS + 300) {
        return response({ success:false, code:"SESSION_REAUTH_REQUIRED", message:"Your long-term session has ended. Sign in again." },401);
      }
      const user = await env.DB.prepare(
        "SELECT id,name,email,phone,role,status,token_version,email_verification_required,email_verified_at FROM users WHERE id=? LIMIT 1"
      ).bind(payload.sub).first();
      if (!user || user.status !== "active") {
        return response({ success:false, code:"ACCOUNT_INACTIVE", message:"This account is not active." },403);
      }
      if (String(user.role || "").toLowerCase() !== String(payload.role || "").toLowerCase() ||
          Number(payload.tv || 0) !== Number(user.token_version || 0)) {
        return response({ success:false, code:"TOKEN_REVOKED", message:"This session was revoked. Sign in again." },401);
      }
      const role = String(user.role || "").toLowerCase();
      if ((role === "rider" || role === "store") &&
          (Number(user.email_verification_required || 0) === 1 || !user.email_verified_at)) {
        return response({ success:false, code:"EMAIL_VERIFICATION_REQUIRED", message:"Verify your email before continuing." },403);
      }
      const token = await makeToken(user, env.JWT_SECRET, issuedAt);
      return response({
        success:true,
        token,
        expiresIn:ACCESS_TOKEN_TTL_SECONDS,
        sessionMaxAge:Math.max(0,maxExpiry-nowSeconds),
        user:{id:user.id,uid:user.id,email:user.email,name:user.name,role:user.role}
      });
    }

    // AUTHENTICATED LOGOUT: revoke all JWTs issued to this user by advancing token_version.
    // The current token is checked before incrementing; all existing sessions then fail closed.
    if (url.pathname === "/api/auth/logout" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      try {
        const result = await env.DB.prepare(
          "UPDATE users SET token_version=COALESCE(token_version,0)+1 WHERE id=? AND status='active'"
        ).bind(authResult.user.id).run();
        if (Number(result.meta?.changes || 0) !== 1) {
          return response({ success: false, message: "Session could not be revoked" }, 409);
        }
        return response({ success: true, message: "Session revoked" });
      } catch (error) {
        return response({ success: false, message: "Could not revoke session" }, 500);
      }
    }

    // PUBLIC CATALOG: only admin-approved, active products from approved non-suspended stores.
    // Catalog browsing is public; customer-specific profile, wallet and orders remain authenticated.
    if (url.pathname === "/api/catalog/public" && request.method === "GET") {
      try {
        const [storesQ, productsQ, storeProfileSettingsQ] = await Promise.all([
          env.DB.prepare("SELECT id,name,address,latitude,longitude,phone,cuisine,hours,image_url,location_link,approved,is_open,suspended FROM stores WHERE approved=1 AND suspended=0 AND lower(status) IN ('active','approved') ORDER BY name LIMIT 500").all(),
          env.DB.prepare("SELECT p.id,p.store_id,p.name,p.description,p.price_paise,p.mrp_paise,p.discount_percent,p.stock,p.image_key,p.category,p.search_keywords,p.available,p.admin_approved,CASE WHEN p.available=1 AND p.stock>0 THEN 1 ELSE 0 END AS in_stock FROM products p JOIN stores s ON s.id=p.store_id WHERE p.active=1 AND p.available=1 AND p.admin_approved=1 AND s.approved=1 AND s.suspended=0 AND lower(s.status) IN ('active','approved') ORDER BY p.name LIMIT 3000").all(),
          env.DB.prepare("SELECT path,value_json FROM admin_documents INDEXED BY idx_admin_docs_store_profile_settings_updated WHERE path GLOB 'store/*/profile_settings' ORDER BY updated_at DESC LIMIT 500").all()
        ]);
        const storeProfileSettings = {};
        for (const row of storeProfileSettingsQ.results || []) {
          try {
            const storeId = String(row.path || "").split("/")[1];
            if (storeId) storeProfileSettings[storeId] = JSON.parse(row.value_json || "{}");
          } catch {}
        }
        const stores = {}, menus = {};
        for (const s of storesQ.results || []) {
          const profileSettings = storeProfileSettings[s.id] || {};
          stores[s.id] = {
            storeId:s.id,name:s.name,address:s.address||"",lat:s.latitude,lng:s.longitude,
            phone:s.phone||"",cuisine:s.cuisine||"",hours:s.hours||"",imageUrl:s.image_url||"",
            locationLink:s.location_link||"",approved:!!s.approved,isOpen:getEffectiveStoreOpen(s,profileSettings),suspended:!!s.suspended,
            storeDiscountPercent:Math.max(0,Math.min(80,Number(profileSettings.storeDiscountPercent)||0)),
            storeDiscountMinOrder:Math.max(0,Math.min(10000,Number(profileSettings.storeDiscountMinOrder)||0))
          };
        }
        for (const p of productsQ.results || []) { if(!menus[p.store_id]) menus[p.store_id]={}; menus[p.store_id][p.id]={itemId:p.id,storeId:p.store_id,name:p.name,description:p.description||"",price:Number(p.price_paise)/100,mrp:Number(p.mrp_paise)/100,discountPercent:Number(p.discount_percent||0),stockCount:Number(p.stock||0),imageUrl:p.image_key?(p.image_key.startsWith("http://")||p.image_key.startsWith("https://")?p.image_key:new URL(p.image_key.startsWith("/api/")?p.image_key:"/api/product-images/"+p.image_key,url.origin).toString()):"",category:p.category||"",searchKeywords:p.search_keywords||"",available:!!p.available,adminApproved:!!p.admin_approved,inStock:!!p.in_stock}; }
        return response({success:true,stores,menus});
      } catch (error) {
        return response({success:false,message:"Could not load public catalog from D1"},500);
      }
    }

    // CUSTOMER COD POLICY: fresh per-user COD eligibility used by the checkout client.
    // This is fetched at checkout time so an Admin ALLOW override applies to already-open apps.
    if (url.pathname === "/api/customer/cod-policy" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["customer"]);
      if (roleError) return roleError;
      const maintenanceState = await getCustomerMaintenanceState(env, authResult.user.id);
      if (maintenanceState.maintenanceMode && !maintenanceState.maintenanceAccessGranted) {
        return response({success:false,code:"MAINTENANCE_MODE",message:maintenanceState.maintenanceMessage},503);
      }
      const uid = authResult.user.id;
      try {
        const [codRow, profileRow, riskRow, settingRows, publicSettingsRow] = await Promise.all([
          env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1").bind("customer/"+uid+"/cod-restriction").first(),
          env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1").bind("customer/"+uid+"/profile").first(),
          env.DB.prepare(
            "SELECT COUNT(DISTINCT COALESCE(NULLIF(batch_group_id,''),id)) AS customer_cancelled_cod_count FROM orders " +
            "WHERE customer_id=? AND upper(status)='CANCELLED' " +
            "AND upper(COALESCE(cancelled_by,''))='CUSTOMER' " +
            "AND lower(COALESCE(payment_method,'')) IN ('cod','cash')"
          ).bind(uid).first(),
          env.DB.prepare("SELECT key,value FROM app_settings WHERE key IN ('blockCodForFlaggedUsers','spamAutoBlockThreshold')").all(),
          env.DB.prepare("SELECT value_json FROM admin_documents WHERE path='publicSettings' LIMIT 1").first()
        ]);
        let codRestriction = {}, customerProfile = {}, publicSettings = {};
        try { codRestriction = codRow?.value_json ? JSON.parse(codRow.value_json) : {}; } catch {}
        try { customerProfile = profileRow?.value_json ? JSON.parse(profileRow.value_json) : {}; } catch {}
        try { publicSettings = publicSettingsRow?.value_json ? JSON.parse(publicSettingsRow.value_json) : {}; } catch {}
        const settings = {};
        for (const row of settingRows.results || []) {
          try { settings[row.key] = JSON.parse(row.value); } catch { settings[row.key] = row.value; }
        }
        Object.assign(settings, publicSettings);
        const customerCancelledCodOrders = Number(riskRow?.customer_cancelled_cod_count || 0);
        const spamScore = resolveCustomerSpamScore(customerProfile, customerCancelledCodOrders);
        const nowMs = Date.now();
        const nextAutomaticRestriction = ensureAutomaticCustomerCodRestriction(
          codRestriction, customerProfile, customerCancelledCodOrders, settings, nowMs
        );
        if (nextAutomaticRestriction) {
          const saved = await persistAutomaticCustomerCodRestriction(
            env, uid, codRow?.value_json ?? null, nextAutomaticRestriction, uid
          );
          if (saved) {
            codRestriction = nextAutomaticRestriction;
          } else {
            // An Admin override or a newer risk snapshot won the race. Re-read
            // the authoritative record rather than returning stale eligibility.
            const latestCodRow = await env.DB.prepare(
              "SELECT value_json FROM admin_documents WHERE path=? LIMIT 1"
            ).bind("customer/"+uid+"/cod-restriction").first();
            try { codRestriction = latestCodRow?.value_json ? JSON.parse(latestCodRow.value_json) : {}; } catch { codRestriction = {}; }
          }
        }
        const mode = ["ALLOW","RESTRICT"].includes(String(codRestriction.mode || "").toUpperCase())
          ? String(codRestriction.mode).toUpperCase()
          : "AUTO";
        const restricted = isCustomerCodRestricted(codRestriction, customerProfile, settings, nowMs, customerCancelledCodOrders);
        const manualStillActive = mode === "RESTRICT" && (!codRestriction.expiresAt || !Number.isFinite(Date.parse(codRestriction.expiresAt)) || Date.parse(codRestriction.expiresAt) > nowMs);
        return response({
          success:true,
          mode,
          spamScore,
          customerCancelledCodOrders,
          restricted,
          autoExpiresAt:codRestriction.autoExpiresAt || null,
          manualExpiresAt:codRestriction.expiresAt || null,
          reason:restricted
            ? (manualStillActive
              ? String(codRestriction.reason || "COD manually restricted by Admin")
              : String(codRestriction.autoReason || "COD restricted by the automatic customer risk rule"))
            : mode === "ALLOW"
              ? "COD allowed by Admin override"
              : "COD is available under automatic rules"
        });
      } catch (error) {
        console.error("customer_cod_policy_failed", { customerId:uid, reason:String(error?.message || "unknown_error").slice(0,100) });
        return response({success:false,message:"Could not verify the latest COD permission. Please retry checkout."},503);
      }
    }

    // CUSTOMER ORDERS FAST PATH: small, customer-scoped read model for the live Orders tab.
    // Keep this separate from bootstrap so frequent status refreshes never reload the full catalog.
    if (url.pathname === "/api/customer/orders" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["customer"]);
      if (roleError) return roleError;
      const maintenanceState = await getCustomerMaintenanceState(env, authResult.user.id);
      if (maintenanceState.maintenanceMode && !maintenanceState.maintenanceAccessGranted) {
        return response({success:false,code:"MAINTENANCE_MODE",message:maintenanceState.maintenanceMessage},503);
      }
      const uid = authResult.user.id;
      try {
        const [result, firstActiveOrder] = await Promise.all([env.DB.prepare(`
          SELECT
            o.id,o.customer_id,o.store_id,o.rider_id,o.status,
            o.subtotal_paise,o.delivery_fee_paise,o.total_paise,
            o.payment_status,o.payment_method,o.created_at,o.updated_at,
            o.delivery_latitude,o.delivery_longitude,o.transaction_id,
            o.payment_reference,o.cancelled_by,o.cancel_reason,o.order_notes,
            u.phone AS customer_phone,
            profile.value_json AS profile_json,
            meta.value_json AS order_meta_json,
            oi.product_id,oi.product_name,oi.quantity,oi.unit_price_paise
          FROM (
            SELECT id,customer_id,store_id,rider_id,status,
              subtotal_paise,delivery_fee_paise,total_paise,payment_status,
              payment_method,created_at,updated_at,delivery_latitude,
              delivery_longitude,transaction_id,payment_reference,
              cancelled_by,cancel_reason,order_notes
            FROM orders
            WHERE customer_id=?
            ORDER BY created_at DESC
            LIMIT 200
          ) o
          JOIN users u ON u.id=o.customer_id AND u.role='customer'
          LEFT JOIN admin_documents profile
            ON profile.path='customer/'||o.customer_id||'/profile'
          LEFT JOIN admin_documents meta
            ON meta.path='order_meta/'||o.id
          LEFT JOIN order_items oi ON oi.order_id=o.id
          ORDER BY o.created_at DESC
        `).bind(uid).all(),
          env.DB.prepare("SELECT id FROM orders WHERE customer_id=? AND LOWER(status) NOT IN ('cancelled','rejected') LIMIT 1").bind(uid).first()
        ]);

        const orders = {};
        for (const row of result.results || []) {
          if (!orders[row.id]) {
            let profile = {}, meta = {};
            try { profile = row.profile_json ? JSON.parse(row.profile_json) : {}; } catch {}
            try { meta = row.order_meta_json ? JSON.parse(row.order_meta_json) : {}; } catch {}
            orders[row.id] = {
              orderId:row.id,
              batchGroupId:meta.batchGroupId || row.id,
              customerUid:uid,
              restaurantId:row.store_id,
              deliveryUid:row.rider_id || null,
              status:row.status,
              deliverySlot:row.order_notes || "EXPRESS_15",
              subtotalAmount:Number(row.subtotal_paise || 0)/100,
              deliveryCharge:Number(row.delivery_fee_paise || 0)/100,
              totalAmount:Number(row.total_paise || 0)/100,
              paymentStatus:row.payment_status,
              paymentMode:row.payment_method || "",
              transactionId:row.transaction_id || row.payment_reference || "",
              items:[],
              createdAt:Date.parse(row.created_at) || Date.now(),
              updatedAt:Date.parse(row.updated_at) || Date.now(),
              customerLat:row.delivery_latitude,
              customerLng:row.delivery_longitude,
              address:meta.address || profile.address || "",
              phone:meta.phone || row.customer_phone || profile.phone || "",
              locationLink:meta.locationLink || "",
              deliveryOtp:meta.deliveryOtp || "",
              riderTip:Number(meta.riderTipPaise || 0)/100,
              cancelledBy:row.cancelled_by || "",
              cancelReason:row.cancel_reason || ""
            };
          }
          if (row.product_id) {
            orders[row.id].items.push({
              itemId:row.product_id,
              name:row.product_name,
              qty:Number(row.quantity || 0),
              price:Number(row.unit_price_paise || 0)/100
            });
          }
        }
        return response({success:true,orders,firstOrderFeeOfferEligible:!firstActiveOrder,serverTime:Date.now()});
      } catch (error) {
        console.error("customer_orders_fast_sync_failed", {
          customerId:uid,
          reason:String(error?.message || "unknown_error").slice(0,100)
        });
        return response({success:false,message:"Could not refresh your orders. Please retry."},503);
      }
    }

    // CUSTOMER BOOTSTRAP: authenticated read model from the shared D1 database.
    if (url.pathname === "/api/customer/bootstrap" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["customer"]);
      if (roleError) return roleError;
      const uid = authResult.user.id;
      try {
        const [user, profileRow, wallet, txs, storesQ, productsQ, ordersQ, itemsQ, settingsQ, publicSettingsRow, ridersQ, feedbackQ, orderMetaQ, storeProfileSettingsQ, deliveryAreaRows, privateAdminSettingsRow, firstActiveOrder] = await Promise.all([
          env.DB.prepare("SELECT id,email,name,phone,status,current_latitude,current_longitude,restriction_reason,restriction_note,restriction_expires_at FROM users WHERE id=? AND role='customer'").bind(uid).first(),
          env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind("customer/"+uid+"/profile").first(),
          env.DB.prepare("SELECT balance_paise FROM wallet_accounts WHERE customer_id=?").bind(uid).first(),
          env.DB.prepare("SELECT id,type,amount_paise,note,created_at FROM wallet_transactions WHERE customer_id=? ORDER BY created_at DESC LIMIT 200").bind(uid).all(),
          env.DB.prepare("SELECT id,name,address,latitude,longitude,phone,cuisine,hours,image_url,location_link,approved,is_open,suspended FROM stores WHERE approved=1 AND suspended=0 AND lower(status) IN ('active','approved') ORDER BY name LIMIT 500").all(),
          env.DB.prepare("SELECT p.id,p.store_id,p.name,p.description,p.price_paise,p.mrp_paise,p.discount_percent,p.stock,p.image_key,p.category,p.search_keywords,p.available,p.admin_approved,CASE WHEN p.available=1 AND p.stock>0 THEN 1 ELSE 0 END AS in_stock FROM products p JOIN stores s ON s.id=p.store_id WHERE p.active=1 AND p.available=1 AND p.admin_approved=1 AND s.approved=1 AND s.suspended=0 AND lower(s.status) IN ('active','approved') ORDER BY p.name LIMIT 3000").all(),
          env.DB.prepare("SELECT id,store_id,rider_id,status,subtotal_paise,delivery_fee_paise,total_paise,payment_status,payment_method,created_at,updated_at,delivery_latitude,delivery_longitude,transaction_id,payment_reference,cancellation_locked,cancelled_by,cancel_reason FROM orders WHERE customer_id=? ORDER BY created_at DESC LIMIT 200").bind(uid).all(),
          env.DB.prepare("SELECT oi.order_id,oi.product_id,oi.product_name,oi.quantity,oi.unit_price_paise FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE o.customer_id=? ORDER BY o.created_at DESC LIMIT 2000").bind(uid).all(),
          env.DB.prepare("SELECT key,value FROM app_settings ORDER BY key LIMIT 300").all(),
          env.DB.prepare("SELECT value_json FROM admin_documents WHERE path='publicSettings' LIMIT 1").first(),
          env.DB.prepare("SELECT u.id,u.name,u.phone,u.current_latitude,u.current_longitude,r.vehicle_type,r.approved,r.online,r.suspended,r.rating_avg,r.rating_count FROM users u JOIN rider_profiles r ON r.rider_id=u.id WHERE u.role='rider' AND u.status='active' AND r.approved=1 AND r.suspended=0").all(),
          env.DB.prepare("SELECT path,value_json FROM admin_documents INDEXED BY idx_admin_docs_feedbacks_updated WHERE path GLOB 'feedbacks/*' ORDER BY updated_at DESC LIMIT 300").all(),
          env.DB.prepare("SELECT path,value_json FROM admin_documents INDEXED BY idx_admin_docs_order_meta_updated WHERE path GLOB 'order_meta/*' ORDER BY updated_at DESC LIMIT 1000").all(),
          env.DB.prepare("SELECT path,value_json FROM admin_documents INDEXED BY idx_admin_docs_store_profile_settings_updated WHERE path GLOB 'store/*/profile_settings' ORDER BY updated_at DESC LIMIT 500").all(),
          env.DB.prepare("SELECT path,value_json FROM admin_documents WHERE path='admin/serviceAreaConfig' OR path GLOB 'admin/serviceAreas/*' ORDER BY path LIMIT 200").all(),
          env.DB.prepare("SELECT value_json FROM admin_documents WHERE path='admin/settings' LIMIT 1").first(),
          env.DB.prepare("SELECT id FROM orders WHERE customer_id=? AND LOWER(status) NOT IN ('cancelled','rejected') LIMIT 1").bind(uid).first()
        ]);
        if (!user) return response({success:false,message:"Customer account not found"},404);
        const profile = profileRow?.value_json ? JSON.parse(profileRow.value_json) : {};
        const storeProfileSettings = {};
        for (const row of storeProfileSettingsQ.results || []) {
          try {
            const storeId = String(row.path || "").split("/")[1];
            if (storeId) storeProfileSettings[storeId] = JSON.parse(row.value_json || "{}");
          } catch {}
        }
        const orderMeta = {};
        for (const m of orderMetaQ.results||[]) { try { orderMeta[m.path.split("/").pop()]=JSON.parse(m.value_json); } catch {} }
        const stores = {}, menus = {}, itemMap = {}, orders = {}, walletTransactions = {}, settings = {}, deliveryPartners = {}, feedbacks = {};
        for (const s of storesQ.results||[]) {
          const profileSettings = storeProfileSettings[s.id] || {};
          stores[s.id]={
            storeId:s.id,name:s.name,address:s.address||"",lat:s.latitude,lng:s.longitude,
            phone:s.phone||"",cuisine:s.cuisine||"",hours:s.hours||"",imageUrl:s.image_url||"",
            locationLink:s.location_link||"",approved:!!s.approved,isOpen:getEffectiveStoreOpen(s,profileSettings),suspended:!!s.suspended,
            storeDiscountPercent:Math.max(0,Math.min(80,Number(profileSettings.storeDiscountPercent)||0)),
            storeDiscountMinOrder:Math.max(0,Math.min(10000,Number(profileSettings.storeDiscountMinOrder)||0))
          };
        }
        for (const p of productsQ.results||[]) { if(!menus[p.store_id]) menus[p.store_id]={}; menus[p.store_id][p.id]={itemId:p.id,storeId:p.store_id,name:p.name,description:p.description||"",price:Number(p.price_paise)/100,mrp:Number(p.mrp_paise)/100,discountPercent:Number(p.discount_percent||0),stockCount:Number(p.stock||0),imageUrl:p.image_key?(p.image_key.startsWith("http://")||p.image_key.startsWith("https://")?p.image_key:new URL(p.image_key.startsWith("/api/")?p.image_key:"/api/product-images/"+p.image_key,url.origin).toString()):"",category:p.category||"",searchKeywords:p.search_keywords||"",available:!!p.available,adminApproved:!!p.admin_approved,inStock:!!p.in_stock}; }
        for (const i of itemsQ.results||[]) { if(!itemMap[i.order_id]) itemMap[i.order_id]=[]; itemMap[i.order_id].push({itemId:i.product_id,name:i.product_name,qty:Number(i.quantity),price:Number(i.unit_price_paise)/100}); }
        for (const o of ordersQ.results||[]) { const meta=orderMeta[o.id]||{}; orders[o.id]={orderId:o.id,batchGroupId:meta.batchGroupId||o.id,customerUid:uid,restaurantId:o.store_id,deliveryUid:o.rider_id||null,status:o.status,deliverySlot:o.order_notes||"EXPRESS_15",subtotalAmount:Number(o.subtotal_paise)/100,deliveryCharge:Number(o.delivery_fee_paise)/100,totalAmount:Number(o.total_paise)/100,paymentStatus:o.payment_status,paymentMode:o.payment_method||"",transactionId:o.transaction_id||o.payment_reference||"",items:itemMap[o.id]||[],createdAt:Date.parse(o.created_at)||Date.now(),updatedAt:Date.parse(o.updated_at)||Date.now(),customerLat:o.delivery_latitude,customerLng:o.delivery_longitude,address:meta.address||profile.address||"",phone:meta.phone||user.phone||"",locationLink:meta.locationLink||"",deliveryOtp:meta.deliveryOtp||"",riderTip:Number(meta.riderTipPaise||0)/100,cancelledBy:o.cancelled_by||"",cancelReason:o.cancel_reason||""}; }
        for (const t of txs.results||[]) walletTransactions[t.id]={type:t.type,amount:Number(t.amount_paise)/100,note:t.note||"",createdAt:Date.parse(t.created_at)||Date.now()};
        for (const s of settingsQ.results||[]) { try { settings[s.key]=JSON.parse(s.value); } catch { settings[s.key]=s.value; } }
        try {
          const publicSettings=publicSettingsRow?.value_json ? JSON.parse(publicSettingsRow.value_json) : {};
          if (publicSettings && typeof publicSettings === "object" && !Array.isArray(publicSettings)) Object.assign(settings, publicSettings);
        } catch {}
        const deliveryPricingConfig = { zones: [], restrictOrdersToSelectedAreas: false };
        for (const row of deliveryAreaRows.results || []) {
          try {
            const value = JSON.parse(row.value_json || "{}");
            if (row.path === "admin/serviceAreaConfig") Object.assign(deliveryPricingConfig, value);
            else if (row.path.startsWith("admin/serviceAreas/")) deliveryPricingConfig.zones.push(value);
          } catch {}
        }
        settings.deliveryPricingConfig = deliveryPricingConfig;
        // Only return the current user's maintenance access result; never expose
        // the private Admin allow-list to the Customer App.
        let privateAdminSettings = {};
        try {
          privateAdminSettings = privateAdminSettingsRow?.value_json
            ? JSON.parse(privateAdminSettingsRow.value_json)
            : {};
        } catch {}
        settings.maintenanceAccessGranted = isMaintenanceCustomerAllowed(
          privateAdminSettings.maintenanceAllowedCustomerIds,
          uid
        );
        // Hide stale Paytm enablement if secure merchant credentials are absent.
        if (!isPaytmConfigured(env)) settings.allowPaytmGateway = false;
        for (const r of ridersQ.results||[]) deliveryPartners[r.id]={name:r.name||"Delivery Partner",phone:r.phone||"",lat:r.current_latitude,lng:r.current_longitude,vehicle:r.vehicle_type||"",approved:!!r.approved,online:!!r.online,suspended:!!r.suspended,ratingAvg:Number(r.rating_avg||0),ratingCount:Number(r.rating_count||0)};
        for (const f of feedbackQ.results||[]) { try { const item=JSON.parse(f.value_json); if(item.uid===uid) feedbacks[item.id||f.path.split("/").pop()]=item; } catch {} }
        if (settings.maintenanceMode === true && !settings.maintenanceAccessGranted) {
          // Unapproved customers receive only the minimal payload needed to show
          // the maintenance screen; do not ship catalog, orders or wallet data.
          return response({
            success:true,
            user:{id:user.id,uid:user.id,email:user.email,name:user.name,role:"customer"},
            profile:{name:user.name,email:user.email,phone:user.phone||"",walletBalance:0,blocked:user.status==="blocked"},
            stores:{},menus:{},orders:{},walletTransactions:{},settings,
            deliveryPartners:{},feedbacks:{}
          });
        }
        return response({success:true,user:{id:user.id,uid:user.id,email:user.email,name:user.name,role:"customer"},
          profile:{...profile,name:user.name,email:user.email,phone:user.phone||profile.phone||"",walletBalance:Number(wallet?.balance_paise||0)/100,blocked:user.status==="blocked",restrictionReason:user.restriction_reason||"",restrictionNote:user.restriction_note||"",restrictionExpiresAt:user.restriction_expires_at||null,lat:user.current_latitude??profile.lat??null,lng:user.current_longitude??profile.lng??null,firstOrderFeeOfferEligible:!firstActiveOrder},
          stores,menus,orders,walletTransactions,settings,deliveryPartners,feedbacks});
      } catch (error) { return response({success:false,message:"Could not load customer data from shared D1"},500); }
    }

    if (url.pathname === "/api/customer/profile" && request.method === "PUT") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["customer"]);
      if (roleError) return roleError;
      const uid = authResult.user.id;
      const maintenanceState = await getCustomerMaintenanceState(env, uid);
      if (maintenanceState.maintenanceMode && !maintenanceState.maintenanceAccessGranted) {
        return response({success:false,code:"MAINTENANCE_MODE",message:maintenanceState.maintenanceMessage},503);
      }
      try {
        const body=await request.json(), now=new Date().toISOString();
        const allowed=["name","phone","address","lat","lng","locationLink","favorites","favoriteStores"], patch={};
        for(const key of allowed) if(Object.prototype.hasOwnProperty.call(body,key)) patch[key]=body[key];
        if(patch.name!==undefined) patch.name=String(patch.name).trim().slice(0,100);
        if(patch.phone!==undefined) patch.phone=String(patch.phone).replace(/\D/g,"").slice(-10);
        if(patch.address!==undefined) patch.address=String(patch.address).trim().slice(0,240);
        if(patch.lat!==undefined && patch.lat!==null && !Number.isFinite(Number(patch.lat))) return response({success:false,message:"Invalid latitude"},400);
        if(patch.lng!==undefined && patch.lng!==null && !Number.isFinite(Number(patch.lng))) return response({success:false,message:"Invalid longitude"},400);
        const current=await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind("customer/"+uid+"/profile").first();
        const profile={...(current?.value_json?JSON.parse(current.value_json):{}),...patch};
        await env.DB.batch([
          env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at").bind("customer/"+uid+"/profile",JSON.stringify(profile),uid,now,now),
          env.DB.prepare("UPDATE users SET name=COALESCE(?,name),phone=COALESCE(?,phone),current_latitude=COALESCE(?,current_latitude),current_longitude=COALESCE(?,current_longitude) WHERE id=? AND role='customer'").bind(patch.name??null,patch.phone??null,patch.lat??null,patch.lng??null,uid)
        ]);
        return response({success:true,profile});
      } catch(error) { return response({success:false,message:"Could not update customer profile"},500); }
    }

    // CUSTOMER ACTIONS: all customer-originated writes are authenticated and validated by the Worker.
    if (url.pathname === "/api/customer/action" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["customer"]);
      if (roleError) return roleError;
      const uid = authResult.user.id;
      const body = await request.json().catch(() => ({}));
      const action = String(body.action || "");
      const now = new Date().toISOString();
      const id = crypto.randomUUID();
      const getProfile = async () => {
        const row = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind("customer/"+uid+"/profile").first();
        return row?.value_json ? JSON.parse(row.value_json) : {};
      };
      const saveProfile = async (profile) => env.DB.prepare(
        "INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at"
      ).bind("customer/"+uid+"/profile",JSON.stringify(profile),uid,now,now).run();
      const getPublicSettings = async () => {
        const row = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path='publicSettings' LIMIT 1").first();
        try {
          const value = row?.value_json ? JSON.parse(row.value_json) : {};
          return value && typeof value === "object" && !Array.isArray(value) ? value : {};
        } catch {
          return {};
        }
      };
      const publicSettings = await getPublicSettings();
      const maintenanceVerificationActions = new Set(["paytm_verify", "famgateway_verify"]);
      if (publicSettings.maintenanceMode === true && !maintenanceVerificationActions.has(action)) {
        const allowedDuringMaintenance = await getCustomerMaintenanceAccess(env, uid);
        if (!allowedDuringMaintenance) {
          return response({
            success: false,
            code: "MAINTENANCE_MODE",
            message: String(publicSettings.maintenanceMessage || "Chutki is currently closed for scheduled maintenance.").slice(0, 300)
          }, 503);
        }
      }
      const parseSetting = value => {
        try { return JSON.parse(value); } catch { return value; }
      };
      let actionStage = "action-dispatch";
      try {
        if (action === "paytm_init") {
          return await createPaytmTransaction(env, uid, body);
        }
        if (action === "paytm_verify") {
          const gatewayOrderId = String(body.gatewayOrderId || "").trim().slice(0, 50);
          if (!gatewayOrderId) return response({success:false,message:"Paytm order reference is required."},400);
          const payment = await env.DB.prepare("SELECT p.order_id FROM payments p JOIN orders o ON o.id=p.order_id WHERE p.gateway='PAYTM' AND p.gateway_payment_id=? AND o.customer_id=? LIMIT 1").bind(gatewayOrderId,uid).first();
          if (!payment) return response({success:false,message:"Paytm payment reference not found for this customer."},404);
          const result = await syncPaytmPayment(env,gatewayOrderId);
          return response({success:true,...result});
        }
        if (action === "famgateway_init") {
          return await createFamGatewayTransaction(env,uid,body);
        }
        if (action === "famgateway_verify") {
          const gatewayOrderId = String(body.gatewayOrderId || "").trim().slice(0,100);
          if (!gatewayOrderId) return response({success:false,message:"FamGateway order reference is required."},400);
          const payment = await env.DB.prepare("SELECT p.order_id FROM payments p JOIN orders o ON o.id=p.order_id WHERE p.gateway='FAMGATEWAY' AND p.gateway_payment_id=? AND o.customer_id=? LIMIT 1").bind(gatewayOrderId,uid).first();
          if (!payment) return response({success:false,message:"FamGateway payment reference not found for this customer."},404);
          const result = await syncFamGatewayPayment(env,gatewayOrderId);
          return response({success:true,...result});
        }
        if (action === "checkout") {
          actionStage = "checkout:load-customer";
          const customer = await env.DB.prepare("SELECT id,status,phone,name FROM users WHERE id=? AND role='customer'").bind(uid).first();
          if(!customer || customer.status!=="active") return response({success:false,message:"Customer account is restricted"},403);
          actionStage = "checkout:load-profile";
          const savedProfile = await getProfile();
          // Explicit checkout fields always win. Legacy sessions can fall back to
          // saved profile contact details only when the request omits a field.
          const addressSource = String(body.address||"").trim() ? body.address : savedProfile.address;
          const phoneSource = String(body.phone||"").trim() ? body.phone : (customer.phone || savedProfile.phone);
          const address=String(addressSource||"").trim().slice(0,240);
          const phone=String(phoneSource||"").replace(/\D/g,"").slice(-10);
          const mode=String(body.paymentMode||"").toUpperCase();
          // customer_checkout_requests intentionally constrains methods to cod/upi/wallet.
          // Gateway-backed prepaid orders are all recorded as upi for the idempotency ledger.
          const checkoutRequestPaymentMethod = ["UPI","PAYTM","FAMGATEWAY"].includes(mode) ? "upi" : mode.toLowerCase();
          if(address.length<6) return response({success:false,field:"address",message:"Delivery address is required. Enter house/road and locality."},400);
          if(!/^[6-9]\d{9}$/.test(phone)) return response({success:false,field:"phone",message:"Enter a valid 10-digit Indian mobile number."},400);

          // Resolve the order's drop pin before accepting payment/stock. A saved
          // profile pin is reusable only when the checkout address is exactly the
          // same normalized address; never substitute the Rider's live GPS.
          const normalizeAddress = value => String(value || "").toLowerCase().replace(/\s+/g, " ").trim();
          const rawLat = body.lat ?? body.latitude;
          const rawLng = body.lng ?? body.longitude;
          let deliveryLatitude = rawLat == null || rawLat === "" ? null : Number(rawLat);
          let deliveryLongitude = rawLng == null || rawLng === "" ? null : Number(rawLng);
          if ((deliveryLatitude == null) !== (deliveryLongitude == null)) {
            return response({success:false,field:"location",message:"Select a complete delivery map pin (latitude and longitude)."},400);
          }
          if (deliveryLatitude == null && deliveryLongitude == null) {
            const sameSavedAddress = normalizeAddress(address) === normalizeAddress(savedProfile.address);
            if (sameSavedAddress && savedProfile.lat != null && savedProfile.lng != null) {
              deliveryLatitude = Number(savedProfile.lat);
              deliveryLongitude = Number(savedProfile.lng);
            }
          }
          if (deliveryLatitude == null && deliveryLongitude == null) {
            const locationLink = String(body.locationLink || "").trim();
            const coordinateMatch =
              locationLink.match(/@(-?\d+(?:\.\d+)?),\s*(-?\d+(?:\.\d+)?)/) ||
              locationLink.match(/!3d(-?\d+(?:\.\d+)?)!4d(-?\d+(?:\.\d+)?)/) ||
              locationLink.match(/[?&](?:q|query|destination)=(-?\d+(?:\.\d+)?)(?:%2C|,)\s*(-?\d+(?:\.\d+)?)/i);
            if (coordinateMatch) {
              deliveryLatitude = Number(coordinateMatch[1]);
              deliveryLongitude = Number(coordinateMatch[2]);
            }
          }
          if (deliveryLatitude == null || deliveryLongitude == null ||
              !Number.isFinite(deliveryLatitude) || !Number.isFinite(deliveryLongitude) ||
              deliveryLatitude < -90 || deliveryLatitude > 90 ||
              deliveryLongitude < -180 || deliveryLongitude > 180) {
            return response({success:false,field:"location",message:"Delivery map pin is missing. Select the customer's exact delivery location on the map before placing this order."},400);
          }

          if(!["COD","UPI","WALLET","PAYTM","FAMGATEWAY"].includes(mode)) return response({success:false,message:"Selected payment method is not available for Cloudflare checkout yet"},400);
          const rawItems=Array.isArray(body.items)?body.items:[];
          if(rawItems.length<1||rawItems.length>20) return response({success:false,message:"Cart is empty or too large"},400);
          let qtyByProduct;
          try {
            qtyByProduct=aggregateCheckoutQuantities(rawItems,50);
          } catch(error) {
            return response({success:false,message:String(error?.message||"Invalid cart item")},400);
          }
          actionStage = "checkout:validate-products";
          const products=[];
          for(const [key,qty] of qtyByProduct) {
            const [storeId,productId]=key.split("::");
            const p=await env.DB.prepare("SELECT p.id,p.store_id,p.name,p.price_paise,p.stock,p.active,p.available,p.admin_approved,CASE WHEN s.approved=1 OR lower(s.status) IN ('active','approved') THEN 1 ELSE 0 END AS store_approved,s.suspended AS store_suspended,s.status AS store_status,s.hours AS store_hours,s.is_open AS store_is_open,s.name AS store_name FROM products p JOIN stores s ON s.id=p.store_id WHERE p.id=? AND p.store_id=?").bind(productId,storeId).first();
            if(!p||!p.active||!p.available||!p.admin_approved||!p.store_approved||p.store_suspended||!["approved","active"].includes(String(p.store_status||"").toLowerCase())) return response({success:false,message:"A cart product or store is no longer available. Refresh your cart."},409);
            if(Number(p.stock)<qty) return response({success:false,message:p.name+" is out of stock or has insufficient quantity"},409);
            products.push({...p,qty});
          }
          const groups=new Map();
          for(const p of products) {
            const group=groups.get(p.store_id)||{storeId:p.store_id,items:[],subtotal:0};
            group.items.push(p); group.subtotal+=Number(p.price_paise)*p.qty; groups.set(p.store_id,group);
          }
          const storeProfileSettingsQ = await env.DB.prepare("SELECT path,value_json FROM admin_documents INDEXED BY idx_admin_docs_store_profile_settings_updated WHERE path GLOB 'store/*/profile_settings' ORDER BY updated_at DESC LIMIT 500").all();
          const checkoutStoreSettings = {};
          for (const row of storeProfileSettingsQ.results || []) {
            try {
              const storeId = String(row.path || "").split("/")[1];
              if (storeId) checkoutStoreSettings[storeId] = JSON.parse(row.value_json || "{}");
            } catch {}
          }
          let totalStoreDiscountPaise = 0;
          for (const group of groups.values()) {
            const profileSettings = checkoutStoreSettings[group.storeId] || {};
            const firstStoreProduct = group.items[0];
            const scheduleStore = {
              hours:firstStoreProduct?.store_hours || "",
              is_open:firstStoreProduct?.store_is_open,
              approved:firstStoreProduct?.store_approved,
              suspended:firstStoreProduct?.store_suspended,
              status:firstStoreProduct?.store_status
            };
            if (!getEffectiveStoreOpen(scheduleStore, profileSettings, Date.now())) {
              return response({
                success:false,
                code:"STORE_CLOSED",
                message:(firstStoreProduct?.store_name || "This Store") + " is currently closed. Check its opening hours."
              },409);
            }
            const percent = Math.max(0, Math.min(80, Number(profileSettings.storeDiscountPercent) || 0));
            const minimumPaise = Math.round(Math.max(0, Math.min(10000, Number(profileSettings.storeDiscountMinOrder) || 0)) * 100);
            group.storeDiscount = calculateStoreDiscountPaise(group.subtotal,percent,minimumPaise);
            totalStoreDiscountPaise += group.storeDiscount;
          }
          actionStage = "checkout:load-settings";
          const [settingRows, publicSettings, deliveryAreaRows, firstExistingOrder]=await Promise.all([
            env.DB.prepare("SELECT key,value FROM app_settings WHERE key IN ('deliveryCharge','freeDeliveryAbove','handlingFee','minOrderAmount','allowCod','allowUpi','allowWalletPayment','allowCoupons','activeCouponCode','activeCouponDiscount','couponMinOrder','allowChutkiPlus','allowCashback','cashbackPercent','minOrderAmount','codMaxOrderAmount','maxActiveOrdersPerUser','blockCodForFlaggedUsers','spamAutoBlockThreshold')").all(),
            getPublicSettings(),
            env.DB.prepare("SELECT path,value_json FROM admin_documents WHERE path='admin/serviceAreaConfig' OR path GLOB 'admin/serviceAreas/*' ORDER BY path LIMIT 200").all(),
            env.DB.prepare("SELECT id FROM orders WHERE customer_id=? AND LOWER(status) NOT IN ('cancelled','rejected') LIMIT 1").bind(uid).first()
          ]);
          const settings={};
          for(const row of settingRows.results||[]) { try { settings[row.key]=JSON.parse(row.value); } catch { settings[row.key]=row.value; } }
          Object.assign(settings, publicSettings);
          const firstOrderFeeOffer = resolveFirstOrderFeeOffer({
            isFirstOrder: !firstExistingOrder,
            offerEnabled: settings.firstOrderFeeOfferEnabled,
            freeDeliveryEnabled: settings.firstOrderFreeDeliveryEnabled,
            freeHandlingEnabled: settings.firstOrderFreeHandlingEnabled
          });
          const deliveryPricingConfig = { zones: [], restrictOrdersToSelectedAreas: false };
          for (const row of deliveryAreaRows.results || []) {
            try {
              const value = JSON.parse(row.value_json || "{}");
              if (row.path === "admin/serviceAreaConfig") Object.assign(deliveryPricingConfig, value);
              else if (row.path.startsWith("admin/serviceAreas/")) deliveryPricingConfig.zones.push(value);
            } catch {}
          }
          actionStage = "checkout:calculate-total";
          const subtotal=products.reduce((sum,p)=>sum+Number(p.price_paise)*p.qty,0);
          const customerProfile=savedProfile;
          const plusActive=Number(customerProfile.plusActiveUntil||0)>Date.now();
          const deliveryPricing = resolveDeliveryPricing({
            config: deliveryPricingConfig,
            lat: deliveryLatitude,
            lng: deliveryLongitude,
            address,
            subtotalPaise: subtotal,
            globalDeliveryCharge: settings.deliveryCharge ?? 25,
            globalFreeDeliveryAbove: settings.freeDeliveryAbove ?? 299,
            globalMinOrderAmount: settings.minOrderAmount ?? 0,
            plusActive,
            requireCoordinates: true,
          });
          if (!deliveryPricing.available) {
            return response({success:false,code:deliveryPricing.code,message:deliveryPricing.message},403);
          }
          const deliveryFee = firstOrderFeeOffer.waiveDelivery ? 0 : deliveryPricing.deliveryFeePaise;
          const handlingFee = firstOrderFeeOffer.waiveHandling ? 0 : Math.round(Number(settings.handlingFee||0)*100);
          const tip=Math.round(Number(body.riderTip||0)*100);
          if(!Number.isInteger(tip)||tip<0||tip>50000) return response({success:false,message:"Invalid rider tip"},400);
          const submittedCoupon=String(body.couponCode||"").trim().toUpperCase();
          let couponDiscount=0;
          const activeCouponCode=String(settings.activeCouponCode??"GOSSAIGAON20").trim().toUpperCase();
          if(settings.allowCoupons!==false && submittedCoupon && submittedCoupon===activeCouponCode && subtotal>=Math.round(Number(settings.couponMinOrder??100)*100)) {
            couponDiscount=Math.min(subtotal,Math.round(Number(settings.activeCouponDiscount??20)*100));
          }
          // Coupon and Store-level offers must never discount more than the item subtotal.
          couponDiscount=Math.min(couponDiscount,Math.max(0,subtotal-totalStoreDiscountPaise));
          const utr=String(body.utr||"").replace(/\s/g,"");
          const paymentScreenshot=String(body.paymentScreenshot||"");
          if(paymentScreenshot.length>900000) return response({success:false,message:"Payment proof image is too large. Upload an image under 900 KB."},413);
          if(paymentScreenshot && !/^data:image\/(?:png|jpe?g|webp);base64,/i.test(paymentScreenshot)) return response({success:false,message:"Payment proof must be a PNG, JPEG or WebP image."},400);
          if(paymentScreenshot && mode!=="UPI") return response({success:false,message:"Payment screenshot is only accepted for manual UPI orders."},400);
          const total=Math.max(100,subtotal+deliveryFee+handlingFee+tip-couponDiscount-totalStoreDiscountPaise);
          const idempotencyKey=String(body.idempotencyKey||"").trim();
          if(!/^[A-Za-z0-9_-]{16,80}$/.test(idempotencyKey)) return response({success:false,message:"Checkout request key is missing or invalid. Please retry checkout."},400);
          const priorCheckout=await env.DB.prepare("SELECT id,payment_method,transaction_id,total_paise,cashback_paise FROM customer_checkout_requests WHERE customer_id=? AND idempotency_key=?").bind(uid,idempotencyKey).first();
          if(priorCheckout) {
            if(priorCheckout.payment_method!==checkoutRequestPaymentMethod || (mode==="UPI" && priorCheckout.transaction_id!==utr)) return response({success:false,message:"This checkout key was already used for a different order. Refresh checkout and retry."},409);
            const priorOrders=await env.DB.prepare("SELECT id,batch_group_id FROM orders WHERE checkout_request_id=? AND customer_id=? ORDER BY created_at ASC").bind(priorCheckout.id,uid).all();
            if(!priorOrders.results?.length) return response({success:false,message:"Previous checkout is still being reconciled. Contact support before retrying."},409);
            let priorMeta={};
            try {
              const metaRow=await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind("order_meta/"+priorOrders.results[0].id).first();
              priorMeta=metaRow?.value_json?JSON.parse(metaRow.value_json):{};
            } catch {}
            return response({success:true,orderIds:priorOrders.results.map(row=>row.id),totalPaise:Number(priorCheckout.total_paise),cashbackPaise:["UPI","PAYTM","FAMGATEWAY"].includes(mode)?0:Number(priorCheckout.cashback_paise||0),groupId:priorOrders.results[0].batch_group_id||priorMeta.batchGroupId||"",deliveryOtp:priorMeta.deliveryOtp||"",paymentStatus:mode==="UPI"||mode==="PAYTM"||mode==="FAMGATEWAY"?"pending_verification":mode==="WALLET"?"verified":"cod",firstOrderFeeOfferApplied:priorMeta.firstOrderFeeOfferApplied===true,firstOrderFreeDeliveryApplied:priorMeta.firstOrderFreeDeliveryApplied===true,firstOrderFreeHandlingApplied:priorMeta.firstOrderFreeHandlingApplied===true,idempotentReplay:true});
          }
          const cashback=(settings.allowCashback===false||mode==="COD")?0:Math.round(Math.max(0,subtotal-couponDiscount-totalStoreDiscountPaise)*Math.max(0,Number(settings.cashbackPercent??5))/100);
          const expected=Number(body.expectedTotalPaise);
          if(Number.isFinite(expected)&&Math.abs(expected-total)>100) return response({success:false,message:"Cart total changed after server price verification. Refresh checkout before paying.",serverTotalPaise:total},409);
          if(mode==="COD" && (settings.allowCod===false || deliveryPricing.allowCod===false)) return response({success:false,code:"DELIVERY_COD_DISABLED",message:deliveryPricing.allowCod===false?"Cash on Delivery is not available in this service area. Please choose UPI or Wallet.":"COD is disabled by Admin"},403);
          if(mode==="UPI" && (settings.allowUpi===false || deliveryPricing.allowUpi===false)) return response({success:false,code:"DELIVERY_UPI_DISABLED",message:deliveryPricing.allowUpi===false?"UPI is not available in this service area. Please choose another payment method.":"UPI is disabled by Admin"},403);
          if(mode==="WALLET" && settings.allowWalletPayment===false) return response({success:false,message:"Wallet payment is disabled by Admin"},403);
          if(mode==="PAYTM" && (settings.allowPaytmGateway!==true || !isPaytmConfigured(env))) return response({success:false,message:"Paytm Gateway is disabled by Admin or merchant credentials are not configured."},403);
          if(mode==="FAMGATEWAY" && (settings.allowFamGateway!==true || !isFamGatewayConfigured(env))) return response({success:false,message:"FamGateway is disabled by Admin or its API key is not configured."},403);
          if(mode==="UPI"&&!/^\d{12}$/.test(utr)) return response({success:false,message:"Valid 12-digit UTR is required"},400);
          const activeCount=await env.DB.prepare("SELECT COUNT(*) AS count FROM orders WHERE customer_id=? AND lower(status) NOT IN ('delivered','cancelled','rejected')").bind(uid).first();
          if(Number(activeCount?.count||0)>=Math.max(1,Number(settings.maxActiveOrdersPerUser||5))) return response({success:false,message:"You already have too many active orders"},409);
          if(subtotal<Math.round(Number(deliveryPricing.minOrderAmount||0)*100)) return response({success:false,code:"DELIVERY_MINIMUM_ORDER",message:"This service area requires a minimum order of ₹"+Number(deliveryPricing.minOrderAmount||0).toFixed(0)+"."},400);
          if(mode==="COD" && total>Math.round(Number(settings.codMaxOrderAmount??3000)*100)) return response({success:false,message:"COD order limit exceeded. Choose prepaid payment."},403);
          if(mode==="COD") {
            const [codRestrictionRow, codRiskRow] = await Promise.all([
              env.DB.prepare(
                "SELECT value_json FROM admin_documents WHERE path=? LIMIT 1"
              ).bind("customer/"+uid+"/cod-restriction").first(),
              env.DB.prepare(
                "SELECT COUNT(DISTINCT COALESCE(NULLIF(batch_group_id,''),id)) AS customer_cancelled_cod_count FROM orders " +
                "WHERE customer_id=? AND upper(status)='CANCELLED' " +
                "AND upper(COALESCE(cancelled_by,''))='CUSTOMER' " +
                "AND lower(COALESCE(payment_method,'')) IN ('cod','cash')"
              ).bind(uid).first()
            ]);
            let codRestriction = {};
            try { codRestriction = codRestrictionRow?.value_json ? JSON.parse(codRestrictionRow.value_json) : {}; } catch {}
            // Only customer-initiated COD cancellations count toward automatic COD risk.
            // Admin/store cancellations are excluded so the customer is not penalized for operator errors.
            const customerCancelledCodOrders = Number(codRiskRow?.customer_cancelled_cod_count || 0);
            const nowMs = Date.now();
            const nextAutomaticRestriction = ensureAutomaticCustomerCodRestriction(
              codRestriction, customerProfile, customerCancelledCodOrders, settings, nowMs
            );
            if (nextAutomaticRestriction) {
              const saved = await persistAutomaticCustomerCodRestriction(
                env, uid, codRestrictionRow?.value_json ?? null, nextAutomaticRestriction, uid
              );
              if (saved) {
                codRestriction = nextAutomaticRestriction;
              } else {
                // Respect a concurrently committed Admin override or newer snapshot.
                const latestCodRow = await env.DB.prepare(
                  "SELECT value_json FROM admin_documents WHERE path=? LIMIT 1"
                ).bind("customer/"+uid+"/cod-restriction").first();
                try { codRestriction = latestCodRow?.value_json ? JSON.parse(latestCodRow.value_json) : {}; } catch { codRestriction = {}; }
              }
            }
            if (isCustomerCodRestricted(codRestriction, customerProfile, settings, nowMs, customerCancelledCodOrders)) {
              return response({
                success:false,
                code:"CUSTOMER_COD_RESTRICTED",
                message:"Cash on Delivery is restricted for this account due to repeated customer-cancelled COD orders. Please choose UPI or Wallet."
              },403);
            }
          }
          const nowIso=new Date().toISOString(), nowMs=Date.now(), groupId="COMBO_"+nowMs+"_"+crypto.randomUUID();
          const otpBytes=crypto.getRandomValues(new Uint32Array(1));
          const deliveryOtp=String(1000+(otpBytes[0]%9000));
          const otpDigest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(deliveryOtp));
          const deliveryOtpHash=Array.from(new Uint8Array(otpDigest)).map(v=>v.toString(16).padStart(2,"0")).join("");
          const deliveryOtpExpires=new Date(nowMs+24*60*60*1000).toISOString();
          const allocatedOrderRows=buildStoreOrderTotals(Array.from(groups.values()),{
            deliveryFee,handlingFee,tip,couponDiscount,checkoutTotal:total
          });
          const orderRows=allocatedOrderRows.map(row=>({id:crypto.randomUUID(),...row}));
          actionStage = "checkout:build-order-batch";
          const statements=[];
          const checkoutRequestId=crypto.randomUUID();
          const firstOrderFeeClaimPath = "customer_first_order_fee_claims/" + uid;
          if (firstOrderFeeOffer.applies) {
            statements.push(env.DB.prepare("INSERT OR IGNORE INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)")
              .bind(firstOrderFeeClaimPath,JSON.stringify({checkoutRequestId,groupId,deliveryFeeWaived:firstOrderFeeOffer.waiveDelivery,handlingFeeWaived:firstOrderFeeOffer.waiveHandling,claimedAt:nowIso}),uid,nowIso,nowIso));
            // A concurrent second checkout cannot reuse this customer's one-time offer.
            // The deliberate invalid payment insert rolls back its complete D1 batch if another request won.
            statements.push(env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise) SELECT 'FIRST_ORDER_FEE_CLAIM_GUARD',NULL,NULL,NULL WHERE NOT EXISTS (SELECT 1 FROM admin_documents WHERE path=? AND json_extract(value_json,'$.checkoutRequestId')=?)")
              .bind(firstOrderFeeClaimPath,checkoutRequestId));
          }
          // Persist verified checkout contact details for the customer's next order.
          const checkoutProfile = {...savedProfile,address,phone,lat:deliveryLatitude,lng:deliveryLongitude};
          statements.push(env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at").bind("customer/"+uid+"/profile",JSON.stringify(checkoutProfile),uid,nowIso,nowIso));
          statements.push(env.DB.prepare("UPDATE users SET phone=? WHERE id=? AND role='customer'").bind(phone,uid));
          statements.push(env.DB.prepare("INSERT INTO customer_checkout_requests(id,customer_id,idempotency_key,payment_method,transaction_id,total_paise,created_at,cashback_paise) VALUES(?,?,?,?,?,?,?,?)").bind(checkoutRequestId,uid,idempotencyKey,checkoutRequestPaymentMethod,mode==="UPI"?utr:"",total,nowIso,cashback));
          if(mode==="WALLET") {
            const wallet=await env.DB.prepare("SELECT balance_paise FROM wallet_accounts WHERE customer_id=?").bind(uid).first();
            if(Number(wallet?.balance_paise||0)<total) return response({success:false,message:"Insufficient wallet balance"},409);
            statements.push(env.DB.prepare("UPDATE wallet_accounts SET balance_paise=balance_paise-?,updated_at=? WHERE customer_id=? AND balance_paise>=?").bind(total,nowIso,uid,total));
          }
          for(const p of products) statements.push(env.DB.prepare("UPDATE products SET stock=stock-?,updated_at=? WHERE id=? AND stock>=? AND active=1 AND available=1 AND admin_approved=1").bind(p.qty,nowIso,p.id,p.qty));
          // Force the complete D1 batch to roll back if any conditional wallet/stock reservation lost a race.
          const stockGuards=products.map(()=>"(id=? AND stock=?)").join(" OR ");
          const stockGuardValues=[];
          for(const p of products) stockGuardValues.push(p.id,Number(p.stock)-p.qty);
          statements.push(env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise) SELECT 'CHECKOUT_GUARD',NULL,NULL,NULL WHERE (SELECT COUNT(*) FROM products WHERE "+stockGuards+") != ?").bind(...stockGuardValues,products.length));
          if(mode==="WALLET") statements.push(env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise) SELECT 'WALLET_GUARD',NULL,NULL,NULL WHERE (SELECT balance_paise FROM wallet_accounts WHERE customer_id=?) != ?").bind(uid,Number((await env.DB.prepare("SELECT balance_paise FROM wallet_accounts WHERE customer_id=?").bind(uid).first())?.balance_paise||0)-total));
          if(mode==="UPI") statements.push(env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)").bind("used_utr/"+utr,JSON.stringify({customerId:uid,createdAt:nowIso}),uid,nowIso,nowIso));
          for(const [orderIndex,order] of orderRows.entries()) {
            const orderUtr=mode==="UPI" && orderIndex===0 ? utr : "";
            statements.push(env.DB.prepare("INSERT INTO orders(id,customer_id,store_id,status,subtotal_paise,delivery_fee_paise,total_paise,payment_status,payment_method,delivery_latitude,delivery_longitude,delivery_otp_hash,delivery_otp_expires_at,transaction_id,payment_reference,checkout_request_id,batch_group_id,customer_address,customer_phone,delivery_slot,discount_paise,handling_fee_paise,rider_tip_paise,coupon_code) VALUES(?,?,?,'placed',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
              .bind(order.id,uid,order.storeId,order.subtotal,order.delivery,order.total,(mode==="UPI"||mode==="PAYTM"||mode==="FAMGATEWAY")?"pending_verification":mode==="WALLET"?"verified":"cod",mode,deliveryLatitude,deliveryLongitude,deliveryOtpHash,deliveryOtpExpires,orderUtr,orderUtr,checkoutRequestId,groupId,address,phone,String(body.deliverySlot||"EXPRESS_15").slice(0,60),order.couponDiscount+order.storeDiscount,order.handling,order.tip,submittedCoupon));
            for(const item of order.items) statements.push(env.DB.prepare("INSERT INTO order_items(id,order_id,product_id,product_name,quantity,unit_price_paise) VALUES(?,?,?,?,?,?)").bind(crypto.randomUUID(),order.id,item.id,item.name,item.qty,item.price_paise));
            statements.push(env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)").bind("order_meta/"+order.id,JSON.stringify({batchGroupId:groupId,address,phone,locationLink:String(body.locationLink||""),lat:deliveryLatitude,lng:deliveryLongitude,deliveryOtp,riderTipPaise:order.tip,handlingFeePaise:order.handling,firstOrderFeeOfferApplied:firstOrderFeeOffer.applies,firstOrderFreeDeliveryApplied:firstOrderFeeOffer.waiveDelivery,firstOrderFreeHandlingApplied:firstOrderFeeOffer.waiveHandling,couponDiscountPaise:order.couponDiscount,storeDiscountPaise:order.storeDiscount,deliveryPricing:{zoneId:deliveryPricing.zoneId,zoneName:deliveryPricing.zoneName,areaCode:deliveryPricing.areaCode,feeSource:deliveryPricing.feeSource,matchedBy:deliveryPricing.matchedBy,baseDeliveryFeePaise:deliveryPricing.baseDeliveryFeePaise,freeDeliveryThresholdPaise:deliveryPricing.freeDeliveryThresholdPaise},createdAt:nowMs}),uid,nowIso,nowIso));
            statements.push(env.DB.prepare("INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note) VALUES(?,?,?,NULL,'placed','Customer checkout')").bind(crypto.randomUUID(),order.id,uid));
          }
          if(mode==="WALLET") statements.push(env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) VALUES(?,?,'DEBIT',?,'Paid for grocery order','ORDER',?,?,?)").bind(crypto.randomUUID(),uid,total,groupId,uid,nowIso));
          // Manual UPI is not trusted until Admin verifies the UTR. Its cashback is
          // released by the Admin review transaction, not at checkout time.
          if(cashback>0 && mode!=="UPI" && mode!=="PAYTM" && mode!=="FAMGATEWAY") {
            statements.push(env.DB.prepare("UPDATE wallet_accounts SET balance_paise=balance_paise+?,updated_at=? WHERE customer_id=?").bind(cashback,nowIso,uid));
            statements.push(env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) VALUES(?,?,'CREDIT',?,'Order cashback','CASHBACK',?,?,?)").bind(crypto.randomUUID(),uid,cashback,groupId,uid,nowIso));
          }
          if(mode==="UPI") {
            statements.push(env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise,status) VALUES(?,?, 'UPI_MANUAL',?,'pending')").bind(crypto.randomUUID(),orderRows[0].id,total));
            if(paymentScreenshot) {
              const proof={customerId:uid,orderId:orderRows[0].id,batchGroupId:groupId,utr,amountPaise:total,image:paymentScreenshot,createdAt:nowIso};
              statements.push(env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)")
                .bind("payment_proofs/"+orderRows[0].id,JSON.stringify(proof),uid,nowIso,nowIso));
            }
          }
          actionStage = "checkout:commit-order-batch";
          const results=await env.DB.batch(statements);
          actionStage = "checkout:post-commit";
          if(cashback>0 && mode!=="UPI" && mode!=="PAYTM" && mode!=="FAMGATEWAY") {
            const refreshed=await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind("customer/"+uid+"/profile").first();
            const profile=refreshed?.value_json?JSON.parse(refreshed.value_json):{};
            profile.totalCashbackEarned=Number(profile.totalCashbackEarned||0)+cashback/100;
            await env.DB.prepare("UPDATE admin_documents SET value_json=?,updated_at=? WHERE path=?").bind(JSON.stringify(profile),nowIso,"customer/"+uid+"/profile").run();
          }
          return response({success:true,orderIds:orderRows.map(o=>o.id),totalPaise:total,storeDiscountPaise:totalStoreDiscountPaise,cashbackPaise:["UPI","PAYTM","FAMGATEWAY"].includes(mode)?0:cashback,groupId,deliveryOtp,firstOrderFeeOfferApplied:firstOrderFeeOffer.applies,firstOrderFreeDeliveryApplied:firstOrderFeeOffer.waiveDelivery,firstOrderFreeHandlingApplied:firstOrderFeeOffer.waiveHandling,paymentStatus:mode==="UPI"||mode==="PAYTM"||mode==="FAMGATEWAY"?"pending_verification":mode==="WALLET"?"verified":"cod"});
        }

        if (action === "favorite_item" || action === "favorite_store" || action === "profile_patch" || action === "schedule_delete" || action === "cancel_delete") {
          const profile = await getProfile();
          if (action === "favorite_item") {
            const key=String(body.key||"").slice(0,180);
            if(!key || !/^[A-Za-z0-9_-]+___[A-Za-z0-9_-]+$/.test(key)) return response({success:false,message:"Invalid favorite item"},400);
            profile.favorites=profile.favorites||{};
            if(body.enabled===true) profile.favorites[key]=true; else delete profile.favorites[key];
          } else if (action === "favorite_store") {
            const key=String(body.storeId||"").slice(0,100);
            if(!key) return response({success:false,message:"Store is required"},400);
            profile.favoriteStores=profile.favoriteStores||{};
            if(body.enabled===true) profile.favoriteStores[key]=true; else delete profile.favoriteStores[key];
          } else if (action === "profile_patch") {
            for(const key of ["name","phone","address","lat","lng","locationLink"]) if(Object.prototype.hasOwnProperty.call(body,key)) profile[key]=body[key];
          } else if (action === "schedule_delete") {
            profile.deleteScheduledAt=Date.now(); profile.deleteAutoPurgeDays=30;
          } else {
            profile.deleteScheduledAt=null; profile.deleteAutoPurgeDays=null;
          }
          await saveProfile(profile);
          if(action==="profile_patch") {
            await env.DB.prepare("UPDATE users SET name=COALESCE(?,name),phone=COALESCE(?,phone),current_latitude=COALESCE(?,current_latitude),current_longitude=COALESCE(?,current_longitude) WHERE id=? AND role='customer'")
              .bind(profile.name??null,profile.phone??null,profile.lat??null,profile.lng??null,uid).run();
          }
          return response({success:true,profile});
        }

        if (action === "activate_plus") {
          const [enabledRow, publicSettings]=await Promise.all([
            env.DB.prepare("SELECT value FROM app_settings WHERE key='allowChutkiPlus'").first(),
            getPublicSettings()
          ]);
          const enabled = publicSettings.allowChutkiPlus ?? (enabledRow ? parseSetting(enabledRow.value) : true);
          if (enabled === false) return response({success:false,message:"Chutki Plus is disabled by Admin"},403);
          // Never trust the client-submitted amount or duration for a wallet debit.
          const priceRupees=Number(publicSettings.plusPlanPrice ?? 99);
          const configuredDays=Number(publicSettings.plusValidityDays ?? 30);
          const amount=Math.round(priceRupees*100);
          const days=Math.max(1,Math.min(365,Math.floor(configuredDays)));
          if(!Number.isSafeInteger(amount)||amount<=0||!Number.isFinite(configuredDays)) return response({success:false,message:"Chutki Plus pricing is not configured correctly"},503);
          const profile=await getProfile();
          const currentExpiry=Number(profile.plusActiveUntil||0);
          const baseExpiry=Math.max(Date.now(),Number.isFinite(currentExpiry)?currentExpiry:0);
          profile.plusActiveUntil=baseExpiry+days*86400000;
          const batch=await env.DB.batch([
            env.DB.prepare("UPDATE wallet_accounts SET balance_paise=balance_paise-?,updated_at=? WHERE customer_id=? AND balance_paise>=?").bind(amount,now,uid,amount),
            env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,'DEBIT',?,'Chutki Plus membership','PLUS',?,?,? WHERE changes()=1").bind(id,uid,amount,id,uid,now),
            env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM wallet_transactions WHERE id=?) ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at").bind("customer/"+uid+"/profile",JSON.stringify(profile),uid,now,now,id)
          ]);
          if(Number(batch[0]?.meta?.changes||0)!==1) return response({success:false,message:"Insufficient wallet balance"},409);
          return response({success:true,plusActiveUntil:profile.plusActiveUntil,amountPaise:amount});
        }

        if (action === "deposit_request") {
          const amount=Math.round(Number(body.amount||0)*100);
          const [minRow,maxRow,publicSettings]=await Promise.all([
            env.DB.prepare("SELECT value FROM app_settings WHERE key='minCustomerDeposit'").first(),
            env.DB.prepare("SELECT value FROM app_settings WHERE key='maxCustomerDeposit'").first(),
            getPublicSettings()
          ]);
          const minDeposit=Math.round(Number(publicSettings.minCustomerDeposit ?? (minRow ? parseSetting(minRow.value) : 50))*100);
          const maxDeposit=Math.round(Number(publicSettings.maxCustomerDeposit ?? (maxRow ? parseSetting(maxRow.value) : 5000))*100);
          const utr=String(body.utr||"").replace(/\s/g,"").toUpperCase();
          if(!Number.isSafeInteger(amount)||!Number.isSafeInteger(minDeposit)||!Number.isSafeInteger(maxDeposit)||minDeposit<=0||maxDeposit<minDeposit||amount<minDeposit||amount>maxDeposit||!/^\d{12}$/.test(utr)) return response({success:false,message:"Deposit amount must be within Admin's configured limits and a valid 12-digit UTR is required"},400);
          const profile=await getProfile();
          const prior=await env.DB.prepare("SELECT path FROM admin_documents WHERE path=?").bind("used_utr/"+utr).first();
          if(prior) return response({success:false,message:"This UTR has already been submitted"},409);
          const screenshot=String(body.screenshot||"");
          if(screenshot.length>900000) return response({success:false,message:"Payment screenshot is too large"},413);
          await env.DB.batch([
            env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)").bind("used_utr/"+utr,JSON.stringify({customerId:uid,createdAt:now}),uid,now,now),
            env.DB.prepare("INSERT INTO wallet_requests(id,customer_id,type,amount_paise,utr,status,created_at,updated_at) VALUES(?,?,'DEPOSIT',?,?,'PENDING',?,?)").bind(id,uid,amount,utr,now,now),
            env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)").bind("wallet_request_meta/"+id,JSON.stringify({customerId:uid,screenshot,createdAt:now}),uid,now,now)
          ]);
          return response({success:true,requestId:id});
        }

        if (action === "withdraw_request") {
          const amount=Math.round(Number(body.amount||0)*100);
          const [minRow,maxRow,publicSettings]=await Promise.all([
            env.DB.prepare("SELECT value FROM app_settings WHERE key='minCustomerWithdraw'").first(),
            env.DB.prepare("SELECT value FROM app_settings WHERE key='maxCustomerWithdraw'").first(),
            getPublicSettings()
          ]);
          const minWithdraw=Math.round(Number(publicSettings.minCustomerWithdraw ?? (minRow ? parseSetting(minRow.value) : 50))*100);
          const maxWithdraw=Math.round(Number(publicSettings.maxCustomerWithdraw ?? (maxRow ? parseSetting(maxRow.value) : 5000))*100);
          const upi=String(body.upiId||"").trim().slice(0,120);
          if(!Number.isSafeInteger(amount)||!Number.isSafeInteger(minWithdraw)||!Number.isSafeInteger(maxWithdraw)||minWithdraw<=0||maxWithdraw<minWithdraw||amount<minWithdraw||amount>maxWithdraw||!upi||upi.length>120) return response({success:false,message:"Withdrawal amount must be within Admin's configured limits and a valid UPI ID is required"},400);
          const requestId=crypto.randomUUID();
          const batch=await env.DB.batch([
            env.DB.prepare("UPDATE wallet_accounts SET balance_paise=balance_paise-?,updated_at=? WHERE customer_id=? AND balance_paise>=?").bind(amount,now,uid,amount),
            env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,'DEBIT',?,?,'WITHDRAWAL',?,?,? WHERE changes()=1").bind(id,uid,amount,"Withdrawal request to "+upi,requestId,uid,now),
            env.DB.prepare("INSERT INTO wallet_requests(id,customer_id,type,amount_paise,utr,status,admin_note,created_at,updated_at) SELECT ?,?,'WITHDRAWAL',?,'','PENDING',?,?,? WHERE EXISTS (SELECT 1 FROM wallet_transactions WHERE id=?)").bind(requestId,uid,amount,"UPI: "+upi,now,now,id)
          ]);
          if(Number(batch[0]?.meta?.changes||0)!==1 || Number(batch[1]?.meta?.changes||0)!==1 || Number(batch[2]?.meta?.changes||0)!==1) {
            return response({success:false,message:"Insufficient wallet balance or withdrawal request could not be created. No money was deducted."},409);
          }
          return response({success:true,requestId});
        }

        if (action === "refund_request") {
          const enabledRow=await env.DB.prepare("SELECT value FROM app_settings WHERE key='allowRefundRequests'").first();
          try { if(enabledRow && JSON.parse(enabledRow.value)===false) return response({success:false,message:"Refund requests are disabled by Admin"},403); } catch {}
          const orderId=String(body.orderId||"").trim();
          const order=await env.DB.prepare("SELECT id,store_id,total_paise,status,payment_status,payment_method FROM orders WHERE id=? AND customer_id=?").bind(orderId,uid).first();
          if(!order) return response({success:false,message:"Order not found"},404);
          const orderStatus=String(order.status||"").toLowerCase();
          const paymentStatus=String(order.payment_status||"").toLowerCase();
          const paymentMethod=String(order.payment_method||"").toUpperCase();
          const settledPayment=["paid","verified","completed"].includes(paymentStatus);
          const deliveredCod=orderStatus==="delivered" && (paymentStatus==="cod" || ["COD","CASH","CASH_ON_DELIVERY"].includes(paymentMethod));
          const eligibleRefund=(orderStatus==="delivered" && (settledPayment||deliveredCod)) ||
            (orderStatus==="cancelled" && settledPayment);
          if(!eligibleRefund) return response({success:false,message:"Refund requests are available only for delivered orders with confirmed payment, or cancelled prepaid orders"},409);
          const amountPaise=Number(order.total_paise);
          if(!Number.isSafeInteger(amountPaise)||amountPaise<=0) return response({success:false,message:"Order refund amount is invalid"},409);
          const payload={id,orderId,customerId:uid,storeId:order.store_id,amountPaise,reason:String(body.reason||"").slice(0,120),method:String(body.method||"WALLET"),note:String(body.note||"").slice(0,300),status:"REQUESTED",createdAt:now};
          // One active/approved refund per order: enforce this in the INSERT itself,
          // not only in a preceding read, so concurrent retries cannot create duplicates.
          const created=await env.DB.prepare(`
            INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at)
            SELECT ?,?,?,?,?
            WHERE NOT EXISTS (
              SELECT 1 FROM admin_documents AS existing INDEXED BY idx_admin_docs_refund_requests_updated
              WHERE existing.path GLOB 'refund_requests/*'
                AND CASE WHEN json_valid(existing.value_json) THEN json_extract(existing.value_json,'$.orderId') END=?
                AND UPPER(CASE WHEN json_valid(existing.value_json) THEN COALESCE(json_extract(existing.value_json,'$.status'),'') ELSE '' END) IN ('REQUESTED','APPROVED')
            )
          `).bind("refund_requests/"+id,JSON.stringify(payload),uid,now,now,orderId).run();
          if(Number(created.meta?.changes||0)!==1) return response({success:false,message:"A refund request for this order is already pending or approved"},409);
          return response({success:true,requestId:id});
        }

        if (action === "feedback") {
          const subject=String(body.subject||"").trim().slice(0,120), message=String(body.message||"").trim().slice(0,600);
          if(subject.length<3||message.length<5) return response({success:false,message:"Feedback subject and message are required"},400);
          const user=await env.DB.prepare("SELECT name,phone FROM users WHERE id=?").bind(uid).first();
          const payload={id,role:"CUSTOMER",uid,name:user?.name||"",phone:user?.phone||"",subject,message,status:"OPEN",createdAt:Date.now()};
          await env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)").bind("feedbacks/"+id,JSON.stringify(payload),uid,now,now).run();
          return response({success:true,feedbackId:id});
        }

        if (action === "cancel_order") {
          const orderId = String(body.orderId || "").trim();
          const reason = String(body.reason || "Ordered by mistake").slice(0, 120);
          if (!orderId || orderId.length > 128) {
            return response({ success: false, message: "Valid order ID is required" }, 400);
          }

          const order = await env.DB.prepare(
            "SELECT id, store_id, status, cancellation_locked, payment_method FROM orders WHERE id = ? AND customer_id = ? LIMIT 1"
          ).bind(orderId, uid).first();
          if (!order || Number(order.cancellation_locked) === 1 ||
              !["placed", "accepted"].includes(String(order.status || "").toLowerCase())) {
            return response({ success: false, message: "Order can no longer be cancelled" }, 409);
          }

          const now = new Date().toISOString();
          const eventId = crypto.randomUUID();
          // Cancellation, audit event and inventory release are one D1 transaction.
          // The changes() guard prevents a concurrent retry from restoring stock twice.
          const results = await env.DB.batch([
            env.DB.prepare(`
              UPDATE orders
              SET status = 'cancelled', cancelled_by = 'CUSTOMER',
                  cancel_reason = ?, updated_at = ?
              WHERE id = ? AND customer_id = ? AND status = ? AND cancellation_locked = 0
            `).bind(reason, now, orderId, uid, order.status),
            env.DB.prepare(`
              INSERT INTO order_events (
                id, order_id, actor_id, old_status, new_status, note, created_at
              )
              SELECT ?, id, ?, ?, 'cancelled', ?, ?
              FROM orders
              WHERE id = ? AND customer_id = ? AND status = 'cancelled'
                AND cancelled_by = 'CUSTOMER' AND cancel_reason = ?
                AND updated_at = ? AND changes() = 1
            `).bind(eventId, uid, order.status, reason, now, orderId, uid, reason, now),
            env.DB.prepare(`
              UPDATE products
              SET stock = stock + COALESCE((
                SELECT SUM(oi.quantity)
                FROM order_items oi
                WHERE oi.order_id = ? AND oi.product_id = products.id
              ), 0), updated_at = ?
              WHERE store_id = ?
                AND id IN (SELECT product_id FROM order_items WHERE order_id = ?)
                AND EXISTS (SELECT 1 FROM order_events WHERE id = ?)
            `).bind(orderId, now, order.store_id, orderId, eventId),
            // If any order item no longer resolves to a product in its Store,
            // force rollback rather than silently cancelling without full restock.
            env.DB.prepare(`
              INSERT INTO payments (id, order_id, gateway, amount_paise)
              SELECT 'CUSTOMER_CANCEL_STOCK_GUARD', NULL, NULL, NULL
              WHERE EXISTS (SELECT 1 FROM order_events WHERE id = ?)
                AND (
                  (SELECT COUNT(DISTINCT p.id)
                   FROM products p
                   JOIN order_items oi ON oi.product_id = p.id
                   WHERE oi.order_id = ? AND p.store_id = ?) !=
                  (SELECT COUNT(DISTINCT product_id) FROM order_items WHERE order_id = ?)
                )
            `).bind(eventId, orderId, order.store_id, orderId),
            env.DB.prepare("DELETE FROM admin_documents WHERE path=? AND NOT EXISTS (SELECT 1 FROM orders WHERE customer_id=? AND LOWER(status) NOT IN ('cancelled','rejected'))")
              .bind("customer_first_order_fee_claims/" + uid, uid)
          ]);

          if (Number(results[0]?.meta?.changes || 0) !== 1 ||
              Number(results[1]?.meta?.changes || 0) !== 1) {
            return response({ success: false, message: "Order can no longer be cancelled" }, 409);
          }
          // Only customer-originated COD cancellations count toward automatic risk.
          // Admin/store cancellations and prepaid cancellations are excluded.
          if (["cod", "cash"].includes(String(order.payment_method || "").toLowerCase())) {
            try {
              const [riskRow, codRow, profileRow, settingRows, publicSettings] = await Promise.all([
                env.DB.prepare(
                  "SELECT COUNT(DISTINCT COALESCE(NULLIF(batch_group_id,''),id)) AS customer_cancelled_cod_count FROM orders " +
                  "WHERE customer_id=? AND upper(status)='CANCELLED' " +
                  "AND upper(COALESCE(cancelled_by,''))='CUSTOMER' " +
                  "AND lower(COALESCE(payment_method,'')) IN ('cod','cash')"
                ).bind(uid).first(),
                env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1").bind("customer/"+uid+"/cod-restriction").first(),
                env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1").bind("customer/"+uid+"/profile").first(),
                env.DB.prepare("SELECT key,value FROM app_settings WHERE key IN ('blockCodForFlaggedUsers','spamAutoBlockThreshold')").all(),
                getPublicSettings()
              ]);
              let currentRestriction = {}, currentProfile = {};
              try { currentRestriction = codRow?.value_json ? JSON.parse(codRow.value_json) : {}; } catch {}
              try { currentProfile = profileRow?.value_json ? JSON.parse(profileRow.value_json) : {}; } catch {}
              const riskSettings = {};
              for (const row of settingRows.results || []) {
                try { riskSettings[row.key] = parseSetting(row.value); } catch { riskSettings[row.key] = row.value; }
              }
              Object.assign(riskSettings, publicSettings || {});
              const nextAutomaticRestriction = ensureAutomaticCustomerCodRestriction(
                currentRestriction, currentProfile, riskRow?.customer_cancelled_cod_count, riskSettings, Date.now()
              );
              if (nextAutomaticRestriction) {
                await persistAutomaticCustomerCodRestriction(
                  env, uid, codRow?.value_json ?? null, nextAutomaticRestriction, uid
                );
              }
            } catch (error) {
              // Cancellation already committed. Checkout/policy will recheck the same D1 history.
              console.error("customer_cod_auto_restriction_failed", {
                customerId:uid, reason:String(error?.message || "unknown_error").slice(0,100)
              });
            }
          }
          return response({ success: true, inventoryRestored: true });
        }

        if (action === "tip_order") {
          const [enabledRow, publicSettings]=await Promise.all([
            env.DB.prepare("SELECT value FROM app_settings WHERE key='allowRiderTip'").first(),
            getPublicSettings()
          ]);
          const allowTip=publicSettings.allowRiderTip ?? (enabledRow ? parseSetting(enabledRow.value) : true);
          if(allowTip===false) return response({success:false,message:"Rider tips are disabled by Admin"},403);
          const orderId=String(body.orderId||"").trim();
          const amount=Math.round(Number(body.amount||0)*100);
          const payVia=String(body.payVia||"WALLET").toUpperCase();
          const idempotencyKey=String(body.idempotencyKey||"").trim();
          if(!["WALLET","DOORSTEP"].includes(payVia)) return response({success:false,message:"Invalid tip payment mode"},400);
          if(!Number.isSafeInteger(amount)||amount<500||amount>50000) return response({success:false,message:"Invalid tip amount"},400);
          if(!/^[A-Za-z0-9_-]{16,80}$/.test(idempotencyKey)) return response({success:false,message:"A valid tip request key is required"},400);

          const idempotencyPath="customer/"+uid+"/tip_requests/"+idempotencyKey;
          const prior=await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind(idempotencyPath).first();
          if(prior){
            let stored;
            try { stored=JSON.parse(prior.value_json); } catch { return response({success:false,message:"Stored tip request is invalid; contact support"},500); }
            if(stored.orderId!==orderId||Number(stored.amountPaise)!==amount||stored.payVia!==payVia) {
              return response({success:false,message:"This tip request key was already used for a different tip"},409);
            }
            return response({success:true,duplicate:true,orderId,amountPaise:amount,payVia});
          }

          const order=await env.DB.prepare("SELECT id,status FROM orders WHERE id=? AND customer_id=? LIMIT 1").bind(orderId,uid).first();
          if(!order) return response({success:false,message:"Order not found"},404);
          if(["cancelled","refunded"].includes(String(order.status||"").toLowerCase())) {
            return response({success:false,message:"A tip cannot be added to a cancelled or refunded order"},409);
          }

          const walletPaise=payVia==="WALLET"?amount:0;
          const doorstepPaise=payVia==="DOORSTEP"?amount:0;
          const requestPayload=JSON.stringify({orderId,amountPaise:amount,payVia,createdAt:Date.now()});
          const tipUpsert=env.DB.prepare(`
            INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at)
            SELECT ?,json_object('amountPaise',?,'walletPaise',?,'doorstepPaise',?),?,?,?
            WHERE changes()=1
            ON CONFLICT(path) DO UPDATE SET
              value_json=json_set(
                CASE WHEN json_valid(admin_documents.value_json) THEN admin_documents.value_json ELSE '{}' END,
                '$.amountPaise',COALESCE(CAST(json_extract(admin_documents.value_json,'$.amountPaise') AS INTEGER),0)+CAST(json_extract(excluded.value_json,'$.amountPaise') AS INTEGER),
                '$.walletPaise',COALESCE(CAST(json_extract(admin_documents.value_json,'$.walletPaise') AS INTEGER),0)+CAST(json_extract(excluded.value_json,'$.walletPaise') AS INTEGER),
                '$.doorstepPaise',COALESCE(CAST(json_extract(admin_documents.value_json,'$.doorstepPaise') AS INTEGER),0)+CAST(json_extract(excluded.value_json,'$.doorstepPaise') AS INTEGER)
              ),
              updated_by=excluded.updated_by,updated_at=excluded.updated_at
          `).bind("order_tips/"+orderId,amount,walletPaise,doorstepPaise,uid,now,now);
          const metaUpsert=env.DB.prepare(`
            INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at)
            SELECT ?,json_object('riderTipPaise',?,'riderTipWalletPaise',?,'riderTipDoorstepPaise',?),?,?,?
            WHERE changes()=1
            ON CONFLICT(path) DO UPDATE SET
              value_json=json_set(
                CASE WHEN json_valid(admin_documents.value_json) THEN admin_documents.value_json ELSE '{}' END,
                '$.riderTipPaise',COALESCE(CAST(json_extract(admin_documents.value_json,'$.riderTipPaise') AS INTEGER),0)+CAST(json_extract(excluded.value_json,'$.riderTipPaise') AS INTEGER),
                '$.riderTipWalletPaise',COALESCE(CAST(json_extract(admin_documents.value_json,'$.riderTipWalletPaise') AS INTEGER),0)+CAST(json_extract(excluded.value_json,'$.riderTipWalletPaise') AS INTEGER),
                '$.riderTipDoorstepPaise',COALESCE(CAST(json_extract(admin_documents.value_json,'$.riderTipDoorstepPaise') AS INTEGER),0)+CAST(json_extract(excluded.value_json,'$.riderTipDoorstepPaise') AS INTEGER)
              ),
              updated_by=excluded.updated_by,updated_at=excluded.updated_at
          `).bind("order_meta/"+orderId,amount,walletPaise,doorstepPaise,uid,now,now);

          let batch,insertIndex;
          if(payVia==="WALLET"){
            batch=await env.DB.batch([
              env.DB.prepare(`
                UPDATE wallet_accounts SET balance_paise=balance_paise-?,updated_at=?
                WHERE customer_id=? AND balance_paise>=?
                  AND NOT EXISTS (SELECT 1 FROM admin_documents WHERE path=?)
                  AND EXISTS (SELECT 1 FROM orders WHERE id=? AND customer_id=? AND lower(status) NOT IN ('cancelled','refunded'))
              `).bind(amount,now,uid,amount,idempotencyPath,orderId,uid),
              env.DB.prepare(`
                INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at)
                SELECT ?,?,'DEBIT',?,'Rider tip','TIP',?,?,? WHERE changes()=1
              `).bind(id,uid,amount,orderId,uid,now),
              env.DB.prepare(`
                INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at)
                SELECT ?,?,?,?,? WHERE changes()=1 AND NOT EXISTS (SELECT 1 FROM admin_documents WHERE path=?)
              `).bind(idempotencyPath,requestPayload,uid,now,now,idempotencyPath),
              tipUpsert,metaUpsert
            ]);
            insertIndex=2;
          } else {
            batch=await env.DB.batch([
              env.DB.prepare(`
                INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at)
                SELECT ?,?,?,?,?
                WHERE EXISTS (SELECT 1 FROM orders WHERE id=? AND customer_id=? AND lower(status) NOT IN ('cancelled','refunded'))
                  AND NOT EXISTS (SELECT 1 FROM admin_documents WHERE path=?)
              `).bind(idempotencyPath,requestPayload,uid,now,now,orderId,uid,idempotencyPath),
              tipUpsert,metaUpsert
            ]);
            insertIndex=0;
          }

          const committed=await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1").bind(idempotencyPath).first();
          if(!committed) return response({success:false,message:payVia==="WALLET"?"Insufficient wallet balance or order changed; tip was not recorded":"Order changed; tip was not recorded"},409);
          let finalRequest;
          try { finalRequest=JSON.parse(committed.value_json); } catch {}
          if(finalRequest?.orderId!==orderId||Number(finalRequest?.amountPaise)!==amount||finalRequest?.payVia!==payVia) {
            return response({success:false,message:"This tip request key was already used for a different tip"},409);
          }
          return response({success:true,duplicate:Number(batch[insertIndex]?.meta?.changes||0)===0,orderId,amountPaise:amount,payVia});
        }

        return response({success:false,message:"Unsupported customer action"},400);
      } catch (error) {
        const diagnosticId = crypto.randomUUID();
        const errorName = String(error?.name || "Error");
        const errorMessage = String(error?.message || error || "Unknown error").slice(0, 700);
        console.error("customer_action_failed", {
          diagnosticId,
          action,
          stage: actionStage,
          uid,
          errorName,
          errorMessage,
          stack: String(error?.stack || "").slice(0, 1800)
        });
        return response({
          success:false,
          message:"Customer action failed at "+actionStage+". "+errorMessage,
          diagnosticId,
          stage: actionStage
        },500);
      }
    }

if (url.pathname === "/api/admin/test" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) {
    return authResult.error;
  }

  const roleError = checkRole(authResult.user, ["admin"]);

  if (roleError) {
    return roleError;
  }

  return response({
    success: true,
    message: "Admin access verified",
    role: authResult.user.role
  });
}

// ADMIN: UPDATE RIDER PROFILE AND OPERATIONAL APPROVAL IN D1.
if (url.pathname === "/api/admin/riders/update" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) return roleError;

  try {
    const body = await request.json();
    const riderId = String(body.riderId || "").trim();
    if (!riderId || typeof body.approved !== "boolean" ||
        typeof body.suspended !== "boolean") {
      return response({ success: false, message: "riderId, approved and suspended are required" }, 400);
    }

    const rider = await env.DB.prepare(
      "SELECT id FROM users WHERE id = ? AND role = 'rider' LIMIT 1"
    ).bind(riderId).first();
    if (!rider) return response({ success: false, message: "Rider account not found" }, 404);

    const name = String(body.name || "").trim().slice(0, 100);
    const phone = String(body.phone || "").replace(/[^0-9+]/g, "").slice(0, 20);
    const vehicle = String(body.vehicle || "").trim().slice(0, 80);
    const upiId = String(body.upiId || "").trim().slice(0, 120);
    const adminNote = String(body.adminNote || "").trim().slice(0, 500);
    const approved = body.approved ? 1 : 0;
    const suspended = body.suspended ? 1 : 0;
    const online = suspended ? 0 : (body.online === true ? 1 : 0);

    const now = new Date().toISOString();
    const disabling = approved === 0 || suspended === 1;
    if (disabling) {
      const blockedWork = await env.DB.prepare(`
        SELECT o.id,o.status,o.rider_accepted_at,o.pickup_verified_at
        FROM orders o
        WHERE LOWER(o.status) IN ('confirmed','preparing','ready_for_pickup','picked_up','out_for_delivery')
          AND EXISTS (
            SELECT 1 FROM orders pinned
            WHERE COALESCE(NULLIF(pinned.batch_group_id,''),pinned.id)=COALESCE(NULLIF(o.batch_group_id,''),o.id)
              AND pinned.rider_id=? AND LOWER(pinned.status) NOT IN ('cancelled','rejected')
          )
          AND (
            o.rider_accepted_at IS NOT NULL OR o.pickup_verified_at IS NOT NULL
            OR LOWER(o.status) IN ('picked_up','out_for_delivery')
            OR EXISTS (
              SELECT 1 FROM orders completed
              WHERE COALESCE(NULLIF(completed.batch_group_id,''),completed.id)=COALESCE(NULLIF(o.batch_group_id,''),o.id)
                AND completed.rider_id=? AND LOWER(completed.status)='delivered'
            )
          )
        ORDER BY o.created_at ASC LIMIT 20
      `).bind(riderId,riderId).all();
      if ((blockedWork.results || []).length) {
        return response({
          success:false,
          code:"RIDER_HAS_ACCEPTED_ACTIVE_ORDERS",
          message:"Rider cannot be suspended or unapproved while accepted/picked-up orders are active. Admin must resolve or reassign these orders first.",
          blockedOrders:(blockedWork.results || []).map(row=>({id:row.id,status:row.status}))
        },409);
      }
    }

    const statements = [
      env.DB.prepare(
        "UPDATE users SET name = ?, phone = ? WHERE id = ? AND role = 'rider'"
      ).bind(name, phone, riderId),
      env.DB.prepare(
        "UPDATE rider_profiles SET vehicle_type = ?, upi_id = ?, approved = ?, online = ?, suspended = ?, admin_note = ?, updated_at = ? WHERE rider_id = ?"
      ).bind(vehicle, upiId, approved, online, suspended, adminNote, now, riderId)
    ];
    if (disabling) {
      // Only release work that the Rider has not accepted and has not picked up.
      // Accepted or in-transit orders are protected by the preflight above.
      statements.push(env.DB.prepare(`
        INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at)
        SELECT lower(hex(randomblob(16))),id,?,status,status,'Admin disabled Rider; unaccepted order returned to dispatch',?
        FROM orders
        WHERE rider_id=? AND LOWER(status) IN ('placed','confirmed','preparing','ready_for_pickup')
          AND rider_accepted_at IS NULL AND pickup_verified_at IS NULL
          AND COALESCE(cancellation_locked,0)=0
      `).bind(authResult.user.id,now,riderId));
      statements.push(env.DB.prepare(`
        UPDATE orders SET rider_id=NULL,rider_accepted_at=NULL,updated_at=?
        WHERE rider_id=? AND LOWER(status) IN ('placed','confirmed','preparing','ready_for_pickup')
          AND rider_accepted_at IS NULL AND pickup_verified_at IS NULL
          AND COALESCE(cancellation_locked,0)=0
      `).bind(now,riderId));
    }
    const result = await env.DB.batch(statements);
    if (!result?.[0]?.success || !result?.[1]?.success ||
        (result?.[1]?.meta && result[1].meta.changes === 0)) {
      return response({ success: false, message: "Rider profile update was not applied" }, 500);
    }

    return response({
      success: true,
      message: approved
        ? "Rider approved and profile saved in Cloudflare D1."
        : "Rider approval updated and profile saved in Cloudflare D1.",
      rider: { id: riderId, approved: approved === 1, online: online === 1, suspended: suspended === 1 }
    });
  } catch (error) {
    return response({ success: false, message: "Could not update rider profile" }, 500);
  }
}

// ADMIN: RESET RIDER PASSWORD. The new password is supplied by the Admin,
// hashed with the same PBKDF2 format as login, and never returned by the API.
// ADMIN: RESET STORE PASSWORD. Hash with the login PBKDF2 format and revoke existing sessions.
if (url.pathname === "/api/admin/stores/reset-password" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) return roleError;

  try {
    const body = await request.json();
    const storeId = String(body.storeId || "").trim();
    const newPassword = String(body.newPassword || "");
    if (!storeId || newPassword.length < 12 || newPassword.length > 128) {
      return response({ success: false, message: "storeId and a new password of 12 to 128 characters are required" }, 400);
    }

    const store = await env.DB.prepare(`
      SELECT s.id, s.owner_id, u.email, u.role, u.status
      FROM stores s
      JOIN users u ON u.id = s.owner_id
      WHERE s.id = ?
      LIMIT 1
    `).bind(storeId).first();

    if (!store || store.role !== "store") {
      return response({ success: false, message: "Store account not found" }, 404);
    }
    if (store.status !== "active") {
      return response({ success: false, message: "Store account is inactive; activate it before resetting its password" }, 409);
    }

    const salt = crypto.getRandomValues(new Uint8Array(16));
    const passwordHash = await hashPassword(newPassword, salt);
    const storedHash = b64(salt) + ":" + b64(passwordHash);
    const update = await env.DB.prepare(`
      UPDATE users
      SET password_hash = ?, token_version = COALESCE(token_version, 0) + 1
      WHERE id = ? AND role = 'store' AND status = 'active'
    `).bind(storedHash, store.owner_id).run();

    // Do not report success if the account was concurrently deactivated/deleted.
    if (!update?.success || Number(update?.meta?.changes || 0) !== 1) {
      return response({ success: false, message: "Store password reset was not applied; refresh the store status and retry" }, 409);
    }

    return response({
      success: true,
      message: "Store password reset successfully. Existing store sessions have been revoked; sign in with the new password.",
      store: { id: storeId, email: store.email }
    });
  } catch (error) {
    return response({ success: false, message: "Could not reset store password" }, 500);
  }
}

if (url.pathname === "/api/admin/riders/reset-password" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) return roleError;

  try {
    const body = await request.json();
    const riderId = String(body.riderId || "").trim();
    const newPassword = String(body.newPassword || "");

    if (!riderId || newPassword.length < 12 || newPassword.length > 128) {
      return response({ success: false, message: "riderId and a new password of 12 to 128 characters are required" }, 400);
    }

    const rider = await env.DB.prepare(
      "SELECT id, role, status FROM users WHERE id = ? LIMIT 1"
    ).bind(riderId).first();

    if (!rider || rider.role !== "rider") {
      return response({ success: false, message: "Rider account not found" }, 404);
    }
    if (rider.status !== "active") {
      return response({ success: false, message: "Rider account is inactive; activate it before resetting its password" }, 409);
    }

    const salt = crypto.getRandomValues(new Uint8Array(16));
    const passwordHash = await hashPassword(newPassword, salt);
    const storedHash = b64(salt) + ":" + b64(passwordHash);

    const update = await env.DB.prepare(`
      UPDATE users
      SET password_hash = ?, token_version = COALESCE(token_version, 0) + 1
      WHERE id = ? AND role = 'rider'
    `).bind(storedHash, riderId).run();

    if (!update.success || (update.meta && update.meta.changes === 0)) {
      return response({ success: false, message: "Password reset was not applied" }, 500);
    }

    return response({
      success: true,
      message: "Rider password reset successfully. Existing rider sessions have been revoked; sign in with the new password."
    });
  } catch (error) {
    return response({ success: false, message: "Could not reset rider password" }, 500);
  }
}

// ADMIN: VIEW RIDER EARNINGS
if (
  url.pathname === "/api/admin/rider-earnings" &&
  request.method === "GET"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) return roleError;

  try {
    const result = await env.DB.prepare(`
      SELECT
        de.id,
        de.rider_id,
        u.name AS rider_name,
        u.email AS rider_email,
        de.order_id,
        de.amount_paise,
        de.status,
        de.created_at
      FROM delivery_earnings de
      JOIN users u ON u.id = de.rider_id
      ORDER BY de.created_at DESC
      LIMIT 100
    `).all();

    return response({
      success: true,
      earnings: result.results || [],
      count: (result.results || []).length
    });
  } catch (error) {
    return adminD1ReadFailure(error, "Could not fetch rider earnings", "rider-earnings");
  }
}
// ADMIN: CREATE STORE OWNER
if (
  url.pathname === "/api/admin/create-store-owner" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) {
    return authResult.error;
  }

  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) {
    return roleError;
  }

  try {
    const body = await request.json();

    const name = String(body.name || "").trim();
    const email = String(body.email || "").trim().toLowerCase();
    const phone = String(body.phone || "").trim();
    const password = String(body.password || "");

    if (!name || !email || password.length < 10) {
      return response({
        success: false,
        message: "Name, valid email and password of at least 10 characters required"
      }, 400);
    }

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return response({
        success: false,
        message: "Invalid email"
      }, 400);
    }

    const id = crypto.randomUUID();
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const passwordHash = await hashPassword(password, salt);
    const storedHash = b64(salt) + ":" + b64(passwordHash);

    await env.DB.prepare(`
      INSERT INTO users
      (id, email, password_hash, name, phone, role, status)
      VALUES (?, ?, ?, ?, ?, 'store', 'active')
    `).bind(
      id, email, storedHash, name, phone
    ).run();

    return response({
      success: true,
      message: "Store owner account created",
      userId: id,
      role: "store"
    }, 201);

  } catch (error) {
    return response({
      success: false,
      message: "Account creation failed"
    }, 500);
  }
}
// STORE: PUBLIC PARTNER APPLICATION (account remains inactive until Admin review)
if (url.pathname === "/api/store/applications" && request.method === "POST") {
  try {
    const body = await request.json();
    const name = String(body.name || "").trim().slice(0, 150);
    const email = String(body.email || "").trim().toLowerCase();
    const phone = String(body.phone || "").replace(/\D/g, "").slice(-10);
    const cuisine = String(body.cuisine || "").trim().slice(0, 120);
    const address = String(body.address || "").trim().slice(0, 500);
    const upiId = String(body.upi_id || "").trim().slice(0, 120);
    const password = String(body.password || "");
    const latitude = Number(body.latitude);
    const longitude = Number(body.longitude);
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        phone.length !== 10 || password.length < 10 || !address ||
        !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
        !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      return response({ success: false, message: "Name, valid email, 10-digit phone, 10+ character password, address and valid location are required" }, 400);
    }
    const existingUser = await env.DB.prepare("SELECT id FROM users WHERE email = ? COLLATE NOCASE LIMIT 1").bind(email).first();
    if (existingUser) return response({ success: false, message: "An account already exists for this email" }, 409);
    const existingApplication = await env.DB.prepare("SELECT id FROM store_applications WHERE email = ? COLLATE NOCASE AND status = 'PENDING' LIMIT 1").bind(email).first();
    if (existingApplication) return response({ success: false, message: "A Store application for this email is already pending" }, 409);
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await hashPassword(password, salt);
    const passwordHash = b64(salt) + ":" + b64(hash);
    const applicationId = crypto.randomUUID();
    await env.DB.prepare(`
      INSERT INTO store_applications
      (id, name, email, phone, cuisine, address, upi_id, latitude, longitude, password_hash, status)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING')
    `).bind(applicationId, name, email, phone, cuisine, address, upiId, latitude, longitude, passwordHash).run();
    return response({ success: true, applicationId, status: "PENDING", message: "Application submitted. Admin approval is required before Store login." }, 201);
  } catch {
    return response({ success: false, message: "Could not submit Store application" }, 500);
  }
}

// STORE: CREATE STORE PROFILE
if (url.pathname === "/api/store/profile" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) {
    return authResult.error;
  }

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) {
    return roleError;
  }

  try {
    const body = await request.json();

    const name = String(body.name || "").trim();
    const address = String(body.address || "").trim();
    const latitude = body.latitude == null ? null : Number(body.latitude);
    const longitude = body.longitude == null ? null : Number(body.longitude);

    if (!name || !address) {
      return response({
        success: false,
        message: "Store name and address are required"
      }, 400);
    }

    const existing = await env.DB.prepare(
      "SELECT id FROM stores WHERE owner_id = ?"
    ).bind(authResult.user.id).first();

    if (existing) {
      return response({
        success: false,
        message: "Store profile already exists",
        storeId: existing.id
      }, 409);
    }

    const storeId = crypto.randomUUID();

    await env.DB.prepare(`
      INSERT INTO stores
      (id, owner_id, name, address, latitude, longitude, status)
      VALUES (?, ?, ?, ?, ?, ?, 'pending')
    `).bind(
      storeId,
      authResult.user.id,
      name,
      address,
      latitude,
      longitude
    ).run();

    return response({
      success: true,
      message: "Store profile created",
      storeId,
      status: "pending"
    }, 201);

  } catch (error) {
    return response({
      success: false,
      message: "Store profile creation failed"
    }, 500);
  }
}
// STORE: GET OWN PROFILE
if (url.pathname === "/api/store/profile" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) {
    return authResult.error;
  }

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) {
    return roleError;
  }

  try {
    const store = await env.DB.prepare(`
      SELECT id, owner_id, name, address, latitude, longitude, status, created_at,
             phone, cuisine, upi_id, hours, image_url, location_link, admin_note,
             approved, is_open, suspended, updated_at
      FROM stores
      WHERE owner_id = ?
      LIMIT 1
    `).bind(authResult.user.id).first();

    if (!store) {
      return response({
        success: false,
        message: "Store profile not found"
      }, 404);
    }

    const settingsRow = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1")
      .bind("store/" + store.id + "/profile_settings").first();
    let profileSettings = {};
    try { profileSettings = settingsRow?.value_json ? JSON.parse(settingsRow.value_json) : {}; } catch {}
    const effectiveOpen = getEffectiveStoreOpen(store, profileSettings, Date.now());
    const effectiveOpenInt = effectiveOpen ? 1 : 0;
    if (Number(store.is_open || 0) !== effectiveOpenInt) {
      await env.DB.prepare("UPDATE stores SET is_open=?,updated_at=? WHERE id=? AND owner_id=?")
        .bind(effectiveOpenInt,new Date().toISOString(),store.id,authResult.user.id).run();
      store.is_open = effectiveOpenInt;
    }
    return response({
      success: true,
      store: {
        ...store,
        is_open:effectiveOpenInt,
        store_discount_percent:Math.max(0,Math.min(80,Number(profileSettings.storeDiscountPercent)||0)),
        store_discount_min_order:Math.max(0,Math.min(10000,Number(profileSettings.storeDiscountMinOrder)||0))
      }
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not fetch store profile"
    }, 500);
  }
}
// STORE: UPDATE OWN PROFILE
if (url.pathname === "/api/store/profile" && request.method === "PUT") {
  const authResult = await getAuthUser(request, env);

  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;

  try {
    const body = await request.json();

    const name = String(body.name || "").trim();
    const address = String(body.address || "").trim();
    const phone = String(body.phone || "").replace(/\D/g, "").slice(-10);
    const cuisine = String(body.cuisine || "").trim().slice(0, 120);
    const upiId = String(body.upi_id || "").trim().slice(0, 120);
    const hours = String(body.hours || "").trim().slice(0, 200);
    const imageUrl = String(body.image_url || "").trim().slice(0, 1000);
    const locationLink = String(body.location_link || "").trim().slice(0, 1000);
    if (!parseStoreOperatingHours(hours)) {
      return response({success:false,message:"Set a valid opening and closing time. They must be different times."},400);
    }
    if (imageUrl.startsWith("preset:") && !isStoreIconPreset(imageUrl)) {
      return response({success:false,message:"Select one of the four built-in Store icons."},400);
    }
    if (imageUrl && !imageUrl.startsWith("preset:") && !/^https:\/\//i.test(imageUrl)) {
      return response({success:false,message:"Store image must use HTTPS."},400);
    }

    if (!name || !address || name.length > 150 || address.length > 500) {
      return response({ success: false, message: "Valid store name and address required" }, 400);
    }
    if (phone && phone.length !== 10) {
      return response({ success: false, message: "Store phone must contain 10 digits" }, 400);
    }

    const existingStore = await env.DB.prepare(
      "SELECT id,latitude,longitude,status,approved,suspended,is_open FROM stores WHERE owner_id=? LIMIT 1"
    ).bind(authResult.user.id).first();
    if (!existingStore) return response({success:false,message:"Store profile not found"},404);
    const hasLatitude = Object.prototype.hasOwnProperty.call(body,"latitude") && body.latitude != null && body.latitude !== "";
    const hasLongitude = Object.prototype.hasOwnProperty.call(body,"longitude") && body.longitude != null && body.longitude !== "";
    if (hasLatitude !== hasLongitude) {
      return response({success:false,message:"Provide both latitude and longitude together"},400);
    }
    let latitude = existingStore.latitude == null ? null : Number(existingStore.latitude);
    let longitude = existingStore.longitude == null ? null : Number(existingStore.longitude);
    if (hasLatitude && hasLongitude) {
      latitude = Number(body.latitude);
      longitude = Number(body.longitude);
      if (!Number.isFinite(latitude) || !Number.isFinite(longitude) ||
          latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180) {
        return response({success:false,message:"Valid latitude and longitude required"},400);
      }
    }

    const settingsPath = "store/" + existingStore.id + "/profile_settings";
    const settingsRow = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1").bind(settingsPath).first();
    let previousSettings = {};
    try { previousSettings = settingsRow?.value_json ? JSON.parse(settingsRow.value_json) : {}; } catch {}
    const hasDiscountPercent = Object.prototype.hasOwnProperty.call(body,"store_discount_percent");
    const hasDiscountMinimum = Object.prototype.hasOwnProperty.call(body,"store_discount_min_order");
    const storeDiscountPercent = hasDiscountPercent ? Number(body.store_discount_percent) : Number(previousSettings.storeDiscountPercent || 0);
    const storeDiscountMinOrder = hasDiscountMinimum ? Number(body.store_discount_min_order) : Number(previousSettings.storeDiscountMinOrder || 0);
    if (!Number.isInteger(storeDiscountPercent) || storeDiscountPercent < 0 || storeDiscountPercent > 80 ||
        !Number.isFinite(storeDiscountMinOrder) || storeDiscountMinOrder < 0 || storeDiscountMinOrder > 10000) {
      return response({success:false,message:"Store discount must be 0–80% and minimum order ₹0–₹10,000"},400);
    }
    const now = new Date().toISOString();
    const nextSettings = {
      ...previousSettings,
      storeDiscountPercent,
      storeDiscountMinOrder,
      manualStoreStatusOverride:null,
      manualStoreStatusOverrideUntil:null
    };
    const scheduledOpen = getEffectiveStoreOpen({
      hours,
      is_open:existingStore.is_open,
      status:existingStore.status,
      approved:existingStore.approved,
      suspended:existingStore.suspended
    }, {}, Date.now()) ? 1 : 0;
    await env.DB.batch([
      env.DB.prepare(`
        UPDATE stores
        SET name = ?, address = ?, latitude = ?, longitude = ?, phone = ?,
            cuisine = ?, upi_id = ?, hours = ?, image_url = ?, location_link = ?,
            is_open = ?, updated_at = ?
        WHERE owner_id = ?
      `).bind(
        name, address, latitude, longitude, phone || null, cuisine, upiId,
        hours, imageUrl, locationLink, scheduledOpen, now, authResult.user.id
      ),
      env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at")
        .bind(settingsPath,JSON.stringify(nextSettings),authResult.user.id,now,now)
    ]);

    return response({
      success: true,
      message: "Store profile updated"
    });

  } catch (error) {
    return response({
      success: false,
      message: "Store profile update failed"
    }, 500);
  }
}
// STORE: LIMITED SECURITY CONTEXT (only customers/riders connected to this Store's orders)
if (url.pathname === "/api/store/security-context" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;
  const store = await env.DB.prepare("SELECT id FROM stores WHERE owner_id=? LIMIT 1").bind(authResult.user.id).first();
  if (!store) return response({success:false,message:"Store profile not found"},404);
  const [customers,riders] = await Promise.all([
    env.DB.prepare("SELECT DISTINCT u.id,u.name,u.phone,u.status FROM users u JOIN orders o ON o.customer_id=u.id WHERE o.store_id=? ORDER BY u.name LIMIT 300").bind(store.id).all(),
    env.DB.prepare("SELECT DISTINCT u.id,u.name,u.phone,u.current_latitude,u.current_longitude,u.status FROM users u JOIN orders o ON o.rider_id=u.id WHERE o.store_id=? AND o.rider_id IS NOT NULL ORDER BY u.name LIMIT 100").bind(store.id).all()
  ]);
  return response({success:true,customers:customers.results||[],riders:riders.results||[]});
}
if (url.pathname === "/api/store/security/report" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;
  try {
    const body = await request.json();
    const orderId = String(body.order_id || "").trim();
    const customerUid = String(body.customer_id || "").trim();
    const phone = String(body.phone || "").replace(/\D/g,"").slice(-10);
    const reason = String(body.reason || "").trim().slice(0,500);
    const riskScore = Math.max(0,Math.min(100,Math.round(Number(body.risk_score)||0)));
    if (!orderId || !reason) return response({success:false,message:"Order ID and reason are required"},400);
    const store = await env.DB.prepare("SELECT id,name FROM stores WHERE owner_id=? LIMIT 1").bind(authResult.user.id).first();
    if (!store) return response({success:false,message:"Store profile not found"},404);
    const order = await env.DB.prepare("SELECT id,customer_id FROM orders WHERE id=? AND store_id=? LIMIT 1").bind(orderId,store.id).first();
    if (!order) return response({success:false,message:"Order not found for this Store"},404);
    if (customerUid && customerUid !== order.customer_id) return response({success:false,message:"Customer does not match the order"},400);
    const id=crypto.randomUUID(),now=new Date().toISOString(),path="admin/securityLogs/storeSpam/"+id;
    const value={id,type:"STORE_ORDER_SPAM",storeId:store.id,storeName:store.name,orderId,customerUid:order.customer_id,phone,reason,riskScore,status:"OPEN",actorId:authResult.user.id,actorRole:"STORE",createdAt:now,updatedAt:now};
    await env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)").bind(path,JSON.stringify(value),authResult.user.id,now,now).run();
    return response({success:true,reportId:id,status:"OPEN"});
  } catch {
    return response({success:false,message:"Could not submit Store security report"},500);
  }
}
if (url.pathname === "/api/store/security/clear" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;
  try {
    const body=await request.json(),orderId=String(body.order_id||"").trim();
    if(!orderId)return response({success:false,message:"Order ID required"},400);
    const store=await env.DB.prepare("SELECT id FROM stores WHERE owner_id=? LIMIT 1").bind(authResult.user.id).first();
    if(!store)return response({success:false,message:"Store profile not found"},404);
    const rows=await env.DB.prepare("SELECT path,value_json FROM admin_documents WHERE path LIKE 'admin/securityLogs/storeSpam/%' ORDER BY updated_at DESC LIMIT 500").all();
    const now=new Date().toISOString();let changes=0;
    for(const row of rows.results||[]){
      try{
        const value=JSON.parse(row.value_json||"{}");
        if(String(value.storeId)===String(store.id)&&String(value.orderId)===orderId&&String(value.status).toUpperCase()==="OPEN"){
          value.status="RESOLVED";value.updatedAt=now;value.resolvedBy=authResult.user.id;
          const result=await env.DB.prepare("UPDATE admin_documents SET value_json=?,updated_by=?,updated_at=? WHERE path=?").bind(JSON.stringify(value),authResult.user.id,now,row.path).run();
          changes+=Number(result.meta.changes||0);
        }
      }catch{}
    }
    return response({success:true,cleared:changes});
  }catch{
    return response({success:false,message:"Could not clear Store security report"},500);
  }
}

// STORE: FEEDBACK TO ADMIN HELPLINE (D1 admin_documents)
if (url.pathname === "/api/store/feedback" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;
  const store = await env.DB.prepare("SELECT id FROM stores WHERE owner_id=? LIMIT 1").bind(authResult.user.id).first();
  if (!store) return response({success:false,message:"Store profile not found"},404);
  const result = await env.DB.prepare("SELECT path,value_json,created_at,updated_at FROM admin_documents INDEXED BY idx_admin_docs_store_feedback_updated WHERE path GLOB 'store_feedback/*' ORDER BY updated_at DESC LIMIT 200").all();
  const feedbacks = [];
  for (const row of result.results || []) {
    try {
      const value = JSON.parse(row.value_json || "{}");
      if (String(value.storeId) === String(store.id)) feedbacks.push({feedbackId:value.id || row.path.split("/").pop(),...value});
    } catch {}
  }
  return response({success:true,feedbacks});
}
if (url.pathname === "/api/store/feedback" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;
  try {
    const body = await request.json();
    const subject = String(body.subject || "").trim().slice(0,120);
    const message = String(body.message || "").trim().slice(0,3000);
    if (!subject || !message) return response({success:false,message:"Subject and message are required"},400);
    const store = await env.DB.prepare("SELECT id,name,phone FROM stores WHERE owner_id=? LIMIT 1").bind(authResult.user.id).first();
    if (!store) return response({success:false,message:"Store profile not found"},404);
    const id = crypto.randomUUID(), now = new Date().toISOString(), path = "store_feedback/" + id;
    const value = {id,storeId:store.id,role:"STORE",uid:authResult.user.id,name:store.name || authResult.user.name || "Store",phone:store.phone || authResult.user.phone || "",subject,message,status:"OPEN",adminReply:"",createdAt:now,updatedAt:now};
    await env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)").bind(path,JSON.stringify(value),authResult.user.id,now,now).run();
    return response({success:true,feedbackId:id,status:"OPEN"});
  } catch {
    return response({success:false,message:"Could not submit Store feedback"},500);
  }
}

// STORE: EARNINGS LEDGER (computed from authoritative D1 orders and Admin commission settings)
if (url.pathname === "/api/store/earnings" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;
  try {
    const store = await env.DB.prepare("SELECT id,name FROM stores WHERE owner_id=? LIMIT 1").bind(authResult.user.id).first();
    if (!store) return response({ success: false, message: "Store profile not found" }, 404);
    const settingsRow = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path='admin/settings' LIMIT 1").first();
    let settings = {};
    try { settings = settingsRow?.value_json ? JSON.parse(settingsRow.value_json) : {}; } catch {}
    const commissionPercent = Math.max(0, Math.min(100, Number(settings.commissionPercent ?? 5)));
    const commissionHistory = (Array.isArray(settings.commissionHistory) ? settings.commissionHistory : [])
      .map(entry => ({
        effectiveAt: Number(entry?.effectiveAt),
        commissionPercent: Math.max(0, Math.min(100, Number(entry?.commissionPercent)))
      }))
      .filter(entry => Number.isFinite(entry.effectiveAt) && Number.isFinite(entry.commissionPercent))
      .sort((a, b) => a.effectiveAt - b.effectiveAt);
    const commissionForOrder = order => {
      const orderTime = Date.parse(String(order.created_at || ""));
      if (!Number.isFinite(orderTime)) return commissionPercent;
      let rate = commissionPercent;
      for (const entry of commissionHistory) {
        if (entry.effectiveAt > orderTime) break;
        rate = entry.commissionPercent;
      }
      return rate;
    };
    const [ordersResult, payoutsResult, lifetimeTotalsResult, pendingCodTotalsResult, payoutTotalsResult] = await Promise.all([
      env.DB.prepare(`
        SELECT id,status,payment_status,subtotal_paise,discount_paise,created_at,updated_at
        FROM orders WHERE store_id=? ORDER BY created_at DESC LIMIT 500
      `).bind(store.id).all(),
      env.DB.prepare(`
        SELECT id,store_id,amount_paise,status,payment_reference,payment_mode,admin_note,created_at,updated_at,paid_at
        FROM store_payouts WHERE store_id=? ORDER BY created_at DESC LIMIT 200
      `).bind(store.id).all(),
      env.DB.prepare(`
        SELECT
          COUNT(*) AS total_order_count,
          COUNT(CASE WHEN LOWER(o.status) NOT IN ('delivered','cancelled','canceled','refunded')
            AND LOWER(COALESCE(o.payment_status,''))<>'refunded' THEN 1 END) AS in_progress_order_count,
          COUNT(CASE WHEN LOWER(o.status)='delivered'
            AND LOWER(COALESCE(o.payment_status,'')) NOT IN ('paid','verified','completed','refunded') THEN 1 END) AS pending_payment_order_count,
          COUNT(CASE WHEN LOWER(o.status) IN ('cancelled','canceled','refunded')
            OR LOWER(COALESCE(o.payment_status,''))='refunded' THEN 1 END) AS reversed_order_count,
          COUNT(CASE WHEN LOWER(o.status)='delivered'
            AND LOWER(o.payment_status) IN ('paid','verified','completed') THEN 1 END) AS delivered_order_count,
          COALESCE(SUM(CASE WHEN LOWER(o.status)='delivered'
            AND LOWER(o.payment_status) IN ('paid','verified','completed')
            THEN MAX(0,COALESCE(o.subtotal_paise,0)-COALESCE(o.discount_paise,0)) ELSE 0 END),0) AS gross_amount_paise,
          COALESCE(SUM(CASE WHEN LOWER(o.status)='delivered'
            AND LOWER(o.payment_status) IN ('paid','verified','completed')
            THEN ROUND(
              MAX(0,COALESCE(o.subtotal_paise,0)-COALESCE(o.discount_paise,0)) *
              COALESCE((
                SELECT CAST(json_extract(history.value,'$.commissionPercent') AS REAL)
                FROM admin_documents cfg, json_each(json_extract(cfg.value_json,'$.commissionHistory')) history
                WHERE cfg.path='admin/settings'
                  AND CAST(json_extract(history.value,'$.effectiveAt') AS REAL) <=
                    (julianday(o.created_at)-2440587.5)*86400000
                  AND CAST(json_extract(history.value,'$.commissionPercent') AS REAL) BETWEEN 0 AND 100
                ORDER BY CAST(json_extract(history.value,'$.effectiveAt') AS REAL) DESC LIMIT 1
              ),?)
              / 100.0,0
            ) ELSE 0 END),0) AS commission_amount_paise
        FROM orders o WHERE o.store_id=?
      `).bind(commissionPercent,store.id).first(),
      env.DB.prepare(`
        SELECT
          COUNT(*) AS pending_cod_order_count,
          COALESCE(SUM(MAX(0,COALESCE(o.subtotal_paise,0)-COALESCE(o.discount_paise,0))),0)
            AS pending_cod_gross_amount_paise,
          COALESCE(SUM(ROUND(
            MAX(0,COALESCE(o.subtotal_paise,0)-COALESCE(o.discount_paise,0)) *
            COALESCE((
              SELECT CAST(json_extract(history.value,'$.commissionPercent') AS REAL)
              FROM admin_documents cfg, json_each(json_extract(cfg.value_json,'$.commissionHistory')) history
              WHERE cfg.path='admin/settings'
                AND CAST(json_extract(history.value,'$.effectiveAt') AS REAL) <=
                  (julianday(o.created_at)-2440587.5)*86400000
                AND CAST(json_extract(history.value,'$.commissionPercent') AS REAL) BETWEEN 0 AND 100
              ORDER BY CAST(json_extract(history.value,'$.effectiveAt') AS REAL) DESC LIMIT 1
            ),?)
            / 100.0,0
          )),0) AS pending_cod_commission_amount_paise
        FROM orders o
        WHERE o.store_id=?
          AND LOWER(o.status)='delivered'
          AND LOWER(COALESCE(o.payment_status,'')) NOT IN ('paid','verified','completed','refunded')
          AND (
            LOWER(COALESCE(o.payment_status,''))='cod'
            OR UPPER(COALESCE(o.payment_method,'')) IN ('COD','CASH','CASH_ON_DELIVERY')
          )
      `).bind(commissionPercent,store.id).first(),
      env.DB.prepare(`
        SELECT
          COALESCE(SUM(CASE WHEN UPPER(status) IN ('PENDING','APPROVED','PAID','PROCESSING')
            THEN amount_paise ELSE 0 END),0) AS payout_reserved_paise,
          COALESCE(SUM(CASE WHEN UPPER(status)='PAID' THEN amount_paise ELSE 0 END),0) AS payout_paid_paise,
          COUNT(CASE WHEN UPPER(status)='PAID' THEN 1 END) AS payout_paid_count,
          COUNT(CASE WHEN UPPER(status) IN ('PENDING','APPROVED','PROCESSING') THEN 1 END) AS payout_pending_count,
          COUNT(CASE WHEN UPPER(status)='REJECTED' THEN 1 END) AS payout_rejected_count
        FROM store_payouts WHERE store_id=?
      `).bind(store.id).first()
    ]);
    const ledger = (ordersResult.results || []).map(order => {
      const delivered = String(order.status).toLowerCase() === "delivered";
      const paymentSettled = ["paid","verified","completed"].includes(String(order.payment_status || "").toLowerCase());
      const eligible = delivered && paymentSettled;
      const grossAmount = eligible ? Math.max(0, Number(order.subtotal_paise || 0) - Number(order.discount_paise || 0)) : 0;
      const orderCommissionPercent = commissionForOrder(order);
      const commissionAmount = Math.round(grossAmount * orderCommissionPercent / 100);
      const pendingPayment = calculatePendingStorePayment(order, orderCommissionPercent);
      return {
        orderId: order.id, storeId: store.id, storeName: store.name,
        orderStatus: String(order.status || "").toUpperCase(),
        paymentStatus: String(order.payment_status || "").toUpperCase(),
        ledgerStatus: classifyStoreEarningsLedgerStatus(order),
        grossAmount, commissionPercentage: orderCommissionPercent,
        commissionAmount, storeEarning: Math.max(0, grossAmount - commissionAmount),
        commissionRuleSource: "GLOBAL", commissionDeducted: eligible,
        pendingGrossAmount: pendingPayment.pendingGrossAmount,
        pendingCommissionAmount: pendingPayment.pendingCommissionAmount,
        pendingStoreEarning: pendingPayment.pendingStoreEarning,
        pendingPaymentReason: pendingPayment.pendingPaymentReason,
        createdAt: order.created_at, updatedAt: order.updated_at
      };
    });
    const payouts = payoutsResult.results || [];
    const lifetimeTotals = lifetimeTotalsResult || {};
    const payoutTotals = payoutTotalsResult || {};
    const pendingCodTotals = pendingCodTotalsResult || {};
    const pendingCodGross = Math.max(0,Number(pendingCodTotals.pending_cod_gross_amount_paise||0));
    const pendingCodCommission = Math.min(
      pendingCodGross,
      Math.max(0,Number(pendingCodTotals.pending_cod_commission_amount_paise||0))
    );
    const pendingCodStoreEarning = Math.max(0,pendingCodGross-pendingCodCommission);
    const gross = Math.max(0,Number(lifetimeTotals.gross_amount_paise||0));
    const commission = Math.max(0,Number(lifetimeTotals.commission_amount_paise||0));
    const storeEarning = Math.max(0,gross-commission);
    const reservedPayouts = Math.max(0,Number(payoutTotals.payout_reserved_paise||0));
    const paidPayouts = Math.max(0,Number(payoutTotals.payout_paid_paise||0));
    return response({
      success:true, commissionRules:{globalCommissionPercent:commissionPercent,globalRuleEnabled:true,allowLossMakingProducts:false},
      ledger, payouts,
      totals:{
        basis:"LIFETIME_D1_SETTLED_DELIVERIES",
        totalOrderCount:Number(lifetimeTotals.total_order_count||0),
        inProgressOrderCount:Number(lifetimeTotals.in_progress_order_count||0),
        pendingPaymentOrderCount:Number(lifetimeTotals.pending_payment_order_count||0),
        pendingCodOrderCount:Number(pendingCodTotals.pending_cod_order_count||0),
        pendingCodGrossAmountPaise:pendingCodGross,
        pendingCodCommissionAmountPaise:pendingCodCommission,
        pendingCodStoreEarningPaise:pendingCodStoreEarning,
        reversedOrderCount:Number(lifetimeTotals.reversed_order_count||0),
        deliveredOrderCount:Number(lifetimeTotals.delivered_order_count||0),
        grossAmountPaise:gross,
        commissionAmountPaise:commission,
        storeEarningPaise:storeEarning,
        payoutPaidPaise:paidPayouts,
        payoutReservedPaise:reservedPayouts,
        payoutPaidCount:Number(payoutTotals.payout_paid_count||0),
        payoutPendingCount:Number(payoutTotals.payout_pending_count||0),
        payoutRejectedCount:Number(payoutTotals.payout_rejected_count||0),
        availablePaise:Math.max(0,storeEarning-reservedPayouts),
        ledgerRowsReturned:ledger.length,
        ledgerRowsLimit:500
      }
    });
  } catch {
    return response({ success:false, message:"Could not load Store earnings" },500);
  }
}

// STORE: PAYOUT REQUESTS
if (url.pathname === "/api/store/payouts" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;
  const store = await env.DB.prepare("SELECT id,name,phone,upi_id FROM stores WHERE owner_id=? LIMIT 1").bind(authResult.user.id).first();
  if (!store) return response({success:false,message:"Store profile not found"},404);
  const result = await env.DB.prepare("SELECT id,store_id,amount_paise,status,payment_reference,payment_mode,admin_note,created_at,updated_at,paid_at FROM store_payouts WHERE store_id=? ORDER BY created_at DESC LIMIT 200").bind(store.id).all();
  return response({success:true,payouts:(result.results||[]).map(p=>({...p,store_name:store.name,store_phone:store.phone,store_upi_id:store.upi_id}))});
}
if (url.pathname === "/api/store/payouts" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;
  try {
    const body = await request.json();
    const amountPaise = Number.isSafeInteger(Number(body.amount_paise))
      ? Number(body.amount_paise)
      : Math.round(Number(body.amount || 0) * 100);
    if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0) {
      return response({success:false,message:"Payout amount must be positive and valid"},400);
    }
    const store = await env.DB.prepare("SELECT id,status,approved,suspended,upi_id FROM stores WHERE owner_id=? LIMIT 1").bind(authResult.user.id).first();
    if (!store) return response({success:false,message:"Store profile not found"},404);
    if (store.status !== "active" || Number(store.approved)!==1 || Number(store.suspended)===1) {
      return response({success:false,message:"Only an approved active Store can request payout"},403);
    }
    if (!String(store.upi_id||"").trim()) return response({success:false,message:"Add a Store UPI ID before requesting payout"},400);
    const settingsRow = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path='admin/settings' LIMIT 1").first();
    let settings = {};
    try { settings = settingsRow?.value_json ? JSON.parse(settingsRow.value_json) : {}; } catch {}
    let payoutLimits;
    try {
      payoutLimits = resolveStorePayoutLimits(settings);
    } catch {
      return response({success:false,message:"Store payout limits are invalid in Admin settings. Correct them before accepting payout requests."},503);
    }
    if (amountPaise < payoutLimits.minPayoutPaise || amountPaise > payoutLimits.maxPayoutPaise) {
      return response({
        success:false,
        code:"STORE_PAYOUT_LIMIT",
        message:`Store payout amount must be between ₹${(payoutLimits.minPayoutPaise/100).toFixed(2)} and ₹${(payoutLimits.maxPayoutPaise/100).toFixed(2)}`,
        min_paise:payoutLimits.minPayoutPaise,
        max_paise:payoutLimits.maxPayoutPaise
      },400);
    }
    const commissionPercent = Math.max(0, Math.min(100, Number(settings.commissionPercent ?? 5)));
    const commissionHistory = (Array.isArray(settings.commissionHistory) ? settings.commissionHistory : [])
      .map(entry => ({
        effectiveAt: Number(entry?.effectiveAt),
        commissionPercent: Math.max(0, Math.min(100, Number(entry?.commissionPercent)))
      }))
      .filter(entry => Number.isFinite(entry.effectiveAt) && Number.isFinite(entry.commissionPercent))
      .sort((a, b) => a.effectiveAt - b.effectiveAt);
    const rateChanges = commissionHistory.slice(1).reverse();
    const rateExpression = commissionHistory.length
      ? `CASE ${rateChanges.map(() => "WHEN julianday(created_at) >= julianday(?) THEN ?").join(" ")} ELSE ? END`
      : "?";
    const rateParams = commissionHistory.length
      ? [
          ...rateChanges.flatMap(entry => [new Date(entry.effectiveAt).toISOString(), entry.commissionPercent]),
          commissionHistory[0].commissionPercent
        ]
      : [commissionPercent];
    const id = crypto.randomUUID(), now = new Date().toISOString();
    const inserted = await env.DB.prepare(`
      INSERT INTO store_payouts
      (id,store_id,amount_paise,status,payment_reference,payment_mode,admin_note,created_by,created_at,updated_at)
      SELECT ?,?,?, 'PENDING','', 'UPI', '', ?, ?, ?
      WHERE ? <=
        COALESCE((SELECT SUM(MAX(0, subtotal_paise-discount_paise) - ROUND(MAX(0, subtotal_paise-discount_paise) * (${rateExpression})/100.0))
          FROM orders WHERE store_id=? AND LOWER(status)='delivered' AND LOWER(payment_status) IN ('paid','verified','completed')),0)
        - COALESCE((SELECT SUM(amount_paise) FROM store_payouts
          WHERE store_id=? AND UPPER(status) IN ('PENDING','APPROVED','PAID','PROCESSING')),0)
      AND NOT EXISTS(
        SELECT 1 FROM store_payouts
        WHERE store_id=? AND UPPER(status) IN ('PENDING','APPROVED','PROCESSING')
      )
    `).bind(id,store.id,amountPaise,authResult.user.id,now,now,amountPaise,...rateParams,store.id,store.id,store.id).run();
    if (inserted.meta.changes !== 1) {
      const activeRequest = await env.DB.prepare(
        "SELECT id FROM store_payouts WHERE store_id=? AND UPPER(status) IN ('PENDING','APPROVED','PROCESSING') LIMIT 1"
      ).bind(store.id).first();
      if (activeRequest) return response({success:false,code:"STORE_PAYOUT_ALREADY_PENDING",message:"A Store payout request is already pending Admin review."},409);
      return response({success:false,message:"Requested amount exceeds your available settled earnings"},409);
    }
    return response({success:true,payoutId:id,status:"PENDING",amount_paise:amountPaise,message:"Payout request sent to Admin"});
  } catch {
    return response({success:false,message:"Could not submit Store payout request"},500);
  }
}

// STORE: OPEN/CLOSED STATUS
if (url.pathname === "/api/store/open-status" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;
  try {
    const body = await request.json();
    const isOpen = body.is_open === true || body.is_open === 1;
    const store = await env.DB.prepare("SELECT id, status, approved, suspended, hours FROM stores WHERE owner_id = ? LIMIT 1").bind(authResult.user.id).first();
    if (!store) return response({ success: false, message: "Store profile not found" }, 404);
    if (store.status !== "active" || Number(store.approved) !== 1 || Number(store.suspended) === 1) {
      return response({ success: false, message: "Store must be approved and active before opening" }, 403);
    }
    const now = new Date().toISOString();
    const settingsPath = "store/" + store.id + "/profile_settings";
    const settingsRow = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1").bind(settingsPath).first();
    let previousSettings = {};
    try { previousSettings = settingsRow?.value_json ? JSON.parse(settingsRow.value_json) : {}; } catch {}
    const overrideUntil = getStoreStatusOverrideExpiry(store.hours, isOpen, Date.now());
    const nextSettings = {
      ...previousSettings,
      manualStoreStatusOverride:overrideUntil ? (isOpen ? "OPEN" : "CLOSED") : null,
      manualStoreStatusOverrideUntil:overrideUntil
    };
    await env.DB.batch([
      env.DB.prepare("UPDATE stores SET is_open = ?, updated_at = ? WHERE id = ? AND owner_id = ?")
        .bind(isOpen ? 1 : 0, now, store.id, authResult.user.id),
      env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at")
        .bind(settingsPath,JSON.stringify(nextSettings),authResult.user.id,now,now)
    ]);
    return response({ success: true, is_open: isOpen, manual_override_until:overrideUntil });
  } catch {
    return response({ success: false, message: "Could not update store availability" }, 500);
  }
}

// STORE: ORDER STATUS TRANSITIONS (accept and start preparation only)
if (url.pathname === "/api/store/orders/status" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;
  try {
    const body = await request.json();
    const orderId = String(body.order_id || "").trim();
    const nextStatus = String(body.status || "").trim().toLowerCase();
    if (!orderId || !["confirmed", "preparing"].includes(nextStatus)) {
      return response({ success: false, message: "Valid order ID and status required" }, 400);
    }
    const store = await env.DB.prepare("SELECT id,status,approved,suspended FROM stores WHERE owner_id = ? LIMIT 1").bind(authResult.user.id).first();
    if (!store) return response({ success: false, message: "Store profile not found" }, 404);
    if (store.status !== "active" || Number(store.approved) !== 1 || Number(store.suspended) === 1) return response({ success:false,message:"Only an approved active Store can update orders" },403);
    const order = await env.DB.prepare("SELECT id,status,pickup_code_hash,cancellation_locked FROM orders WHERE id=? AND store_id=? LIMIT 1").bind(orderId, store.id).first();
    if (!order) return response({ success: false, message: "Order not found" }, 404);
    if (Number(order.cancellation_locked || 0) === 1) return response({ success: false, message: "This order is locked by Admin and cannot be accepted or prepared by the Store" }, 409);
    const allowed = (order.status === "placed" && nextStatus === "confirmed") ||
      (order.status === "confirmed" && nextStatus === "preparing");
    if (!allowed) return response({ success: false, message: "Invalid order transition", current_status: order.status }, 409);
    const now = new Date().toISOString();
    const eventId = crypto.randomUUID();
    // Store acceptance issues the one-time code immediately. Only its hash is
    // stored on the order; the encrypted envelope allows Store/Rider retrieval
    // under their own role-specific authorization and geofence checks.
    const issuePickupCode = nextStatus === "confirmed" && !order.pickup_code_hash;
    const pickupCode = issuePickupCode
      ? String(crypto.getRandomValues(new Uint32Array(1))[0] % 9000 + 1000)
      : null;
    const pickupCodeHash = pickupCode ? await sha256Hex(pickupCode) : null;
    const pickupEnvelope = pickupCode
      ? await encryptPickupCode(env.JWT_SECRET, orderId, pickupCode)
      : null;
    const statements = [
      env.DB.prepare("UPDATE orders SET status=?,pickup_code_hash=CASE WHEN ?=1 THEN ? ELSE pickup_code_hash END,updated_at=? WHERE id=? AND store_id=? AND status=? AND COALESCE(cancellation_locked,0)=0")
        .bind(nextStatus, issuePickupCode ? 1 : 0, pickupCodeHash, now, orderId, store.id, order.status),
      env.DB.prepare(`
        INSERT INTO order_events (id, order_id, actor_id, old_status, new_status, note, created_at)
        SELECT ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (
          SELECT 1 FROM orders WHERE id = ? AND store_id = ? AND status = ? AND updated_at = ? AND COALESCE(cancellation_locked,0)=0
        )
      `).bind(eventId, orderId, authResult.user.id, order.status, nextStatus,
        issuePickupCode ? "Store accepted order and issued encrypted one-time pickup code" : "Store updated order status",
        now, orderId, store.id, nextStatus, now)
    ];
    if (pickupEnvelope) {
      statements.push(env.DB.prepare(
        "INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) " +
        "SELECT ?,?,?,?,? WHERE EXISTS (" +
        "SELECT 1 FROM orders WHERE id=? AND store_id=? AND status='confirmed' AND pickup_code_hash=? AND updated_at=?) " +
        "ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at"
      ).bind("pickup_codes/" + orderId, JSON.stringify(pickupEnvelope), authResult.user.id, now, now,
        orderId, store.id, pickupCodeHash, now));
    }
    const results = await env.DB.batch(statements);
    if (Number(results[0]?.meta?.changes || 0) !== 1 ||
        Number(results[1]?.meta?.changes || 0) !== 1 ||
        (pickupEnvelope && Number(results[2]?.meta?.changes || 0) !== 1)) {
      return response({ success: false, message: "Order changed; refresh and retry" }, 409);
    }
    const dispatchResult = await dispatchUnassignedOrders(env);
    const assignment = await env.DB.prepare(
      "SELECT o.rider_id,o.rider_accepted_at,u.name AS rider_name,u.phone AS rider_phone " +
      "FROM orders o LEFT JOIN users u ON u.id=o.rider_id WHERE o.id=? AND o.store_id=? LIMIT 1"
    ).bind(orderId, store.id).first();
    return response({
      success: true,
      order_id: orderId,
      status: nextStatus,
      pickup_code: pickupCode,
      rider: assignment?.rider_id ? {
        id: assignment.rider_id,
        name: assignment.rider_name || "Assigned Rider",
        phone: assignment.rider_phone || "",
        accepted: !!assignment.rider_accepted_at
      } : null,
      autoAssignedCount: dispatchResult.assignedCount
    });
  } catch {
    return response({ success: false, message: "Could not update order status; no partial change was committed" }, 500);
  }
}

// STORE: REJECT ORDER BEFORE PICKUP ONLY
if (url.pathname === "/api/store/orders/reject" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;
  try {
    const body = await request.json();
    const orderId = String(body.order_id || "").trim();
    const reason = String(body.reason || "Rejected by store").trim().slice(0, 500);
    if (!orderId) return response({ success: false, message: "Order ID required" }, 400);
    const store = await env.DB.prepare("SELECT id,status,approved,suspended FROM stores WHERE owner_id = ? LIMIT 1").bind(authResult.user.id).first();
    if (!store) return response({ success: false, message: "Store profile not found" }, 404);
    if (store.status !== "active" || Number(store.approved) !== 1 || Number(store.suspended) === 1) return response({ success:false,message:"Only an approved active Store can reject orders" },403);
    const order = await env.DB.prepare("SELECT id,customer_id,status,cancellation_locked,cancelled_by,cancel_reason FROM orders WHERE id=? AND store_id=? LIMIT 1").bind(orderId, store.id).first();
    if (!order) return response({ success: false, message: "Order not found" }, 404);
    // The first request may have committed even when the Store app lost its HTTP
    // response. A repeated reject by the same Store must be safe and idempotent:
    // return success without restoring stock or writing a second order event.
    if (String(order.status || "").toLowerCase() === "cancelled" &&
        String(order.cancelled_by || "").toLowerCase() === "store") {
      return response({
        success: true,
        order_id: orderId,
        status: "cancelled",
        already_rejected: true,
        inventoryRestored: true,
        cancel_reason: order.cancel_reason || ""
      });
    }
    if (Number(order.cancellation_locked) === 1 || !["placed", "confirmed", "preparing"].includes(String(order.status || "").toLowerCase())) {
      return response({ success: false, message: "Order can no longer be rejected by the store" }, 409);
    }
    const now = new Date().toISOString();
    const eventId = crypto.randomUUID();
    const results = await env.DB.batch([
      env.DB.prepare("UPDATE orders SET status='cancelled',cancelled_by='store',cancel_reason=?,updated_at=? WHERE id=? AND store_id=? AND status=? AND cancellation_locked=0")
        .bind(reason, now, orderId, store.id, order.status),
      env.DB.prepare(`
        INSERT INTO order_events (id,order_id,actor_id,old_status,new_status,note,created_at)
        SELECT ?,?,?,?,'cancelled',?,?
        WHERE EXISTS (SELECT 1 FROM orders WHERE id=? AND store_id=? AND status='cancelled' AND cancelled_by='store' AND cancel_reason=? AND updated_at=?)
      `).bind(eventId, orderId, authResult.user.id, order.status, reason, now, orderId, store.id, reason, now),
      env.DB.prepare(`
        UPDATE products
        SET stock = stock + COALESCE((SELECT SUM(oi.quantity) FROM order_items oi WHERE oi.order_id=? AND oi.product_id=products.id),0),
            updated_at=?
        WHERE store_id=? AND EXISTS (SELECT 1 FROM order_events WHERE id=?)
      `).bind(orderId, now, store.id, eventId),
      // Fail the D1 batch if any order item cannot be mapped back to this Store's
      // product catalog. Otherwise rejection would cancel the order but lose stock.
      env.DB.prepare(`
        INSERT INTO payments(id,order_id,gateway,amount_paise)
        SELECT 'STORE_REJECT_STOCK_GUARD',NULL,NULL,NULL
        WHERE EXISTS (SELECT 1 FROM order_events WHERE id=?)
          AND (
            (SELECT COUNT(DISTINCT p.id)
             FROM products p
             JOIN order_items oi ON oi.product_id=p.id
             WHERE oi.order_id=? AND p.store_id=?) !=
            (SELECT COUNT(DISTINCT product_id) FROM order_items WHERE order_id=?)
          )
      `).bind(eventId,orderId,store.id,orderId),
      env.DB.prepare("DELETE FROM admin_documents WHERE path=? AND NOT EXISTS (SELECT 1 FROM orders WHERE customer_id=? AND LOWER(status) NOT IN ('cancelled','rejected'))")
        .bind("customer_first_order_fee_claims/" + order.customer_id, order.customer_id)
    ]);
    if (results[0]?.meta?.changes !== 1 || results[1]?.meta?.changes !== 1) {
      return response({ success: false, message: "Order changed; refresh and retry" }, 409);
    }
    return response({ success: true, order_id: orderId, status: "cancelled", inventoryRestored: true });
  } catch {
    return response({ success: false, message: "Could not reject order" }, 500);
  }
}

// ADMIN: HERO BANNER IMAGE UPLOAD TO PRIVATE R2 STORAGE
if (url.pathname === "/api/admin/cms-images/hero" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) return roleError;

  try {
    if (!env.MEDIA) return response({ success: false, message: "Hero image storage is not configured" }, 503);
    const contentLength = Number(request.headers.get("Content-Length") || 0);
    if (contentLength > 1500000) {
      return response({ success: false, message: "Compressed hero banner image must be 1 MB or smaller" }, 413);
    }

    const body = await request.json();
    const image = decodeHeroBannerDataUrl(body.data_url);
    const imageId = crypto.randomUUID();
    const key = "banners/hero/" + imageId + "." + image.extension;

    await env.MEDIA.put(key, image.bytes, {
      httpMetadata: {
        contentType: image.mime,
        cacheControl: "public, max-age=31536000, immutable"
      },
      customMetadata: {
        imageType: "hero-banner",
        uploadedBy: String(authResult.user.id),
        createdAt: new Date().toISOString()
      }
    });

    return response({
      success: true,
      image_key: key,
      image_url: new URL("/api/cms-images/hero/" + imageId + "." + image.extension, url.origin).toString()
    }, 201);
  } catch (error) {
    const message = String(error?.message || error);
    if (/Only JPEG|must be 1 MB|contents do not match/i.test(message)) {
      return response({ success: false, message }, 400);
    }
    console.warn("ADMIN_HERO_BANNER_R2_UPLOAD_FAILED", message.slice(0, 180));
    return response({ success: false, message: "Hero banner upload failed" }, 500);
  }
}

// PUBLIC: SERVE ONLY VALIDATED HERO BANNER OBJECTS FROM THE PRIVATE R2 BUCKET
if (url.pathname.startsWith("/api/cms-images/hero/") && request.method === "GET") {
  const key = getHeroBannerObjectKey(url.pathname);
  if (!key) return new Response("Invalid hero image key", { status: 400 });
  if (!env.MEDIA) return new Response("Hero image storage is not configured", { status: 503 });

  try {
    const object = await env.MEDIA.get(key);
    if (!object) return new Response("Hero image not found", { status: 404 });

    const extension = key.split(".").pop().toLowerCase();
    const mimeByExtension = { jpg: "image/jpeg", png: "image/png", webp: "image/webp" };
    const headers = new Headers();
    if (typeof object.writeHttpMetadata === "function") object.writeHttpMetadata(headers);
    headers.set("Content-Type", object.httpMetadata?.contentType || mimeByExtension[extension]);
    headers.set("Content-Length", String(object.size));
    headers.set("Cache-Control", object.httpMetadata?.cacheControl || "public, max-age=31536000, immutable");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Access-Control-Allow-Origin", "*");
    headers.set("Cross-Origin-Resource-Policy", "cross-origin");
    return new Response(object.body, { status: 200, headers });
  } catch (error) {
    console.warn("ADMIN_HERO_BANNER_R2_READ_FAILED", String(error?.message || error).slice(0, 160));
    return new Response("Hero image could not be loaded", { status: 500 });
  }
}

// STORE: PRODUCT IMAGE UPLOAD + PRIVATE R2 OBJECT STORAGE
if (url.pathname === "/api/store/images" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;

  try {
    if (!env.MEDIA) return response({ success: false, message: "Product image storage is not configured" }, 503);
    const store = await env.DB.prepare(
      "SELECT id FROM stores WHERE owner_id = ? AND status = 'active' AND approved = 1 AND suspended = 0 LIMIT 1"
    ).bind(authResult.user.id).first();
    if (!store) return response({ success: false, message: "Approved active Store not found" }, 403);

    const body = await request.json();
    const dataUrl = String(body.data_url || "");
    const match = dataUrl.match(/^data:image\/(jpeg|jpg|png|webp);base64,([A-Za-z0-9+/=]+)$/i);
    if (!match) return response({ success: false, message: "Only JPEG, PNG or WebP product images are supported" }, 400);

    const mime = match[1].toLowerCase() === "jpg" ? "jpeg" : match[1].toLowerCase();
    const encoded = match[2];
    if (encoded.length > 700000) return response({ success: false, message: "Compressed product image must be 512 KB or smaller" }, 413);
    const binary = atob(encoded);
    if (!binary.length || binary.length > 524288) return response({ success: false, message: "Compressed product image must be 512 KB or smaller" }, 413);
    const bytes = Uint8Array.from(binary, char => char.charCodeAt(0));
    const extension = mime === "jpeg" ? "jpg" : mime;
    const imageId = crypto.randomUUID();
    const key = "products/" + String(store.id) + "/" + imageId + "." + extension;

    await env.MEDIA.put(key, bytes, {
      httpMetadata: {
        contentType: "image/" + mime,
        cacheControl: "public, max-age=31536000, immutable"
      },
      customMetadata: {
        storeId: String(store.id),
        ownerId: String(authResult.user.id),
        createdAt: new Date().toISOString()
      }
    });

    return response({
      success: true,
      image_key: key,
      image_url: new URL("/api/product-images/" + key, url.origin).toString()
    }, 201);
  } catch (error) {
    console.warn("PRODUCT_IMAGE_R2_UPLOAD_FAILED", String(error?.message || error).slice(0, 180));
    return response({ success: false, message: "Product image upload failed" }, 500);
  }
}

// Backward compatibility for product image URLs saved before the D1 image route was standardized.
// Older products already store /api/images/{imageId}; keep those URLs working without rewriting product rows.
if (url.pathname.startsWith("/api/images/") && request.method === "GET") {
  const legacyId = url.pathname.slice("/api/images/".length);
  if (!/^[A-Fa-f0-9-]{36}$/.test(legacyId)) {
    return new Response("Invalid image id", { status: 400 });
  }
  try {
    const row = await env.DB.prepare(
      "SELECT content_type, data, byte_length FROM product_images WHERE id = ? LIMIT 1"
    ).bind(legacyId).first();
    if (!row || !row.data) return new Response("Image not found", { status: 404 });
    const bytes = row.data instanceof ArrayBuffer
      ? new Uint8Array(row.data)
      : new Uint8Array(row.data);
    const headers = new Headers();
    headers.set("Content-Type", row.content_type || "application/octet-stream");
    headers.set("Content-Length", String(bytes.byteLength));
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Access-Control-Allow-Origin", "*");
    return new Response(bytes, { status: 200, headers });
  } catch (error) {
    return new Response("Image delivery failed", { status: 500 });
  }
}

if (url.pathname.startsWith("/api/product-images/") && request.method === "GET") {
  const key = url.pathname.slice("/api/product-images/".length);
  const keyMatch = key.match(/^products\/([A-Za-z0-9_-]+)\/([A-Fa-f0-9-]+)\.(jpg|png|webp)$/i);
  if (!keyMatch || key.includes("..")) return new Response("Invalid image key", { status: 400 });

  try {
    // New catalog images are served from R2. The bucket stays private; this
    // Worker route is the public read path for already-published product photos.
    if (env.MEDIA) {
      const object = await env.MEDIA.get(key);
      if (object) {
        const headers = new Headers();
        if (typeof object.writeHttpMetadata === "function") object.writeHttpMetadata(headers);
        const mimeByExtension = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
        headers.set("Content-Type", object.httpMetadata?.contentType || mimeByExtension[keyMatch[3].toLowerCase()] || "application/octet-stream");
        headers.set("Content-Length", String(object.size));
        headers.set("Cache-Control", object.httpMetadata?.cacheControl || "public, max-age=31536000, immutable");
        headers.set("X-Content-Type-Options", "nosniff");
        headers.set("Access-Control-Allow-Origin", "*");
        return new Response(object.body, { status: 200, headers });
      }
    }

    // Backward compatibility: product records created before R2 still resolve
    // from their existing D1 BLOB rows. No existing image keys are rewritten.
    await env.DB.prepare(
      "CREATE TABLE IF NOT EXISTS product_images (id TEXT PRIMARY KEY, store_id TEXT NOT NULL, owner_id TEXT NOT NULL, content_type TEXT NOT NULL, data BLOB NOT NULL, byte_length INTEGER NOT NULL, created_at TEXT NOT NULL)"
    ).run();
    const row = await env.DB.prepare(
      "SELECT content_type, data, byte_length FROM product_images WHERE id = ? AND store_id = ? LIMIT 1"
    ).bind(keyMatch[2], keyMatch[1]).first();
    if (!row || !row.data) return new Response("Image not found", { status: 404 });

    const bytes = row.data instanceof ArrayBuffer ? new Uint8Array(row.data) : new Uint8Array(row.data);
    const headers = new Headers();
    headers.set("Content-Type", row.content_type || "application/octet-stream");
    headers.set("Content-Length", String(bytes.byteLength));
    headers.set("Cache-Control", "public, max-age=31536000, immutable");
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Access-Control-Allow-Origin", "*");
    return new Response(bytes, { status: 200, headers });
  } catch (error) {
    console.warn("PRODUCT_IMAGE_READ_FAILED", String(error?.message || error).slice(0, 180));
    return new Response("Image delivery failed", { status: 500 });
  }
}

// STORE: PRODUCT MANAGEMENT
const productPath = url.pathname;
const productPrefix = "/api/store/products";

if (
  productPath === productPrefix ||
  productPath.startsWith(productPrefix + "/")
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;

  try {
    // INVENTORY-ONLY UPDATE: authenticated, single D1 write; never round-trip product description or price.
    if (productPath === productPrefix + "/inventory" && request.method === "POST") {
      const body = await request.json().catch(() => ({}));
      const productId = String(body.product_id || "").trim();
      const hasStock = Object.prototype.hasOwnProperty.call(body, "stock");
      const hasAvailability = Object.prototype.hasOwnProperty.call(body, "available");
      const stock = Number(body.stock);
      if (!productId || productId.length > 128 || (!hasStock && !hasAvailability) ||
          (hasStock && (!Number.isSafeInteger(stock) || stock < 0 || stock > 1000000)) ||
          (hasAvailability && typeof body.available !== "boolean")) {
        return response({success:false,message:"Valid product, stock or availability required"},400);
      }
      const ownerId = authResult.user.id;
      let result;
      if (hasStock && hasAvailability) {
        result = await env.DB.prepare("UPDATE products SET stock=?,available=?,updated_at=? WHERE id=? AND store_id=(SELECT id FROM stores WHERE owner_id=? AND status='active' AND approved=1 AND suspended=0 LIMIT 1) AND active=1")
          .bind(stock,body.available?1:0,new Date().toISOString(),productId,ownerId).run();
      } else if (hasStock) {
        result = await env.DB.prepare("UPDATE products SET stock=?,updated_at=? WHERE id=? AND store_id=(SELECT id FROM stores WHERE owner_id=? AND status='active' AND approved=1 AND suspended=0 LIMIT 1) AND active=1")
          .bind(stock,new Date().toISOString(),productId,ownerId).run();
      } else {
        result = await env.DB.prepare("UPDATE products SET available=?,updated_at=? WHERE id=? AND store_id=(SELECT id FROM stores WHERE owner_id=? AND status='active' AND approved=1 AND suspended=0 LIMIT 1) AND active=1")
          .bind(body.available?1:0,new Date().toISOString(),productId,ownerId).run();
      }
      if (Number(result.meta?.changes || 0) !== 1) {
        return response({success:false,message:"Product not found in this store"},404);
      }
      return response({success:true,productId,stock:hasStock?stock:undefined,available:hasAvailability?body.available:undefined});
    }

    const store = await env.DB.prepare(
      "SELECT id FROM stores WHERE owner_id = ? AND status = 'active' AND approved = 1 AND suspended = 0 LIMIT 1"
    ).bind(authResult.user.id).first();

    if (!store) {
      return response({
        success: false,
        message: "Active store not found"
      }, 404);
    }

    // GET: LIST STORE PRODUCTS
    if (productPath === productPrefix && request.method === "GET") {
      const result = await env.DB.prepare(`
        SELECT id, name, description, price_paise, mrp_paise, discount_percent,
               category, search_keywords, stock, image_key, active, available,
               admin_approved, approval_status, rejection_reason, created_at, updated_at,
               CASE WHEN available=1 AND stock>0 THEN 1 ELSE 0 END AS in_stock
        FROM products
        WHERE store_id = ? AND active = 1
        ORDER BY created_at DESC
      `).bind(store.id).all();

      return response({
        success: true,
        products: result.results
      });
    }

    // POST: ADD PRODUCT
    if (productPath === productPrefix && request.method === "POST") {
      const body = await request.json();

      const name = String(body.name || "").trim();
      const description = String(body.description || "").trim();
      const price = Number(body.price);
      const stock = Number(body.stock);
      const imageKey = String(body.image_key || "").trim();
      const mrp = Number(body.mrp ?? price);
      const category = String(body.category || "").trim().slice(0, 100);
      const searchKeywords = String(body.search_keywords || "").trim().slice(0, 500);
      const discountPercent = Number(body.discount_percent || 0);

      if (
        !name || name.length > 150 ||
        !Number.isFinite(price) || price <= 0 ||
        !Number.isFinite(mrp) || mrp < price ||
        !Number.isInteger(stock) || stock < 0 ||
        !Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100 ||
        description.length > 240 ||
        imageKey.length > 500
      ) {
        return response({
          success: false,
          message: "Valid name, price, MRP, discount and stock required"
        }, 400);
      }

      const requestId = String(body.request_id || "").trim();
      if (requestId && !/^[A-Za-z0-9_-]{16,64}$/.test(requestId)) {
        return response({ success: false, message: "Invalid product create request ID" }, 400);
      }

      const calculatedDiscountPercent = mrp > price ? Math.round(((mrp - price) / mrp) * 100) : 0;
      const id = crypto.randomUUID();
      const pricePaise = Math.round(price * 100);
      const createdAt = new Date().toISOString();

      if (requestId) {
        // Idempotent create: the first request inserts the product and its key in
        // the same D1 batch. Replays with the same Store/key cannot insert again.
        await env.DB.batch([
          env.DB.prepare(`
            INSERT OR IGNORE INTO store_product_create_requests
            (store_id, request_id, product_id, created_at)
            VALUES (?, ?, ?, ?)
          `).bind(store.id, requestId, id, createdAt),
          env.DB.prepare(`
            INSERT INTO products
            (id, store_id, name, description, price_paise, mrp_paise, discount_percent,
             category, search_keywords, stock, image_key, active, available, admin_approved, approval_status)
            SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 0, 'PENDING'
            WHERE EXISTS (
              SELECT 1 FROM store_product_create_requests
              WHERE store_id = ? AND request_id = ? AND product_id = ?
            )
          `).bind(
            id, store.id, name, description,
            pricePaise, Math.round(mrp * 100), calculatedDiscountPercent,
            category, searchKeywords, stock, imageKey || null,
            store.id, requestId, id
          )
        ]);

        const savedRequest = await env.DB.prepare(
          "SELECT product_id FROM store_product_create_requests WHERE store_id = ? AND request_id = ? LIMIT 1"
        ).bind(store.id, requestId).first();
        if (!savedRequest?.product_id) {
          throw new Error("Product create idempotency record was not saved");
        }
        const duplicate = String(savedRequest.product_id) !== id;
        return response({
          success: true,
          message: duplicate ? "Product was already added" : "Product added successfully",
          productId: savedRequest.product_id,
          duplicate
        }, duplicate ? 200 : 201);
      }

      // Compatibility path for older Store app versions that do not send a request ID.
      await env.DB.prepare(`
        INSERT INTO products
        (id, store_id, name, description, price_paise, mrp_paise, discount_percent,
         category, search_keywords, stock, image_key, active, available, admin_approved, approval_status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 0, 'PENDING')
      `).bind(
        id, store.id, name, description,
        pricePaise, Math.round(mrp * 100), calculatedDiscountPercent,
        category, searchKeywords, stock, imageKey || null
      ).run();

      return response({
        success: true,
        message: "Product added successfully",
        productId: id,
        duplicate: false
      }, 201);
    }

    const productId = productPath.slice(productPrefix.length + 1);

    if (!productId || productId.includes("/")) {
      return response({
        success: false,
        message: "Invalid product ID"
      }, 400);
    }

    // PUT: UPDATE PRODUCT
    if (request.method === "PUT") {
      const body = await request.json();

      const name = String(body.name || "").trim();
      const description = String(body.description || "").trim();
      const price = Number(body.price);
      const stock = Number(body.stock);
      const imageKey = String(body.image_key || "").trim();
      const mrp = Number(body.mrp ?? price);
      const category = String(body.category || "").trim().slice(0, 100);
      const searchKeywords = String(body.search_keywords || "").trim().slice(0, 500);
      const discountPercent = Number(body.discount_percent || 0);
      const hasAvailability = Object.prototype.hasOwnProperty.call(body, "available") && body.available !== null;
      // Stock-only edits must not silently re-enable a product that the store paused.
      const available = !hasAvailability ? null :
        (body.available === false || body.available === 0 || String(body.available).toLowerCase() === "false" ? 0 : 1);

      if (
        !name || name.length > 150 ||
        !Number.isFinite(price) || price <= 0 ||
        !Number.isFinite(mrp) || mrp < price ||
        !Number.isInteger(stock) || stock < 0 ||
        !Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100 ||
        description.length > 240 ||
        imageKey.length > 500
      ) {
        return response({
          success: false,
          message: "Valid name, price, MRP, discount and stock required"
        }, 400);
      }

      const calculatedDiscountPercent = mrp > price ? Math.round(((mrp - price) / mrp) * 100) : 0;
      const result = await env.DB.prepare(`
        UPDATE products
        SET name = ?, description = ?, price_paise = ?, mrp_paise = ?,
            discount_percent = ?, category = ?, search_keywords = ?,
            stock = ?, image_key = ?, available = COALESCE(?, available), updated_at = ?
        WHERE id = ? AND store_id = ? AND active = 1
      `).bind(
        name, description, Math.round(price * 100), Math.round(mrp * 100),
        calculatedDiscountPercent, category, searchKeywords,
        stock, imageKey || null, available, new Date().toISOString(), productId, store.id
      ).run();

      if (result.meta.changes === 0) {
        return response({
          success: false,
          message: "Product not found"
        }, 404);
      }

      return response({
        success: true,
        message: "Product updated successfully"
      });
    }

    // DELETE: DEACTIVATE PRODUCT
    if (request.method === "DELETE") {
      const result = await env.DB.prepare(`
        UPDATE products
        SET active = 0
        WHERE id = ? AND store_id = ? AND active = 1
      `).bind(productId, store.id).run();

      if (result.meta.changes === 0) {
        return response({
          success: false,
          message: "Product not found"
        }, 404);
      }

      return response({
        success: true,
        message: "Product deactivated successfully"
      });
    }

    return response({
      success: false,
      message: "Method not allowed"
    }, 405);

  } catch (error) {
    return response({
      success: false,
      message: "Product operation failed"
    }, 500);
  }
}

// CUSTOMER: CREATE ORDER
if (
  url.pathname === "/api/orders" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["customer"]);
  if (roleError) return roleError;

  try {
    const body = await request.json();

    const storeId = String(body.store_id || "").trim();
    const items = body.items;
    const deliveryLatitude = Number(body.delivery_latitude);
    const deliveryLongitude = Number(body.delivery_longitude);

    if (
      !storeId ||
      !Array.isArray(items) ||
      items.length === 0 ||
      items.length > 30
    ) {
      return response({
        success: false,
        message: "Valid store ID and order items required"
      }, 400);
    }
if (
  !Number.isFinite(deliveryLatitude) ||
  !Number.isFinite(deliveryLongitude) ||
  deliveryLatitude < -90 ||
  deliveryLatitude > 90 ||
  deliveryLongitude < -180 ||
  deliveryLongitude > 180
) {
  return response({
    success: false,
    message: "Valid delivery location is required"
  }, 400);
}

    // Verify active store
    const store = await env.DB.prepare(`
      SELECT id FROM stores
      WHERE id = ? AND status = 'active'
      LIMIT 1
    `).bind(storeId).first();

    if (!store) {
      return response({
        success: false,
        message: "Store not found or inactive"
      }, 404);
    }

    // Combine duplicate product IDs
    const quantities = new Map();

    for (const item of items) {
      const productId = String(item.product_id || "").trim();
      const quantity = Number(item.quantity);

      if (
        !productId ||
        !Number.isInteger(quantity) ||
        quantity < 1 ||
        quantity > 100
      ) {
        return response({
          success: false,
          message: "Invalid product ID or quantity"
        }, 400);
      }

      quantities.set(
        productId,
        (quantities.get(productId) || 0) + quantity
      );
    }

    const orderItems = [];
    let subtotalPaise = 0;

    // Read trusted prices from database
    for (const [productId, quantity] of quantities) {
      const product = await env.DB.prepare(`
        SELECT id, name, price_paise, stock
        FROM products
        WHERE id = ?
          AND store_id = ?
          AND active = 1
        LIMIT 1
      `).bind(productId, storeId).first();

      if (!product) {
        return response({
          success: false,
          message: "Product not found or inactive",
          productId
        }, 404);
      }

      if (product.stock < quantity) {
        return response({
          success: false,
          message: "Insufficient product stock",
          product: product.name,
          availableStock: product.stock
        }, 409);
      }

      const lineTotal = product.price_paise * quantity;

      if (!Number.isSafeInteger(lineTotal)) {
        return response({
          success: false,
          message: "Invalid product price"
        }, 400);
      }

      subtotalPaise += lineTotal;

      orderItems.push({
        productId: product.id,
        name: product.name,
        quantity,
        unitPrice: product.price_paise
      });
    }

    if (!Number.isSafeInteger(subtotalPaise)) {
      return response({
        success: false,
        message: "Order total is invalid"
      }, 400);
    }

    // Delivery fee: temporarily zero
    const deliveryFeePaise = 0;
    const totalPaise = subtotalPaise + deliveryFeePaise;

    const orderId = crypto.randomUUID();
    const now = new Date().toISOString();

    const statements = [];

    statements.push(env.DB.prepare(`
      INSERT INTO orders (
        id, customer_id, store_id, rider_id,
        status, subtotal_paise, delivery_fee_paise,
        total_paise, payment_status, payment_method,
        pickup_code_hash, delivery_latitude, delivery_longitude, created_at, updated_at
      )
      VALUES (?, ?, ?, NULL, 'pending', ?, ?, ?, 'pending', NULL, NULL, ?, ?, ?, ?)
    `).bind(
      orderId,
      authResult.user.id,
      storeId,
      subtotalPaise,
      deliveryFeePaise,
      totalPaise,
      deliveryLatitude,
      deliveryLongitude,
      now,
      now
    ));

    for (const item of orderItems) {
      statements.push(env.DB.prepare(`
        INSERT INTO order_items (
          id, order_id, product_id,
          product_name, quantity, unit_price_paise
        )
        VALUES (?, ?, ?, ?, ?, ?)
      `).bind(
        crypto.randomUUID(),
        orderId,
        item.productId,
        item.name,
        item.quantity,
        item.unitPrice
      ));
    }

    // Save order and all items in one D1 batch
    await env.DB.batch(statements);

    return response({
      success: true,
      message: "Order created successfully",
      order: {
        id: orderId,
        status: "pending",
        subtotal_paise: subtotalPaise,
        delivery_fee_paise: deliveryFeePaise,
        total_paise: totalPaise,
        payment_status: "pending",
        items: orderItems
      }
    }, 201);

  } catch (error) {
    return response({
      success: false,
      message: "Order creation failed"
    }, 500);
  }
}

// CUSTOMER: ORDER HISTORY
if (
  url.pathname === "/api/orders" &&
  request.method === "GET"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["customer"]);
  if (roleError) return roleError;

  try {
    const result = await env.DB.prepare(`
      SELECT
        id,
        store_id,
        status,
        subtotal_paise,
        delivery_fee_paise,
        total_paise,
        payment_status,
        payment_method,
        created_at,
        updated_at
      FROM orders
      WHERE customer_id = ?
      ORDER BY created_at DESC
      LIMIT 50
    `).bind(authResult.user.id).all();

    const orders = [];

    for (const order of result.results || []) {
      const itemResult = await env.DB.prepare(`
        SELECT
          product_id,
          product_name,
          quantity,
          unit_price_paise
        FROM order_items
        WHERE order_id = ?
      `).bind(order.id).all();

      orders.push({
        ...order,
        items: itemResult.results || []
      });
    }

    return response({
      success: true,
      count: orders.length,
      orders
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not fetch order history"
    }, 500);
  }
}

// STORE: VIEW OWN ORDERS
if (
  url.pathname === "/api/store/orders" &&
  request.method === "GET"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;

  try {
    const store = await env.DB.prepare(`
      SELECT id
      FROM stores
      WHERE owner_id = ?
      LIMIT 1
    `).bind(authResult.user.id).first();

    if (!store) {
      return response({
        success: false,
        message: "Store profile not found"
      }, 404);
    }

    const cursorParam = url.searchParams.get("cursor");
    if (cursorParam !== null) {
      const cursor = Number(cursorParam);
      if (!Number.isSafeInteger(cursor) || cursor < 0) {
        return response({ success:false, message:"Invalid order cursor" }, 400);
      }

      const eventResult = await env.DB.prepare(`
        SELECT id,order_id,is_deleted
        FROM order_change_events
        WHERE scope=? AND id>?
        ORDER BY id ASC
        LIMIT 200
      `).bind(store.id,cursor).all();
      const eventRows = eventResult.results || [];
      if (eventRows.length === 0) {
        return response({success:true,not_modified:true,is_delta:true,cursor,count:0,orders:[],removed_order_ids:[]});
      }

      const nextCursor = Number(eventRows[eventRows.length - 1].id || cursor);
      const latestByOrderId = new Map();
      for (const event of eventRows) {
        const orderId = String(event.order_id || "");
        if (!orderId) continue;
        latestByOrderId.set(orderId, Number(event.is_deleted || 0) === 1);
      }

      const changedIds = [...latestByOrderId.entries()]
        .filter(([,deleted]) => !deleted)
        .map(([orderId]) => orderId);
      const removedIds = [...latestByOrderId.entries()]
        .filter(([,deleted]) => deleted)
        .map(([orderId]) => orderId);
      let orderRows = [];
      if (changedIds.length > 0) {
        const placeholders = changedIds.map(() => "?").join(",");
        const changedResult = await env.DB.prepare(`
          SELECT
            o.id,o.batch_group_id,
            (SELECT COUNT(*) FROM orders sibling
              WHERE COALESCE(NULLIF(sibling.batch_group_id,''),sibling.id)=COALESCE(NULLIF(o.batch_group_id,''),o.id)
                AND LOWER(sibling.status) NOT IN ('cancelled','rejected')) AS checkout_store_count,
            o.customer_id,o.rider_id,o.rider_accepted_at,
            ru.name AS rider_name,ru.phone AS rider_phone,
            o.pickup_code_hash,o.pickup_verified_at,o.cancellation_locked,o.status,
            o.subtotal_paise,o.delivery_fee_paise,o.total_paise,o.payment_status,o.payment_method,
            o.customer_address,o.customer_phone,o.delivery_latitude,o.delivery_longitude,
            o.cancel_reason,o.cancelled_by,o.created_at,o.updated_at
          FROM orders o
          LEFT JOIN users ru ON ru.id=o.rider_id
          WHERE o.store_id=? AND o.id IN (SELECT value FROM json_each(?))
          ORDER BY o.created_at DESC
        `).bind(store.id,JSON.stringify(changedIds)).all();
        orderRows = changedResult.results || [];
      }

      const presentIds = new Set(orderRows.map(order => String(order.id || "")));
      for (const orderId of changedIds) {
        if (!presentIds.has(orderId) && !removedIds.includes(orderId)) removedIds.push(orderId);
      }

      const itemsByOrderId = new Map();
      const itemQueries = [];
      for (let offset = 0; offset < orderRows.length; offset += 50) {
        const ids = orderRows.slice(offset,offset + 50).map(order => String(order.id || "")).filter(Boolean);
        if (!ids.length) continue;
        const placeholders = ids.map(() => "?").join(",");
        itemQueries.push(env.DB.prepare(`
          SELECT order_id,product_id,product_name,quantity,unit_price_paise
          FROM order_items WHERE order_id IN (${placeholders})
        `).bind(...ids).all());
      }
      const itemResults = await Promise.all(itemQueries);
      for (const itemResult of itemResults) {
        for (const item of itemResult.results || []) {
          const orderId = String(item.order_id || "");
          if (!orderId) continue;
          const items = itemsByOrderId.get(orderId) || [];
          items.push({
            product_id:item.product_id,
            product_name:item.product_name,
            quantity:item.quantity,
            unit_price_paise:item.unit_price_paise
          });
          itemsByOrderId.set(orderId,items);
        }
      }

      const pickupCodesByOrderId = new Map();
      for (let offset = 0; offset < orderRows.length; offset += 8) {
        await Promise.all(orderRows.slice(offset,offset + 8).map(async order => {
          const pickupCode = await ensureStorePickupCode(env,order,store.id,authResult.user.id);
          pickupCodesByOrderId.set(order.id,pickupCode);
        }));
      }

      const orders = orderRows.map(order => {
        const pickupCode = pickupCodesByOrderId.get(order.id) ?? null;
        const { pickup_code_hash:_pickupCodeHash, ...storeOrder } = order;
        return {
          ...storeOrder,
          rider_accepted:!!order.rider_accepted_at,
          pickup_code:pickupCode,
          items:itemsByOrderId.get(order.id) || []
        };
      });

      return response({
        success:true,
        not_modified:false,
        is_delta:true,
        cursor:nextCursor,
        count:orders.length,
        orders,
        removed_order_ids:removedIds
      });
    }

    const snapshotCursorRow = await env.DB.prepare(
      "SELECT COALESCE(MAX(id),0) AS cursor FROM order_change_events WHERE scope=?"
    ).bind(store.id).first();
    const snapshotCursor = Number(snapshotCursorRow?.cursor || 0);

    // Cheap change token: each order INSERT/UPDATE/DELETE increments a per-Store
    // version row. The fast two-second poll returns early when no order changed.
    const versionRow = await env.DB.prepare(
      "SELECT version FROM store_order_versions WHERE store_id=? LIMIT 1"
    ).bind(store.id).first();
    const orderVersion = Number(versionRow?.version || 0);
    const sinceParam = url.searchParams.get("since");
    if (sinceParam !== null && sinceParam !== "") {
      const sinceVersion = Number(sinceParam);
      if (Number.isSafeInteger(sinceVersion) && sinceVersion === orderVersion) {
        return response({
          success: true,
          not_modified: true,
          version: orderVersion,
          count: 0,
          orders: []
        });
      }
    }

    const result = await env.DB.prepare(`
      SELECT
        o.id,
        o.batch_group_id,
        (SELECT COUNT(*) FROM orders sibling WHERE COALESCE(NULLIF(sibling.batch_group_id,''),sibling.id)=COALESCE(NULLIF(o.batch_group_id,''),o.id) AND LOWER(sibling.status) NOT IN ('cancelled','rejected')) AS checkout_store_count,
        o.customer_id,
        o.rider_id,
        o.rider_accepted_at,
        ru.name AS rider_name,
        ru.phone AS rider_phone,
        o.pickup_code_hash,
        o.pickup_verified_at,
        o.cancellation_locked,
        o.status,
        o.subtotal_paise,
        o.delivery_fee_paise,
        o.total_paise,
        o.payment_status,
        o.payment_method,
        o.customer_address,
        o.customer_phone,
        o.delivery_latitude,
        o.delivery_longitude,
        o.cancel_reason,
        o.cancelled_by,
        o.created_at,
        o.updated_at
      FROM orders o
      LEFT JOIN users ru ON ru.id=o.rider_id
      WHERE o.store_id = ?
      ORDER BY o.created_at DESC
      LIMIT 100
    `).bind(store.id).all();

    const orderRows = result.results || [];
    const itemsByOrderId = new Map();

    // Fetch order items in bounded batches instead of one D1 round-trip per order.
    // At the 100-order page limit this is at most two queries, run concurrently.
    const itemBatchSize = 50;
    const itemQueries = [];
    for (let offset = 0; offset < orderRows.length; offset += itemBatchSize) {
      const orderIdBatch = orderRows.slice(offset, offset + itemBatchSize)
        .map(order => String(order.id || ""))
        .filter(Boolean);
      if (orderIdBatch.length === 0) continue;
      const placeholders = orderIdBatch.map(() => "?").join(",");
      itemQueries.push(
        env.DB.prepare(`
          SELECT order_id, product_id, product_name, quantity, unit_price_paise
          FROM order_items
          WHERE order_id IN (${placeholders})
        `).bind(...orderIdBatch).all()
      );
    }

    const itemQueryResults = await Promise.all(itemQueries);
    for (const itemQueryResult of itemQueryResults) {
      for (const item of itemQueryResult.results || []) {
        const orderId = String(item.order_id || "");
        if (!orderId) continue;
        const items = itemsByOrderId.get(orderId) || [];
        items.push({
          product_id: item.product_id,
          product_name: item.product_name,
          quantity: item.quantity,
          unit_price_paise: item.unit_price_paise
        });
        itemsByOrderId.set(orderId, items);
      }
    }

    // Keep D1 pickup-code work bounded. The original ownership, order-state,
    // cancellation-lock and encrypted-code checks remain inside ensureStorePickupCode.
    const pickupCodesByOrderId = new Map();
    const pickupCodeConcurrency = 8;
    for (let offset = 0; offset < orderRows.length; offset += pickupCodeConcurrency) {
      const orderBatch = orderRows.slice(offset, offset + pickupCodeConcurrency);
      await Promise.all(orderBatch.map(async order => {
        const pickupCode = await ensureStorePickupCode(env, order, store.id, authResult.user.id);
        pickupCodesByOrderId.set(order.id, pickupCode);
      }));
    }

    const orders = orderRows.map(order => {
      const pickupCode = pickupCodesByOrderId.get(order.id) ?? null;
      const { pickup_code_hash: _pickupCodeHash, ...storeOrder } = order;
      return {
        ...storeOrder,
        rider_accepted: !!order.rider_accepted_at,
        pickup_code: pickupCode,
        items: itemsByOrderId.get(order.id) || []
      };
    });

    return response({
      success: true,
      not_modified: false,
      is_delta: false,
      version: orderVersion,
      cursor: snapshotCursor,
      count: orders.length,
      orders
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not fetch store orders"
    }, 500);
  }
}

 // STORE: MARK ORDER READY FOR PICKUP
if (
  url.pathname === "/api/store/orders/ready-for-pickup" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["store"]);
  if (roleError) return roleError;

  try {
    const body = await request.json().catch(() => ({}));
    const orderId = String(body.order_id || body.orderId || "").trim();
    if (!orderId) return response({ success: false, message: "Order ID is required" }, 400);

    const store = await env.DB.prepare(
      "SELECT id,status,approved,suspended FROM stores WHERE owner_id = ? LIMIT 1"
    ).bind(authResult.user.id).first();
    if (!store) return response({ success: false, message: "Store profile not found" }, 404);
    if (store.status !== "active" || Number(store.approved) !== 1 || Number(store.suspended) === 1) return response({ success:false,message:"Only an approved active Store can mark orders ready for pickup" },403);

    const order = await env.DB.prepare(
      "SELECT id,rider_id,status,pickup_code_hash,pickup_verified_at,cancellation_locked FROM orders WHERE id=? AND store_id=? LIMIT 1"
    ).bind(orderId, store.id).first();
    if (!order) return response({ success: false, message: "Order not found" }, 404);

    const currentStatus = String(order.status || "").toLowerCase();
    const isInitialIssue = ["confirmed", "preparing"].includes(currentStatus);
    const isReissue = currentStatus === "ready_for_pickup" &&
      order.pickup_verified_at == null &&
      Number(order.cancellation_locked || 0) === 0;
    if (!isInitialIssue && !isReissue) {
      return response({
        success: false,
        message: "Only confirmed/preparing orders can be marked ready, and a pickup code can only be reissued before Rider pickup verification",
        current_status: currentStatus
      }, 409);
    }

    const now = new Date().toISOString();
    let pickupCode = null;
    let pickupCodeHash = order.pickup_code_hash || null;
    let pickupEnvelope = null;
    const existingEncryptedCode = !isReissue && pickupCodeHash
      ? await getEncryptedPickupCode(env, orderId, pickupCodeHash)
      : null;
    if (isReissue || !pickupCodeHash || !existingEncryptedCode) {
      pickupCode = String(crypto.getRandomValues(new Uint32Array(1))[0] % 9000 + 1000);
      pickupCodeHash = await sha256Hex(pickupCode);
      pickupEnvelope = await encryptPickupCode(env.JWT_SECRET, orderId, pickupCode);
    }

    // Update the one-time hash and audit event together. A retry after a lost response
    // issues a fresh code and invalidates the previous one; no plaintext code is stored.
    const statements = [
      env.DB.prepare(`
        UPDATE orders
        SET status='ready_for_pickup',
            pickup_code_hash=?,
            pickup_verified_at=NULL,
            cancellation_locked=0,
            updated_at=?
        WHERE id=? AND store_id=? AND status=? AND pickup_code_hash IS ?
          AND (
            status IN ('confirmed','preparing')
            OR (status='ready_for_pickup' AND pickup_verified_at IS NULL AND cancellation_locked=0)
          )
      `).bind(pickupCodeHash, now, orderId, store.id, currentStatus, order.pickup_code_hash),
      env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise,status) SELECT 'PICKUP_GUARD',NULL,NULL,NULL,NULL WHERE changes()!=1"),
      env.DB.prepare(`
        INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at)
        VALUES(?,?,?,?,?,?,?)
      `).bind(
        crypto.randomUUID(), orderId, authResult.user.id, currentStatus, "ready_for_pickup",
        isReissue ? "Store reissued random pickup code; previous code invalidated" : "Store marked order ready for pickup",
        now
      ),
      env.DB.prepare("DELETE FROM admin_documents WHERE path=?").bind(
        "pickup_code_attempts/" + orderId
      )
    ];
    if (pickupEnvelope) {
      statements.push(env.DB.prepare(
        "INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) " +
        "SELECT ?,?,?,?,? WHERE EXISTS (" +
        "SELECT 1 FROM orders WHERE id=? AND store_id=? AND status='ready_for_pickup' AND pickup_code_hash=? AND updated_at=?) " +
        "ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at"
      ).bind("pickup_codes/" + orderId, JSON.stringify(pickupEnvelope), authResult.user.id, now, now,
        orderId, store.id, pickupCodeHash, now));
    }

    try {
      await env.DB.batch(statements);
    } catch (error) {
      return response({ success: false, message: "Order changed during pickup-code issue. Refresh and retry." }, 409);
    }

    const dispatchResult = await dispatchUnassignedOrders(env);
    const visiblePickupCode = pickupCode || await getEncryptedPickupCode(env, orderId, pickupCodeHash);
    if (!visiblePickupCode) return response({ success: false, message: "Pickup code could not be recovered securely. Reissue it and retry." }, 500);
    return response({
      success: true,
      autoAssignedCount: dispatchResult.assignedCount,
      message: isReissue ? "New pickup code issued. Previous code is now invalid." : "Order marked Ready for Pickup",
      order_id: orderId,
      status: "ready_for_pickup",
      pickup_code: visiblePickupCode,
      reissued: isReissue
    });
  } catch (error) {
    return response({ success: false, message: "Could not issue Store pickup code" }, 500);
  }
}

// RIDER: VERIFY STORE-ISSUED RANDOM PICKUP CODE.
// Only the SHA-256 hash is stored. Successful verification permanently locks rider cancellation.
if (
  url.pathname === "/api/rider/verify-pickup" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  const accessError = await checkRiderOperationalAccess(authResult.user, env);
  if (accessError) return accessError;

  try {
    const body = await request.json().catch(() => ({}));
    const orderId = String(body.order_id || "").trim();
    const pickupCode = String(body.pickup_code || body.pickupCode || "").trim();
    if (!orderId || !/^\d{4}$/.test(pickupCode)) {
      return response({ success: false, message: "Valid order ID and 4-digit Store pickup code required" }, 400);
    }

    const order = await env.DB.prepare(
      "SELECT o.id,o.store_id,o.rider_id,o.status,o.pickup_code_hash,o.rider_accepted_at," +
      "s.latitude AS store_latitude,s.longitude AS store_longitude," +
      "u.current_latitude AS rider_current_latitude,u.current_longitude AS rider_current_longitude," +
      "rp.last_seen AS gps_last_seen,rp.gps_accuracy " +
      "FROM orders o JOIN stores s ON s.id=o.store_id " +
      "JOIN users u ON u.id=o.rider_id AND u.role='rider' " +
      "LEFT JOIN rider_profiles rp ON rp.rider_id=u.id " +
      "WHERE o.id=? AND o.rider_id=? LIMIT 1"
    ).bind(orderId, authResult.user.id).first();
    if (!order) return response({ success: false, message: "Order is not assigned to your rider account" }, 403);
    if (!order.rider_accepted_at) return response({ success: false, message: "Accept this assigned order before pickup" }, 409);
    if (order.status !== "ready_for_pickup") {
      return response({ success: false, message: "Store has not marked this order Ready for Pickup", current_status: order.status }, 409);
    }
    if (!isRiderAtStoreForPickup(order)) {
      return response({ success: false, code: "RIDER_NOT_AT_STORE", message: "Reach within 150 metres of the Store with a fresh GPS fix (accuracy 50m or better) before revealing or verifying the pickup code." }, 403);
    }
    if (!order.pickup_code_hash) return response({ success: false, message: "Store pickup code is unavailable or already used" }, 409);

    const nowMs = Date.now();
    const attemptPath = "pickup_code_attempts/" + orderId;
    const attemptRow = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind(attemptPath).first();
    let attemptState = {};
    try { attemptState = attemptRow?.value_json ? JSON.parse(attemptRow.value_json) : {}; } catch {}
    if (Number(attemptState.lockedUntil || 0) > nowMs) {
      return response({ success: false, code: "PICKUP_CODE_LOCKED", message: "Pickup code locked for 5 minutes after repeated incorrect attempts. Ask Store to reissue the code if needed." }, 429);
    }

    const hashBuffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pickupCode));
    const submittedHash = Array.from(new Uint8Array(hashBuffer))
      .map(value => value.toString(16).padStart(2, "0")).join("");
    if (submittedHash !== order.pickup_code_hash) {
      await env.DB.prepare(`
        INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(path) DO UPDATE SET
          value_json=CASE
            WHEN COALESCE(CAST(json_extract(admin_documents.value_json,'$.lockedUntil') AS INTEGER),0)>? THEN admin_documents.value_json
            WHEN COALESCE(CAST(json_extract(admin_documents.value_json,'$.lockedUntil') AS INTEGER),0)>0 THEN '{"failures":1,"lockedUntil":0}'
            WHEN COALESCE(CAST(json_extract(admin_documents.value_json,'$.failures') AS INTEGER),0)>=4 THEN json_object('failures',5,'lockedUntil',?)
            ELSE json_object('failures',COALESCE(CAST(json_extract(admin_documents.value_json,'$.failures') AS INTEGER),0)+1,'lockedUntil',0)
          END,
          updated_by=excluded.updated_by,updated_at=excluded.updated_at
      `).bind(
        attemptPath, JSON.stringify({ failures: 1, lockedUntil: 0 }), authResult.user.id,
        new Date(nowMs).toISOString(), new Date(nowMs).toISOString(), nowMs, nowMs + 300000
      ).run();
      const updatedAttempt = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind(attemptPath).first();
      let updatedState = {};
      try { updatedState = updatedAttempt?.value_json ? JSON.parse(updatedAttempt.value_json) : {}; } catch {}
      if (Number(updatedState.lockedUntil || 0) > nowMs) {
        return response({ success: false, code: "PICKUP_CODE_LOCKED", message: "5 incorrect pickup-code attempts. Locked for 5 minutes." }, 429);
      }
      return response({ success: false, code: "PICKUP_CODE_INVALID", message: "Incorrect Store pickup code" }, 403);
    }

    const now = new Date().toISOString();
    const deliveryOtpExpiry = new Date(nowMs + 24 * 60 * 60 * 1000).toISOString();
    try {
      await env.DB.batch([
        env.DB.prepare(`
          UPDATE orders
          SET status='picked_up',
              pickup_code_hash=NULL,
              pickup_verified_at=?,
              cancellation_locked=1,
              delivery_otp_expires_at=?,
              updated_at=?
          WHERE id=? AND rider_id=? AND status='ready_for_pickup'
            AND pickup_code_hash=? AND cancellation_locked=0
        `).bind(now, deliveryOtpExpiry, now, orderId, authResult.user.id, order.pickup_code_hash),
        env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise,status) SELECT 'PICKUP_VERIFY_GUARD',NULL,NULL,NULL,NULL WHERE changes()!=1"),
        env.DB.prepare(`
          INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at)
          VALUES(?,?,?,?,?,?,?)
        `).bind(
          crypto.randomUUID(), orderId, authResult.user.id,
          "ready_for_pickup", "picked_up", "Random Store pickup code verified by Rider", now
        ),
        env.DB.prepare("DELETE FROM admin_documents WHERE path=?").bind(attemptPath),
        env.DB.prepare("DELETE FROM admin_documents WHERE path=?").bind("pickup_codes/" + orderId)
      ]);
    } catch (error) {
      return response({ success: false, message: "Pickup verification state changed. Refresh and retry." }, 409);
    }

    return response({
      success: true,
      message: "Pickup verified successfully. Rider cancellation is now locked.",
      order_id: orderId,
      status: "picked_up",
      cancellation_locked: true
    });
  } catch (error) {
    return response({ success: false, message: "Could not verify Store pickup code" }, 500);
  }
}

// LEGACY RIDER: SINGLE-ORDER DELIVERY COMPLETION. Customer OTP is mandatory here too.
if (
  url.pathname === "/api/rider/complete-delivery" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  const accessError = await checkRiderOperationalAccess(authResult.user, env);
  if (accessError) return accessError;
  try {
    const body = await request.json().catch(() => ({}));
    const orderId = String(body.order_id || body.orderId || "").trim();
    const deliveryPin = String(body.delivery_pin || body.deliveryPin || "").trim();
    if (!orderId) return response({ success: false, message: "Order ID is required" }, 400);
    if (!/^\d{4}$/.test(deliveryPin)) return response({ success: false, message: "Customer 4-digit delivery PIN is required" }, 400);
    const order = await env.DB.prepare(
      "SELECT o.id,o.rider_id,o.status,o.batch_group_id,o.delivery_latitude,o.delivery_longitude,o.delivery_otp_hash,o.delivery_otp_expires_at,s.latitude AS store_lat,s.longitude AS store_lng FROM orders o JOIN stores s ON s.id=o.store_id WHERE o.id=?"
    ).bind(orderId).first();
    if (!order || order.rider_id !== authResult.user.id) return response({ success: false, message: "Order is not assigned to this rider" }, 403);
    if (!["picked_up", "out_for_delivery"].includes(String(order.status || "").toLowerCase())) return response({ success: false, message: "Order must be picked up before completion" }, 409);
    const expiresAt = Date.parse(order.delivery_otp_expires_at || "");
    const nowMs = Date.now();
    if (!order.delivery_otp_hash || !Number.isFinite(expiresAt) || nowMs > expiresAt) return response({ success: false, code: "DELIVERY_PIN_EXPIRED", message: "Customer delivery PIN is unavailable or expired. Contact Admin." }, 409);
    const attemptPath = "delivery_pin_attempts/" + authResult.user.id + "/" + (order.batch_group_id || orderId);
    const attemptRow = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind(attemptPath).first();
    let attemptState = {};
    try { attemptState = attemptRow?.value_json ? JSON.parse(attemptRow.value_json) : {}; } catch {}
    if (Number(attemptState.lockedUntil || 0) > nowMs) return response({ success: false, code: "DELIVERY_PIN_LOCKED", message: "Delivery PIN temporarily locked after repeated wrong attempts. Try again in 5 minutes." }, 429);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(deliveryPin));
    const hash = Array.from(new Uint8Array(digest)).map(v => v.toString(16).padStart(2, "0")).join("");
    if (hash !== String(order.delivery_otp_hash).toLowerCase()) {
      await env.DB.prepare(`INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(path) DO UPDATE SET
          value_json=CASE
            WHEN COALESCE(CAST(json_extract(admin_documents.value_json,'$.lockedUntil') AS INTEGER),0)>? THEN admin_documents.value_json
            WHEN COALESCE(CAST(json_extract(admin_documents.value_json,'$.lockedUntil') AS INTEGER),0)>0 THEN '{"failures":1,"lockedUntil":0}'
            WHEN COALESCE(CAST(json_extract(admin_documents.value_json,'$.failures') AS INTEGER),0)>=4 THEN json_object('failures',5,'lockedUntil',?)
            ELSE json_object('failures',COALESCE(CAST(json_extract(admin_documents.value_json,'$.failures') AS INTEGER),0)+1,'lockedUntil',0)
          END,
          updated_by=excluded.updated_by,updated_at=excluded.updated_at
      `).bind(attemptPath,JSON.stringify({failures:1,lockedUntil:0}),authResult.user.id,new Date(nowMs).toISOString(),new Date(nowMs).toISOString(),nowMs,nowMs+300000).run();
      const updatedAttempt = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind(attemptPath).first();
      let updatedState = {};
      try { updatedState = updatedAttempt?.value_json ? JSON.parse(updatedAttempt.value_json) : {}; } catch {}
      if (Number(updatedState.lockedUntil || 0) > nowMs) return response({ success: false, code: "DELIVERY_PIN_LOCKED", message: "5 wrong PIN attempts. Delivery PIN locked for 5 minutes." }, 429);
      return response({ success: false, code: "DELIVERY_PIN_INVALID", message: "Incorrect Customer delivery PIN" }, 403);
    }
    if (order.delivery_latitude == null || order.delivery_longitude == null || order.store_lat == null || order.store_lng == null) return response({ success: false, message: "Order delivery coordinates are missing; Admin must correct the order" }, 409);
    const config = await getRiderEarningConfig(env);
    const rad = value => value * Math.PI / 180;
    const dLat = rad(Number(order.delivery_latitude) - Number(order.store_lat));
    const dLon = rad(Number(order.delivery_longitude) - Number(order.store_lng));
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(Number(order.store_lat))) * Math.cos(rad(Number(order.delivery_latitude))) * Math.sin(dLon / 2) ** 2;
    const rawKm = 6371 * 2 * Math.atan2(Math.sqrt(h), Math.sqrt(1 - h));
    const km = rawKm * config.distanceRoadMultiplier;
    const extraKm = config.distanceEarningsEnabled ? Math.ceil(Math.max(0, km - config.includedKm)) : 0;
    const earning = config.minimumPaise + extraKm * config.extraPerKmPaise;
    const now = new Date().toISOString();
    try {
      await env.DB.batch([
        env.DB.prepare("UPDATE orders SET status='delivered',updated_at=?,distance_km=?,rider_earning_paise=?,delivery_otp_hash=NULL WHERE id=? AND rider_id=? AND status IN ('picked_up','out_for_delivery') AND delivery_otp_hash=? AND delivery_otp_expires_at>?").bind(now, km, earning, orderId, authResult.user.id, order.delivery_otp_hash, now),
        env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise,status) SELECT 'DELIVERY_GUARD',NULL,NULL,NULL,NULL WHERE changes()!=1"),
        env.DB.prepare("INSERT INTO delivery_earnings(id,rider_id,order_id,amount_paise,status,created_at) VALUES(?,?,?,?,'pending',?)").bind(crypto.randomUUID(), authResult.user.id, orderId, earning, now),
        env.DB.prepare("INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at) VALUES(?,?,?,?,?,?,?)").bind(crypto.randomUUID(), orderId, authResult.user.id, order.status, "delivered", "Customer delivery PIN verified by Rider", now),
        env.DB.prepare("UPDATE admin_documents SET value_json='{\"failures\":0,\"lockedUntil\":0}',updated_by=?,updated_at=? WHERE path=?").bind(authResult.user.id, now, attemptPath)
      ]);
    } catch (error) {
      return response({ success: false, message: "Delivery could not be completed; order state was not changed. Refresh and retry." }, 409);
    }
    return response({ success: true, order_id: orderId, status: "delivered", earningPaise: earning });
  } catch (error) {
    return response({ success: false, message: "Could not complete delivery" }, 500);
  }
}
// RIDER: UPDATE BASIC PROFILE DETAILS (Cloudflare D1)
if (url.pathname === "/api/rider/profile" && request.method === "PUT") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  try {
    const body = await request.json();
    const name = String(body.name || "").trim().slice(0, 80);
    const phone = String(body.phone || "").replace(/\D/g, "").slice(-10);
    const upiId = String(body.upi_id || "").trim().slice(0, 120);
    const vehicleType = String(body.vehicle_type || "").trim().slice(0, 40);
    const vehicleNumber = String(body.vehicle_number || "").trim().toUpperCase().slice(0, 24);
    if (!name || phone.length !== 10 || !upiId || !vehicleType) {
      return response({ success: false, message: "Name, valid 10-digit phone, UPI ID and vehicle type are required" }, 400);
    }
    const now = new Date().toISOString();
    await env.DB.batch([
      env.DB.prepare("UPDATE users SET name = ?, phone = ? WHERE id = ? AND role = 'rider'").bind(name, phone, authResult.user.id),
      env.DB.prepare("INSERT OR IGNORE INTO rider_profiles (rider_id) VALUES (?)").bind(authResult.user.id),
      env.DB.prepare("UPDATE rider_profiles SET vehicle_type = ?, vehicle_number = ?, upi_id = ?, updated_at = ? WHERE rider_id = ?").bind(vehicleType, vehicleNumber || null, upiId, now, authResult.user.id)
    ]);
    return response({ success: true, message: "Rider profile updated. It is now visible in Admin Panel." });
  } catch (error) {
    return response({ success: false, message: "Could not update rider profile" }, 500);
  }
}

// RIDER: GET OWN PROFILE (users + rider_profiles)
if (url.pathname === "/api/rider/profile" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;

  try {
    // Safe for older rider accounts created before rider_profiles existed.
    await env.DB.prepare(`
      INSERT OR IGNORE INTO rider_profiles (rider_id)
      VALUES (?)
    `).bind(authResult.user.id).run();

    const rider = await env.DB.prepare(`
      SELECT
        u.id,
        u.name,
        u.email,
        u.phone,
        u.role,
        u.status,
        u.created_at,
        u.current_latitude,
        u.current_longitude,
        rp.vehicle_type,
        rp.vehicle_number,
        rp.upi_id,
        rp.approved,
        rp.online,
        rp.suspended,
        rp.admin_note,
        rp.rating_avg,
        rp.rating_count,
        rp.kyc_status,
        rp.kyc_document_key,
        rp.created_at AS profile_created_at,
        rp.updated_at AS profile_updated_at
      FROM users u
      LEFT JOIN rider_profiles rp ON rp.rider_id = u.id
      WHERE u.id = ? AND u.role = 'rider'
      LIMIT 1
    `).bind(authResult.user.id).first();

    if (!rider) {
      return response({ success: false, message: "Rider profile not found" }, 404);
    }

    return response({ success: true, rider });
  } catch (error) {
    return response({ success: false, message: "Could not fetch rider profile" }, 500);
  }
}

// RIDER: LIST ONLY THIS RIDER'S ACTIVE ASSIGNED ORDERS
if (url.pathname === "/api/rider/orders" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  const accessError = await checkRiderOperationalAccess(authResult.user, env);
  if (accessError) return accessError;

  try {
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 50));
    const result = await env.DB.prepare(`
      SELECT o.id, o.customer_id, cu.name AS customer_name,
        cu.phone AS customer_phone, o.store_id, s.name AS store_name,
        s.address AS store_address, s.latitude AS store_latitude,
        s.longitude AS store_longitude, o.rider_id, o.status,
        o.subtotal_paise, o.delivery_fee_paise, o.total_paise,
        o.payment_status, o.payment_method, o.created_at, o.updated_at,
        o.delivery_latitude, o.delivery_longitude
      FROM orders o
      LEFT JOIN users cu ON cu.id = o.customer_id
      LEFT JOIN stores s ON s.id = o.store_id
      WHERE o.rider_id = ?
        AND LOWER(o.status) NOT IN ('delivered', 'cancelled')
      ORDER BY o.created_at DESC
      LIMIT ?
    `).bind(authResult.user.id, limit).all();

    const orders = [];
    for (const order of (result.results || [])) {
      const itemResult = await env.DB.prepare(`
        SELECT product_id, product_name AS name, quantity AS qty, unit_price_paise
        FROM order_items WHERE order_id = ?
      `).bind(order.id).all();
      orders.push({ ...order, items: itemResult.results || [] });
    }

    return response({ success: true, count: orders.length, orders });
  } catch (error) {
    return response({ success: false, message: "Could not fetch rider orders" }, 500);
  }
}

// RIDER: GET OWN EARNINGS ONLY
if (url.pathname === "/api/rider/earnings" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  const accessError = await checkRiderOperationalAccess(authResult.user, env);
  if (accessError) return accessError;

  try {
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 50));
    const result = await env.DB.prepare(`
      SELECT de.id, de.order_id, de.amount_paise, de.status, de.created_at,
        o.store_id, s.name AS store_name
      FROM delivery_earnings de
      LEFT JOIN orders o ON o.id = de.order_id
      LEFT JOIN stores s ON s.id = o.store_id
      WHERE de.rider_id = ?
      ORDER BY de.created_at DESC
      LIMIT ?
    `).bind(authResult.user.id, limit).all();

    const totals = await env.DB.prepare(`
      SELECT COALESCE(SUM(amount_paise), 0) AS total_paise,
        COALESCE(SUM(CASE WHEN LOWER(status) = 'pending' THEN amount_paise ELSE 0 END), 0) AS pending_paise,
        COALESCE(SUM(CASE WHEN LOWER(status) = 'paid' THEN amount_paise ELSE 0 END), 0) AS paid_paise,
        COUNT(*) AS delivery_count
      FROM delivery_earnings WHERE rider_id = ?
    `).bind(authResult.user.id).first();

    return response({
      success: true,
      totals: totals || { total_paise: 0, pending_paise: 0, paid_paise: 0, delivery_count: 0 },
      count: (result.results || []).length,
      earnings: result.results || []
    });
  } catch (error) {
    return response({ success: false, message: "Could not fetch rider earnings" }, 500);
  }
}

// RIDER: UPDATE LIVE LOCATION
if (
  url.pathname === "/api/rider/location" &&
  request.method === "POST"
) {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;

  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  const accessError = await checkRiderOperationalAccess(authResult.user, env);
  if (accessError) return accessError;

  try {
    const body = await request.json();
    const latitude = Number(body.latitude);
    const longitude = Number(body.longitude);

    if (
      !Number.isFinite(latitude) ||
      !Number.isFinite(longitude) ||
      latitude < -90 || latitude > 90 ||
      longitude < -180 || longitude > 180
    ) {
      return response({
        success: false,
        message: "Invalid GPS coordinates"
      }, 400);
    }

    await env.DB.prepare(`
      UPDATE users
      SET current_latitude = ?,
          current_longitude = ?
      WHERE id = ? AND role = 'rider'
    `).bind(
      latitude,
      longitude,
      authResult.user.id
    ).run();
    const seenAt = new Date().toISOString();
    await env.DB.prepare("UPDATE rider_profiles SET last_seen = ?, gps_accuracy = ?, updated_at = ? WHERE rider_id = ?").bind(seenAt, body.accuracy == null ? null : Number(body.accuracy), seenAt, authResult.user.id).run();
    await dispatchUnassignedOrders(env);

    return response({
      success: true,
      message: "Rider location updated"
    });

  } catch (error) {
    return response({
      success: false,
      message: "Could not update rider location"
    }, 500);
  }
}

    // PHASE 11: RIDER PAYOUT REQUESTS
    if (url.pathname === "/api/rider/payouts" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      const accessError = await checkRiderOperationalAccess(authResult.user, env);
      if (accessError) return accessError;
      try {
        if (request.method === "GET") {
          const [items,balance] = await Promise.all([
            env.DB.prepare("SELECT id,amount_paise,upi_id_snapshot,status,rider_note,admin_note,reviewed_at,paid_at,payment_reference,created_at,updated_at FROM rider_payout_requests WHERE rider_id=? ORDER BY created_at DESC LIMIT 100").bind(authResult.user.id).all(),
            env.DB.prepare(`
              SELECT COALESCE(SUM(MAX(0,de.amount_paise
                - COALESCE((SELECT SUM(a.amount_paise) FROM rider_payout_allocations a WHERE a.earning_id=de.id),0)
                - COALESCE((SELECT SUM(p.amount_paise) FROM rider_payout_allocation_parts p WHERE p.earning_id=de.id),0))),0) AS available_paise
              FROM delivery_earnings de
              WHERE de.rider_id=? AND de.status='pending'
            `).bind(authResult.user.id).first()
          ]);
          return response({success:true,payouts:items.results||[],available_paise:Number(balance?.available_paise||0)});
        }
        const body = await request.json().catch(() => ({}));
        const amountPaise = Number(body.amount_paise);
        const note = String(body.rider_note || "").trim();
        if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0 || note.length > 500) {
          return response({success:false,message:"A valid amount_paise and note up to 500 characters are required"},400);
        }
        const limits = await getRiderPaymentLimits(env);
        if (amountPaise < limits.minPayoutPaise || amountPaise > limits.maxPayoutPaise) {
          return response({
            success:false,
            code:"PAYOUT_LIMIT",
            message:`Payout amount must be between ₹${(limits.minPayoutPaise/100).toFixed(2)} and ₹${(limits.maxPayoutPaise/100).toFixed(2)}`,
            min_paise:limits.minPayoutPaise,
            max_paise:limits.maxPayoutPaise
          },400);
        }
        const [profile, suppliedUpi] = await Promise.all([
          env.DB.prepare("SELECT upi_id FROM rider_profiles WHERE rider_id=? LIMIT 1").bind(authResult.user.id).first(),
          Promise.resolve(String(body.riderUpiId || body.rider_upi_id || "").trim())
        ]);
        const upi = suppliedUpi || String(profile?.upi_id || "").trim();
        if (!upi || upi.length > 120 || !/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+$/.test(upi)) {
          return response({success:false,message:"Enter a valid receiving UPI ID in the payout request or rider profile"},409);
        }
        const eligible = await env.DB.prepare(`
          SELECT de.id,de.amount_paise,
            MAX(0,de.amount_paise
              - COALESCE((SELECT SUM(a.amount_paise) FROM rider_payout_allocations a WHERE a.earning_id=de.id),0)
              - COALESCE((SELECT SUM(p.amount_paise) FROM rider_payout_allocation_parts p WHERE p.earning_id=de.id),0)
            ) AS remaining_paise
          FROM delivery_earnings de
          WHERE de.rider_id=? AND de.status='pending'
            AND de.amount_paise >
              COALESCE((SELECT SUM(a.amount_paise) FROM rider_payout_allocations a WHERE a.earning_id=de.id),0)
              + COALESCE((SELECT SUM(p.amount_paise) FROM rider_payout_allocation_parts p WHERE p.earning_id=de.id),0)
          ORDER BY de.created_at ASC,de.id ASC
        `).bind(authResult.user.id).all();
        const selected = [];
        let total = 0;
        for (const row of eligible.results || []) {
          const remainingForEarning = Math.max(0,Number(row.remaining_paise||0));
          const allocate = Math.min(remainingForEarning,amountPaise-total);
          if (allocate > 0) {
            selected.push({id:row.id,amount_paise:allocate});
            total += allocate;
          }
          if (total === amountPaise) break;
        }
        if (total !== amountPaise || selected.length === 0) {
          const availablePaise = (eligible.results||[]).reduce((sum,row)=>sum+Math.max(0,Number(row.remaining_paise||0)),0);
          return response({success:false,code:"INSUFFICIENT_BALANCE",message:"Requested amount exceeds currently available unallocated earnings",available_paise:availablePaise},409);
        }
        const now = new Date().toISOString(), payoutId = crypto.randomUUID();
        const statements = [env.DB.prepare("INSERT INTO rider_payout_requests(id,rider_id,amount_paise,upi_id_snapshot,status,rider_note,created_at,updated_at) VALUES(?,?,?,?,'pending',?,?,?)").bind(payoutId,authResult.user.id,amountPaise,upi,note||null,now,now)];
        for (const earning of selected) {
          const allocationId = crypto.randomUUID();
          statements.push(env.DB.prepare(`
            INSERT INTO rider_payout_allocation_parts(id,payout_request_id,earning_id,amount_paise,created_at)
            SELECT ?,?,?,?,?
            WHERE EXISTS(
              SELECT 1 FROM delivery_earnings de
              WHERE de.id=? AND de.rider_id=? AND LOWER(de.status)='pending'
                AND ? <= de.amount_paise
                  - COALESCE((SELECT SUM(amount_paise) FROM rider_payout_allocations WHERE earning_id=de.id),0)
                  - COALESCE((SELECT SUM(amount_paise) FROM rider_payout_allocation_parts WHERE earning_id=de.id),0)
            )
          `).bind(allocationId,payoutId,earning.id,earning.amount_paise,now,earning.id,authResult.user.id,earning.amount_paise));
          statements.push(env.DB.prepare("INSERT INTO rider_payout_allocation_parts(id,payout_request_id,earning_id,amount_paise,created_at) SELECT ?,?,?,?,? WHERE changes()!=1").bind(allocationId,payoutId,earning.id,earning.amount_paise,now));
        }
        await env.DB.batch(statements);
        return response({success:true,message:"Payout request submitted for Admin review",payout_id:payoutId,amount_paise:amountPaise,allocated_earnings:selected.length},201);
      } catch (error) {
        return response({success:false,message:"Could not process payout request"},500);
      }
    }

    // PHASE 11: RIDER COD SETTLEMENT HISTORY / SUBMISSION
    if (url.pathname === "/api/rider/cod-settlements" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      const accessError = await checkRiderOperationalAccess(authResult.user, env);
      if (accessError) return accessError;
      try {
        if (request.method === "GET") {
          const result = await env.DB.prepare(`SELECT id, amount_paise, payment_reference, rider_note, status, admin_note, verified_at, created_at, updated_at FROM rider_cod_settlements WHERE rider_id = ? ORDER BY created_at DESC LIMIT 100`).bind(authResult.user.id).all();
          return response({ success: true, settlements: result.results || [] });
        }
        const body = await request.json();
        const amountPaise = Number(body.amount_paise);
        const reference = String(body.payment_reference || "").trim();
        const note = String(body.rider_note || "").trim();
        const isCash = note.toUpperCase() === "PHYSICAL_CASH_HANDOVER"
          || reference === "PHYSICAL-HANDOVER"
          || /^CASH-[0-9a-f]{16}$/i.test(reference);
        const validReference = isCash
          ? (reference === "PHYSICAL-HANDOVER" || /^CASH-[0-9a-f]{16}$/i.test(reference))
          : /^\d{12}$/.test(reference);
        if (!Number.isSafeInteger(amountPaise) || amountPaise <= 0 || note.length > 500 || !validReference) {
          return response({ success: false, message: "Enter a positive deposit amount and a valid 12-digit UTR or Office Cash handover reference" }, 400);
        }
        const limits = await getRiderPaymentLimits(env);
        const remainingRow = await env.DB.prepare(
          `SELECT ${riderCodRemainingBalanceSql()} AS remaining_paise`
        ).bind(authResult.user.id,authResult.user.id,authResult.user.id).first();
        const remainingPaise = Math.max(0,Number(remainingRow?.remaining_paise||0));
        const effectiveMinimumPaise = Math.min(limits.minCodPaise,remainingPaise);
        if (amountPaise > remainingPaise || amountPaise < effectiveMinimumPaise || amountPaise > limits.maxCodPaise) {
          return response({
            success:false,
            code:"COD_DEPOSIT_LIMIT",
            message:amountPaise > remainingPaise
              ? "Deposit exceeds the remaining verified COD cash collected"
              : (remainingPaise < limits.minCodPaise
                  ? "Deposit the full remaining COD cash balance"
                  : `COD deposit must be between ₹${(limits.minCodPaise/100).toFixed(2)} and ₹${(limits.maxCodPaise/100).toFixed(2)}`),
            remaining_paise:remainingPaise,
            min_paise:effectiveMinimumPaise,
            max_paise:limits.maxCodPaise
          },409);
        }
        const duplicate = await env.DB.prepare("SELECT id FROM rider_cod_settlements WHERE payment_reference = ? LIMIT 1").bind(reference).first();
        if (duplicate) return response({ success: false, message: "This payment reference has already been submitted" }, 409);
        const id = crypto.randomUUID();
        const now = new Date().toISOString();
        try {
          // Re-check remaining COD and create the pending reservation in one SQLite
          // statement. Concurrent requests with different UTRs cannot both reserve
          // the same delivered COD balance.
          const inserted = await env.DB.prepare(`
            INSERT INTO rider_cod_settlements
              (id, rider_id, amount_paise, payment_reference, rider_note, status, created_at, updated_at)
            SELECT ?, ?, ?, ?, ?, 'pending', ?, ?
            WHERE ? <= ${riderCodRemainingBalanceSql()}
          `).bind(
            id, authResult.user.id, amountPaise, reference,
            isCash ? "PHYSICAL_CASH_HANDOVER" : "UPI_TRANSFER",
            now, now, amountPaise,
            authResult.user.id, authResult.user.id, authResult.user.id
          ).run();
          if (Number(inserted.meta?.changes || 0) !== 1) {
            return response({
              success:false,
              code:"COD_BALANCE_CHANGED",
              message:"Available COD cash changed while this deposit was being submitted. Refresh the balance and try again."
            },409);
          }
        } catch (insertError) {
          const message = String(insertError?.message || insertError || "");
          if (message.includes("UNIQUE constraint failed")) {
            return response({ success: false, message: "This payment reference has already been submitted" }, 409);
          }
          throw insertError;
        }
        return response({ success: true, message: "COD settlement submitted for verification", settlement_id: id }, 201);
      } catch (error) {
        return response({ success: false, message: "Could not process COD settlement" }, 500);
      }
    }

    // PHASE 11: RIDER SOS
    if (url.pathname === "/api/rider/sos" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      try {
        if (request.method === "GET") {
          const result = await env.DB.prepare(`SELECT id, order_id, latitude, longitude, message, status, acknowledged_at, resolved_at, created_at FROM rider_sos_events WHERE rider_id = ? ORDER BY created_at DESC LIMIT 50`).bind(authResult.user.id).all();
          return response({ success: true, sos_events: result.results || [] });
        }
        const body = await request.json();
        const orderId = String(body.order_id || "").trim() || null;
        const latitude = body.latitude == null ? null : Number(body.latitude);
        const longitude = body.longitude == null ? null : Number(body.longitude);
        const message = String(body.message || "Emergency assistance requested").trim();
        if (message.length > 1000 || (latitude !== null && (!Number.isFinite(latitude) || latitude < -90 || latitude > 90)) || (longitude !== null && (!Number.isFinite(longitude) || longitude < -180 || longitude > 180)) || ((latitude === null) !== (longitude === null))) {
          return response({ success: false, message: "Invalid SOS message or GPS coordinates" }, 400);
        }
        if (orderId) {
          const owned = await env.DB.prepare("SELECT id FROM orders WHERE id = ? AND rider_id = ? LIMIT 1").bind(orderId, authResult.user.id).first();
          if (!owned) return response({ success: false, message: "Order is not assigned to this rider" }, 403);
        }
        const id = crypto.randomUUID();
        await env.DB.prepare(`INSERT INTO rider_sos_events (id, rider_id, order_id, latitude, longitude, message, status) VALUES (?, ?, ?, ?, ?, ?, 'open')`).bind(id, authResult.user.id, orderId, latitude, longitude, message || null).run();
        return response({ success: true, message: "SOS alert sent to Admin", sos_id: id }, 201);
      } catch (error) {
        return response({ success: false, message: "Could not submit SOS alert" }, 500);
      }
    }

    // PHASE 11: RIDER ONLINE/OFFLINE AUDIT
    if (url.pathname === "/api/rider/status" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      const accessError = await checkRiderOperationalAccess(authResult.user, env);
      if (accessError) return accessError;
      try {
        const body = await request.json();
        if (typeof body.online !== "boolean") return response({ success: false, message: "online must be true or false" }, 400);
        if (!body.online) {
          const active = await env.DB.prepare("SELECT id FROM orders WHERE rider_id = ? AND status IN ('picked_up') LIMIT 1").bind(authResult.user.id).first();
          if (active) return response({ success: false, code: "ACTIVE_DELIVERY", message: "Complete the active delivery before going offline" }, 409);
        }
        const now = new Date().toISOString();
        await env.DB.batch([
          env.DB.prepare("UPDATE rider_profiles SET online = ?, shift_started_at = ?, updated_at = ? WHERE rider_id = ?").bind(body.online ? 1 : 0, body.online ? Number(body.shiftStartedAt || Date.now()) : 0, now, authResult.user.id),
          env.DB.prepare("INSERT INTO rider_status_events (id, rider_id, old_status, new_status, reason, changed_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), authResult.user.id, body.online ? "offline" : "online", body.online ? "online" : "offline", "Rider app duty toggle", authResult.user.id, now)
        ]);
        if (body.online) await dispatchUnassignedOrders(env);
        return response({ success: true, online: body.online, message: body.online ? "You are online" : "You are offline" });
      } catch (error) {
        return response({ success: false, message: "Could not update rider status" }, 500);
      }
    }

    // PHASE 11: CUSTOMER RATES A COMPLETED RIDER DELIVERY
    if (url.pathname === "/api/orders/rider-rating" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["customer"]);
      if (roleError) return roleError;
      try {
        const body = await request.json();
        const orderId = String(body.order_id || "").trim();
        const rating = Number(body.rating);
        const comment = String(body.comment || "").trim();
        if (!orderId || !Number.isInteger(rating) || rating < 1 || rating > 5 || comment.length > 1000) return response({ success: false, message: "Order ID, rating from 1 to 5, and comment up to 1000 characters are required" }, 400);
        const order = await env.DB.prepare("SELECT id, rider_id, status FROM orders WHERE id = ? AND customer_id = ? LIMIT 1").bind(orderId, authResult.user.id).first();
        if (!order || !order.rider_id) return response({ success: false, message: "Order or assigned rider not found" }, 404);
        if (String(order.status).toLowerCase() !== "delivered") return response({ success: false, message: "Only delivered orders can be rated" }, 409);
        const id = crypto.randomUUID();
        await env.DB.prepare("INSERT INTO rider_ratings (id, order_id, rider_id, customer_id, rating, comment) VALUES (?, ?, ?, ?, ?, ?)").bind(id, orderId, order.rider_id, authResult.user.id, rating, comment || null).run();
        await env.DB.prepare(`UPDATE rider_profiles SET rating_avg = (SELECT AVG(rating) FROM rider_ratings WHERE rider_id = ?), rating_count = (SELECT COUNT(*) FROM rider_ratings WHERE rider_id = ?), updated_at = ? WHERE rider_id = ?`).bind(order.rider_id, order.rider_id, new Date().toISOString(), order.rider_id).run();
        return response({ success: true, message: "Rider rating submitted", rating_id: id }, 201);
      } catch (error) {
        if (String(error?.message || "").toLowerCase().includes("unique")) return response({ success: false, message: "This order has already been rated" }, 409);
        return response({ success: false, message: "Could not submit rider rating" }, 500);
      }
    }

    // PHASE 11: ADMIN PAYOUT QUEUE AND REVIEW
    if (url.pathname === "/api/admin/rider-payout-requests" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      try {
        if (request.method === "GET") {
          const result = await env.DB.prepare(`SELECT p.*, u.name AS rider_name, u.phone AS rider_phone, u.email AS rider_email FROM rider_payout_requests p JOIN users u ON u.id = p.rider_id ORDER BY CASE p.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, p.created_at DESC LIMIT 200`).all();
          return response({ success: true, payouts: result.results || [] });
        }
        const body = await request.json();
        const payoutId = String(body.payout_id || "").trim();
        const action = String(body.action || "").toLowerCase();
        const adminNote = String(body.admin_note || "").trim();
        const paymentReference = String(body.payment_reference || "").trim();
        if (!payoutId || !["approve", "pay", "reject"].includes(action) || adminNote.length > 1000 || paymentReference.length > 100) return response({ success: false, message: "Invalid payout review request" }, 400);
        const payout = await env.DB.prepare("SELECT id, status, amount_paise FROM rider_payout_requests WHERE id = ? LIMIT 1").bind(payoutId).first();
        if (!payout) return response({ success: false, message: "Payout request not found" }, 404);
        const now = new Date().toISOString();
        if (action === "approve") {
          if (payout.status !== "pending") return response({ success: false, message: "Only pending payouts can be approved" }, 409);
          const approved = await env.DB.prepare("UPDATE rider_payout_requests SET status = 'approved', admin_note = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ? AND status = 'pending'").bind(adminNote || null, authResult.user.id, now, now, payoutId).run();
          if (Number(approved.meta?.changes || 0) !== 1) return response({success:false,message:"Payout changed; refresh and retry"},409);
        } else if (action === "pay") {
          if (!["pending", "approved"].includes(payout.status) || !paymentReference) return response({ success: false, message: "A pending/approved payout and payment reference are required" }, 409);
          const duplicateReference = await env.DB.prepare(
            "SELECT payout_id,payout_kind FROM payout_payment_references WHERE reference_norm=lower(trim(?)) AND NOT (payout_kind='rider' AND payout_id=?) LIMIT 1"
          ).bind(paymentReference,payoutId).first();
          if (duplicateReference) return response({success:false,message:"This payment reference has already been used for another payout"},409);
          const allocations = await env.DB.prepare(`
            SELECT earning_id,SUM(amount_paise) AS amount_paise
            FROM (
              SELECT earning_id,amount_paise FROM rider_payout_allocations WHERE payout_request_id=?
              UNION ALL
              SELECT earning_id,amount_paise FROM rider_payout_allocation_parts WHERE payout_request_id=?
            )
            GROUP BY earning_id
          `).bind(payoutId,payoutId).all();
          const allocatedTotal = (allocations.results || []).reduce(
            (sum, row) => sum + Number(row.amount_paise || 0), 0
          );
          if (!allocations.results?.length || !Number.isSafeInteger(Number(payout.amount_paise)) ||
              allocatedTotal !== Number(payout.amount_paise)) {
            return response({ success: false, message: "Payout allocations do not exactly match the requested amount" }, 409);
          }
          const statements = [env.DB.prepare("UPDATE rider_payout_requests SET status = 'paid', admin_note = ?, reviewed_by = ?, reviewed_at = ?, paid_at = ?, payment_reference = ?, updated_at = ? WHERE id = ? AND status IN ('pending','approved') AND NOT EXISTS (SELECT 1 FROM payout_payment_references WHERE reference_norm=lower(trim(?)) AND NOT (payout_kind='rider' AND payout_id=?))").bind(adminNote || null, authResult.user.id, now, now, paymentReference, now, payoutId, paymentReference, payoutId)];
          statements.push(env.DB.prepare(`
            INSERT INTO rider_payout_requests(id,rider_id,amount_paise,status,created_at,updated_at)
            SELECT id,rider_id,amount_paise,status,created_at,updated_at FROM rider_payout_requests WHERE id=? AND changes()!=1
          `).bind(payoutId));
          for (const row of allocations.results) statements.push(env.DB.prepare(`
            UPDATE delivery_earnings SET status='paid'
            WHERE id=? AND status='pending' AND amount_paise <= (
              SELECT COALESCE(SUM(paid_parts.amount_paise),0) FROM (
                SELECT a.amount_paise FROM rider_payout_allocations a
                JOIN rider_payout_requests r ON r.id=a.payout_request_id
                WHERE a.earning_id=? AND r.status='paid'
                UNION ALL
                SELECT a.amount_paise FROM rider_payout_allocation_parts a
                JOIN rider_payout_requests r ON r.id=a.payout_request_id
                WHERE a.earning_id=? AND r.status='paid'
              ) paid_parts
            )
          `).bind(row.earning_id,row.earning_id,row.earning_id));
          statements.push(env.DB.prepare(`
            INSERT INTO payout_payment_references(reference_norm,payout_kind,payout_id,created_at)
            SELECT lower(trim(?)),'rider',?,?
            WHERE EXISTS (
              SELECT 1 FROM rider_payout_requests
              WHERE id=? AND lower(status)='paid'
                AND lower(trim(payment_reference))=lower(trim(?))
            )
          `).bind(paymentReference,payoutId,now,payoutId,paymentReference));
          statements.push(env.DB.prepare(`
            INSERT INTO rider_payout_requests(id,rider_id,amount_paise,status,created_at,updated_at)
            SELECT id,rider_id,amount_paise,status,created_at,updated_at
            FROM rider_payout_requests WHERE id=? AND changes()!=1
          `).bind(payoutId));
          try {
            await env.DB.batch(statements);
          } catch (error) {
            if (String(error?.message || error).toLowerCase().includes("unique")) {
              return response({success:false,message:"This payment reference has already been used for another payout"},409);
            }
            throw error;
          }
        } else {
          if (!["pending", "approved"].includes(payout.status)) return response({ success: false, message: "Only pending or approved payouts can be rejected" }, 409);
          const rejectStatements = [
            env.DB.prepare("UPDATE rider_payout_requests SET status = 'rejected', admin_note = ?, reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ? AND status IN ('pending','approved')").bind(adminNote || null, authResult.user.id, now, now, payoutId),
            env.DB.prepare("INSERT INTO rider_payout_requests(id,rider_id,amount_paise,status,created_at,updated_at) SELECT id,rider_id,amount_paise,status,created_at,updated_at FROM rider_payout_requests WHERE id=? AND changes()!=1").bind(payoutId),
            env.DB.prepare("DELETE FROM rider_payout_allocations WHERE payout_request_id = ?").bind(payoutId),
            env.DB.prepare("DELETE FROM rider_payout_allocation_parts WHERE payout_request_id = ?").bind(payoutId)
          ];
          try {
            await env.DB.batch(rejectStatements);
          } catch (error) {
            if (String(error?.message || error).toLowerCase().includes("unique")) {
              return response({success:false,message:"Payout changed; refresh and retry"},409);
            }
            throw error;
          }
        }
        return response({ success: true, message: `Payout ${action} action completed` });
      } catch (error) {
        return response({ success: false, message: "Could not review payout request" }, 500);
      }
    }

    // PHASE 11: ADMIN COD SETTLEMENT QUEUE / REVIEW
    if (url.pathname === "/api/admin/rider-cod-settlements" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      try {
        if (request.method === "GET") {
          const result = await env.DB.prepare(`SELECT c.*, u.name AS rider_name, u.phone AS rider_phone FROM rider_cod_settlements c JOIN users u ON u.id = c.rider_id ORDER BY CASE c.status WHEN 'pending' THEN 0 ELSE 1 END, c.created_at DESC LIMIT 200`).all();
          return response({ success: true, settlements: result.results || [] });
        }
        const body = await request.json();
        const id = String(body.settlement_id || "").trim();
        const action = String(body.action || "").toLowerCase();
        const note = String(body.admin_note || "").trim();
        if (!id || !["verify", "reject"].includes(action) || note.length > 1000) return response({ success: false, message: "Invalid settlement review request" }, 400);
        const now = new Date().toISOString();
        const settlement=await env.DB.prepare("SELECT id,rider_id,amount_paise,status FROM rider_cod_settlements WHERE id=? LIMIT 1").bind(id).first();
        if(!settlement || String(settlement.status||"").toLowerCase()!=="pending") {
          return response({success:false,message:"Pending settlement not found or already reviewed"},409);
        }
        const dbStatus=action==="verify"?"verified":"rejected";
        const statements=[
          env.DB.prepare("UPDATE rider_cod_settlements SET status=?,admin_note=?,verified_by=?,verified_at=?,updated_at=? WHERE id=? AND status='pending'")
            .bind(dbStatus,note||null,authResult.user.id,now,now,id),
          env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise) SELECT 'ADMIN_COD_QUEUE_GUARD',NULL,NULL,NULL WHERE changes()!=1")
        ];
        if(action==="verify") {
          await appendCodSettlementAllocationStatements(env,statements,id,settlement.rider_id,Number(settlement.amount_paise||0),now);
        }
        statements.push(audit("COD_SETTLEMENT_"+action.toUpperCase(),"rider_cod_settlement",id,{}));
        try {
          const out=await env.DB.batch(statements);
          if(Number(out?.[0]?.meta?.changes||0)!==1) return response({success:false,message:"Pending settlement changed; refresh and retry"},409);
        } catch(error) {
          const message=String(error?.message||error).toLowerCase();
          if(message.includes("payments.") || message.includes("rider_cod_settlement_allocations.")) {
            return response({success:false,message:"COD cash could not be allocated to outstanding delivered orders; refresh and retry"},409);
          }
          throw error;
        }
        return response({success:true,message:action==="verify"?"COD settlement verified and allocated to delivered orders":"COD settlement rejected"});
      } catch (error) {
        return response({ success: false, message: "Could not review COD settlement" }, 500);
      }
    }

    // PHASE 11: ADMIN SOS QUEUE / REVIEW
    if (url.pathname === "/api/admin/rider-sos" && (request.method === "GET" || request.method === "POST")) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      try {
        if (request.method === "GET") {
          const result = await env.DB.prepare(`SELECT s.*, u.name AS rider_name, u.phone AS rider_phone FROM rider_sos_events s JOIN users u ON u.id = s.rider_id ORDER BY CASE s.status WHEN 'open' THEN 0 WHEN 'acknowledged' THEN 1 ELSE 2 END, s.created_at DESC LIMIT 200`).all();
          return response({ success: true, sos_events: result.results || [] });
        }
        const body = await request.json();
        const id = String(body.sos_id || "").trim();
        const action = String(body.action || "").toLowerCase();
        if (!id || !["acknowledge", "resolve", "false_alarm"].includes(action)) return response({ success: false, message: "Invalid SOS review request" }, 400);
        const now = new Date().toISOString();
        // D1 only permits open/acknowledged/resolved/cancelled; false alarms map to cancelled.
        const status = action === "acknowledge" ? "acknowledged" : action === "resolve" ? "resolved" : "cancelled";
        const update = await env.DB.prepare(`UPDATE rider_sos_events SET status = ?, acknowledged_by = CASE WHEN ? = 'acknowledged' THEN ? ELSE acknowledged_by END, acknowledged_at = CASE WHEN ? = 'acknowledged' THEN ? ELSE acknowledged_at END, resolved_at = CASE WHEN ? IN ('resolved','cancelled') THEN ? ELSE resolved_at END, updated_at = ? WHERE id = ? AND status IN ('open','acknowledged')`).bind(status, status, authResult.user.id, status, now, status, now, now, id).run();
        if (update.meta.changes !== 1) return response({ success: false, message: "SOS event not found or already closed" }, 409);
        await env.DB.prepare("INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json,created_at) VALUES(?,?,?,?,?,?,?,?)")
          .bind(crypto.randomUUID(), authResult.user.id, authResult.user.email || "", "RIDER_SOS_" + action.toUpperCase(), "rider_sos", id, JSON.stringify({ status, action }), now).run();
        return response({ success: true, status, action, message: action === "false_alarm" ? "SOS marked as false alarm" : `SOS marked ${status}` });
      } catch (error) {
        return adminD1ReadFailure(error, "Could not review SOS event", "rider-sos");
      }
    }

    // PHASE 11: RIDER RATINGS HISTORY
    if (url.pathname === "/api/rider/ratings" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      try {
        const result = await env.DB.prepare(`SELECT r.id, r.order_id, r.rating, r.comment, r.created_at, u.name AS customer_name FROM rider_ratings r LEFT JOIN users u ON u.id = r.customer_id WHERE r.rider_id = ? ORDER BY r.created_at DESC LIMIT 100`).bind(authResult.user.id).all();
        return response({ success: true, ratings: result.results || [] });
      } catch (error) {
        return response({ success: false, message: "Could not fetch rider ratings" }, 500);
      }
    }

    // ADMIN: DASHBOARD SUMMARY (read-only)
    if (url.pathname === "/api/admin/dashboard" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const [users, customers, riders, stores, products, orders, pendingEarnings] =
          await Promise.all([
            env.DB.prepare("SELECT COUNT(*) AS total FROM users").first(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM users WHERE role = 'customer'").first(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM users WHERE role = 'rider'").first(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM stores").first(),
            env.DB.prepare("SELECT COUNT(*) AS total FROM products WHERE active = 1").first(),
            env.DB.prepare(`
              SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
                SUM(CASE WHEN status = 'delivered' THEN 1 ELSE 0 END) AS delivered,
                SUM(CASE WHEN status = 'cancelled' THEN 1 ELSE 0 END) AS cancelled,
                COALESCE(SUM(CASE WHEN payment_status = 'paid' THEN total_paise ELSE 0 END), 0) AS paid_revenue_paise
              FROM orders
            `).first(),
            env.DB.prepare(`
              SELECT COALESCE(SUM(amount_paise), 0) AS total
              FROM delivery_earnings WHERE status = 'pending'
            `).first()
          ]);

        return response({
          success: true,
          stats: {
            totalUsers: users?.total || 0,
            totalCustomers: customers?.total || 0,
            totalRiders: riders?.total || 0,
            totalStores: stores?.total || 0,
            activeProducts: products?.total || 0,
            totalOrders: orders?.total || 0,
            pendingOrders: orders?.pending || 0,
            deliveredOrders: orders?.delivered || 0,
            cancelledOrders: orders?.cancelled || 0,
            paidRevenuePaise: orders?.paid_revenue_paise || 0,
            pendingRiderEarningsPaise: pendingEarnings?.total || 0
          }
        });
      } catch (error) {
        return response({ success: false, message: "Could not load dashboard summary" }, 500);
      }
    }

    // ADMIN: CONTROLLED ORDER STATUS OVERRIDE.
// Admin may mark Ready, but Rider must still verify the same random Store pickup code.
// Out-for-delivery is only permitted after the Rider has verified pickup.
if (url.pathname === "/api/admin/orders/status" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) return roleError;

  try {
    const body = await request.json().catch(() => ({}));
    const orderId = String(body.orderId || "").trim();
    const requestedStatus = String(body.status || "").trim().toUpperCase();
    const allowedStatuses = {
      PREPARING: "preparing",
      READY_FOR_PICKUP: "ready_for_pickup",
      OUT_FOR_DELIVERY: "out_for_delivery"
    };
    const dbStatus = allowedStatuses[requestedStatus];
    if (!orderId || !dbStatus) return response({ success: false, message: "Invalid order ID or status" }, 400);

    const existing = await env.DB.prepare(
      "SELECT id,status,pickup_code_hash,cancellation_locked,pickup_verified_at,rider_id FROM orders WHERE id=? LIMIT 1"
    ).bind(orderId).first();
    if (!existing) return response({ success: false, message: "Order not found" }, 404);
    const currentStatus = String(existing.status || "").toLowerCase();
    const isInitialReady = dbStatus === "ready_for_pickup" && ["confirmed", "preparing"].includes(currentStatus);
    const isReadyReissue = dbStatus === "ready_for_pickup" && currentStatus === "ready_for_pickup" &&
      existing.pickup_verified_at == null && Number(existing.cancellation_locked || 0) === 0;
    const allowedFrom = {
      preparing: ["placed", "confirmed"],
      ready_for_pickup: ["confirmed", "preparing", "ready_for_pickup"],
      out_for_delivery: ["picked_up"]
    };
    if (!(allowedFrom[dbStatus] || []).includes(currentStatus) ||
        (dbStatus === "ready_for_pickup" && !isInitialReady && !isReadyReissue)) {
      return response({
        success: false,
        message: dbStatus === "out_for_delivery"
          ? "Rider must verify the Store pickup code before delivery can start"
          : "Invalid Admin order status transition",
        current_status: currentStatus
      }, 409);
    }
    if (dbStatus === "out_for_delivery" && Number(existing.cancellation_locked) !== 1) {
      return response({ success: false, message: "Pickup verification and cancellation lock are required first" }, 409);
    }

    const now = new Date().toISOString();
    const isPickupIssue = isInitialReady || isReadyReissue;
    let pickupCode = null;
    let pickupCodeHash = existing.pickup_code_hash || null;
    let pickupEnvelope = null;
    const existingEncryptedCode = !isReadyReissue && pickupCodeHash
      ? await getEncryptedPickupCode(env, orderId, pickupCodeHash)
      : null;
    if (isPickupIssue && (isReadyReissue || !pickupCodeHash || !existingEncryptedCode)) {
      pickupCode = String(crypto.getRandomValues(new Uint32Array(1))[0] % 9000 + 1000);
      pickupCodeHash = await sha256Hex(pickupCode);
      pickupEnvelope = await encryptPickupCode(env.JWT_SECRET, orderId, pickupCode);
    }

    const statements = [
      env.DB.prepare(`
        UPDATE orders
        SET status=?,
            pickup_code_hash=CASE WHEN ?='ready_for_pickup' THEN ? ELSE pickup_code_hash END,
            pickup_verified_at=CASE WHEN ?='ready_for_pickup' THEN NULL ELSE pickup_verified_at END,
            cancellation_locked=CASE WHEN ?='ready_for_pickup' THEN 0 ELSE cancellation_locked END,
            updated_at=?
        WHERE id=? AND status=? AND pickup_code_hash IS ?
          AND (
            ?=0
            OR status IN ('confirmed','preparing')
            OR (status='ready_for_pickup' AND pickup_verified_at IS NULL AND cancellation_locked=0)
          )
      `).bind(
        dbStatus, dbStatus, pickupCodeHash, dbStatus, dbStatus, now,
        orderId, currentStatus, existing.pickup_code_hash, isPickupIssue ? 1 : 0
      ),
      env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise,status) SELECT 'PICKUP_ADMIN_GUARD',NULL,NULL,NULL,NULL WHERE changes()!=1"),
      env.DB.prepare(`
        INSERT INTO order_events (id,order_id,actor_id,old_status,new_status,note,created_at)
        VALUES (?,?,?,?,?,?,?)
      `).bind(
        crypto.randomUUID(), orderId, authResult.user.id, currentStatus, dbStatus,
        isReadyReissue
          ? "Admin reissued random pickup code; previous code invalidated"
          : isInitialReady
            ? "Admin marked order ready; random one-time Store pickup code generated"
            : "Admin advanced order after verified pickup",
        now
      )
    ];
    if (isPickupIssue) {
      statements.push(env.DB.prepare("DELETE FROM admin_documents WHERE path=?").bind(
        "pickup_code_attempts/" + orderId
      ));
    }
    if (pickupEnvelope) {
      statements.push(env.DB.prepare(
        "INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) " +
        "SELECT ?,?,?,?,? WHERE EXISTS (" +
        "SELECT 1 FROM orders WHERE id=? AND status=? AND pickup_code_hash=? AND updated_at=?) " +
        "ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at"
      ).bind("pickup_codes/" + orderId, JSON.stringify(pickupEnvelope), authResult.user.id, now, now,
        orderId, dbStatus, pickupCodeHash, now));
    }

    try {
      await env.DB.batch(statements);
    } catch (error) {
      return response({ success: false, message: "Order changed during Admin update; refresh and retry" }, 409);
    }

    const dispatchResult = await dispatchUnassignedOrders(env);
    const visiblePickupCode = isPickupIssue
      ? (pickupCode || await getEncryptedPickupCode(env, orderId, pickupCodeHash))
      : null;
    return response({
      success: true,
      autoAssignedCount: dispatchResult.assignedCount,
      order: { id: orderId, status: dbStatus },
      ...(visiblePickupCode ? { pickup_code: visiblePickupCode, reissued: isReadyReissue } : {}),
      message: visiblePickupCode
        ? (isReadyReissue ? "New pickup code issued; previous code is now invalid" : "Order ready for pickup; share this one-time 4-digit code with the Rider")
        : "Order status updated"
    });
  } catch (error) {
    return response({ success: false, message: "Could not update order status" }, 500);
  }
}

// ADMIN: CORRECT CUSTOMER DELIVERY PIN. Only Admin can repair an active order.
if (url.pathname === "/api/admin/orders/location" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) return roleError;

  try {
    const body = await request.json().catch(() => ({}));
    const orderId = String(body.orderId || body.order_id || "").trim();
    const latitude = body.latitude == null || body.latitude === "" ? NaN : Number(body.latitude);
    const longitude = body.longitude == null || body.longitude === "" ? NaN : Number(body.longitude);
    if (!orderId || orderId.length > 100 ||
        !Number.isFinite(latitude) || latitude < -90 || latitude > 90 ||
        !Number.isFinite(longitude) || longitude < -180 || longitude > 180) {
      return response({success:false,message:"Order ID and valid latitude/longitude are required."},400);
    }

    const existing = await env.DB.prepare(
      "SELECT id,status,delivery_latitude,delivery_longitude FROM orders WHERE id=? LIMIT 1"
    ).bind(orderId).first();
    if (!existing) return response({success:false,message:"Order not found"},404);
    if (["delivered","cancelled","rejected"].includes(String(existing.status || "").toLowerCase())) {
      return response({success:false,message:"Delivery coordinates cannot be changed after an order is closed."},409);
    }

    const now = new Date().toISOString();
    const actorId = String(authResult.user.id || "");
    const actorEmail = String(authResult.user.email || "");
    const details = JSON.stringify({
      oldLatitude: existing.delivery_latitude == null ? null : Number(existing.delivery_latitude),
      oldLongitude: existing.delivery_longitude == null ? null : Number(existing.delivery_longitude),
      newLatitude: latitude,
      newLongitude: longitude
    });
    await env.DB.batch([
      env.DB.prepare("UPDATE orders SET delivery_latitude=?,delivery_longitude=?,updated_at=? WHERE id=? AND LOWER(status) NOT IN ('delivered','cancelled','rejected')")
        .bind(latitude,longitude,now,orderId),
      env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise,status) SELECT 'ORDER_COORDINATE_GUARD',NULL,NULL,NULL,NULL WHERE changes()!=1"),
      env.DB.prepare("INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at) VALUES(?,?,?,?,?,?,?)")
        .bind(crypto.randomUUID(),orderId,actorId,existing.status,existing.status,"Admin corrected the customer delivery GPS pin",now),
      env.DB.prepare("INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json,created_at) VALUES(?,?,?,?,?,?,?,?)")
        .bind(crypto.randomUUID(),actorId,actorEmail,"ORDER_DELIVERY_COORDINATES_UPDATED","order",orderId,details,now)
    ]);
    return response({success:true,orderId,latitude,longitude,message:"Customer delivery GPS pin saved. Rider can refresh the trip and retry delivery."});
  } catch (error) {
    return response({success:false,message:"Could not save the order delivery GPS pin"},500);
  }
}

// ADMIN: REFERRAL RISK REVIEW QUEUE.
    if (url.pathname === "/api/admin/referral-risk" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      try {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 50));
        const result = await env.DB.prepare(
          "SELECT s.id,s.referred_customer_id,s.referrer_customer_id,s.referral_code,s.email_domain," +
          "s.risk_score,s.reasons_json,s.status,s.created_at,s.review_note," +
          "u.email AS referred_email,u.name AS referred_name,substr(COALESCE(u.phone,''),-4) AS referred_phone_last4," +
          "r.email AS referrer_email,r.name AS referrer_name " +
          "FROM referral_risk_signals s JOIN users u ON u.id=s.referred_customer_id " +
          "LEFT JOIN users r ON r.id=s.referrer_customer_id WHERE s.status='pending' ORDER BY s.created_at ASC LIMIT ?"
        ).bind(limit).all();
        return response({
          success:true,count:(result.results||[]).length,
          referrals:(result.results||[]).map(row=>{
            let reasons=[];try{reasons=JSON.parse(row.reasons_json||"[]");}catch{}
            return {
              id:row.id,referredCustomerId:row.referred_customer_id,
              referredEmail:row.referred_email,referredName:row.referred_name,
              referredPhoneLast4:row.referred_phone_last4,
              referrerCustomerId:row.referrer_customer_id,
              referrerEmail:row.referrer_email,referrerName:row.referrer_name,
              referralCode:row.referral_code,emailDomain:row.email_domain,
              riskScore:Number(row.risk_score||0),reasons,status:row.status,
              createdAt:row.created_at,reviewNote:row.review_note||""
            };
          })
        });
      } catch (error) {
        return adminD1ReadFailure(error,"Could not fetch referral risk queue","referral-risk");
      }
    }

    if (url.pathname === "/api/admin/referral-risk/review" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      const body = await request.json().catch(()=>({}));
      const signalId=String(body.signalId||"").trim().slice(0,100);
      const decision=String(body.decision||"").trim().toLowerCase();
      const note=String(body.note||"").trim().slice(0,500);
      if(!signalId || !["approve","reject"].includes(decision) || note.length<5) {
        return response({success:false,message:"Signal ID, approve/reject decision, and an audit note are required."},400);
      }
      try {
        const signal=await env.DB.prepare("SELECT referred_customer_id,status FROM referral_risk_signals WHERE id=? LIMIT 1").bind(signalId).first();
        if(!signal || String(signal.status)!=="pending") return response({success:false,message:"Referral review item is no longer pending."},409);
        const now=new Date().toISOString();
        const nextStatus=decision==="approve"?"approved":"rejected";
        const profilePath="customer/"+signal.referred_customer_id+"/profile";
        const details=JSON.stringify({signalId,decision,note,referredCustomerId:signal.referred_customer_id});
        const results=await env.DB.batch([
          env.DB.prepare("UPDATE referral_risk_signals SET status=?,resolved_at=?,resolved_by=?,review_note=? WHERE id=? AND status='pending'")
            .bind(nextStatus,now,authResult.user.id,note,signalId),
          decision==="approve"
            ? env.DB.prepare("UPDATE admin_documents SET value_json=json_set(value_json,'$.referralPending',true,'$.referralStatus','approved'),updated_at=? WHERE path=?").bind(now,profilePath)
            : env.DB.prepare("UPDATE admin_documents SET value_json=json_set(value_json,'$.referredBy','','$.referralPending',false,'$.referralStatus','rejected'),updated_at=? WHERE path=?").bind(now,profilePath),
          env.DB.prepare("INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json,created_at) VALUES(?,?,?,?,?,?,?,?)")
            .bind(crypto.randomUUID(),authResult.user.id,authResult.user.email||"",
              decision==="approve"?"REFERRAL_RISK_APPROVED":"REFERRAL_RISK_REJECTED",
              "referral",signal.referred_customer_id,details,now)
        ]);
        if(Number(results?.[0]?.meta?.changes||0)!==1) return response({success:false,message:"Referral review item changed. Refresh the queue."},409);
        let rewardReleased=false;
        if(decision==="approve") {
          const customer=await env.DB.prepare("SELECT name FROM users WHERE id=? AND role='customer' LIMIT 1").bind(signal.referred_customer_id).first();
          if(customer) rewardReleased=await applyDeliveredCustomerReferral(env,signal.referred_customer_id,customer.name);
        }
        return response({
          success:true,status:nextStatus,rewardReleased,
          message:decision==="approve"
            ? (rewardReleased?"Referral approved and reward released.":"Referral approved; reward will release after first eligible delivery.")
            : "Referral rejected. No referral bonus will be credited."
        });
      } catch {
        return response({success:false,message:"Could not save referral review decision."},500);
      }
    }

// ADMIN: LIST ORDERS (read-only)
    if (url.pathname === "/api/admin/orders" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit")) || 50));
        const cursorParam = url.searchParams.get("cursor");
        if (cursorParam !== null) {
          const cursor = Number(cursorParam);
          if (!Number.isSafeInteger(cursor) || cursor < 0) {
            return response({success:false,message:"Invalid order cursor"},400);
          }

          const eventResult = await env.DB.prepare(`
            SELECT id,order_id,is_deleted
            FROM order_change_events
            WHERE scope='__admin__' AND id>?
            ORDER BY id ASC
            LIMIT 200
          `).bind(cursor).all();
          const eventRows = eventResult.results || [];
          if (eventRows.length === 0) {
            return response({success:true,not_modified:true,is_delta:true,cursor,count:0,orders:[],removed_order_ids:[]});
          }

          const nextCursor = Number(eventRows[eventRows.length - 1].id || cursor);
          const latestByOrderId = new Map();
          for (const event of eventRows) {
            const orderId = String(event.order_id || "");
            if (!orderId) continue;
            latestByOrderId.set(orderId,Number(event.is_deleted || 0) === 1);
          }

          const changedIds = [...latestByOrderId.entries()]
            .filter(([,deleted]) => !deleted)
            .map(([orderId]) => orderId);
          const removedIds = [...latestByOrderId.entries()]
            .filter(([,deleted]) => deleted)
            .map(([orderId]) => orderId);

          let orderRows = [];
          if (changedIds.length > 0) {
            const placeholders = changedIds.map(() => "?").join(",");
            const changedResult = await env.DB.prepare(`
              SELECT o.id,o.batch_group_id,
                (SELECT COUNT(*) FROM orders sibling
                  WHERE COALESCE(NULLIF(sibling.batch_group_id,''),sibling.id)=COALESCE(NULLIF(o.batch_group_id,''),o.id)
                    AND LOWER(sibling.status) NOT IN ('cancelled','rejected')) AS checkout_store_count,
                o.customer_id,cu.name AS customer_name,cu.phone AS customer_phone,
                o.store_id,s.name AS store_name,o.rider_id,ru.name AS rider_name,o.status,
                o.subtotal_paise,o.discount_paise,o.delivery_fee_paise,o.total_paise,
                o.customer_address,o.customer_phone AS order_customer_phone,
                o.payment_status,o.payment_method,o.transaction_id,o.payment_reference,
                CASE WHEN EXISTS(SELECT 1 FROM payments pay WHERE pay.order_id=o.id) THEN 1 ELSE 0 END AS has_payment_record,
                CASE WHEN EXISTS(SELECT 1 FROM rider_cod_settlement_allocations cod_alloc WHERE cod_alloc.order_id=o.id) THEN 1 ELSE 0 END AS has_cod_settlement_allocation,
                o.created_at,o.updated_at,o.delivery_latitude,o.delivery_longitude,
                o.rider_latitude,o.rider_longitude,o.order_notes,o.order_notes_updated_at,
                o.order_notes_updated_by,o.emergency_alert,o.bill_printed,o.bill_printed_at
              FROM orders o
              LEFT JOIN users cu ON cu.id=o.customer_id
              LEFT JOIN stores s ON s.id=o.store_id
              LEFT JOIN users ru ON ru.id=o.rider_id
              WHERE o.id IN (SELECT value FROM json_each(?))
              ORDER BY o.created_at DESC
            `).bind(JSON.stringify(changedIds)).all();
            orderRows = changedResult.results || [];
          }

          const presentIds = new Set(orderRows.map(order => String(order.id || "")));
          for (const orderId of changedIds) {
            if (!presentIds.has(orderId) && !removedIds.includes(orderId)) removedIds.push(orderId);
          }

          const proofByOrderId = {};
          if (orderRows.length > 0) {
            const proofRows = await env.DB.prepare(
              `SELECT path,value_json FROM admin_documents WHERE path IN (SELECT value FROM json_each(?))`
            ).bind(JSON.stringify(orderRows.map(order => "payment_proofs/" + order.id))).all();
            for (const row of proofRows.results || []) {
              try {
                const proof = JSON.parse(row.value_json || "{}");
                const orderId = String(row.path || "").split("/").pop();
                if (orderId && typeof proof.image === "string") proofByOrderId[orderId] = proof.image;
              } catch {}
            }
          }

          const itemRows = orderRows.length
            ? await env.DB.prepare(`
                SELECT order_id,product_id,product_name,quantity,unit_price_paise
                FROM order_items WHERE order_id IN (SELECT value FROM json_each(?))
                ORDER BY order_id
              `).bind(JSON.stringify(orderRows.map(order => order.id))).all()
            : {results:[]};
          const itemsByOrderId = {};
          for (const item of itemRows.results || []) {
            (itemsByOrderId[item.order_id] ||= []).push({
              product_id:item.product_id,
              product_name:item.product_name,
              quantity:item.quantity,
              unit_price_paise:item.unit_price_paise
            });
          }
          const orders = orderRows.map(order => ({
            ...order,
            paymentScreenshot:proofByOrderId[order.id] || "",
            items:itemsByOrderId[order.id] || []
          }));

          return response({
            success:true,
            not_modified:false,
            is_delta:true,
            cursor:nextCursor,
            count:orders.length,
            orders,
            removed_order_ids:removedIds
          });
        }

        const snapshotCursorRow = await env.DB.prepare(
          "SELECT COALESCE(MAX(id),0) AS cursor FROM order_change_events WHERE scope='__admin__'"
        ).first();
        const snapshotCursor = Number(snapshotCursorRow?.cursor || 0);

        const result = await env.DB.prepare(`
          SELECT o.id, o.batch_group_id, (SELECT COUNT(*) FROM orders sibling WHERE COALESCE(NULLIF(sibling.batch_group_id,''),sibling.id)=COALESCE(NULLIF(o.batch_group_id,''),o.id) AND LOWER(sibling.status) NOT IN ('cancelled','rejected')) AS checkout_store_count,
            o.customer_id, cu.name AS customer_name,
            cu.phone AS customer_phone, o.store_id, s.name AS store_name,
            o.rider_id, ru.name AS rider_name, o.status,
            o.subtotal_paise, o.discount_paise, o.delivery_fee_paise, o.total_paise,
            o.customer_address, o.customer_phone AS order_customer_phone,
            o.payment_status, o.payment_method, o.transaction_id, o.payment_reference,
            CASE WHEN EXISTS(SELECT 1 FROM payments pay WHERE pay.order_id=o.id) THEN 1 ELSE 0 END AS has_payment_record,
            CASE WHEN EXISTS(SELECT 1 FROM rider_cod_settlement_allocations cod_alloc WHERE cod_alloc.order_id=o.id) THEN 1 ELSE 0 END AS has_cod_settlement_allocation,
            o.created_at, o.updated_at,
            o.delivery_latitude, o.delivery_longitude, o.rider_latitude, o.rider_longitude,
            o.order_notes, o.order_notes_updated_at, o.order_notes_updated_by,
            o.emergency_alert, o.bill_printed, o.bill_printed_at
          FROM orders o
          LEFT JOIN users cu ON cu.id = o.customer_id
          LEFT JOIN stores s ON s.id = o.store_id
          LEFT JOIN users ru ON ru.id = o.rider_id
          ORDER BY o.created_at DESC
          LIMIT ?
        `).bind(limit).all();

        const orderRows = result.results || [];
        const proofByOrderId = {};
        if (orderRows.length) {
          const placeholders = orderRows.map(() => "?").join(",");
          const proofRows = await env.DB.prepare(
            `SELECT path,value_json FROM admin_documents WHERE path IN (${placeholders})`
          ).bind(...orderRows.map(order => "payment_proofs/" + order.id)).all();
          for (const row of proofRows.results || []) {
            try {
              const proof = JSON.parse(row.value_json || "{}");
              const orderId = String(row.path || "").split("/").pop();
              if (orderId && typeof proof.image === "string") proofByOrderId[orderId] = proof.image;
            } catch {}
          }
        }

        const itemRows = orderRows.length
          ? await env.DB.prepare(`
              SELECT order_id,product_id,product_name,quantity,unit_price_paise
              FROM order_items
              WHERE order_id IN (${orderRows.map(() => "?").join(",")})
              ORDER BY order_id
            `).bind(...orderRows.map(order => order.id)).all()
          : {results:[]};
        const itemsByOrderId = {};
        for (const item of itemRows.results || []) {
          (itemsByOrderId[item.order_id] ||= []).push({
            product_id:item.product_id,
            product_name:item.product_name,
            quantity:item.quantity,
            unit_price_paise:item.unit_price_paise
          });
        }
        const orders = orderRows.map(order => ({
          ...order,
          paymentScreenshot: proofByOrderId[order.id] || "",
          items: itemsByOrderId[order.id] || []
        }));

        return response({ success: true, is_delta:false, cursor:snapshotCursor, count: orders.length, orders });
      } catch (error) {
        return adminD1ReadFailure(error, "Could not fetch admin orders", "admin-orders");
      }
    }

    // ADMIN: FULL-LEDGER FINANCIAL SUMMARY (read-only D1 aggregates; not limited to the latest 100 orders).
if (url.pathname === "/api/admin/financial-summary" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) return roleError;

  try {
    const settingsRow = await env.DB.prepare(
      "SELECT value_json FROM admin_documents WHERE path='admin/settings' LIMIT 1"
    ).first();
    let settings = {};
    try {
      settings = settingsRow?.value_json ? JSON.parse(settingsRow.value_json) : {};
    } catch {}

    const fallbackRate = Number(settings.commissionPercent ?? 5);
    const safeFallbackRate = Number.isFinite(fallbackRate) && fallbackRate >= 0 && fallbackRate <= 100
      ? fallbackRate : 5;
    const history = (Array.isArray(settings.commissionHistory) ? settings.commissionHistory : [])
      .map(item => ({
        effectiveAt: Number(item?.effectiveAt),
        commissionPercent: Number(item?.commissionPercent)
      }))
      .filter(item => Number.isFinite(item.effectiveAt) && item.effectiveAt >= 0 &&
        Number.isFinite(item.commissionPercent) && item.commissionPercent >= 0 &&
        item.commissionPercent <= 100)
      .sort((a,b) => a.effectiveAt - b.effectiveAt)
      .filter((item,index,all) => index === all.findIndex(x => x.effectiveAt === item.effectiveAt));

    const sqlDate = ms => new Date(ms).toISOString().replace("T"," ").slice(0,19);
    const buckets = [];
    if (!history.length) {
      buckets.push({ from:null, to:null, rate:safeFallbackRate });
    } else {
      if (history[0].effectiveAt > 0) {
        buckets.push({ from:null, to:sqlDate(history[0].effectiveAt), rate:safeFallbackRate });
      }
      for (let i=0;i<history.length;i++) {
        buckets.push({
          from:sqlDate(history[i].effectiveAt),
          to:history[i+1] ? sqlDate(history[i+1].effectiveAt) : null,
          rate:history[i].commissionPercent
        });
      }
    }

    const statements = buckets.map(bucket => {
      let where = "LOWER(status)='delivered' AND LOWER(payment_status) IN ('paid','verified','completed')";
      const params = [bucket.rate];
      if (bucket.from) { where += " AND datetime(created_at)>=datetime(?)"; params.push(bucket.from); }
      if (bucket.to) { where += " AND datetime(created_at)<datetime(?)"; params.push(bucket.to); }
      return env.DB.prepare(`
        SELECT COUNT(*) AS order_count,
          COALESCE(SUM(total_paise),0) AS collected_paise,
          COALESCE(SUM(MAX(0,COALESCE(subtotal_paise,0)-COALESCE(discount_paise,0))),0) AS item_sales_paise,
          COALESCE(SUM(ROUND(MAX(0,COALESCE(subtotal_paise,0)-COALESCE(discount_paise,0))*?/100.0,0)),0) AS commission_paise,
          COALESCE(SUM(delivery_fee_paise),0) AS delivery_fee_paise,
          COALESCE(SUM(handling_fee_paise),0) AS handling_fee_paise,
          COALESCE(SUM(rider_tip_paise),0) AS rider_tips_paise
        FROM orders WHERE ${where}
      `).bind(...params);
    });

    statements.push(env.DB.prepare(`
      SELECT COUNT(*) AS earning_rows,
        COALESCE(SUM(de.amount_paise),0) AS rider_earning_paise,
        COALESCE(SUM(CASE WHEN LOWER(de.status)='pending' THEN de.amount_paise ELSE 0 END),0) AS rider_earning_pending_paise,
        COALESCE(SUM(CASE WHEN LOWER(de.status)='paid' THEN de.amount_paise ELSE 0 END),0) AS rider_earning_paid_paise
      FROM delivery_earnings de
      JOIN orders o ON o.id=de.order_id
      WHERE LOWER(o.status)='delivered'
        AND LOWER(o.payment_status) IN ('paid','verified','completed')
    `));

    statements.push(env.DB.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN UPPER(status)='PAID' THEN amount_paise ELSE 0 END),0) AS store_paid_paise,
        COALESCE(SUM(CASE WHEN UPPER(status) IN ('PENDING','APPROVED','PROCESSING') THEN amount_paise ELSE 0 END),0) AS store_reserved_paise
      FROM store_payouts
    `));
    statements.push(env.DB.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN LOWER(status)='paid' THEN amount_paise ELSE 0 END),0) AS rider_paid_paise,
        COALESCE(SUM(CASE WHEN LOWER(status) IN ('pending','approved','processing') THEN amount_paise ELSE 0 END),0) AS rider_reserved_paise
      FROM rider_payout_requests
    `));

    const result = await env.DB.batch(statements);
    const totals = { orderCount:0, collectedPaise:0, itemSalesPaise:0, commissionPaise:0,
      deliveryFeePaise:0, handlingFeePaise:0, riderTipsPaise:0 };
    for (let i=0;i<buckets.length;i++) {
      const row = result[i]?.results?.[0] || {};
      totals.orderCount += Number(row.order_count || 0);
      totals.collectedPaise += Number(row.collected_paise || 0);
      totals.itemSalesPaise += Number(row.item_sales_paise || 0);
      totals.commissionPaise += Number(row.commission_paise || 0);
      totals.deliveryFeePaise += Number(row.delivery_fee_paise || 0);
      totals.handlingFeePaise += Number(row.handling_fee_paise || 0);
      totals.riderTipsPaise += Number(row.rider_tips_paise || 0);
    }
    const rider = result[buckets.length]?.results?.[0] || {};
    const stores = result[buckets.length+1]?.results?.[0] || {};
    const riders = result[buckets.length+2]?.results?.[0] || {};

    // Store payout balances must use the complete D1 ledger, not the Admin UI's
    // latest-100-orders projection. Keep historical per-order commission rates
    // and rounding identical to the platform financial summary above.
    const storeLedger = new Map();
    for (const bucket of buckets) {
      let where = "LOWER(status)='delivered' AND LOWER(payment_status) IN ('paid','verified','completed')";
      const params = [bucket.rate];
      if (bucket.from) { where += " AND datetime(created_at)>=datetime(?)"; params.push(bucket.from); }
      if (bucket.to) { where += " AND datetime(created_at)<datetime(?)"; params.push(bucket.to); }
      const rows = await env.DB.prepare(`
        SELECT store_id,COUNT(*) AS order_count,
          COALESCE(SUM(MAX(0,COALESCE(subtotal_paise,0)-COALESCE(discount_paise,0))),0) AS gross_sales_paise,
          COALESCE(SUM(ROUND(MAX(0,COALESCE(subtotal_paise,0)-COALESCE(discount_paise,0))*?/100.0,0)),0) AS commission_paise
        FROM orders WHERE ${where}
        GROUP BY store_id
      `).bind(...params).all();
      for (const row of rows.results || []) {
        const key = String(row.store_id || "");
        if (!key) continue;
        const current = storeLedger.get(key) || { storeId:key, orderCount:0, grossSalesPaise:0, commissionPaise:0 };
        current.orderCount += Number(row.order_count || 0);
        current.grossSalesPaise += Number(row.gross_sales_paise || 0);
        current.commissionPaise += Number(row.commission_paise || 0);
        storeLedger.set(key,current);
      }
    }
    const storePayoutRows = await env.DB.prepare(`
      SELECT store_id,
        COALESCE(SUM(CASE WHEN UPPER(status)='PAID' THEN amount_paise ELSE 0 END),0) AS paid_paise,
        COALESCE(SUM(CASE WHEN UPPER(status) IN ('PENDING','APPROVED','PROCESSING') THEN amount_paise ELSE 0 END),0) AS reserved_paise
      FROM store_payouts GROUP BY store_id
    `).all();
    for (const row of storePayoutRows.results || []) {
      const key = String(row.store_id || "");
      if (!key) continue;
      const current = storeLedger.get(key) || { storeId:key, orderCount:0, grossSalesPaise:0, commissionPaise:0 };
      current.paidPayoutPaise = Number(row.paid_paise || 0);
      current.reservedPayoutPaise = Number(row.reserved_paise || 0);
      storeLedger.set(key,current);
    }
    const storeBreakdown = [...storeLedger.values()].map(store => {
      const netStoreSharePaise = Math.max(0, Number(store.grossSalesPaise || 0) - Number(store.commissionPaise || 0));
      const paidPayoutPaise = Number(store.paidPayoutPaise || 0);
      const reservedPayoutPaise = Number(store.reservedPayoutPaise || 0);
      return {
        ...store,
        netStoreSharePaise,
        paidPayoutPaise,
        reservedPayoutPaise,
        unpaidBalancePaise: Math.max(0, netStoreSharePaise - paidPayoutPaise - reservedPayoutPaise)
      };
    }).sort((a,b) => String(a.storeId).localeCompare(String(b.storeId)));

    const riderDeliveryCostPaise = Number(rider.rider_earning_paise || 0);
    const riderTipLiabilityPaise = totals.riderTipsPaise;
    const platformContributionPaise = totals.commissionPaise + totals.deliveryFeePaise +
      totals.handlingFeePaise - riderDeliveryCostPaise - riderTipLiabilityPaise;

    return response({
      success:true,
      basis:"DELIVERED_ORDERS_WITH_SETTLED_PAYMENT",
      commissionRateSource:"admin/settings.commissionHistory",
      storeBreakdown,
      totals:{
        ...totals,
        riderDeliveryCostPaise,
        riderEarningPendingPaise:Number(rider.rider_earning_pending_paise||0),
        riderEarningPaidPaise:Number(rider.rider_earning_paid_paise||0),
        riderEarningRows:Number(rider.earning_rows||0),
        riderTipLiabilityPaise,
        platformContributionBeforeOverheadPaise:platformContributionPaise,
        storePaidPaise:Number(stores.store_paid_paise||0),
        storeReservedPayoutPaise:Number(stores.store_reserved_paise||0),
        riderPaidPayoutPaise:Number(riders.rider_paid_paise||0),
        riderReservedPayoutPaise:Number(riders.rider_reserved_paise||0)
      },
      exclusions:["Unsettled COD/manual payments","gateway charges","taxes","refund processing costs","general operating expenses"],
      note:"Platform contribution is an operational estimate, not net profit. Rider tips are shown as a pass-through liability."
    });
  } catch (error) {
    console.warn("ADMIN_FINANCIAL_SUMMARY_FAILED",String(error?.message||error).slice(0,180));
    return adminD1ReadFailure(error, "Could not calculate full-ledger financial summary", "financial-summary");
  }
}

// ADMIN: LIST STORES (read-only)
    if (url.pathname === "/api/admin/stores" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const result = await env.DB.prepare(`
          SELECT s.id, s.owner_id, u.name AS owner_name, u.email AS owner_email,
            u.phone AS owner_phone, s.name, s.address, s.latitude, s.longitude,
            s.status, s.created_at
          FROM stores s
          LEFT JOIN users u ON u.id = s.owner_id
          ORDER BY s.created_at DESC
          LIMIT 200
        `).all();
        return response({ success: true, count: (result.results || []).length, stores: result.results || [] });
      } catch (error) {
        return response({ success: false, message: "Could not fetch stores" }, 500);
      }
    }

    // ADMIN: LIST PRODUCTS (read-only)
    if (url.pathname === "/api/admin/products" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const result = await env.DB.prepare(`
          SELECT p.id, p.store_id, s.name AS store_name, p.name,
            p.description, p.price_paise, p.stock, p.image_key,
            p.active, p.created_at
          FROM products p
          LEFT JOIN stores s ON s.id = p.store_id
          ORDER BY p.created_at DESC
          LIMIT 300
        `).all();
        return response({ success: true, count: (result.results || []).length, products: result.results || [] });
      } catch (error) {
        return response({ success: false, message: "Could not fetch products" }, 500);
      }
    }

    // ADMIN: ASSIGN RIDER TO THE COMPLETE CHECKOUT GROUP (D1).
    // A customer checkout with multiple Store orders is one Rider trip.
    if (url.pathname === "/api/admin/orders/assign-rider" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const body = await request.json();
        const orderId = String(body.orderId || "").trim();
        const riderId = String(body.riderId || "").trim();
        if (!orderId || !riderId) {
          return response({ success: false, message: "orderId and riderId are required" }, 400);
        }

        const selectedOrder = await env.DB.prepare(
          "SELECT id,status,rider_id,batch_group_id,payment_status,rider_accepted_at,pickup_verified_at,cancellation_locked FROM orders WHERE id=? LIMIT 1"
        ).bind(orderId).first();
        if (!selectedOrder) return response({ success: false, message: "Order not found" }, 404);

        const groupId = String(selectedOrder.batch_group_id || selectedOrder.id);
        const groupQuery = await env.DB.prepare(`
          SELECT id,status,rider_id,batch_group_id,payment_status,
                 rider_accepted_at,pickup_verified_at,cancellation_locked
          FROM orders
          WHERE COALESCE(NULLIF(batch_group_id,''),id)=?
            AND LOWER(status) NOT IN ('cancelled','rejected')
          ORDER BY created_at ASC,id ASC
        `).bind(groupId).all();
        const groupRows = groupQuery.results || [];
        if (!groupRows.length) return response({ success: false, message: "Active checkout orders were not found" }, 404);

        // Never change Rider ownership once any Store order has been accepted,
        // picked up, delivered or cancellation-locked.
        const progressed = groupRows.some(row => {
          const status = String(row.status || "").toLowerCase();
          return row.rider_accepted_at != null ||
            row.pickup_verified_at != null ||
            Number(row.cancellation_locked || 0) === 1 ||
            ["picked_up","out_for_delivery","delivered"].includes(status);
        });
        if (progressed) {
          return response({
            success: false,
            code: "CHECKOUT_GROUP_ALREADY_ACCEPTED",
            message: "This checkout has already progressed. Rider assignment cannot be changed; Admin must resolve it without splitting the trip.",
            orderIds: groupRows.map(row => row.id)
          }, 409);
        }

        const allowedStatuses = ["placed","confirmed","preparing","ready_for_pickup"];
        const allowedPaymentStatuses = ["cod","verified","paid","completed"];
        for (const row of groupRows) {
          if (!allowedStatuses.includes(String(row.status || "").toLowerCase())) {
            return response({
              success: false,
              code: "CHECKOUT_GROUP_STATUS_NOT_ASSIGNABLE",
              message: "Every active Store order in the checkout must be in a pre-pickup status before assignment.",
              orderId: row.id,
              status: row.status
            }, 409);
          }
          if (!allowedPaymentStatuses.includes(String(row.payment_status || "").toLowerCase())) {
            return response({
              success: false,
              code: "CHECKOUT_GROUP_PAYMENT_NOT_VERIFIED",
              message: "Rider assignment is blocked until the complete checkout payment is COD or verified.",
              orderId: row.id,
              paymentStatus: row.payment_status
            }, 409);
          }
        }

        const hasCod = groupRows.some(row => String(row.payment_status || "").toLowerCase() === "cod");
        const rider = await env.DB.prepare(
          "SELECT u.id,u.name,u.role,u.status,u.email_verification_required,u.email_verified_at,rp.approved,rp.suspended,rp.cod_assignment_restricted FROM users u LEFT JOIN rider_profiles rp ON rp.rider_id=u.id WHERE u.id=? LIMIT 1"
        ).bind(riderId).first();
        if (!rider || rider.role !== "rider") {
          return response({ success: false, message: "Selected rider was not found" }, 404);
        }
        if (String(rider.status || "").toLowerCase() !== "active" ||
            Number(rider.approved) !== 1 || Number(rider.suspended) === 1) {
          return response({ success: false, message: "Selected rider is not approved and active" }, 409);
        }
        if (Number(rider.email_verification_required || 0) === 1 || !rider.email_verified_at) {
          return response({ success: false, message: "Selected Rider must verify their email before receiving orders." }, 409);
        }
        // COD settlement restrictions must not block a prepaid checkout.
        if (hasCod && Number(rider.cod_assignment_restricted) === 1) {
          return response({ success: false, message: "Rider is restricted due to outstanding COD settlement" }, 409);
        }

        const now = new Date().toISOString();
        const statements = [];
        const assignmentNote = "Admin assigned complete checkout group " + groupId + " to Rider " + riderId;
        for (const row of groupRows) {
          const oldStatus = String(row.status || "").toLowerCase();
          const oldRiderId = String(row.rider_id || "");
          const paymentStatus = String(row.payment_status || "").toLowerCase();
          statements.push(env.DB.prepare(`
            UPDATE orders
            SET rider_id=?,rider_accepted_at=NULL,updated_at=?
            WHERE id=?
              AND COALESCE(NULLIF(batch_group_id,''),id)=?
              AND COALESCE(rider_id,'')=?
              AND LOWER(status)=?
              AND LOWER(status) IN ('placed','confirmed','preparing','ready_for_pickup')
              AND LOWER(payment_status)=?
              AND LOWER(payment_status) IN ('cod','verified','paid','completed')
              AND rider_accepted_at IS NULL
              AND pickup_verified_at IS NULL
              AND COALESCE(cancellation_locked,0)=0
              AND EXISTS (
                SELECT 1 FROM users u
                JOIN rider_profiles rp ON rp.rider_id=u.id
                WHERE u.id=? AND u.role='rider'
                  AND LOWER(u.status)='active'
                  AND COALESCE(rp.approved,0)=1
                  AND COALESCE(rp.suspended,0)=0
                  AND u.email_verified_at IS NOT NULL
                  AND COALESCE(u.email_verification_required,0)=0
                  AND (LOWER(?)!='cod' OR COALESCE(rp.cod_assignment_restricted,0)=0)
              )
          `).bind(
            riderId,now,row.id,groupId,oldRiderId,oldStatus,paymentStatus,
            riderId,paymentStatus
          ));
          statements.push(env.DB.prepare(`
            INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at)
            SELECT ?,o.id,?,o.status,o.status,?,?
            FROM orders o
            WHERE o.id=? AND o.rider_id=? AND o.updated_at=?
          `).bind(
            crypto.randomUUID(),authResult.user.id,assignmentNote,now,row.id,riderId,now
          ));
        }

        const ids = groupRows.map(row => String(row.id));
        const slots = ids.map(() => "?").join(",");
        // Force the D1 batch to roll back if even one child order or audit event
        // did not commit for the same Rider and timestamp.
        statements.push(env.DB.prepare(`
          INSERT INTO payments(id,order_id,gateway,amount_paise)
          SELECT 'RIDER_ADMIN_GROUP_ASSIGN_GUARD',NULL,NULL,NULL
          WHERE (SELECT COUNT(*) FROM orders
            WHERE id IN (${slots}) AND rider_id=? AND updated_at=?) != ?
        `).bind(...ids,riderId,now,groupRows.length));

        let results;
        try {
          results = await env.DB.batch(statements);
        } catch (error) {
          return response({
            success: false,
            code: "CHECKOUT_GROUP_ASSIGNMENT_CONFLICT",
            message: "Checkout changed during assignment. No partial Rider assignment was applied; refresh and retry."
          }, 409);
        }
        for (let index = 0; index < groupRows.length; index++) {
          if (Number(results[index * 2]?.meta?.changes || 0) !== 1 ||
              Number(results[index * 2 + 1]?.meta?.changes || 0) !== 1) {
            return response({
              success: false,
              code: "CHECKOUT_GROUP_ASSIGNMENT_CONFLICT",
              message: "Checkout changed during assignment. No partial Rider assignment was applied; refresh and retry."
            }, 409);
          }
        }

        return response({
          success: true,
          message: "Complete checkout assigned to one Rider",
          groupId,
          assignedOrderIds: ids,
          assignedCount: ids.length,
          order: { id: orderId, rider_id: riderId },
          rider: { id: rider.id, name: rider.name }
        });
      } catch (error) {
        return response({ success: false, message: "Could not assign the complete checkout to the Rider" }, 500);
      }
    }

    // ADMIN: LIST RIDERS (read-only)
    if (url.pathname === "/api/admin/riders" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const result = await env.DB.prepare(`
          SELECT u.id, u.name, u.email, u.phone, u.role, u.status,
            u.email_verification_required, u.email_verified_at,
            u.current_latitude, u.current_longitude, u.created_at,
            rp.vehicle_type, rp.vehicle_number, rp.upi_id,
            rp.approved, rp.suspended, rp.admin_note, rp.last_seen,
            COALESCE(rp.online,0) AS duty_requested_online,
            CASE
              WHEN COALESCE(rp.online,0)=1
                AND rp.last_seen IS NOT NULL
                AND datetime(rp.last_seen)>=datetime('now','-30 seconds')
                AND u.status='active'
                AND u.email_verified_at IS NOT NULL
                AND COALESCE(u.email_verification_required,0)=0
                AND COALESCE(rp.approved,0)=1
                AND COALESCE(rp.suspended,0)=0
              THEN 1 ELSE 0
            END AS online,
            rp.rating_avg, rp.rating_count, rp.kyc_status,
            COALESCE((SELECT SUM(de.amount_paise) FROM delivery_earnings de WHERE de.rider_id=u.id),0) AS total_earned_paise,
            COALESCE((SELECT SUM(o.total_paise) FROM orders o INDEXED BY idx_orders_rider_delivered_cod
              WHERE o.rider_id=u.id AND LOWER(o.status)='delivered'
                AND (
                ${riderCodOrderPredicateSql("o")}
                OR EXISTS(SELECT 1 FROM rider_cod_settlement_allocations ca WHERE ca.order_id=o.id)
              )),0) AS cod_collected_paise,
            COALESCE((SELECT SUM(c.amount_paise) FROM rider_cod_settlements c
              WHERE c.rider_id=u.id AND LOWER(c.status) IN ('verified','approved')),0) AS cod_settled_paise,
            COALESCE((SELECT SUM(c.amount_paise) FROM rider_cod_settlements c
              WHERE c.rider_id=u.id AND LOWER(c.status)='pending'),0) AS cod_pending_paise,
            rp.cod_review_flagged, rp.cod_assignment_restricted, rp.cod_limit_breaches,
            rp.last_cod_breach_at, rp.cod_restriction_reason, rp.cod_auto_cleared_at, rp.cod_settlement_verified_at,
            rp.kyc_document_key, rp.created_at AS profile_created_at,
            rp.updated_at AS profile_updated_at
          FROM users u
          LEFT JOIN rider_profiles rp ON rp.rider_id = u.id
          WHERE u.role = 'rider'
          ORDER BY u.created_at DESC LIMIT 200
        `).all();
        return response({ success: true, count: (result.results || []).length, riders: result.results || [] });
      } catch (error) {
        return adminD1ReadFailure(error, "Could not fetch riders", "admin-riders");
      }
    }

    // ADMIN: RIDER KYC REVIEW QUEUE. Photos are returned only for a selected Rider.
    if (url.pathname === "/api/admin/rider-kyc" && ["GET", "POST"].includes(request.method)) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        if (request.method === "GET") {
          const riderId = String(url.searchParams.get("rider_id") || "").trim();
          if (riderId) {
            const submission = await env.DB.prepare(`
              SELECT k.*,u.name AS rider_name,u.email AS rider_email,u.phone AS rider_phone,
                rp.vehicle_type,rp.vehicle_number,rp.approved AS rider_approved,
                rp.suspended AS rider_suspended,rp.kyc_status AS profile_kyc_status
              FROM rider_kyc_submissions k
              JOIN users u ON u.id=k.rider_id
              LEFT JOIN rider_profiles rp ON rp.rider_id=k.rider_id
              WHERE k.rider_id=? LIMIT 1
            `).bind(riderId).first();
            if (!submission) return response({ success: false, message: "KYC submission not found" }, 404);
            return response({ success: true, submission });
          }
          const result = await env.DB.prepare(`
            SELECT k.id,k.rider_id,k.license_number,k.vehicle_reg_number,k.id_last4,
              k.emergency_contact_name,k.emergency_contact_phone,k.status,k.admin_note,
              k.submitted_at,k.updated_at,u.name AS rider_name,u.email AS rider_email,
              u.phone AS rider_phone,rp.vehicle_type,rp.vehicle_number,
              rp.approved AS rider_approved,rp.suspended AS rider_suspended,
              rp.kyc_status AS profile_kyc_status
            FROM rider_kyc_submissions k
            JOIN users u ON u.id=k.rider_id
            LEFT JOIN rider_profiles rp ON rp.rider_id=k.rider_id
            ORDER BY CASE k.status WHEN 'pending' THEN 0 WHEN 'rejected' THEN 1 ELSE 2 END,
              k.submitted_at DESC LIMIT 250
          `).all();
          return response({ success: true, submissions: result.results || [] });
        }

        const body = await request.json().catch(() => ({}));
        const riderId = String(body.riderId || body.rider_id || "").trim();
        const decision = String(body.decision || "").trim().toLowerCase();
        const adminNote = String(body.adminNote || body.admin_note || "").trim().slice(0, 1000);
        if (!riderId || riderId.length > 100 || !["approve", "reject"].includes(decision)) {
          return response({ success: false, message: "Rider ID and a valid KYC decision are required" }, 400);
        }
        if (decision === "reject" && adminNote.length < 8) {
          return response({ success: false, message: "Add a clear rejection reason of at least 8 characters" }, 400);
        }

        const now = new Date().toISOString();
        const nextStatus = decision === "approve" ? "approved" : "rejected";
        const result = await env.DB.batch([
          env.DB.prepare(`
            UPDATE rider_kyc_submissions SET status=?,admin_note=?,updated_at=?
            WHERE rider_id=? AND status='pending'
              AND EXISTS(SELECT 1 FROM rider_profiles WHERE rider_id=?)
          `).bind(nextStatus, adminNote || null, now, riderId, riderId),
          env.DB.prepare(`
            UPDATE rider_profiles SET kyc_status=?,updated_at=?
            WHERE rider_id=? AND EXISTS(
              SELECT 1 FROM rider_kyc_submissions WHERE rider_id=? AND status=?
            )
          `).bind(nextStatus, now, riderId, riderId, nextStatus),
          env.DB.prepare(`
            INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json,created_at)
            SELECT ?,?,?,?,?,?,?,?
            WHERE EXISTS(
              SELECT 1 FROM rider_kyc_submissions WHERE rider_id=? AND status=? AND updated_at=?
            )
          `).bind(
            crypto.randomUUID(), authResult.user.id, authResult.user.email || "",
            "RIDER_KYC_" + decision.toUpperCase(), "rider_kyc", riderId,
            JSON.stringify({ decision, adminNote }), now, riderId, nextStatus, now
          )
        ]);
        if (result[0]?.meta?.changes !== 1 || result[1]?.meta?.changes !== 1) {
          return response({ success: false, message: "Pending KYC submission not found or already reviewed; refresh the queue" }, 409);
        }
        return response({ success: true, riderId, status: nextStatus, reviewedAt: now });
      } catch (error) {
        return adminD1ReadFailure(error, "Could not process Rider KYC review", "rider-kyc");
      }
    }

    // ADMIN: RIDER OPERATIONAL SECURITY EVENTS (read-only).
    if (url.pathname === "/api/admin/rider-security-logs" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      try {
        const result = await env.DB.prepare(`
          SELECT l.id,l.rider_id,l.order_id,l.event_type,l.attempted_action,l.result,l.created_at,
            u.name AS rider_name,u.phone AS rider_phone
          FROM rider_security_logs l
          LEFT JOIN users u ON u.id=l.rider_id
          ORDER BY l.created_at DESC LIMIT 250
        `).all();
        return response({ success: true, logs: result.results || [] });
      } catch (error) {
        return adminD1ReadFailure(error, "Could not load Rider security events", "rider-security-logs");
      }
    }

    // ADMIN: LIST CUSTOMERS (read-only)
    if (url.pathname === "/api/admin/customers" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;

      try {
        const result = await env.DB.prepare(`
          SELECT id, name, email, phone, role, status, created_at
          FROM users
          WHERE role = 'customer'
          ORDER BY created_at DESC
          LIMIT 300
        `).all();
        return response({ success: true, count: (result.results || []).length, customers: result.results || [] });
      } catch (error) {
        return response({ success: false, message: "Could not fetch customers" }, 500);
      }
    }


    // COMPAT: original Kotlin Rider app read-only sync mapped to shared Chutki D1.
    if (url.pathname === "/api/rider/sync" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["rider"]);
      if (roleError) return roleError;
      try {
        const uid = authResult.user.id;
        const [profile, orderRows, storeRows, settingRows, payoutRows, settlementRows, ratingRows, sosRows, kycRow, agreementRow, feedbackRows, financialRow] = await Promise.all([
          env.DB.prepare("SELECT u.id,u.name,u.email,u.phone,u.current_latitude,u.current_longitude,rp.vehicle_type,rp.vehicle_number,rp.upi_id,rp.approved,rp.online,rp.suspended,rp.admin_note,rp.rating_avg,rp.rating_count,rp.kyc_status,rp.shift_started_at,rp.last_seen,rp.gps_accuracy FROM users u LEFT JOIN rider_profiles rp ON rp.rider_id=u.id WHERE u.id=? AND u.role='rider'").bind(uid).first(),
          env.DB.prepare("SELECT o.id,o.batch_group_id,o.customer_id,cu.name AS customer_name,cu.phone AS customer_phone,o.store_id,s.name AS store_name,s.address AS store_address,s.latitude AS store_latitude,s.longitude AS store_longitude,o.rider_id,o.pickup_code_hash,o.status,o.subtotal_paise,o.delivery_fee_paise,o.total_paise,o.payment_status,o.payment_method,o.created_at,o.updated_at,o.delivery_latitude,o.delivery_longitude,o.rider_accepted_at,o.pickup_verified_at,o.cancellation_locked,o.delivery_otp_hash,o.delivery_otp_expires_at,o.delivery_proof_photo,o.rider_latitude,o.rider_longitude,o.distance_km,o.rider_earning_paise FROM orders o LEFT JOIN users cu ON cu.id=o.customer_id LEFT JOIN stores s ON s.id=o.store_id WHERE o.rider_id=? AND LOWER(o.status) NOT IN ('cancelled') AND EXISTS (SELECT 1 FROM users u JOIN rider_profiles rp ON rp.rider_id=u.id WHERE u.id=? AND u.role='rider' AND u.status='active' AND rp.approved=1 AND rp.suspended=0 AND u.email_verified_at IS NOT NULL AND COALESCE(u.email_verification_required,0)=0) ORDER BY o.created_at DESC LIMIT 100").bind(uid,uid).all(),
          env.DB.prepare("SELECT id,name,address,latitude,longitude,status FROM stores WHERE status='active' ORDER BY name LIMIT 300").all(),
          env.DB.prepare(`
            SELECT key,value FROM app_settings
            UNION ALL
            SELECT '__public_admin_upi_id' AS key,
                   json_extract(value_json,'$.upiId') AS value
            FROM admin_documents
            WHERE path='publicSettings'
              AND json_valid(value_json)
              AND json_type(value_json,'$.upiId')='text'
          `).all(),
          env.DB.prepare("SELECT id,amount_paise,upi_id_snapshot,status,created_at,paid_at FROM rider_payout_requests WHERE rider_id=? ORDER BY created_at DESC LIMIT 100").bind(uid).all(),
          env.DB.prepare("SELECT id,amount_paise,payment_reference,rider_note,status,created_at FROM rider_cod_settlements WHERE rider_id=? ORDER BY created_at DESC LIMIT 100").bind(uid).all(),
          env.DB.prepare("SELECT id,order_id,rating,comment,created_at FROM rider_ratings WHERE rider_id=? ORDER BY created_at DESC LIMIT 100").bind(uid).all(),
          env.DB.prepare("SELECT id,order_id,message,status,created_at FROM rider_sos_events WHERE rider_id=? ORDER BY created_at DESC LIMIT 50").bind(uid).all(),
          env.DB.prepare("SELECT license_number,vehicle_reg_number,id_last4,emergency_contact_name,emergency_contact_phone,status,admin_note,id_document_photo,selfie_photo,submitted_at FROM rider_kyc_submissions WHERE rider_id=?").bind(uid).first(),
          env.DB.prepare("SELECT agreement_version,agreement_hash,accepted_at FROM rider_agreement_acceptances WHERE rider_id=? ORDER BY accepted_at DESC LIMIT 1").bind(uid).first(),
          env.DB.prepare("SELECT id,name,phone,subject,message,status,admin_reply,created_at FROM rider_feedback WHERE rider_id=? ORDER BY created_at DESC LIMIT 50").bind(uid).all(),
          env.DB.prepare(`
            SELECT
              COALESCE((SELECT SUM(total_paise) FROM orders INDEXED BY idx_orders_rider_delivered_cod
                WHERE rider_id=? AND LOWER(status)='delivered'
                  AND (
                    ${riderCodOrderPredicateSql("orders")}
                    OR EXISTS(SELECT 1 FROM rider_cod_settlement_allocations ca WHERE ca.order_id=orders.id)
                  )),0) AS cod_collected_paise,
              COALESCE((SELECT SUM(amount_paise) FROM rider_cod_settlements
                WHERE rider_id=? AND LOWER(status) IN ('verified','approved')),0) AS cod_deposited_paise,
              COALESCE((SELECT SUM(amount_paise) FROM rider_cod_settlements
                WHERE rider_id=? AND LOWER(status)='pending'),0) AS cod_pending_paise,
              COALESCE((SELECT SUM(amount_paise) FROM delivery_earnings
                WHERE rider_id=?),0) AS total_earned_paise,
              COALESCE((SELECT SUM(amount_paise) FROM rider_payout_requests
                WHERE rider_id=? AND LOWER(status)='paid'),0) AS paid_payout_paise,
              COALESCE((SELECT SUM(amount_paise) FROM rider_payout_requests
                WHERE rider_id=? AND LOWER(status) IN ('pending','approved')),0) AS pending_payout_paise,
              COALESCE((SELECT SUM(MAX(0,de.amount_paise
                  - COALESCE((SELECT SUM(a.amount_paise) FROM rider_payout_allocations a WHERE a.earning_id=de.id),0)
                  - COALESCE((SELECT SUM(p.amount_paise) FROM rider_payout_allocation_parts p WHERE p.earning_id=de.id),0)))
                FROM delivery_earnings de
                WHERE de.rider_id=? AND de.status='pending'),0) AS available_payout_paise,
              (SELECT COUNT(*) FROM orders o INDEXED BY idx_orders_rider_delivered_cod
                WHERE o.rider_id=? AND LOWER(o.status)='delivered'
                  AND NOT EXISTS (SELECT 1 FROM delivery_earnings de WHERE de.rider_id=o.rider_id AND de.order_id=o.id)
              ) AS unreconciled_delivered_orders,
              (${riderCodRemainingBalanceSql()}) AS cod_available_for_deposit_paise
          `).bind(uid,uid,uid,uid,uid,uid,uid,uid,uid,uid,uid).first()
        ]);
        if(!profile) return response({success:false,message:"Rider profile not found"},404);
        const settings={};
        for(const row of settingRows.results||[]){try{settings[row.key]=JSON.parse(row.value)}catch{settings[row.key]=Number.isFinite(Number(row.value))?Number(row.value):row.value}}
        // Authenticated Rider sync must consume the same published Admin UPI
        // setting as /api/public-settings. app_settings alone does not contain
        // Admin's published UPI ID, so without this overlay the Android model
        // falls back to an obsolete hard-coded recipient.
        const publishedAdminUpiId=String(settings.__public_admin_upi_id||"").trim();
        delete settings.__public_admin_upi_id;
        if(publishedAdminUpiId) settings.upiId=publishedAdminUpiId;
        // Keep Rider previews on the same Admin-configured values used by
        // the authoritative delivery-completion earning calculation.
        const riderEarningConfig=await getRiderEarningConfig(env);
        settings.riderBaseFee=riderEarningConfig.minimumPaise/100;
        settings.riderMinTripEarning=riderEarningConfig.minimumPaise/100;
        settings.riderPerKmRate=riderEarningConfig.extraPerKmPaise/100;
        settings.riderBaseDistanceKm=riderEarningConfig.includedKm;
        settings.distanceEarningsEnabled=riderEarningConfig.distanceEarningsEnabled;
        settings.distanceRoadMultiplier=riderEarningConfig.distanceRoadMultiplier;
        const stores=(storeRows.results||[]).map(s=>({id:s.id,name:s.name,address:s.address||"",lat:s.latitude,lng:s.longitude}));
        const orders=[];
        const riderOrderRows=orderRows.results||[];

        // Fetch all order items in one indexed D1 query instead of one awaited
        // query per order. This removes the startup N+1 query bottleneck while
        // keeping the same order/item payload and the existing 100-order cap.
        const orderItemsById=new Map();
        if(riderOrderRows.length){
          const orderIds=riderOrderRows.map(o=>String(o.id));
          const placeholders=orderIds.map(()=>"?").join(",");
          const itemRows=await env.DB.prepare(
            `SELECT order_id,product_name AS name,quantity AS qty
             FROM order_items WHERE order_id IN (${placeholders})`
          ).bind(...orderIds).all();
          for(const item of itemRows.results||[]){
            const key=String(item.order_id||"");
            if(!orderItemsById.has(key)) orderItemsById.set(key,[]);
            orderItemsById.get(key).push({
              name:String(item.name||"Item"),
              qty:Math.max(1,Number(item.qty)||1)
            });
          }
        }

        for(const o of riderOrderRows){
          const items=orderItemsById.get(String(o.id))||[];
          const rawStatus = String(o.status || "").toLowerCase();
          const withinStoreGeofence = Number(profile.approved) === 1 &&
            Number(profile.online) === 1 &&
            Number(profile.suspended) === 0 &&
            isWithinStorePickupGeofence({
              gps_last_seen: profile.last_seen,
              gps_accuracy: profile.gps_accuracy,
              rider_current_latitude: profile.current_latitude,
              rider_current_longitude: profile.current_longitude,
              store_latitude: o.store_latitude,
              store_longitude: o.store_longitude
            });
          const pickupCode = rawStatus === "ready_for_pickup" && !!o.rider_accepted_at &&
            !!o.pickup_code_hash && withinStoreGeofence
            ? await getEncryptedPickupCode(env, o.id, o.pickup_code_hash)
            : null;
          const sm={placed:"PENDING",confirmed:"ACCEPTED",preparing:"PREPARING",ready_for_pickup:"READY_FOR_PICKUP",picked_up:"PICKED_UP",out_for_delivery:"OUT_FOR_DELIVERY",delivered:"DELIVERED",cancelled:"CANCELLED"};
          orders.push({orderId:o.id,batchGroupId:String(o.batch_group_id||o.id),customerUid:o.customer_id,restaurantId:o.store_id,phone:o.customer_phone||"",address:"",customerLat:o.delivery_latitude,customerLng:o.delivery_longitude,paymentMode:String(o.payment_method||"COD").toUpperCase(),paymentStatus:String(o.payment_status||"PENDING").toUpperCase(),status:sm[rawStatus]||String(o.status||"PENDING").toUpperCase(),readyForPickup:rawStatus==="ready_for_pickup",totalAmount:Number(o.total_paise||0)/100,deliveryCharge:Number(o.delivery_fee_paise||0)/100,deliveryUid:o.rider_id,assignedRiderId:o.rider_id,riderAccepted:!!o.rider_accepted_at,riderAcceptedAt:Date.parse(o.rider_accepted_at||"")||0,readyForPickupAt:rawStatus==="ready_for_pickup"?(Date.parse(o.updated_at||"")||0):0,pickupOtp:pickupCode,pickupVerified:["picked_up","out_for_delivery","delivered"].includes(rawStatus),pickupVerifiedAt:Date.parse(o.pickup_verified_at||"")||0,cancellationLocked:Number(o.cancellation_locked||0)===1||["picked_up","out_for_delivery","delivered"].includes(rawStatus),deliveryOtpHash:o.delivery_otp_hash||"",deliveryOtpExpiresAt:Date.parse(o.delivery_otp_expires_at||"")||0,deliveryProofPhoto:o.delivery_proof_photo||"",riderLat:o.rider_latitude,riderLng:o.rider_longitude,distanceKm:o.distance_km,riderEarning:Number(o.rider_earning_paise||0)/100,createdAt:Date.parse(o.created_at||"")||0,updatedAt:Date.parse(o.updated_at||"")||0,items:items});
        }
        const payouts=(payoutRows.results||[]).map(p=>({id:p.id,riderUid:uid,riderName:profile.name,riderPhone:profile.phone||"",riderUpiId:p.upi_id_snapshot||profile.upi_id||"",amount:Number(p.amount_paise||0)/100,status:String(p.status||"pending").toUpperCase(),createdAt:Date.parse(p.created_at||"")||0}));
        const settlements=(settlementRows.results||[]).map(s=>{
          const reference=String(s.payment_reference||"");
          const cash=String(s.rider_note||"").toUpperCase()==="PHYSICAL_CASH_HANDOVER" || reference==="PHYSICAL-HANDOVER" || /^CASH-/i.test(reference);
          return {id:s.id,riderUid:uid,riderName:profile.name,amount:Number(s.amount_paise||0)/100,mode:cash?"CASH":"UPI",utr:cash?"":reference,status:String(s.status||"pending").toUpperCase(),createdAt:Date.parse(s.created_at||"")||0};
        });
        const ratings=(ratingRows.results||[]).map(x=>({id:x.id,customerName:"Customer",rating:x.rating,comment:x.comment||"",createdAt:Date.parse(x.created_at||"")||0}));
        const emergencies=(sosRows.results||[]).map(x=>({id:x.id,orderId:x.order_id||"",riderId:uid,reason:"SOS",description:x.message||"",status:String(x.status||"pending").toUpperCase(),createdAt:Date.parse(x.created_at||"")||0}));
        const financialSummary={
          codCollectedPaise:Number(financialRow?.cod_collected_paise||0),
          codDepositedPaise:Number(financialRow?.cod_deposited_paise||0),
          codPendingPaise:Number(financialRow?.cod_pending_paise||0),
          codAvailableForDepositPaise:Number(financialRow?.cod_available_for_deposit_paise||0),
          totalEarnedPaise:Number(financialRow?.total_earned_paise||0),
          paidPayoutPaise:Number(financialRow?.paid_payout_paise||0),
          pendingPayoutPaise:Number(financialRow?.pending_payout_paise||0),
          availablePayoutPaise:Number(financialRow?.available_payout_paise||0),
          unreconciledDeliveredOrders:Number(financialRow?.unreconciled_delivered_orders||0)
        };
        return response({success:true,rider:{uid:profile.id,name:profile.name,email:profile.email,phone:profile.phone||"",upiId:profile.upi_id||"",vehicle:profile.vehicle_type||profile.vehicle_number||"",approved:Number(profile.approved)===1,online:Number(profile.online)===1,accuracy:profile.gps_accuracy,lastSeen:Date.parse(profile.last_seen||"")||0,shiftStartedAt:Number(profile.shift_started_at||0),suspended:Number(profile.suspended)===1,adminNote:profile.admin_note||"",ratingAvg:Number(profile.rating_avg||5),ratingCount:Number(profile.rating_count||0),lat:profile.current_latitude,lng:profile.current_longitude,kyc:{licenseNumber:kycRow?.license_number||"",vehicleRegNumber:kycRow?.vehicle_reg_number||"",idLast4:kycRow?.id_last4||"",emergencyContactName:kycRow?.emergency_contact_name||"",emergencyContactPhone:kycRow?.emergency_contact_phone||"",kycStatus:String(kycRow?.status||profile.kyc_status||"NOT_SUBMITTED").toUpperCase(),kycNote:kycRow?.admin_note||"",idDocumentPhoto:kycRow?.id_document_photo||"",selfiePhoto:kycRow?.selfie_photo||"",submittedAt:Date.parse(kycRow?.submitted_at||"")||0},agreementAccepted:!!agreementRow,privacyPolicyAccepted:!!agreementRow,agreementAcceptedVersion:agreementRow?.agreement_version||"",agreementAcceptedHash:agreementRow?.agreement_hash||"",agreementAcceptedAt:Date.parse(agreementRow?.accepted_at||"")||0},stores,adminSettings:settings,settings,orders,ratings,feedbacks:(feedbackRows.results||[]).map(f=>({id:f.id,uid:uid,role:"RIDER",name:f.name||profile.name,phone:f.phone||profile.phone||"",subject:f.subject||"",message:f.message,status:f.status,adminReply:f.admin_reply||"",createdAt:Date.parse(f.created_at||"")||0})),emergencies,settlements,payouts,financialSummary});
      } catch(error) { return response({success:false,message:"Could not sync rider data"},500); }
    }


    // RIDER KYC: persist submitted details for Admin review; never approve automatically.
    if(url.pathname==="/api/rider/kyc" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const b=await request.json().catch(()=>({}));
      const license=String(b.licenseNumber||"").trim().slice(0,40), reg=String(b.vehicleRegNumber||"").trim().slice(0,40);
      const last4=String(b.idLast4||"").replace(/\D/g,"").slice(-4), contact=String(b.emergencyContactName||"").trim().slice(0,100), phone=String(b.emergencyContactPhone||"").replace(/\D/g,"").slice(-10);
      const idPhoto=String(b.idDocumentPhoto||""), selfie=String(b.selfiePhoto||"");
      if(!license||!reg||last4.length!==4||!contact||phone.length!==10||idPhoto.length>1100000||selfie.length>1100000) return response({success:false,message:"Valid KYC details and photos (max 1.1MB each) are required"},400);
      const now=new Date(Number(b.submittedAt)||Date.now()).toISOString();
      await env.DB.prepare("INSERT INTO rider_kyc_submissions (id,rider_id,license_number,vehicle_reg_number,id_last4,emergency_contact_name,emergency_contact_phone,id_document_photo,selfie_photo,status,submitted_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,'pending',?,?) ON CONFLICT(rider_id) DO UPDATE SET license_number=excluded.license_number,vehicle_reg_number=excluded.vehicle_reg_number,id_last4=excluded.id_last4,emergency_contact_name=excluded.emergency_contact_name,emergency_contact_phone=excluded.emergency_contact_phone,id_document_photo=excluded.id_document_photo,selfie_photo=excluded.selfie_photo,status='pending',submitted_at=excluded.submitted_at,updated_at=excluded.updated_at").bind(crypto.randomUUID(),a.user.id,license,reg,last4,contact,phone,idPhoto,selfie,now,new Date().toISOString()).run();
      await env.DB.prepare("UPDATE rider_profiles SET kyc_status='pending',updated_at=? WHERE rider_id=?").bind(new Date().toISOString(),a.user.id).run();
      return response({success:true,message:"KYC submitted for Admin review",kycStatus:"PENDING"},201);
    }
    if(url.pathname==="/api/rider/agreements/accept" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const b=await request.json().catch(()=>({}));
      const version=String(b.agreementVersion||"").trim(),hash=String(b.agreementHash||"").trim();
      if(!version||version.length>40||hash.length>128)return response({success:false,message:"Agreement version and hash required"},400);
      const at=new Date(Number(b.acceptedAt)||Date.now()).toISOString();
      await env.DB.prepare("INSERT INTO rider_agreement_acceptances (id,rider_id,agreement_version,agreement_hash,agreement_title,privacy_title,accepted_at) VALUES (?,?,?,?,?,?,?)").bind(crypto.randomUUID(),a.user.id,version,hash,String(b.agreementTitle||"").slice(0,160),String(b.privacyPolicyTitle||"").slice(0,160),at).run();
      return response({success:true,message:"Agreement acceptance recorded"});
    }
    if(url.pathname==="/api/emergencies" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const b=await request.json().catch(()=>({}));
      const ids=Array.isArray(b.orderIds)?b.orderIds.map(String).slice(0,10):[];
      const desc=String(b.description||b.reason||"Emergency assistance requested").trim().slice(0,1000);
      const lat=b.lat==null?null:Number(b.lat),lng=b.lng==null?null:Number(b.lng);
      if((lat!==null&&(!Number.isFinite(lat)||lat < -90||lat>90))||(lng!==null&&(!Number.isFinite(lng)||lng < -180||lng>180)))return response({success:false,message:"Invalid GPS coordinates"},400);
      for(const orderId of ids){const own=await env.DB.prepare("SELECT id FROM orders WHERE id=? AND rider_id=?").bind(orderId,a.user.id).first();if(!own)return response({success:false,message:"An order is not assigned to this rider"},403);}
      const idsToInsert=ids.length?ids:[null];
      const batch=idsToInsert.map(orderId=>env.DB.prepare("INSERT INTO rider_sos_events (id,rider_id,order_id,latitude,longitude,message,status) VALUES (?,?,?,?,?,?,'open')").bind(crypto.randomUUID(),a.user.id,orderId,lat,lng,desc));
      await env.DB.batch(batch);
      return response({success:true,message:"Emergency alert sent to Admin",count:batch.length},201);
    }
    if(url.pathname==="/api/feedbacks" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const b=await request.json().catch(()=>({}));
      const subject=String(b.subject||"Support request").trim().slice(0,160),message=String(b.message||"").trim().slice(0,3000);
      if(!message)return response({success:false,message:"Feedback message required"},400);
      await env.DB.prepare("INSERT INTO rider_feedback (id,rider_id,name,phone,subject,message) VALUES (?,?,?,?,?,?)").bind(crypto.randomUUID(),a.user.id,a.user.name,a.user.phone,subject,message).run();
      return response({success:true,message:"Feedback submitted"},201);
    }
    if(url.pathname==="/api/security-logs" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const b=await request.json().catch(()=>({}));
      await env.DB.prepare("INSERT INTO rider_security_logs (id,rider_id,order_id,event_type,attempted_action,result) VALUES (?,?,?,?,?,?)").bind(crypto.randomUUID(),a.user.id,String(b.orderId||"").slice(0,100),String(b.eventType||"unknown").slice(0,100),String(b.attemptedAction||"").slice(0,500),String(b.result||"BLOCKED").slice(0,40)).run();
      return response({success:true},201);
    }


    // RIDER: ACCEPT ASSIGNED ORDERS. Assignment is created by Admin; rider cannot claim another rider's order.
    if(url.pathname==="/api/rider/accept-orders" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const access=await checkRiderOperationalAccess(a.user,env); if(access)return access;
      const b=await request.json().catch(()=>({})), ids=Array.isArray(b.order_ids)?[...new Set(b.order_ids.map(String).filter(x=>x.length&&x.length<100))].slice(0,20):[];
      if(!ids.length)return response({success:false,message:"Order IDs required"},400);
      const acceptableStatuses=["placed","confirmed","preparing","ready_for_pickup"];
      const acceptablePayments=["cod","verified","paid","completed"];
      const requestedIds=new Set(ids);
      const groups=new Map();
      for(const id of ids){
        const order=await env.DB.prepare(
          "SELECT id,rider_id,status,batch_group_id,rider_accepted_at,pickup_verified_at,cancellation_locked,payment_status FROM orders WHERE id=? LIMIT 1"
        ).bind(id).first();
        if(!order||String(order.rider_id||"")!==String(a.user.id)){
          return response({success:false,message:"Order is not assigned to this rider: "+id},403);
        }
        const groupId=String(order.batch_group_id||order.id);
        if(!groups.has(groupId)){
          const siblings=await env.DB.prepare(`
            SELECT id,rider_id,status,batch_group_id,rider_accepted_at,pickup_verified_at,cancellation_locked,payment_status
            FROM orders
            WHERE COALESCE(NULLIF(batch_group_id,''),id)=?
              AND LOWER(status) NOT IN ('cancelled','rejected')
            ORDER BY created_at ASC,id ASC
          `).bind(groupId).all();
          const rows=siblings.results||[];
          if(!rows.length){
            return response({success:false,code:"CHECKOUT_GROUP_NOT_FOUND",message:"Active checkout orders were not found."},409);
          }
          if(rows.some(row=>String(row.rider_id||"")!==String(a.user.id))){
            return response({
              success:false,
              code:"CHECKOUT_GROUP_ASSIGNMENT_CONFLICT",
              message:"Every active Store order in this checkout must be assigned to the same Rider before acceptance. Ask Admin to reconcile this checkout.",
              orderIds:rows.map(row=>row.id)
            },409);
          }
          if(rows.some(row=>!acceptableStatuses.includes(String(row.status||"").toLowerCase())||
            !acceptablePayments.includes(String(row.payment_status||"").toLowerCase())||
            row.pickup_verified_at!=null||Number(row.cancellation_locked||0)===1||
            ["picked_up","out_for_delivery","delivered"].includes(String(row.status||"").toLowerCase()))){
            return response({
              success:false,
              code:"CHECKOUT_GROUP_NOT_ACCEPTABLE",
              message:"Every active Store order must be payment-cleared and pre-pickup before the checkout can be accepted.",
              orderIds:rows.map(row=>row.id)
            },409);
          }
          const missingIds=rows.filter(row=>!requestedIds.has(String(row.id))).map(row=>String(row.id));
          if(missingIds.length){
            return response({
              success:false,
              code:"CHECKOUT_GROUP_INCOMPLETE",
              message:"Accept the complete multi-Store checkout as one Rider trip. Refresh the assigned trip and try again.",
              missingOrderIds:missingIds
            },409);
          }
          const alreadyAccepted=rows.filter(row=>row.rider_accepted_at!=null);
          if(alreadyAccepted.length>0&&alreadyAccepted.length!==rows.length){
            return response({
              success:false,
              code:"CHECKOUT_GROUP_ACCEPTANCE_CONFLICT",
              message:"This checkout has inconsistent acceptance state. Ask Admin to reconcile it before pickup.",
              orderIds:rows.map(row=>row.id)
            },409);
          }
          groups.set(groupId,{rows,alreadyAccepted:alreadyAccepted.length===rows.length});
        }
      }

      const expandedIds=[...groups.values()].flatMap(group=>group.rows.map(row=>String(row.id)));
      if(expandedIds.length!==ids.length||expandedIds.some(id=>!requestedIds.has(id))){
        return response({success:false,code:"CHECKOUT_GROUP_INCOMPLETE",message:"Checkout acceptance must contain every active Store order."},409);
      }
      const alreadyAcceptedGroups=[...groups.values()].filter(group=>group.alreadyAccepted);
      if(alreadyAcceptedGroups.length===groups.size){
        const acceptedAt=[...groups.values()].flatMap(group=>group.rows.map(row=>row.rider_accepted_at)).filter(Boolean).sort()[0]||null;
        return response({success:true,alreadyAccepted:true,acceptedOrderIds:expandedIds,acceptedAt});
      }
      if(alreadyAcceptedGroups.length>0){
        return response({
          success:false,
          code:"CHECKOUT_GROUP_ACCEPTANCE_CONFLICT",
          message:"Some checkout groups are already accepted while others are not. Refresh the queue and ask Admin to reconcile before retrying."
        },409);
      }

      const now=new Date().toISOString();
      const statements=expandedIds.map(id=>env.DB.prepare(
        "UPDATE orders SET rider_accepted_at=?,updated_at=? WHERE id=? AND rider_id=? AND rider_accepted_at IS NULL AND pickup_verified_at IS NULL AND COALESCE(cancellation_locked,0)=0 AND lower(status) IN ('placed','confirmed','preparing','ready_for_pickup') AND lower(payment_status) IN ('cod','verified','paid','completed')"
      ).bind(now,now,id,a.user.id));
      const idSlots=expandedIds.map(()=>"?").join(",");
      statements.push(env.DB.prepare(
        "INSERT INTO payments(id,order_id,gateway,amount_paise) SELECT 'RIDER_ACCEPT_GROUP_GUARD',NULL,NULL,NULL WHERE (SELECT COUNT(*) FROM orders WHERE id IN ("+idSlots+") AND rider_id=? AND rider_accepted_at=? AND updated_at=? AND lower(status) IN ('placed','confirmed','preparing','ready_for_pickup') AND lower(payment_status) IN ('cod','verified','paid','completed')) != ?"
      ).bind(...expandedIds,a.user.id,now,now,expandedIds.length));
      // A second tap / retry can race with the first acceptance request.
      // The winning request has already accepted the full group; the losing
      // request's conditional UPDATE then changes 0 rows. Re-read D1 and
      // return idempotent success only when the entire checkout is now
      // accepted by this same Rider. Never mask split ownership or partial state.
      const reconcileConcurrentAcceptance=async()=>{
        try{
          const committedRows=[];
          for(const [groupId,group] of groups){
            const latest=await env.DB.prepare(`
              SELECT id,rider_id,status,batch_group_id,payment_status,rider_accepted_at
              FROM orders
              WHERE COALESCE(NULLIF(batch_group_id,''),id)=?
                AND LOWER(status) NOT IN ('cancelled','rejected')
              ORDER BY created_at ASC,id ASC
            `).bind(groupId).all();
            const rows=latest.results||[];
            const expectedIds=group.rows.map(row=>String(row.id)).sort();
            const currentIds=rows.map(row=>String(row.id)).sort();
            if(rows.length!==group.rows.length ||
              currentIds.some((id,index)=>id!==expectedIds[index]) ||
              rows.some(row=>{
                const status=String(row.status||'').toLowerCase();
                return String(row.rider_id||'')!==String(a.user.id) ||
                  row.rider_accepted_at==null ||
                  (!acceptableStatuses.includes(status) &&
                    !['picked_up','out_for_delivery','delivered'].includes(status)) ||
                  !acceptablePayments.includes(String(row.payment_status||'').toLowerCase());
              })){
              return null;
            }
            committedRows.push(...rows);
          }
          if(committedRows.length!==expandedIds.length) return null;
          const acceptedAt=committedRows.map(row=>String(row.rider_accepted_at||'')).filter(Boolean).sort()[0]||now;
          return response({
            success:true,
            alreadyAccepted:true,
            concurrentAcceptance:true,
            acceptedOrderIds:expandedIds,
            acceptedAt
          });
        }catch{
          return null;
        }
      };
      try {
        const results=await env.DB.batch(statements);
        if(results.slice(0,expandedIds.length).some(result=>Number(result?.meta?.changes||0)!==1)){
          const reconciled=await reconcileConcurrentAcceptance();
          if(reconciled)return reconciled;
          return response({
            success:false,
            code:"CHECKOUT_GROUP_ACCEPTANCE_RACE",
            message:"Checkout changed while accepting. Refresh the trip and check its latest status before retrying."
          },409);
        }
      } catch {
        const reconciled=await reconcileConcurrentAcceptance();
        if(reconciled)return reconciled;
        return response({
          success:false,
          code:"CHECKOUT_GROUP_ACCEPTANCE_RACE",
          message:"Checkout changed while accepting. Refresh the trip and check its latest status before retrying."
        },409);
      }
      return response({success:true,acceptedOrderIds:expandedIds,acceptedAt:now});
    }
    // RIDER: PASS A PRE-PICKUP TRIP TO THE NEXT AVAILABLE APPROVED RIDER.
    if(url.pathname==="/api/rider/pass-orders" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const access=await checkRiderOperationalAccess(a.user,env); if(access)return access;
      const b=await request.json().catch(()=>({}));
      const requestedIds=Array.isArray(b.order_ids)?[...new Set(b.order_ids.map(String).filter(x=>x.length>0&&x.length<100))].slice(0,20):[];
      if(!requestedIds.length)return response({success:false,message:"Order IDs required"},400);
      const groups=new Map();
      for(const id of requestedIds){
        const o=await env.DB.prepare("SELECT id,rider_id,status,batch_group_id,rider_accepted_at,pickup_verified_at FROM orders WHERE id=?").bind(id).first();
        if(!o||o.rider_id!==a.user.id)return response({success:false,message:"Order is not assigned to this rider"},403);
        const key=String(o.batch_group_id||o.id);
        if(!groups.has(key)){
          const siblings=await env.DB.prepare(`
            SELECT id,rider_id,status,batch_group_id,payment_status,rider_accepted_at,pickup_verified_at
            FROM orders WHERE COALESCE(NULLIF(batch_group_id,''),id)=?
              AND LOWER(status) NOT IN ('cancelled','rejected')
            ORDER BY created_at ASC
          `).bind(key).all();
          const rows=siblings.results||[];
          if(!rows.length||rows.some(row=>row.rider_id&&row.rider_id!==a.user.id))
            return response({success:false,code:"CHECKOUT_GROUP_ASSIGNMENT_CONFLICT",message:"All active Store orders in this checkout must remain assigned to the same Rider. Ask Admin to reconcile the checkout group."},409);
          if(rows.some(row=>row.rider_accepted_at!=null||row.pickup_verified_at!=null||
            ["picked_up","out_for_delivery","delivered"].includes(String(row.status||"").toLowerCase())))
            return response({success:false,code:"CHECKOUT_GROUP_ALREADY_ACCEPTED",message:"A checkout group cannot be passed after the Rider has accepted it or any Store order has been picked up/delivered."},409);
          const passableStatuses=["placed","confirmed","preparing","ready_for_pickup"];
          if(rows.some(row=>!passableStatuses.includes(String(row.status||"").toLowerCase())))
            return response({success:false,message:"Only pre-pickup active checkout groups can be passed"},409);
          groups.set(key,rows);
        }
      }
      const rows=[...groups.values()].flat();
      const lat=Number(b.fallbackLat),lng=Number(b.fallbackLng);
      const candidates=await env.DB.prepare(`
        SELECT u.id,u.current_latitude,u.current_longitude,
          rp.last_seen,COALESCE(rp.cod_assignment_restricted,0) AS cod_assignment_restricted,
          COALESCE((SELECT COUNT(DISTINCT COALESCE(NULLIF(x.batch_group_id,''),x.id))
            FROM orders x WHERE x.rider_id=u.id
              AND LOWER(x.status) NOT IN ('delivered','cancelled','rejected')),0) AS active_order_count
        FROM users u JOIN rider_profiles rp ON rp.rider_id=u.id
        WHERE u.role='rider' AND LOWER(u.status)='active'
          AND COALESCE(rp.approved,0)=1 AND COALESCE(rp.suspended,0)=0
          AND COALESCE(rp.online,0)=1 AND rp.last_seen IS NOT NULL
          AND datetime(rp.last_seen)>=datetime('now','-30 seconds')
          AND u.email_verified_at IS NOT NULL AND COALESCE(u.email_verification_required,0)=0
          AND u.id<>? AND u.current_latitude IS NOT NULL AND u.current_longitude IS NOT NULL
      `).bind(a.user.id).all();
      const eligible=(candidates.results||[]).map(row=>({
        ...row,latitude:row.current_latitude,longitude:row.current_longitude,
        active_order_count:Math.max(0,Number(row.active_order_count)||0)
      }));
      const includesCod=rows.some(order=>String(order.payment_status||"").toLowerCase()==="cod");
      const codSafeCandidates=eligible.filter(candidate=>
        !includesCod||Number(candidate.cod_assignment_restricted||0)!==1
      );
      let next=null;
      if(Number.isFinite(lat)&&Number.isFinite(lng)&&Math.abs(lat)<=90&&Math.abs(lng)<=180){
        const ranked=codSafeCandidates.map(c=>{
          const la=Number(c.current_latitude),lo=Number(c.current_longitude);
          const rad=v=>v*Math.PI/180,dl=rad(la-lat),dn=rad(lo-lng);
          const h=Math.sin(dl/2)**2+Math.cos(rad(lat))*Math.cos(rad(la))*Math.sin(dn/2)**2;
          return {candidate:c,d:6371*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h))};
        }).sort((x,y)=>x.candidate.active_order_count-y.candidate.active_order_count||x.d-y.d);
        next=ranked[0]?.candidate||null;
      }
      if(!next)return response({success:true,reassigned:false,message:"No eligible approved online Rider is currently available for this checkout group"});
      const now=new Date().toISOString();
      const reason=String(b.reason||"Rider passed checkout group").slice(0,200);
      const statements=[];
      for(const o of rows){
        statements.push(env.DB.prepare(`
          UPDATE orders SET rider_id=?,rider_accepted_at=NULL,updated_at=?
          WHERE id=? AND (rider_id=? OR rider_id IS NULL) AND status=?
            AND rider_accepted_at IS NULL AND pickup_verified_at IS NULL
            AND LOWER(status) IN ('placed','confirmed','preparing','ready_for_pickup')
            AND EXISTS(SELECT 1 FROM users u JOIN rider_profiles rp ON rp.rider_id=u.id
              WHERE u.id=? AND u.role='rider' AND LOWER(u.status)='active'
                AND rp.approved=1 AND rp.suspended=0 AND rp.online=1
                AND rp.last_seen IS NOT NULL AND datetime(rp.last_seen)>=datetime('now','-30 seconds')
                AND u.email_verified_at IS NOT NULL AND COALESCE(u.email_verification_required,0)=0)
        `).bind(next.id,now,o.id,a.user.id,o.status,next.id));
        statements.push(env.DB.prepare(`
          INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at)
          SELECT ?,id,?,?,?,'Rider passed the complete checkout group: '||?,?
          FROM orders WHERE id=? AND rider_id=? AND updated_at=?
        `).bind(crypto.randomUUID(),a.user.id,o.status,o.status,reason,now,o.id,next.id,now));
      }
      const ids=rows.map(o=>String(o.id)),slots=ids.map(()=>"?").join(",");
      statements.push(env.DB.prepare(`
        INSERT INTO payments(id,order_id,gateway,amount_paise)
        SELECT 'RIDER_PASS_GROUP_GUARD',NULL,NULL,NULL
        WHERE (SELECT COUNT(*) FROM orders WHERE id IN (${slots}) AND rider_id=?
          AND rider_accepted_at IS NULL AND updated_at=?
          AND LOWER(status) IN ('placed','confirmed','preparing','ready_for_pickup')) != ?
      `).bind(...ids,next.id,now,rows.length));
      try{
        const result=await env.DB.batch(statements);
        for(let i=0;i<rows.length;i++){
          if(Number(result[i*2]?.meta?.changes||0)!==1||Number(result[i*2+1]?.meta?.changes||0)!==1)
            return response({success:false,message:"Checkout group changed during reassignment. No orders were reassigned; refresh and retry."},409);
        }
      }catch{
        return response({success:false,message:"Checkout group reassignment failed atomically. No orders were reassigned; refresh and retry."},409);
      }
      return response({success:true,reassigned:true,reassignedTo:next.id,reassignedOrderIds:ids,checkoutGroups:[...groups.keys()]});
    }
    // RIDER: START THE DELIVERY LEG AFTER VERIFIED PICKUP.
    if(url.pathname==="/api/rider/start-transit" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const access=await checkRiderOperationalAccess(a.user,env); if(access)return access;
      const b=await request.json().catch(()=>({})),ids=Array.isArray(b.order_ids)?[...new Set(b.order_ids.map(String))].slice(0,20):[];
      if(!ids.length)return response({success:false,message:"Order IDs required"},400);
      const orders=[];
      for(const id of ids){
        const o=await env.DB.prepare("SELECT id,status,rider_id FROM orders WHERE id=?").bind(id).first();
        if(!o||o.rider_id!==a.user.id)return response({success:false,message:"Order is not assigned to this rider"},403);
        if(o.status!=="picked_up"&&o.status!=="out_for_delivery")return response({success:false,message:"Pickup must be verified before starting transit"},409);
        orders.push(o);
      }
      const now=new Date().toISOString();
      const pickedUp=orders.filter(o=>o.status==="picked_up");
      const statements=pickedUp.map(o=>env.DB.prepare(
        "UPDATE orders SET status='out_for_delivery',updated_at=? WHERE id=? AND rider_id=? AND status='picked_up'"
      ).bind(now,o.id,a.user.id));
      const idSlots=ids.map(()=>"?").join(",");
      statements.push(env.DB.prepare(
        "INSERT INTO payments(id,order_id,gateway,amount_paise) SELECT 'RIDER_TRANSIT_GUARD',NULL,NULL,NULL WHERE (SELECT COUNT(*) FROM orders WHERE id IN ("+idSlots+") AND rider_id=? AND status='out_for_delivery') != ?"
      ).bind(...ids,a.user.id,orders.length));
      for(const o of pickedUp){
        statements.push(env.DB.prepare(
          "INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at) SELECT ?,id,?,'picked_up','out_for_delivery',?,? FROM orders WHERE id=? AND rider_id=? AND status='out_for_delivery' AND updated_at=?"
        ).bind(crypto.randomUUID(),a.user.id,"Rider started delivery transit",now,o.id,a.user.id,now));
      }
      try {
        const result=await env.DB.batch(statements);
        if(result.slice(0,pickedUp.length).some(item=>Number(item?.meta?.changes||0)!==1))return response({success:false,message:"Order status changed. No trip was moved to transit; refresh and retry."},409);
        if(result.slice(pickedUp.length+1).some(item=>Number(item?.meta?.changes||0)!==1))return response({success:false,message:"Transit audit could not be saved. No trip was moved to transit; refresh and retry."},409);
      } catch {
        return response({success:false,message:"Transit update failed atomically. Refresh and retry."},409);
      }
      return response({success:true,status:"out_for_delivery",orderIds:ids});
    }


    // RIDER: COMPLETE MULTIPLE ASSIGNED DELIVERIES. Customer delivery OTP is verified server-side.
    if(url.pathname==="/api/rider/complete-orders" && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const access=await checkRiderOperationalAccess(a.user,env); if(access)return access;
      const b=await request.json().catch(()=>({}));
      const ids=Array.isArray(b.order_ids)?[...new Set(b.order_ids.map(String).filter(x=>x.length>0&&x.length<100))].slice(0,20):[];
      const deliveryPin=String(b.delivery_pin||b.deliveryPin||"").trim();
      if(!ids.length)return response({success:false,message:"Order IDs required"},400);
      if(!/^\d{4}$/.test(deliveryPin))return response({success:false,message:"Customer 4-digit delivery PIN is required"},400);
      const earningConfig=await getRiderEarningConfig(env);
      const rad=v=>v*Math.PI/180;
      const distance=(la1,lo1,la2,lo2)=>{
        const d1=rad(la2-la1),d2=rad(lo2-lo1);
        const h=Math.sin(d1/2)**2+Math.cos(rad(la1))*Math.cos(rad(la2))*Math.sin(d2/2)**2;
        return 6371*2*Math.atan2(Math.sqrt(h),Math.sqrt(1-h));
      };
      const now=new Date().toISOString(), nowMs=Date.now();
      const proof=String(b.delivery_proof_photo||"").slice(0,1000000);
      const pinDigest=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(deliveryPin));
      const pinHash=Array.from(new Uint8Array(pinDigest)).map(v=>v.toString(16).padStart(2,"0")).join("");
      const prepared=[];
      // Validate every order before changing any order, preventing partial multi-store trip completion.
      for(const id of ids){
        const o=await env.DB.prepare("SELECT o.id,o.customer_id,o.payment_status,o.rider_id,o.status,o.batch_group_id,o.created_at,o.pickup_verified_at,o.delivery_latitude,o.delivery_longitude,o.delivery_otp_hash,o.delivery_otp_expires_at,s.latitude AS store_lat,s.longitude AS store_lng FROM orders o JOIN stores s ON s.id=o.store_id WHERE o.id=?").bind(id).first();
        if(!o||o.rider_id!==a.user.id)return response({success:false,message:"Order is not assigned to this rider"},403);
        if(!["picked_up","out_for_delivery"].includes(String(o.status||"").toLowerCase()))return response({success:false,message:"Order must be picked up before completion"},409);
        if(!o.delivery_otp_hash)return response({success:false,message:"Delivery PIN is unavailable for this order. Contact Admin."},409);
        const expiresAt=Date.parse(o.delivery_otp_expires_at||"");
        if(!Number.isFinite(expiresAt)||nowMs>expiresAt)return response({success:false,code:"DELIVERY_PIN_EXPIRED",message:"Customer delivery PIN has expired. Contact Admin."},409);
        const attemptPath="delivery_pin_attempts/"+a.user.id+"/"+(o.batch_group_id||id);
        const attemptRow=await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind(attemptPath).first();
        let attemptState={};
        try{attemptState=attemptRow?.value_json?JSON.parse(attemptRow.value_json):{};}catch{}
        if(Number(attemptState.lockedUntil||0)>nowMs)return response({success:false,code:"DELIVERY_PIN_LOCKED",message:"Delivery PIN temporarily locked after repeated wrong attempts. Try again in 5 minutes."},429);
        if(pinHash!==String(o.delivery_otp_hash).toLowerCase()){
          await env.DB.prepare(`INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)
            ON CONFLICT(path) DO UPDATE SET
              value_json=CASE
                WHEN COALESCE(CAST(json_extract(admin_documents.value_json,'$.lockedUntil') AS INTEGER),0)>? THEN admin_documents.value_json
                WHEN COALESCE(CAST(json_extract(admin_documents.value_json,'$.lockedUntil') AS INTEGER),0)>0 THEN '{"failures":1,"lockedUntil":0}'
                WHEN COALESCE(CAST(json_extract(admin_documents.value_json,'$.failures') AS INTEGER),0)>=4 THEN json_object('failures',5,'lockedUntil',?)
                ELSE json_object('failures',COALESCE(CAST(json_extract(admin_documents.value_json,'$.failures') AS INTEGER),0)+1,'lockedUntil',0)
              END,
              updated_by=excluded.updated_by,updated_at=excluded.updated_at
          `).bind(attemptPath,JSON.stringify({failures:1,lockedUntil:0}),a.user.id,now,now,nowMs,nowMs+300000).run();
          const updatedAttempt=await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind(attemptPath).first();
          let updatedState={};
          try{updatedState=updatedAttempt?.value_json?JSON.parse(updatedAttempt.value_json):{};}catch{}
          if(Number(updatedState.lockedUntil||0)>nowMs)return response({success:false,code:"DELIVERY_PIN_LOCKED",message:"5 wrong PIN attempts. Delivery PIN locked for 5 minutes."},429);
          return response({success:false,code:"DELIVERY_PIN_INVALID",message:"Incorrect Customer delivery PIN"},403);
        }
        if(o.delivery_latitude==null||o.delivery_longitude==null||o.store_lat==null||o.store_lng==null)return response({success:false,message:"Order delivery coordinates are missing; Admin must correct the order"},409);
        prepared.push({
          id:o.id,
          customerId:String(o.customer_id||""),
          paymentStatus:String(o.payment_status||""),
          status:o.status,
          batchGroupId:String(o.batch_group_id||o.id),
          store_lat:o.store_lat,
          store_lng:o.store_lng,
          delivery_latitude:o.delivery_latitude,
          delivery_longitude:o.delivery_longitude,
          pickup_verified_at:o.pickup_verified_at,
          created_at:o.created_at,
          otpHash:o.delivery_otp_hash,
          attemptPath
        });
      }
      // A Rider completes a single checkout group as one trip. Partial group completion
      // would either double-pay the minimum or leave part of the checkout unearned.
      const groupIds=[...new Set(prepared.map(order=>order.batchGroupId))];
      if(groupIds.length!==1)return response({success:false,code:"MIXED_CHECKOUT_GROUPS",message:"Complete one customer checkout trip at a time."},409);
      const groupId=groupIds[0];
      const groupRows=await env.DB.prepare(`
        SELECT id,rider_id,status
        FROM orders
        WHERE COALESCE(NULLIF(batch_group_id,''),id)=?
          AND LOWER(status) NOT IN ('cancelled','rejected')
        ORDER BY created_at ASC,id ASC
      `).bind(groupId).all();
      const requiredIds=(groupRows.results||[]).map(row=>String(row.id));
      const requestedIds=[...prepared.map(order=>order.id)].sort();
      if(requiredIds.length!==requestedIds.length ||
          requiredIds.slice().sort().some((id,index)=>id!==requestedIds[index]) ||
          (groupRows.results||[]).some(row=>row.rider_id!==a.user.id ||
            !["picked_up","out_for_delivery"].includes(String(row.status||"").toLowerCase()))) {
        return response({
          success:false,
          code:"CHECKOUT_TRIP_NOT_READY",
          message:"Pick up every active Store order in this checkout and complete the whole trip together. No partial delivery was saved."
        },409);
      }
      let tripEarning;
      try {
        tripEarning=calculateCheckoutTripEarning(prepared.map(order=>({
          id:order.id,
          batch_group_id:order.batchGroupId,
          store_lat:order.store_lat,
          store_lng:order.store_lng,
          delivery_latitude:order.delivery_latitude,
          delivery_longitude:order.delivery_longitude,
          pickup_verified_at:order.pickup_verified_at,
          created_at:order.created_at
        })),earningConfig);
      } catch (error) {
        console.warn("RIDER_TRIP_EARNING_REJECTED",groupId,String(error?.message||error).slice(0,160));
        return response({
          success:false,
          code:"TRIP_EARNING_VALIDATION_FAILED",
          message:"The complete checkout route could not be calculated safely. No delivery or Rider earning was saved. Contact Admin to correct the Store/customer coordinates."
        },409);
      }
      const allocationByOrder=new Map(tripEarning.allocations.map(item=>[item.orderId,item]));
      for(const order of prepared){
        const allocation=allocationByOrder.get(order.id);
        if(!allocation)return response({success:false,message:"Trip earning allocation is incomplete. Contact Admin."},409);
        order.km=allocation.distanceKm;
        order.earning=allocation.earningPaise;
      }
      // D1 batch is atomic. A NOT NULL guard aborts the entire batch if any conditional order update loses a race.
      const statements=[];
      for(const order of prepared){
        statements.push(env.DB.prepare("UPDATE orders SET status='delivered',updated_at=?,delivery_proof_photo=?,distance_km=?,rider_earning_paise=?,delivery_otp_hash=NULL WHERE id=? AND rider_id=? AND status IN ('picked_up','out_for_delivery') AND delivery_otp_hash=? AND delivery_otp_expires_at>?").bind(now,proof||null,order.km,order.earning,order.id,a.user.id,order.otpHash,now));
        statements.push(env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise,status) SELECT 'DELIVERY_GUARD',NULL,NULL,NULL,NULL WHERE changes()!=1"));
        statements.push(env.DB.prepare("INSERT INTO delivery_earnings (id,rider_id,order_id,amount_paise,status,created_at) VALUES (?,?,?,?,'pending',?)").bind(crypto.randomUUID(),a.user.id,order.id,order.earning,now));
        statements.push(env.DB.prepare("INSERT INTO order_events (id,order_id,actor_id,old_status,new_status,note,created_at) VALUES (?,?,?,?,?,?,?)").bind(crypto.randomUUID(),order.id,a.user.id,order.status,"delivered","Customer delivery PIN verified by Rider",now));
        statements.push(env.DB.prepare("UPDATE admin_documents SET value_json='{\"failures\":0,\"lockedUntil\":0}',updated_by=?,updated_at=? WHERE path=?").bind(a.user.id,now,order.attemptPath));
      }
      try{
        await env.DB.batch(statements);
      }catch(error){
        return response({success:false,message:"Delivery could not be completed; order state was not changed. Refresh and retry."},409);
      }
      const deliveredCustomerIds=[...new Set(prepared.map(order=>order.customerId).filter(Boolean))];
      if(deliveredCustomerIds.length===1) {
        const deliveredCustomer=await env.DB.prepare(
          "SELECT name FROM users WHERE id=? AND role='customer' LIMIT 1"
        ).bind(deliveredCustomerIds[0]).first();
        if(deliveredCustomer) await applyDeliveredCustomerReferral(
          env,deliveredCustomerIds[0],deliveredCustomer.name
        );
      }
      return response({
        success:true,
        checkoutGroupId:groupId,
        tripDistanceKm:Number(tripEarning.totalDistanceKm.toFixed(2)),
        tripEarningPaise:tripEarning.totalEarningPaise,
        completed:prepared.map(o=>({orderId:o.id,earningPaise:o.earning,distanceKm:Number(o.km.toFixed(2))})),
        deliveredAt:now
      });
    }
    // RIDER: ORDER LIVE LOCATION UPDATE + OPTIONAL TRAIL.
    const orderLocMatch=url.pathname.match(/^\/api\/orders\/([^/]+)\/location$/);
    if(orderLocMatch && request.method==="POST"){
      const a=await getAuthUser(request,env); if(a.error)return a.error;
      const role=checkRole(a.user,["rider"]); if(role)return role;
      const accessError=await checkRiderOperationalAccess(a.user,env); if(accessError)return accessError;
      const id=decodeURIComponent(orderLocMatch[1]),b=await request.json().catch(()=>({}));
      const lat=Number(b.lat),lng=Number(b.lng),accuracy=b.accuracy==null?null:Number(b.accuracy);
      if(!Number.isFinite(lat)||!Number.isFinite(lng)||Math.abs(lat)>90||Math.abs(lng)>180)
        return response({success:false,message:"Invalid GPS coordinates"},400);
      if(accuracy!==null&&(!Number.isFinite(accuracy)||accuracy<0||accuracy>10000))
        return response({success:false,message:"Invalid GPS accuracy"},400);
      const own=await env.DB.prepare("SELECT id,status FROM orders WHERE id=? AND rider_id=? AND status IN ('picked_up','out_for_delivery')").bind(id,a.user.id).first();
      if(!own)return response({success:false,message:"Active order not assigned to this rider"},403);
      const nowMs=Date.now(),requestedAt=Number(b.timestamp);
      const timestampMs=Number.isFinite(requestedAt)&&requestedAt>0&&requestedAt<=nowMs+60000&&nowMs-requestedAt<=24*60*60*1000?requestedAt:nowMs;
      const now=new Date(timestampMs).toISOString();
      await env.DB.prepare("UPDATE orders SET rider_latitude=?,rider_longitude=?,rider_accuracy=?,updated_at=? WHERE id=? AND rider_id=? AND status IN ('picked_up','out_for_delivery')").bind(lat,lng,accuracy,now,id,a.user.id).run();
      if(b.saveTrail===true)await env.DB.prepare("INSERT INTO rider_order_location_history (id,order_id,rider_id,latitude,longitude,accuracy,created_at) VALUES (?,?,?,?,?,?,?)").bind(crypto.randomUUID(),id,a.user.id,lat,lng,accuracy,now).run();
      return response({success:true,orderId:id,updatedAt:now});
    }


    // LEGACY RIDER PICKUP ROUTE: same Store-issued random hash as the current endpoint.
// Never derive a pickup credential from the order ID.
const riderPickupMatch = url.pathname.match(/^\/api\/orders\/([^/]+)\/pickup-verify$/);
if (riderPickupMatch && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["rider"]);
  if (roleError) return roleError;
  const accessError = await checkRiderOperationalAccess(authResult.user, env);
  if (accessError) return accessError;

  try {
    const orderId = decodeURIComponent(riderPickupMatch[1]);
    const body = await request.json().catch(() => ({}));
    const pickupCode = String(body.pickup_code || body.pickupCode || "").trim();
    if (!/^\d{4}$/.test(pickupCode)) {
      return response({ success: false, message: "4-digit Store pickup code required" }, 400);
    }
    const order = await env.DB.prepare(
      "SELECT o.id,o.status,o.rider_id,o.pickup_code_hash,o.rider_accepted_at," +
      "s.latitude AS store_latitude,s.longitude AS store_longitude," +
      "u.current_latitude AS rider_current_latitude,u.current_longitude AS rider_current_longitude," +
      "rp.last_seen AS gps_last_seen,rp.gps_accuracy " +
      "FROM orders o JOIN stores s ON s.id=o.store_id " +
      "JOIN users u ON u.id=o.rider_id AND u.role='rider' " +
      "LEFT JOIN rider_profiles rp ON rp.rider_id=u.id " +
      "WHERE o.id=? AND o.rider_id=? LIMIT 1"
    ).bind(orderId, authResult.user.id).first();
    if (!order) return response({ success: false, message: "Order is not assigned to this Rider" }, 403);
    if (!order.rider_accepted_at) return response({ success: false, message: "Accept this assigned order before pickup" }, 409);
    if (order.status !== "ready_for_pickup") return response({ success: false, message: "Order is not ready for pickup" }, 409);
    if (!isRiderAtStoreForPickup(order)) {
      return response({ success: false, code: "RIDER_NOT_AT_STORE", message: "Reach within 150 metres of the Store with a fresh GPS fix (accuracy 50m or better) before pickup verification." }, 403);
    }
    if (!order.pickup_code_hash) return response({ success: false, message: "Store pickup code is unavailable or already used" }, 409);

    const nowMs = Date.now();
    const attemptPath = "pickup_code_attempts/" + orderId;
    const attemptRow = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind(attemptPath).first();
    let attemptState = {};
    try { attemptState = attemptRow?.value_json ? JSON.parse(attemptRow.value_json) : {}; } catch {}
    if (Number(attemptState.lockedUntil || 0) > nowMs) {
      return response({ success: false, code: "PICKUP_CODE_LOCKED", message: "Pickup code locked for 5 minutes after repeated incorrect attempts. Ask Store to reissue the code if needed." }, 429);
    }

    const hashBuffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(pickupCode));
    const submittedHash = Array.from(new Uint8Array(hashBuffer))
      .map(value => value.toString(16).padStart(2, "0")).join("");
    if (submittedHash !== order.pickup_code_hash) {
      await env.DB.prepare(`
        INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?)
        ON CONFLICT(path) DO UPDATE SET
          value_json=CASE
            WHEN COALESCE(CAST(json_extract(admin_documents.value_json,'$.lockedUntil') AS INTEGER),0)>? THEN admin_documents.value_json
            WHEN COALESCE(CAST(json_extract(admin_documents.value_json,'$.lockedUntil') AS INTEGER),0)>0 THEN '{"failures":1,"lockedUntil":0}'
            WHEN COALESCE(CAST(json_extract(admin_documents.value_json,'$.failures') AS INTEGER),0)>=4 THEN json_object('failures',5,'lockedUntil',?)
            ELSE json_object('failures',COALESCE(CAST(json_extract(admin_documents.value_json,'$.failures') AS INTEGER),0)+1,'lockedUntil',0)
          END,
          updated_by=excluded.updated_by,updated_at=excluded.updated_at
      `).bind(
        attemptPath, JSON.stringify({ failures: 1, lockedUntil: 0 }), authResult.user.id,
        new Date(nowMs).toISOString(), new Date(nowMs).toISOString(), nowMs, nowMs + 300000
      ).run();
      const updatedAttempt = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind(attemptPath).first();
      let updatedState = {};
      try { updatedState = updatedAttempt?.value_json ? JSON.parse(updatedAttempt.value_json) : {}; } catch {}
      if (Number(updatedState.lockedUntil || 0) > nowMs) {
        return response({ success: false, code: "PICKUP_CODE_LOCKED", message: "5 incorrect pickup-code attempts. Locked for 5 minutes." }, 429);
      }
      return response({ success: false, code: "PICKUP_CODE_INVALID", message: "Incorrect Store pickup code" }, 403);
    }

    const now = new Date().toISOString();
    const expiry = new Date(nowMs + 24 * 60 * 60 * 1000).toISOString();
    try {
      await env.DB.batch([
        env.DB.prepare(`
          UPDATE orders
          SET status='picked_up',pickup_code_hash=NULL,pickup_verified_at=?,
              cancellation_locked=1,delivery_otp_expires_at=?,updated_at=?
          WHERE id=? AND rider_id=? AND status='ready_for_pickup'
            AND pickup_code_hash=? AND cancellation_locked=0
        `).bind(now, expiry, now, orderId, authResult.user.id, order.pickup_code_hash),
        env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise,status) SELECT 'PICKUP_LEGACY_GUARD',NULL,NULL,NULL,NULL WHERE changes()!=1"),
        env.DB.prepare(
          "INSERT INTO order_events (id,order_id,actor_id,old_status,new_status,note,created_at) VALUES (?,?,?,?,?,?,?)"
        ).bind(
          crypto.randomUUID(), orderId, authResult.user.id,
          "ready_for_pickup", "picked_up", "Legacy Rider endpoint verified Store-issued random pickup code", now
        ),
        env.DB.prepare("DELETE FROM admin_documents WHERE path=?").bind(attemptPath),
        env.DB.prepare("DELETE FROM admin_documents WHERE path=?").bind("pickup_codes/" + orderId)
      ]);
    } catch (error) {
      return response({ success: false, message: "Order changed; refresh and retry" }, 409);
    }
    return response({
      success: true,
      message: "Pickup verified successfully. Rider cancellation is now locked.",
      orderId,
      status: "picked_up",
      cancellation_locked: true
    });
  } catch (error) {
    return response({ success: false, message: "Could not verify Store pickup code" }, 500);
  }
}

// ADMIN: STORE PARTNER APPLICATION REVIEW
if (url.pathname === "/api/admin/store-applications" && request.method === "GET") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) return roleError;
  const result = await env.DB.prepare(`
    SELECT id, name, email, phone, cuisine, address, upi_id, latitude, longitude, status, created_at, reviewed_by, reviewed_at
    FROM store_applications ORDER BY created_at DESC LIMIT 200
  `).all();
  return response({ success: true, applications: result.results || [] });
}
if (url.pathname === "/api/admin/store-applications/review" && request.method === "POST") {
  const authResult = await getAuthUser(request, env);
  if (authResult.error) return authResult.error;
  const roleError = checkRole(authResult.user, ["admin"]);
  if (roleError) return roleError;
  try {
    const body = await request.json();
    const applicationId = String(body.application_id || "").trim();
    const decision = String(body.decision || "").trim().toUpperCase();
    if (!applicationId || !["APPROVE", "REJECT"].includes(decision)) {
      return response({ success: false, message: "Application ID and APPROVE/REJECT decision required" }, 400);
    }
    const application = await env.DB.prepare("SELECT * FROM store_applications WHERE id = ? LIMIT 1").bind(applicationId).first();
    if (!application) return response({ success: false, message: "Store application not found" }, 404);
    if (String(application.status).toUpperCase() !== "PENDING") return response({ success: false, message: "Store application already reviewed" }, 409);
    const now = new Date().toISOString();
    if (decision === "REJECT") {
      const result = await env.DB.prepare("UPDATE store_applications SET status='REJECTED', reviewed_by=?, reviewed_at=? WHERE id=? AND status='PENDING'").bind(authResult.user.id, now, applicationId).run();
      if (result.meta.changes !== 1) return response({ success: false, message: "Application changed; refresh and retry" }, 409);
      return response({ success: true, status: "REJECTED" });
    }
    const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ? COLLATE NOCASE LIMIT 1").bind(application.email).first();
    if (existing) return response({ success: false, message: "A user account already exists for this email; resolve the duplicate before approval" }, 409);
    const userId = crypto.randomUUID();
    const storeId = crypto.randomUUID();
    const update = env.DB.prepare("UPDATE store_applications SET status='APPROVED', reviewed_by=?, reviewed_at=? WHERE id=? AND status='PENDING'").bind(authResult.user.id, now, applicationId);
    const createUser = env.DB.prepare(`
      INSERT INTO users (id,email,password_hash,name,phone,role,status,email_verification_required)
      SELECT ?,email,password_hash,name,phone,'store','active',1
      FROM store_applications WHERE id=? AND status='APPROVED' AND reviewed_by=?
    `).bind(userId, applicationId, authResult.user.id);
    const createStore = env.DB.prepare(`
      INSERT INTO stores (id,owner_id,name,address,latitude,longitude,phone,cuisine,upi_id,status,approved,is_open,suspended)
      SELECT ?,?,name,address,latitude,longitude,phone,cuisine,upi_id,'active',1,0,0
      FROM store_applications WHERE id=? AND status='APPROVED' AND reviewed_by=?
    `).bind(storeId, userId, applicationId, authResult.user.id);
    const audit = env.DB.prepare("INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json,created_at) VALUES(?,?,?,?,?,?,?,?)").bind(crypto.randomUUID(), authResult.user.id, authResult.user.email || "", "STORE_APPLICATION_APPROVED", "store_application", applicationId, JSON.stringify({ userId, storeId }), now);
    const out = await env.DB.batch([update, createUser, createStore, audit]);
    if (out[0]?.meta?.changes !== 1 || out[1]?.meta?.changes !== 1 || out[2]?.meta?.changes !== 1) {
      return response({ success: false, message: "Application could not be approved atomically" }, 409);
    }
    let verificationEmailSent = false;
    try {
      const issued = await issueCustomerAuthCode(env, {
        id:userId,
        email:application.email,
        name:application.name
      }, "VERIFY_EMAIL");
      verificationEmailSent = Boolean(issued.sent);
    } catch (error) {
      console.error("store_email_verification_send_failed", {
        purpose:"VERIFY_EMAIL",
        reason:String(error?.message || "unknown_error").slice(0,80)
      });
    }
    return response({
      success:true,status:"APPROVED",userId,storeId,storeStatus:"active",storeApproved:true,
      requiresEmailVerification:true,verificationEmailSent,
      message:verificationEmailSent
        ? "Store application approved. Verification code sent; Store profile is activated. The owner must verify the email before Store login."
        : "Store application approved and profile activated. Email verification is required; resend the code from Store login before signing in."
    });
  } catch {
    return response({ success: false, message: "Could not review Store application" }, 500);
  }
}

// ADMIN MUTATIONS: authenticated and D1-backed.
    if (url.pathname === "/api/admin/actions" && request.method === "POST") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      const b = await request.json().catch(() => ({}));
      const now = new Date().toISOString(), actor = authResult.user;
      const id = (v) => String(v || "").trim().slice(0,160);
      const note = (v) => String(v || "").trim().slice(0,1000);
      const audit = (action,targetType,targetId,details={}) => env.DB.prepare(
        "INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?,?)"
      ).bind(crypto.randomUUID(),actor.id,actor.email||"",action,targetType,targetId,JSON.stringify(details));
      try {
        if (b.action === "rider-earnings-reconcile") {
          const orderId=id(b.orderId), amountPaise=Number(b.amountPaise), reason=note(b.reason);
          if(!orderId || !Number.isSafeInteger(amountPaise) || amountPaise<=0 || amountPaise>100000000 || reason.length<8) {
            return response({success:false,message:"Order, positive verified earning amount, and an audit reason (at least 8 characters) are required"},400);
          }
          const candidate=await env.DB.prepare(`
            SELECT o.id,o.rider_id,o.rider_earning_paise,o.batch_group_id,
              CASE WHEN COALESCE(o.batch_group_id,'')='' THEN 1 ELSE
                (SELECT COUNT(*) FROM orders grouped WHERE grouped.customer_id=o.customer_id AND grouped.batch_group_id=o.batch_group_id)
              END AS checkout_group_order_count
            FROM orders o
            WHERE o.id=? AND LOWER(o.status)='delivered'
              AND o.rider_id IS NOT NULL AND o.rider_id<>''
              AND NOT EXISTS(SELECT 1 FROM delivery_earnings de WHERE de.order_id=o.id)
              AND EXISTS(
                SELECT 1 FROM order_events oe
                JOIN users actor ON actor.id=oe.actor_id
                WHERE oe.order_id=o.id AND LOWER(actor.role)='rider'
                  AND LOWER(oe.old_status)='picked_up' AND LOWER(oe.new_status)='delivered'
              )
          `).bind(orderId).first();
          if(!candidate) return response({success:false,message:"Delivered order is not eligible for Rider earnings reconciliation; verify status, Rider completion event and existing ledger first"},409);
          if(String(candidate.batch_group_id||"").trim() && Number(candidate.checkout_group_order_count||0)>1) {
            return response({
              success:false,
              code:"RIDER_TRIP_RECONCILIATION_REQUIRED",
              message:"This order belongs to a multi-Store checkout. Reconcile the complete Rider trip together so the minimum earning is applied once, not once per Store."
            },409);
          }
          const earningConfig=await getRiderEarningConfig(env);
          if(amountPaise<earningConfig.minimumPaise) {
            return response({
              success:false,
              code:"RIDER_EARNING_BELOW_MINIMUM",
              minimumPaise:earningConfig.minimumPaise,
              message:"A delivered standalone trip cannot be reconciled below the configured minimum Rider earning."
            },400);
          }
          const savedEarning=Number(candidate.rider_earning_paise||0);
          if(savedEarning>0 && savedEarning!==amountPaise) {
            return response({success:false,message:"Entered amount does not match the earning amount already saved on the order"},409);
          }
          const earningId=crypto.randomUUID();
          const auditNote="Admin reconciled missing Rider earnings ledger; amount_paise="+amountPaise+"; reason="+reason;
          const statements=[
            env.DB.prepare(`
              INSERT INTO delivery_earnings(id,rider_id,order_id,amount_paise,status,created_at)
              SELECT ?,o.rider_id,o.id,?,'pending',?
              FROM orders o
              WHERE o.id=? AND LOWER(o.status)='delivered'
                AND o.rider_id IS NOT NULL AND o.rider_id<>''
                AND (o.rider_earning_paise IS NULL OR o.rider_earning_paise=0 OR o.rider_earning_paise=?)
                AND NOT EXISTS(SELECT 1 FROM delivery_earnings de WHERE de.order_id=o.id)
                AND EXISTS(
                  SELECT 1 FROM order_events oe
                  JOIN users actor ON actor.id=oe.actor_id
                  WHERE oe.order_id=o.id AND LOWER(actor.role)='rider'
                    AND LOWER(oe.old_status)='picked_up' AND LOWER(oe.new_status)='delivered'
                )
            `).bind(earningId,amountPaise,now,orderId,amountPaise),
            env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise,status) SELECT 'RIDER_EARNING_RECONCILE_GUARD',NULL,NULL,NULL,NULL WHERE changes()!=1"),
            env.DB.prepare("UPDATE orders SET rider_earning_paise=?,updated_at=? WHERE id=? AND LOWER(status)='delivered' AND EXISTS(SELECT 1 FROM delivery_earnings WHERE id=? AND order_id=?)").bind(amountPaise,now,orderId,earningId,orderId),
            env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise,status) SELECT 'RIDER_EARNING_RECONCILE_UPDATE_GUARD',NULL,NULL,NULL,NULL WHERE changes()!=1"),
            env.DB.prepare("INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at) VALUES(?,?,?,'delivered','delivered',?,?)").bind(crypto.randomUUID(),orderId,actor.id,auditNote,now),
            audit("RIDER_EARNINGS_RECONCILED","order",orderId,{riderId:candidate.rider_id,earningId,amount_paise:amountPaise,reason})
          ];
          let result;
          try { result=await env.DB.batch(statements); }
          catch(error) {
            const message=String(error?.message||error);
            if(message.includes("UNIQUE constraint failed")) return response({success:false,message:"A Rider earnings ledger entry already exists for this order"},409);
            return response({success:false,message:"Earnings reconciliation failed atomically; no ledger credit was applied"},409);
          }
          if(result[0]?.meta?.changes!==1 || result[2]?.meta?.changes!==1) {
            return response({success:false,message:"Order changed during reconciliation; refresh and try again"},409);
          }
          return response({success:true,orderId,earningId,amountPaise,status:"pending"});
        }
        if (b.action === "wallet-request-review") {
          const rid=id(b.requestId),approve=b.approve===true,operationId=crypto.randomUUID();
          const r=await env.DB.prepare("SELECT id,customer_id,type,amount_paise,status,utr FROM wallet_requests WHERE id=?").bind(rid).first();
          if(!r) return response({success:false,message:"Wallet request not found"},404);
          if(String(r.status).toUpperCase()!=="PENDING") return response({success:false,message:"Wallet request already reviewed"},409);
          const amount=Number(r.amount_paise); if(!Number.isSafeInteger(amount)||amount<=0) return response({success:false,message:"Invalid wallet amount"},400);
          const status=approve?"APPROVED":"REJECTED",type=String(r.type).toUpperCase();
          const stmts=[
            env.DB.prepare("UPDATE wallet_requests SET status=?,admin_note=?,reviewed_by=?,updated_at=? WHERE id=? AND UPPER(status)='PENDING'").bind(status,operationId,actor.email||actor.id,now,rid)
          ];
          if((type==="DEPOSIT"&&approve)||(type==="WITHDRAWAL"&&!approve)){
            const ledgerType="CREDIT";
            const ledgerNote=type==="DEPOSIT"?"Wallet deposit approved (UTR: "+String(r.utr||"")+")":"Withdrawal rejected - refunded to wallet";
            stmts.push(env.DB.prepare("INSERT OR IGNORE INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,?,?,?,?,?,?,? WHERE changes()=1 AND EXISTS(SELECT 1 FROM wallet_requests WHERE id=? AND status=? AND admin_note=?)").bind(crypto.randomUUID(),r.customer_id,ledgerType,amount,ledgerNote,"WALLET_REQUEST",rid,actor.id,now,rid,status,operationId));
            stmts.push(env.DB.prepare("INSERT INTO wallet_accounts(customer_id,balance_paise,updated_at) SELECT ?,?,? WHERE changes()=1 ON CONFLICT(customer_id) DO UPDATE SET balance_paise=wallet_accounts.balance_paise+excluded.balance_paise,updated_at=excluded.updated_at").bind(r.customer_id,amount,now));
          }
          stmts.push(audit("WALLET_REQUEST_"+status,"wallet_request",rid,{amount_paise:amount,type}));
          const out=await env.DB.batch(stmts);
          if(out[0]?.meta?.changes!==1) return response({success:false,message:"Wallet request changed; refresh and retry"},409);
          return response({success:true,status});
        }
        if (b.action === "customer-refund-review") {
          const refundId=id(b.refundId), approve=b.approve===true, adminNote=note(b.adminNote);
          if(!refundId) return response({success:false,message:"Refund request ID required"},400);
          const path="refund_requests/"+refundId;
          const row=await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind(path).first();
          if(!row) return response({success:false,message:"Customer refund request not found"},404);
          const refund=JSON.parse(row.value_json);
          if(String(refund.status||"").toUpperCase()!=="REQUESTED") return response({success:false,message:"Refund request has already been reviewed"},409);
          const amount=Number(refund.amountPaise||0), customerId=id(refund.customerId), orderId=id(refund.orderId);
          if(approve && (!customerId || !Number.isSafeInteger(amount) || amount<=0)) return response({success:false,message:"Refund amount or customer is invalid"},400);
          refund.status=approve?"APPROVED":"REJECTED";
          refund.adminNote=adminNote;
          refund.reviewedAt=now;
          refund.reviewedBy=actor.email||actor.id;
          const update=env.DB.prepare(`
            UPDATE admin_documents SET value_json=?,updated_by=?,updated_at=?
            WHERE path=? AND json_extract(value_json,'$.status')='REQUESTED'
              AND (
                ?=0 OR (
                  EXISTS(
                    SELECT 1 FROM orders
                    WHERE id=? AND customer_id=? AND total_paise=?
                      AND (
                        (LOWER(status)='delivered' AND (
                          LOWER(payment_status) IN ('paid','verified','completed')
                          OR LOWER(payment_status)='cod'
                          OR UPPER(COALESCE(payment_method,'')) IN ('COD','CASH','CASH_ON_DELIVERY')
                        ))
                        OR (LOWER(status)='cancelled' AND LOWER(payment_status) IN ('paid','verified','completed'))
                      )
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM admin_documents AS existing INDEXED BY idx_admin_docs_refund_requests_updated
                    WHERE existing.path GLOB 'refund_requests/*' AND existing.path<>?
                      AND CASE WHEN json_valid(existing.value_json) THEN json_extract(existing.value_json,'$.orderId') END=?
                      AND UPPER(CASE WHEN json_valid(existing.value_json) THEN COALESCE(json_extract(existing.value_json,'$.status'),'') ELSE '' END)='APPROVED'
                  )
                  AND NOT EXISTS (
                    SELECT 1 FROM wallet_transactions wt
                    JOIN admin_documents prior ON prior.path='refund_requests/'||wt.reference_id
                    WHERE wt.reference_type='CUSTOMER_REFUND' AND wt.reference_id<>?
                      AND CASE WHEN json_valid(prior.value_json) THEN json_extract(prior.value_json,'$.orderId') END=?
                  )
                )
              )
          `).bind(JSON.stringify(refund),actor.id,now,path,approve?1:0,orderId,customerId,amount,path,orderId,refundId,orderId);
          const stmts=[update];
          if(approve) {
            const walletTransactionId=crypto.randomUUID();
            stmts.push(env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,'CREDIT',?,'Customer refund approved','CUSTOMER_REFUND',?,?,? WHERE changes()=1").bind(walletTransactionId,customerId,amount,refundId,actor.id,now));
            stmts.push(env.DB.prepare("INSERT INTO wallet_accounts(customer_id,balance_paise,updated_at) SELECT ?,?,? WHERE changes()=1 ON CONFLICT(customer_id) DO UPDATE SET balance_paise=wallet_accounts.balance_paise+excluded.balance_paise,updated_at=excluded.updated_at").bind(customerId,amount,now));
            // A full refund must leave the original payment ledger and Store payable
            // calculation. The guard rolls the wallet credit back if the order changed.
            stmts.push(env.DB.prepare(`
              UPDATE orders
              SET payment_status='refunded',updated_at=?
              WHERE id=? AND customer_id=? AND total_paise=?
                AND (
                  (LOWER(status)='delivered' AND (
                    LOWER(payment_status) IN ('paid','verified','completed')
                    OR LOWER(payment_status)='cod'
                    OR UPPER(COALESCE(payment_method,'')) IN ('COD','CASH','CASH_ON_DELIVERY')
                  ))
                  OR (LOWER(status)='cancelled' AND LOWER(payment_status) IN ('paid','verified','completed'))
                )
                AND EXISTS(
                  SELECT 1 FROM wallet_transactions
                  WHERE id=? AND customer_id=? AND reference_type='CUSTOMER_REFUND'
                    AND reference_id=? AND amount_paise=?
                )
            `).bind(now,orderId,customerId,amount,walletTransactionId,customerId,refundId,amount));
            stmts.push(env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise) SELECT 'CUSTOMER_REFUND_ORDER_GUARD',NULL,NULL,NULL WHERE changes()!=1"));
          }
          stmts.push(audit("CUSTOMER_REFUND_"+refund.status,"customer_refund",refundId,{customerId,orderId,amount_paise:amount,approve}));
          let out;
          try {
            out=await env.DB.batch(stmts);
          } catch(error) {
            const message=String(error?.message||error).toLowerCase();
            if(message.includes("payments.order_id") || message.includes("payments.gateway") || message.includes("payments.amount_paise")) {
              return response({success:false,message:"Refund could not be applied because the original order payment changed. Refresh and retry."},409);
            }
            throw error;
          }
          if(out[0]?.meta?.changes!==1) return response({success:false,message:"Refund request changed; refresh and retry"},409);
          if(approve && Number(out[3]?.meta?.changes||0)!==1) return response({success:false,message:"Refund was not applied to the original order ledger"},409);
          return response({success:true,status:refund.status,credited:approve,amountPaise:approve?amount:0});
        }
        if (b.action === "wallet-adjust") {
          const uid=id(b.customerId),amount=Math.round(Number(b.amount)*100),kind=String(b.kind||"").toUpperCase();
          if(!uid||!Number.isSafeInteger(amount)||amount<=0||!["CREDIT","DEBIT"].includes(kind)) return response({success:false,message:"Invalid wallet adjustment"},400);
          const txid=crypto.randomUUID(),reason=note(b.reason)||"Admin wallet adjustment";
          if(kind==="CREDIT"){
            await env.DB.batch([
              env.DB.prepare("INSERT INTO wallet_accounts(customer_id,balance_paise,updated_at) VALUES(?,?,?) ON CONFLICT(customer_id) DO UPDATE SET balance_paise=wallet_accounts.balance_paise+excluded.balance_paise,updated_at=excluded.updated_at").bind(uid,amount,now),
              env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?)").bind(txid,uid,kind,amount,reason,"ADMIN",txid,actor.id,now),
              audit("WALLET_CREDIT","customer",uid,{amount_paise:amount})
            ]);
          } else {
            const out=await env.DB.batch([
              env.DB.prepare("UPDATE wallet_accounts SET balance_paise=balance_paise-?,updated_at=? WHERE customer_id=? AND balance_paise>=?").bind(amount,now,uid,amount),
              env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,?,?,?,?,?,?,? WHERE changes()=1").bind(txid,uid,kind,amount,reason,"ADMIN",txid,actor.id,now),
              audit("WALLET_DEBIT","customer",uid,{amount_paise:amount})
            ]);
            if(out[0]?.meta?.changes!==1) return response({success:false,message:"Insufficient wallet balance"},409);
          }
          return response({success:true});
        }
        if (b.action === "store-payout-create") {
          const sid=id(b.storeId),amount=Math.round(Number(b.amount)*100),ref=note(b.reference);
          const mode=String(b.mode||"UPI").toUpperCase();
          if(!sid||!Number.isSafeInteger(amount)||amount<=0||!["UPI","CASH","BANK"].includes(mode)) {
            return response({success:false,message:"Invalid store payout"},400);
          }
          if(mode==="UPI"&&!/^\d{12}$/.test(ref)) {
            return response({success:false,message:"A valid 12-digit UPI reference is required for a Store payout"},400);
          }
          const store=await env.DB.prepare("SELECT id FROM stores WHERE id=? LIMIT 1").bind(sid).first();
          if(!store) return response({success:false,message:"Store not found"},404);
          const duplicateReference=ref ? await env.DB.prepare(
            "SELECT payout_id,payout_kind FROM payout_payment_references WHERE reference_norm=lower(trim(?)) LIMIT 1"
          ).bind(ref).first() : null;
          if(duplicateReference) return response({success:false,message:"This payment reference has already been recorded for a Store payout"},409);

          // Never trust the Admin browser's amount calculation. Recompute the
          // lifetime payable amount from all settled D1 orders and all payout
          // reservations, including historical per-order commission rates.
          const ledger=await getStoreUnpaidBalancePaise(env,sid);
          if(amount>ledger.unpaidBalancePaise) {
            return response({
              success:false,
              code:"STORE_PAYOUT_EXCEEDS_BALANCE",
              message:"Payout exceeds the Store's available unpaid balance. Refresh the Store panel and verify pending payouts.",
              availablePaise:ledger.unpaidBalancePaise
            },409);
          }

          const pid=crypto.randomUUID();
          try {
            // Recalculate the unpaid balance inside the same D1 write transaction
            // as the payout INSERT. This closes the race where two simultaneous
            // Admin requests both read the same balance and pay it twice.
            const insert = env.DB.prepare(`
              INSERT INTO store_payouts(
                id,store_id,amount_paise,status,payment_reference,payment_mode,
                admin_note,created_by,paid_at,created_at,updated_at
              )
              SELECT ?,?,?, 'PAID',?,?,?,?,?,?,?
              WHERE ? <= MAX(0,
                COALESCE((
                  SELECT SUM(
                    MAX(0,COALESCE(o.subtotal_paise,0)-COALESCE(o.discount_paise,0)) -
                    ROUND(
                      MAX(0,COALESCE(o.subtotal_paise,0)-COALESCE(o.discount_paise,0)) *
                      COALESCE(
                        (
                          SELECT CAST(json_extract(history.value,'$.commissionPercent') AS REAL)
                          FROM admin_documents cfg,
                               json_each(json_extract(cfg.value_json,'$.commissionHistory')) history
                          WHERE cfg.path='admin/settings'
                            AND CAST(json_extract(history.value,'$.effectiveAt') AS REAL) <=
                                (julianday(o.created_at)-2440587.5)*86400000
                            AND CAST(json_extract(history.value,'$.commissionPercent') AS REAL) BETWEEN 0 AND 100
                          ORDER BY CAST(json_extract(history.value,'$.effectiveAt') AS REAL) DESC
                          LIMIT 1
                        ),
                        CASE
                          WHEN CAST(json_extract(
                            (SELECT value_json FROM admin_documents WHERE path='admin/settings' LIMIT 1),
                            '$.commissionPercent'
                          ) AS REAL) BETWEEN 0 AND 100
                          THEN CAST(json_extract(
                            (SELECT value_json FROM admin_documents WHERE path='admin/settings' LIMIT 1),
                            '$.commissionPercent'
                          ) AS REAL)
                          ELSE 5
                        END
                      ) / 100.0, 0
                    )
                  )
                  FROM orders o
                  WHERE o.store_id=?
                    AND LOWER(o.status)='delivered'
                    AND LOWER(o.payment_status) IN ('paid','verified','completed')
                ),0)
                - COALESCE((
                  SELECT SUM(amount_paise) FROM store_payouts
                  WHERE store_id=? AND UPPER(status)='PAID'
                ),0)
                - COALESCE((
                  SELECT SUM(amount_paise) FROM store_payouts
                  WHERE store_id=? AND UPPER(status) IN ('PENDING','APPROVED','PROCESSING')
                ),0)
              )
              AND NOT EXISTS(
                SELECT 1 FROM payout_payment_references
                WHERE reference_norm=lower(trim(?))
              )
            `).bind(
              pid,sid,amount,ref,mode,note(b.adminNote),actor.id,now,now,now,
              amount,sid,sid,sid,ref,ref
            );
            const statements = [
              insert,
              env.DB.prepare(
                "INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json) " +
                "SELECT ?,?,?,?,?,?,? WHERE changes()=1"
              ).bind(
                crypto.randomUUID(),actor.id,actor.email||"","STORE_PAYOUT_CREATED",
                "store_payout",pid,
                JSON.stringify({storeId:sid,amount_paise:amount,ledgerBalancePaise:ledger.unpaidBalancePaise,reference:ref})
              )
            ];
            if(ref) {
              statements.push(env.DB.prepare(`
                INSERT INTO payout_payment_references(reference_norm,payout_kind,payout_id,created_at)
                SELECT lower(trim(?)),'store',?,?
                WHERE EXISTS(SELECT 1 FROM store_payouts
                  WHERE id=? AND UPPER(status)='PAID'
                    AND lower(trim(payment_reference))=lower(trim(?)))
              `).bind(ref,pid,now,pid,ref));
              statements.push(env.DB.prepare(`
                INSERT INTO store_payouts(id,store_id,amount_paise,status,payment_reference,payment_mode,admin_note,created_by,paid_at,created_at,updated_at)
                SELECT id,store_id,amount_paise,status,payment_reference,payment_mode,admin_note,created_by,paid_at,created_at,updated_at
                FROM store_payouts WHERE id=? AND changes()!=1
              `).bind(pid));
            }
            const results = await env.DB.batch(statements);
            if(Number(results?.[0]?.meta?.changes||0)!==1) {
              return response({
                success:false,
                code:"STORE_PAYOUT_BALANCE_CHANGED",
                message:"Store payout was not saved because its available balance changed or the reference was already used. Refresh and review the ledger."
              },409);
            }
          } catch(error) {
            if(String(error?.message||error).toLowerCase().includes("unique")) {
              return response({success:false,message:"This Store payout reference has already been recorded"},409);
            }
            throw error;
          }
          return response({success:true,payoutId:pid,availableBalanceBeforePaise:ledger.unpaidBalancePaise});
        }
        if (b.action === "payout-update") {
          const kind=String(b.kind||"").toLowerCase(),pid=id(b.payoutId),status=String(b.status||"").toUpperCase(),mode=String(b.mode||"UPI").toUpperCase();
          if(!pid||!["rider","store"].includes(kind)||!["PAID","REJECTED","PENDING"].includes(status)||!["UPI","CASH","BANK"].includes(mode)) return response({success:false,message:"Invalid payout update"},400);
          const paymentNote=note(b.adminNote)||(status==="PAID"?"Paid via "+mode:"");
          const paymentReference=note(b.reference);
          if(status==="PAID" && mode==="UPI" && !/^\d{12}$/.test(paymentReference)) {
            return response({success:false,message:"A valid 12-digit UPI reference is required before marking a payout paid"},400);
          }
          if(status==="PAID" && paymentReference) {
            const duplicateReference=await env.DB.prepare(
              "SELECT payout_id,payout_kind FROM payout_payment_references WHERE reference_norm=lower(trim(?)) AND NOT (payout_kind=? AND payout_id=?) LIMIT 1"
            ).bind(paymentReference,kind,pid).first();
            if(duplicateReference) return response({success:false,message:"This payment reference has already been used for another payout"},409);
          }
          if(kind==="rider") {
            const payout=await env.DB.prepare("SELECT id,status,amount_paise FROM rider_payout_requests WHERE id=? LIMIT 1").bind(pid).first();
            if(!payout)return response({success:false,message:"Rider payout not found"},404);
            const currentStatus=String(payout.status||"").toLowerCase();
            if(currentStatus==="paid"||currentStatus==="rejected")return response({success:false,message:"A paid or rejected payout cannot be changed"},409);
            if(status==="PAID") {
              if(!["pending","approved"].includes(currentStatus))return response({success:false,message:"Only pending or approved payouts can be paid"},409);
              const allocationRows=await env.DB.prepare(`
                SELECT earning_id,SUM(amount_paise) AS amount_paise FROM (
                  SELECT earning_id,amount_paise FROM rider_payout_allocations WHERE payout_request_id=?
                  UNION ALL
                  SELECT earning_id,amount_paise FROM rider_payout_allocation_parts WHERE payout_request_id=?
                ) GROUP BY earning_id
              `).bind(pid,pid).all();
              const allocatedTotal=(allocationRows.results||[]).reduce((sum,row)=>sum+Number(row.amount_paise||0),0);
              if(!allocationRows.results?.length||allocatedTotal!==Number(payout.amount_paise))return response({success:false,message:"Payout allocations do not match the requested amount"},409);
              const statements=[
                env.DB.prepare("UPDATE rider_payout_requests SET status='paid',payment_reference=?,admin_note=?,reviewed_by=?,reviewed_at=?,paid_at=?,updated_at=? WHERE id=? AND status IN ('pending','approved') AND NOT EXISTS (SELECT 1 FROM payout_payment_references WHERE reference_norm=lower(trim(?)) AND NOT (payout_kind='rider' AND payout_id=?))").bind(paymentReference,paymentNote,actor.id,now,now,now,pid,paymentReference,pid),
                env.DB.prepare("INSERT INTO rider_payout_requests(id,rider_id,amount_paise,status,created_at,updated_at) SELECT id,rider_id,amount_paise,status,created_at,updated_at FROM rider_payout_requests WHERE id=? AND changes()!=1").bind(pid)
              ];
              if(paymentReference) {
                statements.push(env.DB.prepare(`
                  INSERT INTO payout_payment_references(reference_norm,payout_kind,payout_id,created_at)
                  SELECT lower(trim(?)),'rider',?,?
                  WHERE EXISTS(SELECT 1 FROM rider_payout_requests WHERE id=? AND lower(status)='paid' AND lower(trim(payment_reference))=lower(trim(?)))
                `).bind(paymentReference,pid,now,pid,paymentReference));
                statements.push(env.DB.prepare("INSERT INTO rider_payout_requests(id,rider_id,amount_paise,status,created_at,updated_at) SELECT id,rider_id,amount_paise,status,created_at,updated_at FROM rider_payout_requests WHERE id=? AND changes()!=1").bind(pid));
              }
              for(const row of allocationRows.results) statements.push(env.DB.prepare(`
                UPDATE delivery_earnings SET status='paid'
                WHERE id=? AND status='pending' AND amount_paise <= (
                  SELECT COALESCE(SUM(paid_parts.amount_paise),0) FROM (
                    SELECT a.amount_paise FROM rider_payout_allocations a
                    JOIN rider_payout_requests r ON r.id=a.payout_request_id
                    WHERE a.earning_id=? AND r.status='paid'
                    UNION ALL
                    SELECT a.amount_paise FROM rider_payout_allocation_parts a
                    JOIN rider_payout_requests r ON r.id=a.payout_request_id
                    WHERE a.earning_id=? AND r.status='paid'
                  ) paid_parts
                )
              `).bind(row.earning_id,row.earning_id,row.earning_id));
              statements.push(audit("PAYOUT_PAID","rider_payout",pid,{reference:note(b.reference),mode,amount_paise:allocatedTotal}));
              try {
                await env.DB.batch(statements);
              } catch(error) {
                if(String(error?.message||error).toLowerCase().includes("unique")) {
                  return response({success:false,message:"This payment reference has already been used for another payout"},409);
                }
                throw error;
              }
              return response({success:true});
            }
            if(status==="REJECTED") {
              if(!["pending","approved"].includes(currentStatus))return response({success:false,message:"Only pending or approved payouts can be rejected"},409);
              try {
                await env.DB.batch([
                  env.DB.prepare("UPDATE rider_payout_requests SET status='rejected',payment_reference=?,admin_note=?,reviewed_by=?,reviewed_at=?,updated_at=? WHERE id=? AND status IN ('pending','approved')").bind(paymentReference,paymentNote,actor.id,now,now,pid),
                  env.DB.prepare("INSERT INTO rider_payout_requests(id,rider_id,amount_paise,status,created_at,updated_at) SELECT id,rider_id,amount_paise,status,created_at,updated_at FROM rider_payout_requests WHERE id=? AND changes()!=1").bind(pid),
                  env.DB.prepare("DELETE FROM rider_payout_allocations WHERE payout_request_id=?").bind(pid),
                  env.DB.prepare("DELETE FROM rider_payout_allocation_parts WHERE payout_request_id=?").bind(pid),
                  audit("PAYOUT_REJECTED","rider_payout",pid,{reference:paymentReference})
                ]);
              } catch(error) {
                if(String(error?.message||error).toLowerCase().includes("unique")) {
                  return response({success:false,message:"Payout changed; refresh and retry"},409);
                }
                throw error;
              }
              return response({success:true});
            }
            const updated=await env.DB.prepare("UPDATE rider_payout_requests SET status='pending',payment_reference=?,admin_note=?,reviewed_by=?,reviewed_at=?,updated_at=? WHERE id=? AND status IN ('pending','approved')").bind(note(b.reference),paymentNote,actor.id,now,now,pid).run();
            if(!updated.meta.changes)return response({success:false,message:"Payout not found or already reviewed"},409);
            await audit("PAYOUT_PENDING","rider_payout",pid,{reference:note(b.reference)});
            return response({success:true});
          }
          const payout=await env.DB.prepare("SELECT id,status FROM store_payouts WHERE id=? LIMIT 1").bind(pid).first();
          if(!payout)return response({success:false,message:"Store payout not found"},404);
          const currentStatus=String(payout.status||"").toUpperCase();
          if(["PAID","REJECTED"].includes(currentStatus))return response({success:false,message:"A paid or rejected Store payout cannot be changed"},409);
          if(!["PENDING","APPROVED","PROCESSING"].includes(currentStatus))return response({success:false,message:"Store payout is not in a reviewable state"},409);
          const statements=[
            env.DB.prepare("UPDATE store_payouts SET status=?,payment_reference=?,payment_mode=CASE WHEN ?='PAID' THEN ? ELSE payment_mode END,admin_note=?,paid_at=CASE WHEN ?='PAID' THEN ? ELSE paid_at END,updated_at=? WHERE id=? AND UPPER(status) IN ('PENDING','APPROVED','PROCESSING') AND (?!='PAID' OR NOT EXISTS (SELECT 1 FROM payout_payment_references WHERE reference_norm=lower(trim(?)) AND NOT (payout_kind='store' AND payout_id=?)))")
              .bind(status,paymentReference,status,mode,paymentNote,status,now,now,pid,status,paymentReference,pid),
            env.DB.prepare("INSERT INTO store_payouts(id,store_id,amount_paise,status,payment_reference,payment_mode,admin_note,created_by,paid_at,created_at,updated_at) SELECT id,store_id,amount_paise,status,payment_reference,payment_mode,admin_note,created_by,paid_at,created_at,updated_at FROM store_payouts WHERE id=? AND changes()!=1").bind(pid)
          ];
          if(status==="PAID" && paymentReference) {
            statements.push(env.DB.prepare(`
              INSERT INTO payout_payment_references(reference_norm,payout_kind,payout_id,created_at)
              SELECT lower(trim(?)),'store',?,?
              WHERE EXISTS(SELECT 1 FROM store_payouts WHERE id=? AND UPPER(status)='PAID' AND lower(trim(payment_reference))=lower(trim(?)))
            `).bind(paymentReference,pid,now,pid,paymentReference));
            statements.push(env.DB.prepare("INSERT INTO store_payouts(id,store_id,amount_paise,status,payment_reference,payment_mode,admin_note,created_by,paid_at,created_at,updated_at) SELECT id,store_id,amount_paise,status,payment_reference,payment_mode,admin_note,created_by,paid_at,created_at,updated_at FROM store_payouts WHERE id=? AND changes()!=1").bind(pid));
          }
          statements.push(audit("PAYOUT_"+status,"store_payout",pid,{reference:paymentReference,mode}));
          try {
            const results=await env.DB.batch(statements);
            if(Number(results?.[0]?.meta?.changes||0)!==1)return response({success:false,message:"Store payout changed; refresh and retry"},409);
          } catch(error) {
            if(String(error?.message||error).toLowerCase().includes("unique")) {
              return response({success:false,message:"This payment reference has already been used for another payout"},409);
            }
            throw error;
          }
          return response({success:true});
        }
        if (b.action === "cod-settlement-record") {
          const riderId=id(b.riderId),amount=Math.round(Number(b.amount)*100);
          if(!riderId||!Number.isSafeInteger(amount)||amount<=0) return response({success:false,message:"Invalid rider settlement"},400);
          const rid=crypto.randomUUID();
          // Manual cash records need their own unique reference. A shared constant
          // made the second Admin cash handover collide with the global unique UTR index.
          const ref=note(b.reference)||("ADMIN_CASH_COLLECT_"+rid);
          const duplicate=await env.DB.prepare("SELECT id FROM rider_cod_settlements WHERE payment_reference=? LIMIT 1").bind(ref).first();
          if(duplicate) return response({success:false,message:"This COD settlement reference has already been recorded"},409);
          try {
            const statements=[
              env.DB.prepare(`
                INSERT INTO rider_cod_settlements(
                  id,rider_id,amount_paise,payment_reference,rider_note,status,admin_note,
                  verified_by,verified_at,created_at,updated_at
                )
                SELECT ?,?,?,?,?,'verified',?,?,?,?,?
                WHERE EXISTS(SELECT 1 FROM users WHERE id=? AND role='rider')
                  AND EXISTS(SELECT 1 FROM rider_profiles WHERE rider_id=?)
                  AND ? <= ${riderCodRemainingBalanceSql()}
              `).bind(
                rid,riderId,amount,ref,"Admin recorded settlement",note(b.adminNote),
                actor.id,now,now,now,riderId,riderId,amount,riderId,riderId,riderId
              ),
              env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise) SELECT 'ADMIN_COD_SETTLEMENT_GUARD',NULL,NULL,NULL WHERE changes()!=1"),
              env.DB.prepare("UPDATE rider_profiles SET cod_review_flagged=CASE WHEN ?=1 THEN 0 ELSE cod_review_flagged END,cod_assignment_restricted=CASE WHEN ?=1 THEN 0 ELSE cod_assignment_restricted END,cod_restriction_reason=CASE WHEN ?=1 THEN '' ELSE cod_restriction_reason END,cod_settlement_verified_at=CASE WHEN ?=1 THEN ? ELSE cod_settlement_verified_at END,cod_auto_cleared_at=CASE WHEN ?=1 THEN ? ELSE cod_auto_cleared_at END,updated_at=? WHERE rider_id=?").bind(b.clearRestriction?1:0,b.clearRestriction?1:0,b.clearRestriction?1:0,b.clearRestriction?1:0,now,b.clearRestriction?1:0,now,now,riderId),
              audit("COD_SETTLEMENT_RECORDED","rider_cod_settlement",rid,{riderId,amount_paise:amount,reference:ref})
            ];
            await appendCodSettlementAllocationStatements(env,statements,rid,riderId,amount,now);
            const results=await env.DB.batch(statements);
            if(Number(results?.[0]?.meta?.changes||0)!==1) {
              return response({success:false,message:"Recorded COD amount exceeds the Rider's remaining delivered COD cash or Rider is unavailable"},409);
            }
          } catch(error) {
            const message=String(error?.message||error).toLowerCase();
            if(message.includes("rider_cod_settlements.payment_reference")) {
              return response({success:false,message:"This COD settlement reference has already been recorded"},409);
            }
            if(message.includes("payments.") || message.includes("rider_cod_settlement_allocations.")) {
              return response({success:false,message:"COD handover is higher than the remaining delivered COD balance or could not be allocated. Refresh the Rider cash ledger and retry."},409);
            }
            throw error;
          }
          return response({success:true,settlementId:rid});
        }
        if (b.action === "cod-settlement") {
          const sid=id(b.settlementId),status=String(b.status||"APPROVED").toUpperCase();
          if(!sid||!["APPROVED","VERIFIED","REJECTED","PENDING"].includes(status)) return response({success:false,message:"Invalid settlement"},400);
          const dbStatus=status==="APPROVED"||status==="VERIFIED"?"verified":status.toLowerCase();
          const settlement=await env.DB.prepare("SELECT id,rider_id,amount_paise,status FROM rider_cod_settlements WHERE id=? LIMIT 1").bind(sid).first();
          if(!settlement) return response({success:false,message:"Settlement not found"},404);
          if(String(settlement.status||"").toLowerCase()!=="pending") {
            return response({success:false,message:"Only pending COD settlements can be reviewed; verified or rejected cash records are final"},409);
          }
          const statements=[
            env.DB.prepare("UPDATE rider_cod_settlements SET status=?,admin_note=?,verified_by=?,verified_at=CASE WHEN ?='verified' THEN ? ELSE verified_at END,updated_at=? WHERE id=? AND status='pending'")
              .bind(dbStatus,note(b.adminNote),actor.id,dbStatus,now,now,sid),
            env.DB.prepare("INSERT INTO payments(id,order_id,gateway,amount_paise) SELECT 'ADMIN_COD_REVIEW_GUARD',NULL,NULL,NULL WHERE changes()!=1")
          ];
          if(dbStatus==="verified") {
            await appendCodSettlementAllocationStatements(env,statements,sid,settlement.rider_id,Number(settlement.amount_paise||0),now);
          }
          statements.push(audit("COD_SETTLEMENT_"+status,"rider_cod_settlement",sid,{}));
          try {
            const out=await env.DB.batch(statements);
            if(Number(out?.[0]?.meta?.changes||0)!==1) return response({success:false,message:"Settlement changed; refresh and retry"},409);
          } catch(error) {
            const message=String(error?.message||error).toLowerCase();
            if(message.includes("payments.") || message.includes("rider_cod_settlement_allocations.")) {
              return response({success:false,message:"COD cash could not be allocated to outstanding delivered orders; refresh and retry"},409);
            }
            throw error;
          }
          return response({success:true,allocatedToOrders:dbStatus==="verified"});
        }
        if (b.action === "rider-cod-restriction") {
          const uid=id(b.riderId),flag=b.flag===true,restrict=b.restrict===true;
          if(!uid) return response({success:false,message:"Rider ID required"},400);
          const res=await env.DB.prepare("UPDATE rider_profiles SET cod_review_flagged=?,cod_assignment_restricted=?,cod_limit_breaches=?,last_cod_breach_at=?,cod_restriction_reason=?,cod_auto_cleared_at=?,cod_settlement_verified_at=CASE WHEN ?=1 THEN ? ELSE cod_settlement_verified_at END,updated_at=? WHERE rider_id=?").bind(flag?1:0,restrict?1:0,Math.max(0,Number(b.breaches)||0),flag?now:null,note(b.reason),flag?null:now,flag?0:1,now,now,uid).run();
          if(!res.meta.changes) return response({success:false,message:"Rider profile not found"},404);
          await audit(restrict?"RIDER_COD_RESTRICTED":flag?"RIDER_COD_FLAGGED":"RIDER_COD_CLEARED","rider",uid,{reason:note(b.reason)});
          return response({success:true});
        }
        if (b.action === "store-update") {
          const sid=id(b.storeId),v=b.value||{};
          if(!sid) return response({success:false,message:"Store ID required"},400);

          const hours=note(v.hours);
          const approved=v.approved===true || Number(v.approved)===1;
          const suspended=v.suspended===true || Number(v.suspended)===1;
          const requestedOpen=v.isOpen===true || Number(v.isOpen)===1;
          const existing=await env.DB.prepare("SELECT id FROM stores WHERE id=? LIMIT 1").bind(sid).first();
          if(!existing) return response({success:false,message:"Store not found"},404);

          // Admin's Store Open/Close checkbox is a manual override, not just the
          // underlying is_open column. Persist it beside the daily hours schedule
          // so the Admin dashboard, Store profile and Customer catalog agree.
          const settingsPath="store/"+sid+"/profile_settings";
          const settingsRow=await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1").bind(settingsPath).first();
          let previousSettings={};
          try { previousSettings=settingsRow?.value_json ? JSON.parse(settingsRow.value_json) : {}; } catch {}
          const manualOverrideUntil=getStoreStatusOverrideExpiry(hours,requestedOpen,Date.now());
          const nextSettings={
            ...previousSettings,
            manualStoreStatusOverride:manualOverrideUntil ? (requestedOpen ? "OPEN" : "CLOSED") : null,
            manualStoreStatusOverrideUntil:manualOverrideUntil
          };

          const statements=[
            env.DB.prepare("UPDATE stores SET name=?,address=?,latitude=?,longitude=?,phone=?,cuisine=?,upi_id=?,hours=?,image_url=?,location_link=?,admin_note=?,approved=?,is_open=?,suspended=?,status=CASE WHEN ?=1 THEN 'suspended' WHEN ?=1 THEN 'active' ELSE 'pending' END,updated_at=? WHERE id=?")
              .bind(note(v.name),note(v.address),v.lat==null?null:Number(v.lat),v.lng==null?null:Number(v.lng),note(v.phone),note(v.cuisine),note(v.upiId),hours,note(v.imageUrl),note(v.locationLink),note(v.adminNote),approved?1:0,requestedOpen?1:0,suspended?1:0,suspended?1:0,approved?1:0,now,sid),
            env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at")
              .bind(settingsPath,JSON.stringify(nextSettings),actor.id,now,now),
            audit("STORE_UPDATED","store",sid,{approved,suspended,isOpen:requestedOpen,manualOverrideUntil})
          ];
          const results=await env.DB.batch(statements);
          if(Number(results?.[0]?.meta?.changes||0)!==1) return response({success:false,message:"Store was not updated; refresh and retry"},404);

          const effectiveOpen=getEffectiveStoreOpen({
            status:suspended ? "suspended" : (approved ? "active" : "pending"),
            approved:approved ? 1 : 0,
            suspended:suspended ? 1 : 0,
            is_open:requestedOpen ? 1 : 0,
            hours
          },nextSettings,Date.now());
          const message=effectiveOpen
            ? (manualOverrideUntil ? "Store is open by Admin until the next scheduled closing time." : "Store is open.")
            : (suspended
              ? "Store profile saved, but the Store remains closed because it is suspended."
              : (!approved
                ? "Store profile saved, but the Store remains closed until Admin approval."
                : "Store is closed by its schedule or Admin setting."));
          return response({success:true,is_open:effectiveOpen,manual_override_until:manualOverrideUntil,message});
        }
        if (b.action === "product-save") {
          const sid=id(b.storeId),pid=id(b.productId)||crypto.randomUUID(),v=b.value||{};
          const price=Math.round(Number(v.price)*100),mrp=Math.round(Number(v.mrp||0)*100),stock=Math.max(0,Math.floor(Number(v.stockQty||0)));
          if(!sid||!note(v.name)||!Number.isSafeInteger(price)||price<=0) return response({success:false,message:"Invalid product details"},400);
          const status=String(v.approvalStatus|| (v.adminApproved?"APPROVED":"PENDING")).toUpperCase();
          await env.DB.prepare("INSERT INTO products(id,store_id,name,description,price_paise,mrp_paise,discount_percent,stock,image_key,active,category,search_keywords,available,admin_approved,approval_status,rejection_reason,approved_at,approved_by,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,description=excluded.description,price_paise=excluded.price_paise,mrp_paise=excluded.mrp_paise,discount_percent=excluded.discount_percent,stock=excluded.stock,image_key=excluded.image_key,active=excluded.active,category=excluded.category,search_keywords=excluded.search_keywords,available=excluded.available,admin_approved=excluded.admin_approved,approval_status=excluded.approval_status,rejection_reason=excluded.rejection_reason,approved_at=excluded.approved_at,approved_by=excluded.approved_by,updated_at=excluded.updated_at").bind(pid,sid,note(v.name),note(v.description),price,mrp,Math.max(0,Number(v.discountPercent)||0),stock,note(v.imageUrl),v.available===false?0:1,v.category?note(v.category):"",note(v.searchKeywords),v.available===false?0:1,v.adminApproved?1:0,status,note(v.rejectionReason),v.adminApproved?now:null,v.adminApproved?(actor.email||actor.id):null,now).run();
          await audit("PRODUCT_SAVED","product",pid,{storeId:sid});
          return response({success:true,productId:pid});
        }
        if (b.action === "product-review") {
          const pid=id(b.productId),approve=b.approve===true;
          const res=await env.DB.prepare("UPDATE products SET admin_approved=?,approval_status=?,rejection_reason=?,approved_at=?,approved_by=?,rejected_at=?,rejected_by=?,active=?,updated_at=? WHERE id=?").bind(approve?1:0,approve?"APPROVED":"REJECTED",approve?"":note(b.reason),approve?now:null,approve?(actor.email||actor.id):null,approve?null:now,approve?null:(actor.email||actor.id),approve?1:0,now,pid).run();
          if(!res.meta.changes) return response({success:false,message:"Product not found"},404);
          await audit(approve?"PRODUCT_APPROVED":"PRODUCT_REJECTED","product",pid,{reason:note(b.reason)});
          return response({success:true});
        }
        if (b.action === "product-availability") {
          const pid=id(b.productId),available=b.available===true;
          const res=await env.DB.prepare("UPDATE products SET available=?,active=?,updated_at=? WHERE id=?").bind(available?1:0,available?1:0,now,pid).run();
          if(!res.meta.changes) return response({success:false,message:"Product not found"},404);
          await audit("PRODUCT_AVAILABILITY_CHANGED","product",pid,{available});
          return response({success:true});
        }
        if (b.action === "product-delete") {
          const pid=id(b.productId); if(!pid) return response({success:false,message:"Product ID required"},400);
          const res=await env.DB.prepare("DELETE FROM products WHERE id=?").bind(pid).run();
          if(!res.meta.changes) return response({success:false,message:"Product not found"},404);
          await audit("PRODUCT_DELETED","product",pid,{});
          return response({success:true});
        }
        if (b.action === "customer-cod-restriction") {
          const uid = id(b.customerId);
          const mode = String(b.mode || "AUTO").trim().toUpperCase();
          if (!uid) return response({success:false,message:"Customer ID required"},400);
          if (!["AUTO","RESTRICT","ALLOW"].includes(mode)) return response({success:false,message:"Invalid COD restriction mode"},400);
          const customer = await env.DB.prepare("SELECT id FROM users WHERE id=? AND role='customer' LIMIT 1").bind(uid).first();
          if (!customer) return response({success:false,message:"Customer not found"},404);

          const reason = note(b.reason).slice(0,240);
          const adminNote = note(b.note).slice(0,500);
          if (mode === "RESTRICT" && !reason) return response({success:false,message:"A reason is required for a COD restriction"},400);

          let expiresAt = null;
          if (mode === "RESTRICT" && b.expiresAt != null && b.expiresAt !== "") {
            const expiryMs = Number(b.expiresAt);
            if (!Number.isFinite(expiryMs) || expiryMs <= Date.now() || expiryMs > Date.now() + 366*24*60*60*1000) {
              return response({success:false,message:"COD restriction expiry must be in the future and within one year"},400);
            }
            expiresAt = new Date(expiryMs).toISOString();
          }

          const path = "customer/" + uid + "/cod-restriction";
          const existingRow = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1").bind(path).first();
          let previous = {};
          try { previous = existingRow?.value_json ? JSON.parse(existingRow.value_json) : {}; } catch {}
          const actorId = actor.email || actor.id;
          const nowMs = Date.now();
          const next = {
            mode,
            reason: mode === "RESTRICT" ? reason : mode === "ALLOW" ? (reason || "COD access restored by Admin") : "",
            note: mode === "AUTO" ? "" : adminNote,
            expiresAt,
            restrictedAt: mode === "RESTRICT" ? nowMs : (previous.restrictedAt || null),
            restrictedBy: mode === "RESTRICT" ? actorId : (previous.restrictedBy || ""),
            restoredAt: mode === "ALLOW" ? nowMs : (previous.restoredAt || null),
            restoredBy: mode === "ALLOW" ? actorId : (previous.restoredBy || ""),
            autoExpiresAt: previous.autoExpiresAt || null,
            autoRestrictedAt: previous.autoRestrictedAt || null,
            autoRiskScore: previous.autoRiskScore == null ? null : Number(previous.autoRiskScore),
            autoProfileScore: previous.autoProfileScore == null ? null : Number(previous.autoProfileScore),
            autoCancellationCount: previous.autoCancellationCount == null ? null : Number(previous.autoCancellationCount),
            autoThreshold: previous.autoThreshold == null ? null : Number(previous.autoThreshold),
            autoReason: String(previous.autoReason || ""),
            updatedAt: nowMs,
            updatedBy: actorId
          };
          await env.DB.prepare(
            "INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?) " +
            "ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at"
          ).bind(path,JSON.stringify(next),actorId,now,now).run();

          const eventType = mode === "RESTRICT" ? "CUSTOMER_COD_RESTRICTED" : mode === "ALLOW" ? "CUSTOMER_COD_ALLOWED" : "CUSTOMER_COD_AUTO_RULE_RESTORED";
          await audit(eventType,"customer",uid,{mode,reason:next.reason,expiresAt:next.expiresAt});
          return response({success:true,customerId:uid,codRestriction:next});
        }
        if (b.action === "customer-update") {
          const uid=id(b.customerId),v=b.value||{};
          const hasName=Object.prototype.hasOwnProperty.call(v,"name"),hasPhone=Object.prototype.hasOwnProperty.call(v,"phone");
          const hasReason=Object.prototype.hasOwnProperty.call(v,"restrictionReason"),hasNote=Object.prototype.hasOwnProperty.call(v,"restrictionNote"),hasExpiry=Object.prototype.hasOwnProperty.call(v,"restrictionExpiresAt");
          const res=await env.DB.prepare("UPDATE users SET name=CASE WHEN ?=1 THEN ? ELSE name END,phone=CASE WHEN ?=1 THEN ? ELSE phone END,status=?,restriction_reason=CASE WHEN ?=1 THEN ? ELSE restriction_reason END,restriction_note=CASE WHEN ?=1 THEN ? ELSE restriction_note END,restriction_expires_at=CASE WHEN ?=1 THEN ? ELSE restriction_expires_at END WHERE id=? AND role='customer'").bind(hasName?1:0,note(v.name),hasPhone?1:0,note(v.phone),v.blocked?"blocked":"active",hasReason?1:0,note(v.restrictionReason),hasNote?1:0,note(v.restrictionNote),hasExpiry?1:0,v.restrictionExpiresAt?new Date(Number(v.restrictionExpiresAt)).toISOString():null,uid).run();
          if(!res.meta.changes) return response({success:false,message:"Customer not found"},404);
          await audit("CUSTOMER_UPDATED","customer",uid,{blocked:!!v.blocked,restricted:!!v.restrictionReason});
          return response({success:true});
        }
        if (b.action === "order-cancel-refund") {
          const oid = id(b.orderId);
          const refund = b.refund === true;
          const reason = note(b.reason) || "Cancelled by Admin";
          if (!oid) return response({success:false,message:"Order ID required"},400);

          const order = await env.DB.prepare(
            "SELECT id,customer_id,store_id,total_paise,status,payment_status,payment_method,pickup_verified_at,cancellation_locked FROM orders WHERE id=? LIMIT 1"
          ).bind(oid).first();
          if (!order) return response({success:false,message:"Order not found"},404);
          const orderStatus=String(order.status||"").toLowerCase();
          const paymentStatus=String(order.payment_status||"").toLowerCase();
          if (["delivered","cancelled"].includes(orderStatus)) {
            return response({success:false,message:"Order is already completed or cancelled"},409);
          }
          if(refund) {
            if(!order.customer_id || !Number.isSafeInteger(Number(order.total_paise)) || Number(order.total_paise)<=0 ||
               !["paid","verified","completed"].includes(paymentStatus)) {
              return response({success:false,message:"Refund blocked: this order has no confirmed prepaid collection. COD orders cannot be refunded before delivery confirmation."},409);
            }
          }

          // Once pickup is verified, inventory is no longer physically at the Store.
          // Admin may cancel the trip, but stock must not be increased until returned
          // goods are physically checked in through a separate stock-return workflow.
          const restoreInventory=Number(order.cancellation_locked||0)!==1 &&
            !order.pickup_verified_at &&
            !["picked_up","out_for_delivery"].includes(orderStatus);
          const eventId = crypto.randomUUID();
          const stmts = [
            env.DB.prepare(`
              UPDATE orders
              SET status='cancelled',
                  payment_status=CASE WHEN ?=1 THEN 'refunded' ELSE payment_status END,
                  cancelled_by='ADMIN', cancel_reason=?, updated_at=?
              WHERE id=? AND LOWER(status)=? AND LOWER(status) NOT IN ('delivered','cancelled')
            `).bind(refund?1:0,reason,now,oid,orderStatus),
            env.DB.prepare(`
              INSERT INTO order_events (
                id,order_id,actor_id,old_status,new_status,note,created_at
              )
              SELECT ?,id,?,?, 'cancelled',?,?
              FROM orders
              WHERE id=? AND status='cancelled' AND cancelled_by='ADMIN'
                AND cancel_reason=? AND updated_at=? AND changes()=1
            `).bind(eventId,actor.id,order.status,reason,now,oid,reason,now)
          ];

          if(restoreInventory) {
            stmts.push(env.DB.prepare(`
              UPDATE products
              SET stock=stock+COALESCE((
                SELECT SUM(oi.quantity)
                FROM order_items oi
                WHERE oi.order_id=? AND oi.product_id=products.id
              ),0),updated_at=?
              WHERE store_id=?
                AND id IN (SELECT product_id FROM order_items WHERE order_id=?)
                AND EXISTS (SELECT 1 FROM order_events WHERE id=?)
            `).bind(oid,now,order.store_id,oid,eventId));
            // Missing catalog rows must roll back cancellation and any partial restock.
            stmts.push(env.DB.prepare(`
              INSERT INTO payments (id,order_id,gateway,amount_paise)
              SELECT 'ADMIN_CANCEL_STOCK_GUARD',NULL,NULL,NULL
              WHERE EXISTS (SELECT 1 FROM order_events WHERE id=?)
                AND (
                  (SELECT COUNT(DISTINCT p.id)
                   FROM products p
                   JOIN order_items oi ON oi.product_id=p.id
                   WHERE oi.order_id=? AND p.store_id=?) !=
                  (SELECT COUNT(DISTINCT product_id) FROM order_items WHERE order_id=?)
                )
            `).bind(eventId,oid,order.store_id,oid));
          }

          if (refund) {
            const amount=Number(order.total_paise);
            stmts.push(env.DB.prepare(
              "INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,?,?,?,?,?,?,? WHERE EXISTS (SELECT 1 FROM order_events WHERE id=?)"
            ).bind(crypto.randomUUID(),order.customer_id,"CREDIT",amount,"Refund for cancelled order "+oid,"ORDER_REFUND",oid,actor.id,now,eventId));
            stmts.push(env.DB.prepare(
              "INSERT INTO wallet_accounts(customer_id,balance_paise,updated_at) SELECT ?,?,? WHERE changes()=1 ON CONFLICT(customer_id) DO UPDATE SET balance_paise=wallet_accounts.balance_paise+excluded.balance_paise,updated_at=excluded.updated_at"
            ).bind(order.customer_id,amount,now));
          }
          stmts.push(env.DB.prepare("DELETE FROM admin_documents WHERE path=? AND NOT EXISTS (SELECT 1 FROM orders WHERE customer_id=? AND LOWER(status) NOT IN ('cancelled','rejected'))")
            .bind("customer_first_order_fee_claims/" + order.customer_id, order.customer_id));
          stmts.push(audit("ORDER_CANCELLED","order",oid,{refund,amount_paise:refund?Number(order.total_paise):0,inventoryRestored:restoreInventory,pickedUp:!restoreInventory}));
          const out=await env.DB.batch(stmts);
          if(out[0]?.meta?.changes!==1 || out[1]?.meta?.changes!==1) {
            return response({success:false,message:"Order changed; refresh and retry"},409);
          }
          return response({success:true,refunded:refund,inventoryRestored:restoreInventory});
        }

        if (b.action === "order-note-update") {
          const oid=id(b.orderId),value=note(b.note);
          if(!oid) return response({success:false,message:"Order ID required"},400);
          const res=await env.DB.prepare("UPDATE orders SET order_notes=?,order_notes_updated_at=?,order_notes_updated_by=?,updated_at=? WHERE id=?").bind(value,now,actor.email||actor.id,now,oid).run();
          if(!res.meta.changes) return response({success:false,message:"Order not found"},404);
          await audit("ORDER_NOTE_UPDATED","order",oid,{});
          return response({success:true});
        }
        if (b.action === "upi-payment-review") {
          const oid=id(b.orderId),approve=b.approve===true,reason=note(b.reason)||"UPI proof rejected by Admin";
          if(!oid) return response({success:false,message:"Order ID required"},400);
          const selected=await env.DB.prepare("SELECT id,batch_group_id,payment_method,payment_status,status,customer_id,checkout_request_id FROM orders WHERE id=?").bind(oid).first();
          if(!selected) return response({success:false,message:"Order not found"},404);
          if(String(selected.payment_method||"").toUpperCase()!=="UPI" || String(selected.payment_status||"").toLowerCase()!=="pending_verification" ||
             ["delivered","cancelled"].includes(String(selected.status||"").toLowerCase())) {
            return response({success:false,message:"Only pending, non-completed UPI payments can be reviewed"},409);
          }
          const groupId=String(selected.batch_group_id||"");
          // Older single-store orders can have an empty batch_group_id. Treat
          // each legacy row as its own checkout rather than grouping all blanks.
          const reviewGroupKey=groupId||String(selected.id);
          const groupFilter=groupId ? "batch_group_id=?" : "id=?";
          const qualifiedGroupFilter=groupId ? "o.batch_group_id=?" : "o.id=?";
          const group=await env.DB.prepare(`SELECT id,status FROM orders WHERE ${groupFilter} AND payment_method='UPI' AND payment_status='pending_verification' AND LOWER(status) NOT IN ('delivered','cancelled')`).bind(reviewGroupKey).all();
          const groupRows=group.results||[];
          if(!groupRows.length) return response({success:false,message:"UPI order group is no longer reviewable"},409);
          const eventIds=groupRows.map(()=>crypto.randomUUID());
          const statements=[
            env.DB.prepare(`UPDATE orders SET payment_status=?,status=CASE WHEN ?=1 THEN status ELSE 'cancelled' END,cancelled_by=CASE WHEN ?=1 THEN cancelled_by ELSE 'ADMIN_FRAUD_CHECK' END,cancel_reason=CASE WHEN ?=1 THEN cancel_reason ELSE ? END,updated_at=? WHERE ${groupFilter} AND payment_method='UPI' AND payment_status='pending_verification' AND LOWER(status) NOT IN ('delivered','cancelled')`)
              .bind(approve?"paid":"rejected",approve?1:0,approve?1:0,approve?1:0,reason,now,reviewGroupKey),
            // If a concurrent review changed any member of the group, force the D1 batch
            // to fail and roll back all order/payment/stock changes instead of leaving a partial group.
            env.DB.prepare(`INSERT INTO payments(id,order_id,gateway,amount_paise) SELECT 'UPI_REVIEW_GUARD',NULL,NULL,NULL WHERE (SELECT COUNT(*) FROM orders WHERE ${groupFilter} AND payment_method='UPI' AND payment_status=? AND updated_at=?) != ?`)
              .bind(reviewGroupKey,approve?"paid":"rejected",now,groupRows.length)
          ];
          if(!approve) {
            for(let i=0;i<groupRows.length;i++) {
              const row=groupRows[i];
              statements.push(env.DB.prepare(`INSERT INTO order_events(id,order_id,actor_id,old_status,new_status,note,created_at) SELECT ?,id,?,?,'cancelled',?,? FROM orders WHERE id=? AND ${groupId ? "batch_group_id=?" : "id=?"} AND status='cancelled' AND cancelled_by='ADMIN_FRAUD_CHECK' AND payment_status='rejected' AND updated_at=?`)
                .bind(eventIds[i],actor.id,row.status,"UPI payment rejected: "+reason,now,row.id,reviewGroupKey,now));
            }
            statements.push(env.DB.prepare(`UPDATE products SET stock=stock+COALESCE((SELECT SUM(oi.quantity) FROM order_items oi JOIN orders o ON o.id=oi.order_id WHERE ${qualifiedGroupFilter} AND oi.product_id=products.id),0),updated_at=? WHERE EXISTS (SELECT 1 FROM order_events WHERE id=?)`)
              .bind(reviewGroupKey,now,eventIds[0]));
          }
          if (!approve) {
            statements.push(env.DB.prepare("DELETE FROM admin_documents WHERE path=? AND NOT EXISTS (SELECT 1 FROM orders WHERE customer_id=? AND LOWER(status) NOT IN ('cancelled','rejected'))")
              .bind("customer_first_order_fee_claims/" + selected.customer_id, selected.customer_id));
          }
          statements.push(env.DB.prepare(`UPDATE payments SET status=? WHERE order_id IN (SELECT id FROM orders WHERE ${groupFilter} AND payment_method='UPI' AND payment_status=? AND updated_at=?)`)
            .bind(approve?"paid":"rejected",reviewGroupKey,approve?"paid":"rejected",now));

          // Release the cashback only after every UPI order in the checkout group
          // has been marked paid. A unique claim path makes retries/double-clicks safe.
          let cashbackEligiblePaise=0;
          let cashbackClaimStatementIndex=-1;
          if(approve && selected.checkout_request_id && selected.customer_id) {
            const checkout=await env.DB.prepare("SELECT cashback_paise FROM customer_checkout_requests WHERE id=? AND customer_id=? LIMIT 1")
              .bind(selected.checkout_request_id,selected.customer_id).first();
            const cashbackPaise=Math.max(0,Math.floor(Number(checkout?.cashback_paise||0)));
            const legacyCashback=await env.DB.prepare("SELECT id FROM wallet_transactions WHERE customer_id=? AND reference_type='CASHBACK' AND reference_id=? AND note='Order cashback' LIMIT 1")
              .bind(selected.customer_id,groupId).first();
            // Pre-fix UPI orders may already have received cashback at checkout.
            // Never credit those historical groups a second time.
            if(!legacyCashback && Number.isSafeInteger(cashbackPaise) && cashbackPaise>0) {
              const claimId=crypto.randomUUID();
              const claimPath="upi_cashback/"+reviewGroupKey;
              const profilePath="customer/"+selected.customer_id+"/profile";
              const marker=JSON.stringify({claimId,customerId:selected.customer_id,batchGroupId:reviewGroupKey,amountPaise:cashbackPaise,createdAt:now});
              cashbackClaimStatementIndex=statements.length;
              statements.push(env.DB.prepare(`INSERT OR IGNORE INTO admin_documents(path,value_json,updated_by,created_at,updated_at) SELECT ?,?,?,?,? WHERE (SELECT COUNT(*) FROM orders WHERE ${groupFilter} AND payment_method='UPI' AND payment_status='paid' AND updated_at=?)=?`)
                .bind(claimPath,marker,actor.id,now,now,reviewGroupKey,now,groupRows.length));
              statements.push(env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,'CREDIT',?,'Verified manual UPI order cashback','CASHBACK',?,?,? WHERE changes()=1")
                .bind(claimId,selected.customer_id,cashbackPaise,reviewGroupKey,actor.id,now));
              statements.push(env.DB.prepare("INSERT INTO wallet_accounts(customer_id,balance_paise,updated_at) SELECT ?,?,? WHERE EXISTS (SELECT 1 FROM wallet_transactions WHERE id=?) ON CONFLICT(customer_id) DO UPDATE SET balance_paise=wallet_accounts.balance_paise+excluded.balance_paise,updated_at=excluded.updated_at")
                .bind(selected.customer_id,cashbackPaise,now,claimId));
              statements.push(env.DB.prepare("UPDATE admin_documents SET value_json=json_set(json_set(value_json,'$.walletBalance',COALESCE(CAST(json_extract(value_json,'$.walletBalance') AS REAL),0)+?),'$.totalCashbackEarned',COALESCE(CAST(json_extract(value_json,'$.totalCashbackEarned') AS REAL),0)+?),updated_by=?,updated_at=? WHERE path=? AND EXISTS (SELECT 1 FROM wallet_transactions WHERE id=?)")
                .bind(cashbackPaise/100,cashbackPaise/100,actor.id,now,profilePath,claimId));
              cashbackEligiblePaise=cashbackPaise;
            }
          }
          statements.push(audit(approve?"UPI_PAYMENT_VERIFIED":"UPI_PAYMENT_REJECTED","order",oid,{batchGroupId:reviewGroupKey,orderCount:groupRows.length,inventoryRestored:!approve,cashbackEligiblePaise}));
          const out=await env.DB.batch(statements);
          if(out[0]?.meta?.changes!==groupRows.length) return response({success:false,message:"UPI order group changed during review; refresh and retry"},409);
          const cashbackCreditedPaise=cashbackClaimStatementIndex>=0 && out[cashbackClaimStatementIndex]?.meta?.changes===1 ? cashbackEligiblePaise : 0;
          const dispatchResult = approve ? await dispatchUnassignedOrders(env) : { assignedCount: 0 };
          return response({success:true,orderCount:groupRows.length,batchGroupId:reviewGroupKey,inventoryRestored:!approve,paymentStatus:approve?"paid":"rejected",cashbackCreditedPaise,autoAssignedCount:dispatchResult.assignedCount});
        }
        if (b.action === "feedback-resolve") {
          const fid=id(b.feedbackId),reply=note(b.reply);
          if(!fid) return response({success:false,message:"Feedback ID required"},400);
          const path="feedbacks/"+fid;
          const doc=await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind(path).first();
          if(doc) {
            const feedback=JSON.parse(doc.value_json);
            feedback.adminReply=reply;
            feedback.status="RESOLVED";
            feedback.resolvedAt=Date.now();
            feedback.resolvedBy=actor.email||actor.id;
            await env.DB.prepare("UPDATE admin_documents SET value_json=?,updated_by=?,updated_at=? WHERE path=?").bind(JSON.stringify(feedback),actor.id,now,path).run();
            await audit("CUSTOMER_FEEDBACK_RESOLVED","customer_feedback",fid,{});
            return response({success:true});
          }
          const storePath = "store_feedback/" + fid;
          const storeDoc = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind(storePath).first();
          if (storeDoc) {
            const feedback = JSON.parse(storeDoc.value_json);
            feedback.adminReply = reply;
            feedback.status = "RESOLVED";
            feedback.resolvedAt = Date.now();
            feedback.resolvedBy = actor.email || actor.id;
            await env.DB.prepare("UPDATE admin_documents SET value_json=?,updated_by=?,updated_at=? WHERE path=?").bind(JSON.stringify(feedback),actor.id,now,storePath).run();
            await audit("STORE_FEEDBACK_RESOLVED","store_feedback",fid,{});
            return response({success:true});
          }
          const res=await env.DB.prepare("UPDATE rider_feedback SET status='resolved',admin_reply=? WHERE id=?").bind(reply,fid).run();
          if(!res.meta.changes) return response({success:false,message:"Feedback not found"},404);
          await audit("FEEDBACK_RESOLVED","rider_feedback",fid,{});
          return response({success:true});
        }
        if (b.action === "bill-printed") {
          const oid=id(b.orderId);
          if(!oid) return response({success:false,message:"Order ID required"},400);
          const res=await env.DB.prepare("UPDATE orders SET bill_printed=1,bill_printed_at=?,updated_at=? WHERE id=?").bind(now,now,oid).run();
          if(!res.meta.changes) return response({success:false,message:"Order not found"},404);
          await audit("ORDER_BILL_PRINTED","order",oid,{});
          return response({success:true});
        }
        if (b.action === "order-emergency-clear") {
          const oid=id(b.orderId);
          if(!oid) return response({success:false,message:"Order ID required"},400);
          const res=await env.DB.prepare("UPDATE orders SET emergency_alert=0,updated_at=? WHERE id=?").bind(now,oid).run();
          if(!res.meta.changes) return response({success:false,message:"Order not found"},404);
          await audit("ORDER_EMERGENCY_CLEARED","order",oid,{});
          return response({success:true});
        }
        if (b.action === "order-refund") {
          const oid=id(b.orderId);
          if(!oid) return response({success:false,message:"Order ID required"},400);
          const order=await env.DB.prepare("SELECT id,customer_id,total_paise,status,payment_status FROM orders WHERE id=?").bind(oid).first();
          if(!order) return response({success:false,message:"Order not found"},404);
          if(String(order.status).toLowerCase()!=="cancelled"||String(order.payment_status).toLowerCase()!=="paid") return response({success:false,message:"Only cancelled, paid orders can be refunded; refresh the order first"},409);
          const amount=Number(order.total_paise);
          if(!Number.isSafeInteger(amount)||amount<=0||!order.customer_id) return response({success:false,message:"Order refund amount or customer is invalid"},400);
          const refundId=crypto.randomUUID();
          const out=await env.DB.batch([
            env.DB.prepare("UPDATE orders SET payment_status='refunded',updated_at=? WHERE id=? AND LOWER(status)='cancelled' AND LOWER(payment_status)='paid'").bind(now,oid),
            env.DB.prepare("INSERT INTO wallet_transactions(id,customer_id,type,amount_paise,note,reference_type,reference_id,created_by,created_at) SELECT ?,?,'CREDIT',?,?,?, ?,?,? WHERE changes()=1").bind(refundId,order.customer_id,amount,"Refund for cancelled order "+oid,"ORDER_REFUND",oid,actor.id,now),
            env.DB.prepare("INSERT INTO wallet_accounts(customer_id,balance_paise,updated_at) SELECT ?,?,? WHERE changes()=1 ON CONFLICT(customer_id) DO UPDATE SET balance_paise=wallet_accounts.balance_paise+excluded.balance_paise,updated_at=excluded.updated_at").bind(order.customer_id,amount,now),
            audit("ORDER_REFUNDED","order",oid,{amount_paise:amount,refundId})
          ]);
          if(out[0]?.meta?.changes!==1) return response({success:false,message:"Order was already refunded or changed; refresh and retry"},409);
          return response({success:true,refundId,amount_paise:amount});
        }
        return response({success:false,message:"Unknown admin action"},400);
      } catch (error) {
        return response({success:false,message:"Admin action failed: "+String(error?.message||error).slice(0,240)},500);
      }
    }

    // ADMIN DASHBOARD DATA (read-only D1 projection for legacy Admin UI panels).
    if (url.pathname === "/api/admin/dashboard-data" && request.method === "GET") {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      try {
        const [stores, products, customers, settlements, storePayouts, riderPayouts, walletRequests, feedbacks, walletMetaRows, customerFeedbackRows, refundRows, storeFeedbackRows, unreconciledRiderEarnings] = await Promise.all([
          env.DB.prepare("SELECT s.id,s.owner_id,s.name,s.address,s.latitude,s.longitude,s.status,s.created_at,s.phone,s.cuisine,s.upi_id,s.hours,s.image_url,s.location_link,s.admin_note,s.approved,s.is_open,s.suspended,u.name AS owner_name,u.email AS owner_email,u.phone AS owner_phone FROM stores s LEFT JOIN users u ON u.id=s.owner_id ORDER BY s.created_at DESC LIMIT 500").all(),
          env.DB.prepare("SELECT p.id,p.store_id,p.name,p.description,p.price_paise,p.mrp_paise,p.discount_percent,p.stock,p.image_key,p.active,p.category,p.search_keywords,p.available,p.admin_approved,p.approval_status,p.rejection_reason,p.approved_at,p.approved_by,p.rejected_at,p.rejected_by,p.updated_at,p.created_at,s.name AS store_name FROM products p LEFT JOIN stores s ON s.id=p.store_id ORDER BY p.created_at DESC LIMIT 1000").all(),
          env.DB.prepare("SELECT u.id,u.name,u.email,u.phone,u.status,u.created_at,u.restriction_reason,u.restriction_note,u.restriction_expires_at,COALESCE(w.balance_paise,0) AS balance_paise,profile.value_json AS profile_json,cod.value_json AS cod_restriction_json,(SELECT COUNT(DISTINCT COALESCE(NULLIF(risk.batch_group_id,''),risk.id)) FROM orders risk WHERE risk.customer_id=u.id AND upper(risk.status)='CANCELLED' AND upper(COALESCE(risk.cancelled_by,''))='CUSTOMER' AND lower(COALESCE(risk.payment_method,'')) IN ('cod','cash')) AS customer_cancelled_cod_count FROM users u LEFT JOIN wallet_accounts w ON w.customer_id=u.id LEFT JOIN admin_documents profile ON profile.path='customer/'||u.id||'/profile' LEFT JOIN admin_documents cod ON cod.path='customer/'||u.id||'/cod-restriction' WHERE u.role='customer' ORDER BY u.created_at DESC LIMIT 1000").all(),
          env.DB.prepare("SELECT cs.id,cs.rider_id,u.name AS rider_name,u.phone AS rider_phone,cs.amount_paise,cs.payment_reference,cs.rider_note,cs.status,cs.admin_note,cs.created_at,cs.updated_at FROM rider_cod_settlements cs LEFT JOIN users u ON u.id=cs.rider_id ORDER BY cs.created_at DESC LIMIT 500").all(),
          env.DB.prepare("SELECT sp.id,sp.store_id,s.name AS store_name,s.phone AS store_phone,s.upi_id AS store_upi_id,sp.amount_paise,sp.status,sp.payment_reference,sp.payment_mode,sp.admin_note,sp.created_at,sp.paid_at FROM store_payouts sp LEFT JOIN stores s ON s.id=sp.store_id ORDER BY sp.created_at DESC LIMIT 500").all(),
          env.DB.prepare("SELECT pr.id,pr.rider_id,u.name AS rider_name,u.phone AS rider_phone,pr.amount_paise,pr.upi_id_snapshot,pr.status,pr.rider_note,pr.admin_note,pr.payment_reference,pr.created_at,pr.paid_at FROM rider_payout_requests pr LEFT JOIN users u ON u.id=pr.rider_id ORDER BY pr.created_at DESC LIMIT 500").all(),
          env.DB.prepare("SELECT wr.id,wr.customer_id,u.name AS customer_name,u.phone AS customer_phone,wr.type,wr.amount_paise,wr.utr,wr.status,wr.admin_note,wr.created_at FROM wallet_requests wr LEFT JOIN users u ON u.id=wr.customer_id ORDER BY wr.created_at DESC LIMIT 500").all(),
          env.DB.prepare("SELECT f.id,f.rider_id AS user_id,f.name,f.phone,f.subject,f.message,f.status,f.admin_reply,f.created_at FROM rider_feedback f ORDER BY f.created_at DESC LIMIT 500").all(),
          env.DB.prepare("SELECT path,value_json FROM admin_documents INDEXED BY idx_admin_docs_wallet_request_meta_updated WHERE path GLOB 'wallet_request_meta/*' ORDER BY updated_at DESC LIMIT 500").all(),
          env.DB.prepare("SELECT path,value_json FROM admin_documents INDEXED BY idx_admin_docs_feedbacks_updated WHERE path GLOB 'feedbacks/*' ORDER BY updated_at DESC LIMIT 500").all(),
          env.DB.prepare("SELECT path,value_json FROM admin_documents INDEXED BY idx_admin_docs_refund_requests_updated WHERE path GLOB 'refund_requests/*' ORDER BY updated_at DESC LIMIT 500").all(),
          env.DB.prepare("SELECT path,value_json,updated_at FROM admin_documents INDEXED BY idx_admin_docs_store_feedback_updated WHERE path GLOB 'store_feedback/*' ORDER BY updated_at DESC LIMIT 500").all(),
          env.DB.prepare(`
            SELECT o.id,o.rider_id,u.name AS rider_name,u.phone AS rider_phone,
              o.created_at,o.updated_at,o.total_paise,o.payment_method,o.payment_status,
              o.rider_earning_paise,o.distance_km,
              COALESCE(NULLIF(o.batch_group_id,''),o.id) AS batch_group_id,
              CASE WHEN COALESCE(o.batch_group_id,'')='' THEN 1 ELSE
                (SELECT COUNT(*) FROM orders grouped
                 WHERE grouped.customer_id=o.customer_id
                   AND grouped.batch_group_id=o.batch_group_id)
              END AS checkout_group_order_count,
              CASE WHEN o.delivery_latitude IS NOT NULL AND o.delivery_longitude IS NOT NULL
                AND s.latitude IS NOT NULL AND s.longitude IS NOT NULL THEN 1 ELSE 0 END AS has_delivery_coordinates,
              COALESCE((
                SELECT oe.note FROM order_events oe
                JOIN users actor ON actor.id=oe.actor_id
                WHERE oe.order_id=o.id AND LOWER(actor.role)='rider'
                  AND LOWER(oe.old_status)='picked_up' AND LOWER(oe.new_status)='delivered'
                ORDER BY oe.created_at DESC LIMIT 1
              ),'') AS rider_delivery_event_note,
              CASE WHEN EXISTS(
                SELECT 1 FROM order_events oe
                JOIN users actor ON actor.id=oe.actor_id
                WHERE oe.order_id=o.id AND LOWER(actor.role)='rider'
                  AND LOWER(oe.old_status)='picked_up' AND LOWER(oe.new_status)='delivered'
              ) THEN 1 ELSE 0 END AS has_rider_delivery_event
            FROM orders o
            LEFT JOIN users u ON u.id=o.rider_id
            LEFT JOIN stores s ON s.id=o.store_id
            WHERE LOWER(o.status)='delivered'
              AND o.rider_id IS NOT NULL AND o.rider_id<>''
              AND NOT EXISTS(SELECT 1 FROM delivery_earnings de WHERE de.order_id=o.id)
            ORDER BY o.updated_at DESC,o.id DESC
            LIMIT 100
          `).all()
        ]);
        const storeProfileSettingsQ = await env.DB.prepare(
          "SELECT path,value_json FROM admin_documents INDEXED BY idx_admin_docs_store_profile_settings_updated WHERE path GLOB 'store/*/profile_settings' ORDER BY updated_at DESC LIMIT 500"
        ).all();
        const adminStoreProfileSettings = {};
        for (const row of storeProfileSettingsQ.results || []) {
          try {
            const storeId = String(row.path || "").split("/")[1];
            if (storeId) adminStoreProfileSettings[storeId] = JSON.parse(row.value_json || "{}");
          } catch {}
        }
        const adminStores = (stores.results || []).map(store => ({
          ...store,
          is_open: getEffectiveStoreOpen(
            store,
            adminStoreProfileSettings[store.id] || {},
            Date.now()
          ) ? 1 : 0
        }));
        const walletMeta = {};
        for (const row of walletMetaRows.results||[]) { try { walletMeta[row.path.split("/").pop()] = JSON.parse(row.value_json); } catch {} }
        const adminCustomers = (customers.results||[]).map(row => {
          let profile = {}, codRestriction = {};
          try { profile = row.profile_json ? JSON.parse(row.profile_json) : {}; } catch {}
          try { codRestriction = row.cod_restriction_json ? JSON.parse(row.cod_restriction_json) : {}; } catch {}
          return {
            ...row,
            customer_cancelled_cod_count: Number(row.customer_cancelled_cod_count || 0),
            profile_spam_score: Math.max(0, Number(profile.spamScore || 0)),
            spam_score: resolveCustomerSpamScore(profile, row.customer_cancelled_cod_count),
            spam_score_source: Number(profile.spamScore || 0) >= Number(row.customer_cancelled_cod_count || 0) ? "PROFILE" : "CUSTOMER_CANCELLED_COD",
            cod_restriction: codRestriction
          };
        });
        const customerWalletRequests = (walletRequests.results||[]).map(row => ({...row,screenshot:walletMeta[row.id]?.screenshot||""}));
        const customerFeedbacks = [];
        for (const row of customerFeedbackRows.results||[]) {
          try {
            const item=JSON.parse(row.value_json);
            customerFeedbacks.push({id:item.id||row.path.split("/").pop(),user_id:item.uid,role:String(item.role||"CUSTOMER").toUpperCase(),name:item.name||"",phone:item.phone||"",subject:item.subject||"",message:item.message||"",status:item.status||"OPEN",admin_reply:item.adminReply||"",created_at:item.createdAt||row.updated_at});
          } catch {}
        }
        const refundRequests = [];
        for (const row of refundRows.results||[]) { try { refundRequests.push(JSON.parse(row.value_json)); } catch {} }
        const storeFeedbacks = [];
        for (const row of storeFeedbackRows.results||[]) {
          try {
            const item = JSON.parse(row.value_json);
            storeFeedbacks.push({id:item.id||row.path.split("/").pop(),user_id:item.uid,role:"STORE",name:item.name||"",phone:item.phone||"",subject:item.subject||"",message:item.message||"",status:item.status||"OPEN",admin_reply:item.adminReply||"",created_at:item.createdAt||row.updated_at});
          } catch {}
        }
        return response({
          success:true,
          stores:adminStores, products:products.results||[], customers:adminCustomers,
          settlements:settlements.results||[], storePayouts:storePayouts.results||[],
          riderPayouts:riderPayouts.results||[], walletRequests:customerWalletRequests,
          unreconciledRiderEarnings:unreconciledRiderEarnings.results||[],
          feedbacks:[...(feedbacks.results||[]),...customerFeedbacks,...storeFeedbacks], refundRequests
        });
      } catch (error) {
        return adminD1ReadFailure(error, "Could not load Admin dashboard data from D1", "dashboard-data");
      }
    }

    // ADMIN CONFIG DOCUMENT API (D1). Restricted to non-financial admin configuration.
    if (url.pathname === "/api/payments/paytm/callback" && ["GET","POST"].includes(request.method)) {
      return handlePaytmCallback(request, env);
    }
    if (url.pathname === "/api/payments/famgateway/webhook" && request.method === "POST") {
      return handleFamGatewayWebhook(request, env);
    }

    if (url.pathname === "/api/admin/documents" && ["GET","POST","DELETE"].includes(request.method)) {
      const authResult = await getAuthUser(request, env);
      if (authResult.error) return authResult.error;
      const roleError = checkRole(authResult.user, ["admin"]);
      if (roleError) return roleError;
      const allowed = (p) => typeof p === "string" && p.length > 0 && p.length <= 240 &&
        /^(admin\/(settings|securityConfig|securityLogs|dismissedThreats|serviceAreaConfig|smartAutoSettleConfig|scheduledReportConfig|reportDispatchLogs|serviceAreas)(\/[^\/]+)*|publicSettings)$/.test(p);
      try {
        if (request.method === "GET") {
          const path = url.searchParams.get("path"), prefix = url.searchParams.get("prefix");
          if (path) {
            if (!allowed(path)) return response({success:false,message:"Document path is not allowed"},400);
            const row = await env.DB.prepare("SELECT path,value_json,updated_by,updated_at FROM admin_documents WHERE path=?").bind(path).first();
            return response({success:true,path,value:row ? JSON.parse(row.value_json) : null,exists:!!row});
          }
          if (prefix === "admin/" || prefix === "publicSettings") {
            const rows = prefix === "admin/"
              ? await env.DB.prepare("SELECT path,value_json,updated_by,updated_at FROM admin_documents WHERE path GLOB 'admin/*' ORDER BY path LIMIT 500").all()
              : await env.DB.prepare("SELECT path,value_json,updated_by,updated_at FROM admin_documents WHERE path='publicSettings' ORDER BY path LIMIT 500").all();
            const documents = {};
            for (const row of rows.results || []) documents[row.path] = JSON.parse(row.value_json);
            if (prefix === "admin/") {
              // Keep the Paytm toggle locked until both merchant credentials and
              // the verified server-side gateway implementation are present.
              const paytmGatewayConfigured = isPaytmConfigured(env);
              const famGatewayConfigured = isFamGatewayConfigured(env);
              return response({success:true,documents,paytmGatewayConfigured,famGatewayConfigured});
            }
            return response({success:true,documents});
          }
          return response({success:false,message:"path or allowed prefix is required"},400);
        }
        const body = await request.json().catch(()=>({}));
        const path = String(body.path || "");
        if (!allowed(path)) return response({success:false,message:"Document path is not allowed"},400);
        if (request.method === "POST") {
          if (!Object.prototype.hasOwnProperty.call(body,"value")) return response({success:false,message:"value is required"},400);
          const valueJson = JSON.stringify(body.value);
          if (valueJson.length > 200000) return response({success:false,message:"Document exceeds 200 KB"},413);
          const existing = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind(path).first();
          const nextValue = body.mode === "update" && existing ? {...JSON.parse(existing.value_json), ...body.value} : body.value;
          await env.DB.prepare("INSERT INTO admin_documents(path,value_json,updated_by,updated_at) VALUES(?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=CURRENT_TIMESTAMP").bind(path,JSON.stringify(nextValue),authResult.user.id).run();
          await env.DB.prepare("INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?,?)").bind(crypto.randomUUID(),authResult.user.id,authResult.user.email||"","ADMIN_DOCUMENT_SAVE","document",path,JSON.stringify({path,mode:body.mode||"set"})).run();
          return response({success:true,path,value:nextValue});
        }
        await env.DB.prepare("DELETE FROM admin_documents WHERE path=?").bind(path).run();
        await env.DB.prepare("INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json) VALUES(?,?,?,?,?,?,?)").bind(crypto.randomUUID(),authResult.user.id,authResult.user.email||"","ADMIN_DOCUMENT_DELETE","document",path,JSON.stringify({path})).run();
        return response({success:true,path});
      } catch (error) {
        return adminD1ReadFailure(error, "Admin document operation failed", "admin-documents");
      }
    }

    return response({
      success: false,
      message: "API endpoint not found"
    }, 404);
  }
};