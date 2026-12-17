const encoder = new TextEncoder();
const TOKEN_TTL_SECONDS = 30 * 24 * 60 * 60;
const SESSION_MAX_AGE_SECONDS = 365 * 24 * 60 * 60;
const BETA_ADMIN_ORIGIN = "https://beta.chutki-admin-panel.pages.dev";

function corsHeaders(request) {
  const origin = request.headers.get("Origin") || "";
  const allowed = origin === BETA_ADMIN_ORIGIN ||
    /^https:\/\/[a-z0-9-]+\.chutki-admin-panel\.pages\.dev$/i.test(origin) ||
    origin === "http://localhost:3000";
  return {
    "Access-Control-Allow-Origin": allowed ? origin : BETA_ADMIN_ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Beta-Setup-Token",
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

function constantTimeTextEqual(left, right) {
  const a = String(left || "");
  const b = String(right || "");
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i++) difference |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return difference === 0;
}

function constantTimeBytesEqual(left, right) {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let i = 0; i < left.length; i++) difference |= left[i] ^ right[i];
  return difference === 0;
}

async function hashPassword(password, salt) {
  const key = await crypto.subtle.importKey(
    "raw", encoder.encode(password), "PBKDF2", false, ["deriveBits"]
  );
  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256"
  }, key, 256);
  return new Uint8Array(bits);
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

function setupPage() {
  return new Response(`<!doctype html>
<html lang="en"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Chutki Beta Admin Setup</title>
<style>
*{box-sizing:border-box}body{margin:0;background:#f1f5f9;color:#0f172a;font:16px system-ui,sans-serif;display:grid;min-height:100vh;place-items:center;padding:20px}
main{width:min(100%,440px);background:#fff;border:1px solid #dbe2ea;border-radius:18px;padding:24px;box-shadow:0 10px 35px #0f172a12}
h1{font-size:22px;margin:0 0 8px}p{color:#475569;font-size:14px;line-height:1.5}
label{display:block;font-size:13px;font-weight:700;margin:14px 0 6px}
input{width:100%;height:44px;border:1px solid #cbd5e1;border-radius:9px;padding:0 12px;font:inherit}
button{width:100%;height:46px;margin-top:18px;border:0;border-radius:9px;background:#15803d;color:#fff;font-weight:800;font-size:15px}
#status{white-space:pre-wrap;margin-top:14px;font-size:14px}
.warn{background:#fff7ed;border:1px solid #fed7aa;padding:10px;border-radius:8px}
</style></head><body><main>
<h1>Chutki Beta Admin setup</h1>
<p class="warn">Creates the first Admin account in the isolated Beta database only. Production is not changed.</p>
<form id="setup">
<label for="token">One-time setup code</label><input id="token" type="password" autocomplete="off" required>
<label for="name">Admin name</label><input id="name" maxlength="100" required>
<label for="email">Admin email</label><input id="email" type="email" maxlength="254" required>
<label for="password">New Beta password (minimum 12 characters)</label><input id="password" type="password" minlength="12" maxlength="128" autocomplete="new-password" required>
<button type="submit">Create Beta Admin</button>
</form><div id="status" role="status"></div></main>
<script>
document.getElementById('setup').addEventListener('submit',async(event)=>{
 event.preventDefault();
 const status=document.getElementById('status');
 status.textContent='Creating isolated Beta Admin…';
 const body={
  name:document.getElementById('name').value,
  email:document.getElementById('email').value,
  password:document.getElementById('password').value
 };
 try{
  const response=await fetch('/api/beta/bootstrap-admin',{
   method:'POST',
   headers:{'Content-Type':'application/json','X-Beta-Setup-Token':document.getElementById('token').value},
   body:JSON.stringify(body)
  });
  const result=await response.json();
  if(!response.ok||!result.success)throw new Error(result.message||'Setup failed');
  document.getElementById('setup').reset();
  status.textContent='Beta Admin created. Open the Beta Admin dashboard and sign in with the email/password you just set.';
 }catch(error){status.textContent=error.message||'Could not create Beta Admin.';}
});
</script></body></html>`, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" }
  });
}

async function bootstrapAdmin(request, env) {
  if (!env.BETA_BOOTSTRAP_TOKEN ||
      !constantTimeTextEqual(request.headers.get("X-Beta-Setup-Token"), env.BETA_BOOTSTRAP_TOKEN)) {
    return json(request, { success: false, message: "Invalid or expired Beta setup code" }, 403);
  }
  const existing = await env.DB.prepare("SELECT COUNT(*) AS count FROM users WHERE role='admin'").first();
  if (Number(existing?.count || 0) > 0) {
    return json(request, { success: false, message: "Beta Admin setup has already been completed" }, 409);
  }
  const body = await request.json().catch(() => ({}));
  const name = String(body.name || "").replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 100);
  const email = String(body.email || "").trim().toLowerCase();
  const password = String(body.password || "");
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254 ||
      password.length < 12 || password.length > 128) {
    return json(request, { success: false, message: "Enter a name, valid email and password of at least 12 characters" }, 400);
  }
  const id = crypto.randomUUID();
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await hashPassword(password, salt);
  const storedHash = b64(salt) + ":" + b64(hash);
  const now = new Date().toISOString();
  try {
    await env.DB.prepare(
      "INSERT INTO users(id,email,password_hash,name,phone,role,status,created_at,token_version,email_verification_required) VALUES(?,?,?,?,?,'admin','active',?,0,0)"
    ).bind(id, email, storedHash, name, "", now).run();
  } catch {
    return json(request, { success: false, message: "Could not create the Beta Admin account" }, 409);
  }
  return json(request, { success: true, message: "Beta Admin account created", email });
}

async function readDocuments(env, url) {
  const path = String(url.searchParams.get("path") || "").trim();
  const prefix = String(url.searchParams.get("prefix") || "").trim();
  if (path) {
    if (!/^admin\/[A-Za-z0-9_./-]+$/.test(path) && path !== "publicSettings") {
      return { success: false, message: "Invalid Beta Admin document path" };
    }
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
    "SELECT path,value_json FROM admin_documents WHERE path GLOB ? ORDER BY path LIMIT 500"
  ).bind(safePrefix + "*").all();
  const documents = {};
  for (const row of rows.results || []) {
    try { documents[row.path] = JSON.parse(row.value_json); } catch {}
  }
  return { success: true, documents, paytmGatewayConfigured: false, famGatewayConfigured: false };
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
  if (valueJson.length > 200000) return json(request, { success: false, message: "Document exceeds 200 KB" }, 413);
  const existing = await env.DB.prepare("SELECT value_json FROM admin_documents WHERE path=?").bind(path).first();
  let nextValue = body.value;
  if (body.mode === "update" && existing?.value_json) {
    const current = JSON.parse(existing.value_json);
    if (current && typeof current === "object" && !Array.isArray(current) &&
        body.value && typeof body.value === "object" && !Array.isArray(body.value)) {
      nextValue = { ...current, ...body.value };
    }
  }
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO admin_documents(path,value_json,updated_by,created_at,updated_at) VALUES(?,?,?,?,?) ON CONFLICT(path) DO UPDATE SET value_json=excluded.value_json,updated_by=excluded.updated_by,updated_at=excluded.updated_at"
    ).bind(path, JSON.stringify(nextValue), admin.id, now, now),
    env.DB.prepare(
      "INSERT INTO admin_audit_logs(id,actor_id,actor_email,action,target_type,target_id,details_json,created_at) VALUES(?,?,?,?,?,?,?,?)"
    ).bind(crypto.randomUUID(), admin.id, admin.email || "", "BETA_ADMIN_DOCUMENT_SAVE", "document", path, JSON.stringify({path,mode:body.mode || "replace"}), now)
  ]);
  return json(request, { success: true, path, value: nextValue });
}

async function deleteDocument(request, env, admin) {
  const body = await request.json().catch(() => ({}));
  const path = String(body.path || urlParam(request, "path") || "").trim();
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

function urlParam(request, key) {
  return new URL(request.url).searchParams.get(key);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders(request) });
    try {
      if (url.pathname === "/beta-setup" && request.method === "GET") return setupPage();
      if (url.pathname === "/api/beta/bootstrap-admin" && request.method === "POST") return await bootstrapAdmin(request, env);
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
        if (!constantTimeBytesEqual(calculated, unb64(hashText))) {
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
        if (!authorization.startsWith("Bearer ") || !env.JWT_SECRET) return json(request, { success: false, message: "Unauthorized" }, 401);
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
      if (url.pathname === "/api/auth/logout" && request.method === "POST") return json(request, { success: true });

      const auth = await getAdmin(request, env);
      if (auth.error) return auth.error;
      const admin = auth.user;

      if (url.pathname === "/api/admin/test" && request.method === "GET") {
        return json(request, { success: true, user: publicUser(admin), environment: "beta" });
      }
      if (url.pathname === "/api/admin/dashboard-data" && request.method === "GET") return json(request, dashboardEmpty());
      if (url.pathname === "/api/admin/orders" && request.method === "GET") {
        return json(request, { success: true, orders: [], cursor: 0, is_delta: false, not_modified: false, removed_order_ids: [] });
      }
      if (url.pathname === "/api/admin/riders" && request.method === "GET") return json(request, { success: true, riders: [] });
      if (url.pathname === "/api/admin/rider-kyc" && request.method === "GET") return json(request, { success: true, submissions: [] });
      if (url.pathname === "/api/admin/rider-sos" && request.method === "GET") return json(request, { success: true, sos_events: [] });
      if (url.pathname === "/api/admin/rider-security-logs" && request.method === "GET") return json(request, { success: true, logs: [] });
      if (url.pathname === "/api/admin/rider-earnings" && request.method === "GET") return json(request, { success: true, earnings: [] });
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
