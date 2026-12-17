const encoder = new TextEncoder();
const ALLOWED_ORIGIN = "https://beta.chutki-admin-panel.pages.dev";
const TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const SESSION_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const allowed = origin === ALLOWED_ORIGIN ||
    /^https:\/\/[a-z0-9-]+\.chutki-admin-panel\.pages\.dev$/i.test(origin) ||
    origin === "http://localhost:3000";
  return {
    "Access-Control-Allow-Origin": allowed ? origin : ALLOWED_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function json(request, data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders(request),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store, no-cache, must-revalidate, private",
      "X-Content-Type-Options": "nosniff"
    }
  });
}

function b64(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function unb64(value) {
  const safe = String(value || "").replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(safe + "=".repeat((4 - safe.length % 4) % 4));
  return Uint8Array.from(binary, c => c.charCodeAt(0));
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

function constantTimeEqual(left, right) {
  if (left.length !== right.length) return false;
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left[i] ^ right[i];
  return mismatch === 0;
}

async function signToken(user, secret, sessionIssuedAt = Math.floor(Date.now() / 1000)) {
  const now = Math.floor(Date.now() / 1000);
  const issuedAt = Number(sessionIssuedAt) || now;
  const header = b64(encoder.encode(JSON.stringify({ alg: "HS256", typ: "JWT" })));
  const payload = b64(encoder.encode(JSON.stringify({
    sub: user.id,
    role: user.role,
    tv: Number(user.token_version || 0),
    iat: issuedAt,
    max_exp: issuedAt + SESSION_MAX_AGE_SECONDS,
    exp: now + TOKEN_TTL_SECONDS
  })));
  const input = header + "." + payload;
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(input));
  return input + "." + b64(new Uint8Array(signature));
}

async function verifyToken(token, secret, allowExpired = false) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3) return null;
    const header = JSON.parse(new TextDecoder().decode(unb64(parts[0])));
    if (header.alg !== "HS256" || header.typ !== "JWT") return null;
    const key = await crypto.subtle.importKey(
      "raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]
    );
    const valid = await crypto.subtle.verify(
      "HMAC", key, unb64(parts[2]), encoder.encode(parts[0] + "." + parts[1])
    );
    if (!valid) return null;
    const payload = JSON.parse(new TextDecoder().decode(unb64(parts[1])));
    const now = Math.floor(Date.now() / 1000);
    if (!payload.sub || !payload.exp || Number(payload.max_exp || 0) <= now) return null;
    if (!allowExpired && Number(payload.exp) <= now) return null;
    return payload;
  } catch {
    return null;
  }
}

async function getAdmin(request, env) {
  const authorization = request.headers.get("Authorization") || "";
  if (!authorization.startsWith("Bearer ")) {
    return { error: json(request, { success: false, message: "Unauthorized" }, 401) };
  }
  if (!env.JWT_SECRET) {
    return { error: json(request, { success: false, message: "Beta auth is not configured" }, 503) };
  }
  const payload = await verifyToken(authorization.slice(7), env.JWT_SECRET);
  if (!payload) {
    return { error: json(request, { success: false, message: "Invalid or expired Beta session" }, 401) };
  }
  const user = await env.DB.prepare(
    "SELECT id,name,email,phone,role,status,token_version FROM users WHERE id=? LIMIT 1"
  ).bind(payload.sub).first();
  if (!user || user.status !== "active" || user.role !== "admin") {
    return { error: json(request, { success: false, message: "Beta Admin account is inactive" }, 403) };
  }
  if (Number(payload.tv || 0) !== Number(user.token_version || 0)) {
    return { error: json(request, { success: false, message: "Beta session was revoked. Sign in again." }, 401) };
  }
  return { user };
}

function publicUser(user) {
  return {
    id: user.id,
    name: user.name || "",
    email: user.email,
    phone: user.phone || "",
    role: "admin",
    status: "active"
  };
}

function dashboardEmpty() {
  return {
    success: true,
    stores: [],
    products: [],
    customers: [],
    settlements: [],
    storePayouts: [],
    riderPayouts: [],
    walletRequests: [],
    feedbacks: [],
    refundRequests: [],
    unreconciledRiderEarnings: []
  };
}

async function readDocuments(env, url) {
  const path = String(url.searchParams.get("path") || "").trim();
  const prefix = String(url.searchParams.get("prefix") || "").trim();
  if (path) {
    const row = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=? LIMIT 1")
      .bind(path).first();
    let value = null;
    try { value = row?.value_json ? JSON.parse(row.value_json) : null; } catch {}
    return { success: true, value };
  }
  const safePrefix = prefix || "admin/";
  if (safePrefix.length > 180 || !/^(admin\/|publicSettings)/.test(safePrefix)) {
    return { success: false, message: "Invalid Beta Admin document prefix" };
  }
  const rows = await env.DB.prepare(
    "SELECT path,value_json FROM admin_documents WHERE path LIKE ? ORDER BY path LIMIT 500"
  ).bind(safePrefix.replace(/[\\%_]/g, "\\$&") + "%").all();
  const documents = {};
  for (const row of rows.results || []) {
    try { documents[row.path] = JSON.parse(row.value_json); } catch {}
  }
  return { success: true, documents };
}

async function saveDocument(request, env, admin) {
  const body = await request.json().catch(() => ({}));
  const path = String(body.path || "").trim();
  if (!path || path.length > 180 || !/^admin\/[A-Za-z0-9_./-]+$/.test(path)) {
    return json(request, { success: false, message: "Only Beta Admin documents can be changed" }, 400);
  }
  if (!Object.prototype.hasOwnProperty.call(body, "value")) {
    return json(request, { success: false, message: "Document value is required" }, 400);
  }
  const valueJson = JSON.stringify(body.value);
  if (valueJson.length > 200000) {
    return json(request, { success: false, message: "Document exceeds 200 KB" }, 413);
  }
  const existing = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?")
    .bind(path).first();
  let nextValue = body.value;
  if (body.mode === "update" && existing?.value_json) {
    const current = JSON.parse(existing.value_json);
    if (current && typeof current === "object" && !Array.isArray(current) &&
        body.value && typeof body.value === "object" && !Array.isArray(body.value)) {
      nextValue = { ...current, ...body.value };
    }
  }
  const nextJson = JSON.stringify(nextValue);
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?) " +
      "ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at"
    ).bind(path, nextJson, admin.id, now, now),
    env.DB.prepare(
      "INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json,created_at) VALUES(?,?,?,?,?,?,?,?)"
    ).bind(crypto.randomUUID(), admin.id, admin.email || "", "BETA_ADMIN_DOCUMENT_SAVE", "document", path, JSON.stringify({path,mode:body.mode || "replace"}), now)
  ]);
  return json(request, { success: true, path, value: nextValue });
}

async function deleteDocument(request, env, admin) {
  const body = await request.json().catch(() => ({}));
  const path = String(body.path || new URL(request.url).searchParams.get("path") || "").trim();
  if (!path || path.length > 180 || !/^admin\/[A-Za-z0-9_./-]+$/.test(path)) {
    return json(request, { success: false, message: "Only Beta Admin documents can be deleted" }, 400);
  }
  await env.DB.batch([
    env.DB.prepare("DELETE FROM admin_documents WHERE path=?").bind(path),
    env.DB.prepare(
      "INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json,created_at) VALUES(?,?,?,?,?,?,?,?)"
    ).bind(crypto.randomUUID(), admin.id, admin.email || "", "BETA_ADMIN_DOCUMENT_DELETE", "document", path, JSON.stringify({path}), new Date().toISOString())
  ]);
  return json(request, { success: true, path });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(request) });
    }
    try {
      if (url.pathname === "/api/health" && request.method === "GET") {
        const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM admin_documents").first();
        return json(request, { success: true, status: "online", database: "connected", environment: "beta", documents: Number(row?.count || 0) });
      }
      if (url.pathname === "/api/auth/login" && request.method === "POST") {
        const body = await request.json().catch(() => ({}));
        const email = String(body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        if (!email || !password || password.length > 128 || !env.JWT_SECRET) {
          return json(request, { success: false, message: "Invalid credentials" }, 401);
        }
        const user = await env.DB.prepare(
          "SELECT id,email,password_hash,name,phone,role,status,token_version FROM users WHERE lower(trim(email))=? LIMIT 1"
        ).bind(email).first();
        if (!user || user.role !== "admin" || user.status !== "active" || !user.password_hash) {
          return json(request, { success: false, message: "Invalid credentials" }, 401);
        }
        const [saltText, hashText] = String(user.password_hash).split(":");
        if (!saltText || !hashText) return json(request, { success: false, message: "Invalid credentials" }, 401);
        const calculated = await hashPassword(password, unb64(saltText));
        const stored = unb64(hashText);
        if (!constantTimeEqual(calculated, stored)) {
          return json(request, { success: false, message: "Invalid credentials" }, 401);
        }
        const token = await signToken(user, env.JWT_SECRET);
        return json(request, { success: true, token, expiresIn: TOKEN_TTL_SECONDS, user: publicUser(user) });
      }

      if (url.pathname === "/api/auth/me" && request.method === "GET") {
        const auth = await getAdmin(request, env);
        if (auth.error) return auth.error;
        return json(request, { success: true, user: publicUser(auth.user) });
      }
      if (url.pathname === "/api/auth/refresh" && request.method === "POST") {
        const authorization = request.headers.get("Authorization") || "";
        if (!authorization.startsWith("Bearer ") || !env.JWT_SECRET) {
          return json(request, { success: false, message: "Unauthorized" }, 401);
        }
        const payload = await verifyToken(authorization.slice(7), env.JWT_SECRET, true);
        if (!payload || Number(payload.max_exp || 0) <= Math.floor(Date.now() / 1000)) {
          return json(request, { success: false, message: "Session expired. Sign in again." }, 401);
        }
        const user = await env.DB.prepare(
          "SELECT id,email,name,phone,role,status,token_version FROM users WHERE id=? LIMIT 1"
        ).bind(payload.sub).first();
        if (!user || user.role !== "admin" || user.status !== "active" ||
            Number(payload.tv || 0) !== Number(user.token_version || 0)) {
          return json(request, { success: false, message: "Session revoked. Sign in again." }, 401);
        }
        return json(request, { success: true, token: await signToken(user, env.JWT_SECRET, Number(payload.iat || 0)), user: publicUser(user) });
      }
      if (url.pathname === "/api/auth/logout" && request.method === "POST") {
        return json(request, { success: true });
      }

      const auth = await getAdmin(request, env);
      if (auth.error) return auth.error;
      const admin = auth.user;

      if (url.pathname === "/api/admin/test" && request.method === "GET") {
        return json(request, { success: true, user: publicUser(admin), environment: "beta" });
      }
      if (url.pathname === "/api/admin/dashboard-data" && request.method === "GET") {
        return json(request, dashboardEmpty());
      }
      if (url.pathname === "/api/admin/orders" && request.method === "GET") {
        return json(request, { success: true, orders: [], cursor: 0, is_delta: false, not_modified: false, removed_order_ids: [] });
      }
      if (url.pathname === "/api/admin/riders" && request.method === "GET") {
        return json(request, { success: true, riders: [] });
      }
      if (url.pathname === "/api/admin/rider-kyc" && request.method === "GET") {
        return json(request, { success: true, submissions: [] });
      }
      if (url.pathname === "/api/admin/rider-sos" && request.method === "GET") {
        return json(request, { success: true, sos_events: [] });
      }
      if (url.pathname === "/api/admin/rider-security-logs" && request.method === "GET") {
        return json(request, { success: true, logs: [] });
      }
      if (url.pathname === "/api/admin/rider-earnings" && request.method === "GET") {
        return json(request, { success: true, earnings: [] });
      }
      if (url.pathname === "/api/admin/financial-summary" && request.method === "GET") {
        return json(request, { success: true, basis: "beta_empty", totals: {}, storeBreakdown: [], exclusions: [] });
      }
      if (url.pathname === "/api/admin/documents") {
        if (request.method === "GET") {
          const data = await readDocuments(env, url);
          return json(request, data, data.success ? 200 : 400);
        }
        if (request.method === "POST") return await saveDocument(request, env, admin);
        if (request.method === "DELETE") return await deleteDocument(request, env, admin);
      }

      return json(request, { success: false, message: "Beta Worker endpoint not enabled" }, 404);
    } catch {
      return json(request, { success: false, message: "Beta Admin API request failed" }, 500);
    }
  }
};
