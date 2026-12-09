const DEFAULT_API_BASE = "https://chutki-api.nurhussainpramanik15.workers.dev";
const TOKEN_KEY = "chutki_cloudflare_jwt_v1";
const USER_KEY = "chutki_cloudflare_user_v1";

export interface CloudflareUser {
  id: string;
  uid: string;
  email: string;
  name: string;
  role: "customer" | "rider" | "store" | "admin";
}

export interface CustomerBootstrap {
  success: true;
  user: CloudflareUser;
  profile: Record<string, unknown>;
  stores: Record<string, Record<string, unknown>>;
  menus: Record<string, Record<string, Record<string, unknown>>>;
  orders: Record<string, Record<string, unknown>>;
  walletTransactions: Record<string, Record<string, unknown>>;
  settings: Record<string, unknown>;
  deliveryPartners?: Record<string, Record<string, unknown>>;
  feedbacks?: Record<string, Record<string, unknown>>;
}

export interface CustomerOrdersSnapshot {
  success: true;
  orders: Record<string, Record<string, unknown>>;
  serverTime?: number;
}


export interface NormalizedCustomerCatalog {
  stores: Record<string, Record<string, unknown>>;
  menus: Record<string, Record<string, Record<string, unknown>>>;
}

const catalogFlag = (value: unknown): boolean => {
  if (value === true || value === 1) return true;
  if (value === false || value === 0 || value == null) return false;
  return ["1", "true", "yes", "active", "open"].includes(
    String(value).trim().toLowerCase()
  );
};

const catalogApprovedFlag = (value: unknown): boolean => {
  if (value === true || value === 1) return true;
  if (value === false || value === 0 || value == null) return false;
  return ["1", "true", "yes", "approved"].includes(
    String(value).trim().toLowerCase()
  );
};

/**
 * Normalize both D1 bootstrap and public-catalog payloads into the exact
 * boolean/key shape consumed by the Customer home filters.
 */
export function normalizeCustomerCatalog(input: {
  stores?: Record<string, Record<string, unknown>>;
  menus?: Record<string, Record<string, Record<string, unknown>>>;
}): NormalizedCustomerCatalog {
  const stores: NormalizedCustomerCatalog["stores"] = {};
  const menus: NormalizedCustomerCatalog["menus"] = {};

  for (const [storeId, rawStore] of Object.entries(input.stores || {})) {
    if (!rawStore || typeof rawStore !== "object") continue;
    const approvedValue =
      rawStore.approved ?? rawStore.is_approved ?? rawStore.approval_status;
    const openValue = rawStore.isOpen ?? rawStore.is_open;
    stores[storeId] = {
      ...rawStore,
      storeId: String(rawStore.storeId ?? rawStore.id ?? storeId),
      approved: catalogApprovedFlag(approvedValue),
      suspended: catalogFlag(rawStore.suspended ?? rawStore.is_suspended),
      ...(openValue === undefined ? {} : { isOpen: catalogFlag(openValue) }),
    };
  }

  for (const [storeId, rawItems] of Object.entries(input.menus || {})) {
    if (!rawItems || typeof rawItems !== "object") continue;
    const normalizedItems: Record<string, Record<string, unknown>> = {};
    for (const [itemId, rawItem] of Object.entries(rawItems)) {
      if (!rawItem || typeof rawItem !== "object") continue;
      const approvalValue =
        rawItem.adminApproved ?? rawItem.admin_approved ?? rawItem.approval_status;
      const availableValue = rawItem.available;
      const rawStock = rawItem.stockCount ?? rawItem.stock_count ?? rawItem.stock;
      const hasTrackedStock = rawStock !== undefined && rawStock !== null && Number.isFinite(Number(rawStock));
      const serverStockValue = rawItem.inStock ?? rawItem.in_stock;
      const normalizedAvailable = availableValue === undefined ? false : catalogFlag(availableValue);
      const normalizedInStock = serverStockValue !== undefined
        ? catalogFlag(serverStockValue)
        : normalizedAvailable && (!hasTrackedStock || Number(rawStock) > 0);
      normalizedItems[itemId] = {
        ...rawItem,
        itemId: String(rawItem.itemId ?? rawItem.id ?? itemId),
        storeId: String(rawItem.storeId ?? rawItem.store_id ?? storeId),
        available: normalizedAvailable,
        adminApproved: catalogApprovedFlag(approvalValue),
        inStock: normalizedInStock,
      };
    }
    menus[storeId] = normalizedItems;
  }

  return { stores, menus };
}

export function countCustomerVisibleCatalog(catalog: NormalizedCustomerCatalog): {
  stores: number;
  products: number;
} {
  const visibleStores = new Set(
    Object.entries(catalog.stores)
      .filter(([, store]) => store.approved === true && store.suspended !== true)
      .map(([storeId]) => storeId)
  );
  let products = 0;
  for (const [storeId, items] of Object.entries(catalog.menus)) {
    if (!visibleStores.has(storeId)) continue;
    const store = catalog.stores[storeId];
    if (store.isOpen === false) continue;
    products += Object.values(items).filter(
      (item) => item.available !== false && item.adminApproved === true
    ).length;
  }
  return { stores: visibleStores.size, products };
}

export class CloudflareApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "CloudflareApiError";
    this.status = status;
  }
}

const apiBase = (): string =>
  String(import.meta.env.VITE_CLOUDFLARE_API_BASE_URL || DEFAULT_API_BASE).replace(/\/+$/, "");

function normalizeCloudflareUser(value: unknown): CloudflareUser | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const id = String(raw.id || raw.uid || raw.userId || "").trim();
  const role = String(raw.role || "").trim().toLowerCase();
  if (!id || role !== "customer") return null;
  return {
    id,
    uid: id,
    email: String(raw.email || ""),
    name: String(raw.name || raw.displayName || "Customer"),
    role: "customer",
  };
}

export const cloudflareSession = {
  getToken(): string {
    try { return localStorage.getItem(TOKEN_KEY) || ""; } catch { return ""; }
  },
  getUser(): CloudflareUser | null {
    try {
      const raw = localStorage.getItem(USER_KEY);
      if (!raw) return null;
      const user = normalizeCloudflareUser(JSON.parse(raw));
      if (user) localStorage.setItem(USER_KEY, JSON.stringify(user));
      return user;
    } catch { return null; }
  },
  set(token: string, user: CloudflareUser): void {
    const normalizedUser = normalizeCloudflareUser(user);
    if (!token || !normalizedUser) throw new Error("A customer JWT session is required.");
    localStorage.setItem(TOKEN_KEY, token);
    localStorage.setItem(USER_KEY, JSON.stringify(normalizedUser));
  },
  clear(): void {
    try {
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(USER_KEY);
    } catch { /* storage may be unavailable */ }
  },
};

type CloudflareResponse = {
  success?: boolean;
  message?: string;
  error?: string;
  code?: string;
  token?: string;
};

const PUBLIC_AUTH_PATHS = new Set([
  "/api/auth/login",
  "/api/auth/register",
  "/api/auth/verify-email",
  "/api/auth/google",
  "/api/auth/forgot-password",
  "/api/auth/resend-verification",
  "/api/auth/reset-password",
]);

let customerRefreshInFlight: {
  token: string;
  uid: string;
  promise: Promise<string>;
} | null = null;
let lastCustomerRefresh: { from: string; to: string; uid: string } | null = null;

function notifyCustomerSessionExpired(): void {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent("chutki-customer-session-expired"));
  }
}

async function refreshCustomerSession(staleToken: string, uid: string): Promise<string> {
  const currentToken = cloudflareSession.getToken();
  const currentUser = cloudflareSession.getUser();
  if (!currentToken || currentUser?.uid !== uid) {
    throw new CloudflareApiError("Customer session changed. Please retry.", 0);
  }
  if (currentToken !== staleToken) {
    if (
      lastCustomerRefresh?.from === staleToken &&
      lastCustomerRefresh.to === currentToken &&
      lastCustomerRefresh.uid === uid
    ) return currentToken;
    throw new CloudflareApiError("Customer session changed. Please retry.", 0);
  }
  if (customerRefreshInFlight?.token === staleToken && customerRefreshInFlight.uid === uid) {
    return customerRefreshInFlight.promise;
  }

  const promise = (async () => {
    let response: Response;
    try {
      response = await fetch(`${apiBase()}/api/auth/refresh`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${staleToken}`,
        },
        body: "{}",
        cache: "no-store",
      });
    } catch {
      throw new CloudflareApiError("Session renewal could not reach Cloudflare. Check your network.", 0);
    }

    const payload = await response.json().catch(() => ({})) as CloudflareResponse;
    if (!response.ok || !payload.token) {
      throw new CloudflareApiError(
        payload.message || payload.error || `Session renewal failed (${response.status})`,
        response.status,
      );
    }

    // Do not let a late refresh overwrite a newer login or resurrect a signed-out session.
    const latestUser = cloudflareSession.getUser();
    if (cloudflareSession.getToken() !== staleToken || latestUser?.uid !== uid) {
      throw new CloudflareApiError("Customer session changed during renewal. Please retry.", 0);
    }
    cloudflareSession.set(payload.token, latestUser);
    lastCustomerRefresh = { from: staleToken, to: payload.token, uid };
    return payload.token;
  })();

  customerRefreshInFlight = { token: staleToken, uid, promise };
  try {
    return await promise;
  } finally {
    if (customerRefreshInFlight?.promise === promise) customerRefreshInFlight = null;
  }
}

async function readCloudflarePayload(response: Response): Promise<CloudflareResponse> {
  return await response.json().catch(() => ({})) as CloudflareResponse;
}

export async function cloudflareRequest<T>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const isPublicAuthRequest = PUBLIC_AUTH_PATHS.has(path);
  const token = isPublicAuthRequest ? "" : cloudflareSession.getToken();
  const requestUser = token ? cloudflareSession.getUser() : null;
  const headers = new Headers(options.headers);
  headers.set("Accept", "application/json");
  if (options.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");

  const send = async (accessToken: string): Promise<Response> => {
    const requestHeaders = new Headers(headers);
    if (accessToken) requestHeaders.set("Authorization", `Bearer ${accessToken}`);
    else requestHeaders.delete("Authorization");
    try {
      return await fetch(`${apiBase()}${path}`, {
        ...options,
        headers: requestHeaders,
        cache: path === "/api/customer/bootstrap" ? "no-store" : options.cache,
      });
    } catch {
      throw new CloudflareApiError("Cloudflare API se connection nahi ho paya. Network check karein.", 0);
    }
  };

  let activeToken = token;
  let response = await send(activeToken);
  let payload = await readCloudflarePayload(response);

  if (response.status === 401 && token && requestUser?.uid) {
    try {
      activeToken = await refreshCustomerSession(token, requestUser.uid);
      response = await send(activeToken);
      payload = await readCloudflarePayload(response);
    } catch (refreshError) {
      if (
        refreshError instanceof CloudflareApiError &&
        (refreshError.status === 401 || refreshError.status === 403) &&
        cloudflareSession.getToken() === token &&
        cloudflareSession.getUser()?.uid === requestUser.uid
      ) {
        cloudflareSession.clear();
        notifyCustomerSessionExpired();
      }
      throw refreshError;
    }
  }

  if (!response.ok || payload.success === false) {
    if (
      response.status === 401 &&
      activeToken &&
      cloudflareSession.getToken() === activeToken &&
      cloudflareSession.getUser()?.uid === requestUser?.uid
    ) {
      cloudflareSession.clear();
      notifyCustomerSessionExpired();
    }
    throw new CloudflareApiError(payload.message || payload.error || `Request failed (${response.status})`, response.status);
  }
  return payload as T;
}

export async function customerLogin(email: string, password: string) {
  const result = await cloudflareRequest<{
    success: true;
    token: string;
    user: Omit<CloudflareUser, "uid"> & { uid?: string };
    expiresIn: number;
  }>("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password }),
  });
  const user = normalizeCloudflareUser(result.user);
  if (!user || !result.token) {
    throw new CloudflareApiError("Ye account Customer role ka nahi hai.", 403);
  }
  cloudflareSession.set(result.token, user);
  return { ...result, user };
}

export async function customerRegister(input: {
  name: string;
  email: string;
  password: string;
  phone: string;
  address: string;
  lat?: number | null;
  lng?: number | null;
  locationLink?: string;
  referralCode?: string;
}) {
  return cloudflareRequest<{
    success: true;
    requiresEmailVerification: true;
    verificationEmailSent: boolean;
    email: string;
    message: string;
  }>("/api/auth/register", {
    method: "POST",
    body: JSON.stringify(input),
  });
}

export async function verifyCustomerEmail(email: string, code: string) {
  const result = await cloudflareRequest<{
    success: true;
    token: string;
    user: Omit<CloudflareUser, "uid"> & { uid?: string };
    expiresIn: number;
  }>("/api/auth/verify-email", {
    method: "POST",
    body: JSON.stringify({ email, code }),
  });
  const user = normalizeCloudflareUser(result.user);
  if (!user || !result.token) {
    throw new CloudflareApiError("Email verification did not return a valid Customer session.", 500);
  }
  cloudflareSession.set(result.token, user);
  return { ...result, user };
}

export const resendCustomerVerification = (email: string) =>
  cloudflareRequest<{ success: true; message: string }>("/api/auth/resend-verification", {
    method: "POST",
    body: JSON.stringify({ email }),
  });

export const requestCustomerPasswordReset = (email: string) =>
  cloudflareRequest<{ success: true; message: string }>("/api/auth/forgot-password", {
    method: "POST",
    body: JSON.stringify({ email }),
  });

export const resetCustomerPassword = (email: string, code: string, newPassword: string) =>
  cloudflareRequest<{ success: true; message: string }>("/api/auth/reset-password", {
    method: "POST",
    body: JSON.stringify({ email, code, newPassword }),
  });

export async function customerGoogleLogin(idToken: string) {
  const result = await cloudflareRequest<{
    success: true;
    token: string;
    user: Omit<CloudflareUser, "uid"> & { uid?: string };
    expiresIn: number;
  }>("/api/auth/google", {
    method: "POST",
    body: JSON.stringify({ idToken, role: "customer" }),
  });
  const user = normalizeCloudflareUser(result.user);
  if (!user || !result.token) {
    throw new CloudflareApiError("Google account could not be linked to a Customer session.", 403);
  }
  cloudflareSession.set(result.token, user);
  return { ...result, user };
}

export const getCustomerBootstrap = () =>
  cloudflareRequest<CustomerBootstrap>("/api/customer/bootstrap");

// Lightweight status polling for the Orders tab; avoids reloading catalog, menus and wallet.
export const getCustomerOrders = () =>
  cloudflareRequest<CustomerOrdersSnapshot>("/api/customer/orders", { cache: "no-store" });

/**
 * Subscribe to customer-only order invalidation signals. The socket never
 * receives order details; callers re-fetch the authenticated D1 snapshot.
 */
export function subscribeCustomerOrderUpdates(
  onUpdate: () => void,
  onConnectionChange?: (connected: boolean) => void,
): () => void {
  const ownerUid = cloudflareSession.getUser()?.uid;
  if (!ownerUid || typeof window === "undefined" || typeof WebSocket === "undefined") {
    onConnectionChange?.(false);
    return () => {};
  }

  let disposed = false;
  let connecting = false;
  let reconnectDelayMs = 1_000;
  let reconnectTimer: number | null = null;
  let socket: WebSocket | null = null;

  const canConnect = () =>
    !disposed &&
    navigator.onLine &&
    document.visibilityState === "visible" &&
    cloudflareSession.getUser()?.uid === ownerUid;

  const clearReconnect = () => {
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const queueReconnect = () => {
    if (!canConnect() || reconnectTimer !== null) return;
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(30_000, Math.max(1_000, reconnectDelayMs * 2));
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delay);
  };

  const stopSocket = () => {
    const current = socket;
    socket = null;
    if (current && current.readyState < WebSocket.CLOSING) {
      try { current.close(1000, "Customer Orders tab inactive"); } catch {}
    }
    onConnectionChange?.(false);
  };

  const connect = async () => {
    if (!canConnect() || connecting || socket) return;
    connecting = true;
    clearReconnect();
    try {
      const result = await cloudflareRequest<{ success: true; ticket: string }>(
        "/api/customer/orders/live-ticket",
        { method: "POST", body: "{}" },
      );
      if (!canConnect() || !result.ticket) return;

      const socketUrl = apiBase()
        .replace(/^https:/i, "wss:")
        .replace(/^http:/i, "ws:") + "/api/customer/orders/live";
      const current = new WebSocket(socketUrl, [
        "chutki-orders-v1",
        "ticket." + result.ticket,
      ]);
      socket = current;

      current.onopen = () => {
        if (disposed || socket !== current) return;
        reconnectDelayMs = 1_000;
        onConnectionChange?.(true);
        // Recover any transition that happened while this client was offline.
        onUpdate();
      };
      current.onmessage = (event) => {
        if (disposed || socket !== current) return;
        try {
          const message = JSON.parse(String(event.data)) as { type?: string };
          if (message.type === "orders_changed") onUpdate();
        } catch {
          // Ignore unknown or malformed notification frames.
        }
      };
      current.onerror = () => {
        // onclose owns the reconnect path; avoid parallel retries here.
        try { current.close(); } catch {}
      };
      current.onclose = () => {
        if (socket === current) socket = null;
        onConnectionChange?.(false);
        queueReconnect();
      };
    } catch {
      onConnectionChange?.(false);
      queueReconnect();
    } finally {
      connecting = false;
    }
  };

  const handleVisibility = () => {
    if (document.visibilityState === "visible" && navigator.onLine) {
      clearReconnect();
      void connect();
    } else {
      clearReconnect();
      stopSocket();
    }
  };
  const handleOnline = () => {
    if (document.visibilityState === "visible") {
      clearReconnect();
      void connect();
    }
  };
  const handleOffline = () => {
    clearReconnect();
    stopSocket();
  };

  document.addEventListener("visibilitychange", handleVisibility);
  window.addEventListener("online", handleOnline);
  window.addEventListener("offline", handleOffline);
  void connect();

  return () => {
    disposed = true;
    clearReconnect();
    document.removeEventListener("visibilitychange", handleVisibility);
    window.removeEventListener("online", handleOnline);
    window.removeEventListener("offline", handleOffline);
    stopSocket();
  };
}

export interface CustomerCodPolicy {
  success: true;
  mode: 'AUTO' | 'RESTRICT' | 'ALLOW';
  spamScore: number;
  customerCancelledCodOrders: number;
  restricted: boolean;
  reason: string;
}

export const getCustomerCodPolicy = () =>
  cloudflareRequest<CustomerCodPolicy>("/api/customer/cod-policy", { cache: "no-store" });


export const getPublicCatalog = () =>
  cloudflareRequest<Pick<CustomerBootstrap, "stores" | "menus"> & { success: true }>("/api/catalog/public", { cache: "no-store" });

export const updateCustomerProfile = (patch: Record<string, unknown>) =>
  cloudflareRequest<{ success: true; profile: Record<string, unknown> }>("/api/customer/profile", {
    method: "PUT",
    body: JSON.stringify(patch),
  });

export const logoutCustomer = (): void => {
  const token = cloudflareSession.getToken();
  // Clear locally first so sign-out is immediate even on slow/offline networks.
  cloudflareSession.clear();
  if (!token) return;
  void fetch(`${apiBase()}/api/auth/logout`, {
    method: 'POST',
    headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
    keepalive: true,
  }).catch(() => {
    // Local sign-out remains complete; server token expires normally if offline.
  });
};

export const customerAction = (action: string, payload: Record<string, unknown> = {}) =>
  cloudflareRequest<{ success: true; [key: string]: unknown }>("/api/customer/action", {
    method: "POST",
    body: JSON.stringify({ action, ...payload }),
  });
