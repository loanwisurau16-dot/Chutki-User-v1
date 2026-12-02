const DEFAULT_API_BASE_URL = 'https://chutki-api.nurhussainpramanik15.workers.dev';
const TOKEN_KEY = 'chutki_cloudflare_access_token';
const USER_KEY = 'chutki_cloudflare_user';

export interface CloudflareUser {
  id: string;
  uid: string;
  name: string;
  email: string;
  phone?: string;
  role: 'customer' | 'store' | 'rider' | 'admin';
}

export interface CloudflareSession {
  token: string;
  expiresIn: number;
  user: CloudflareUser;
}

export interface ApiResult<T> {
  success: boolean;
  message?: string;
  code?: string;
  data?: T;
  [key: string]: unknown;
}

function getBaseUrl(): string {
  const configured = import.meta.env.VITE_API_BASE_URL?.trim();
  return (configured || DEFAULT_API_BASE_URL).replace(/\/+$/, '');
}

export function getAccessToken(): string | null {
  try {
    return localStorage.getItem(TOKEN_KEY);
  } catch {
    return null;
  }
}

export function getStoredUser(): CloudflareUser | null {
  try {
    const raw = localStorage.getItem(USER_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as CloudflareUser;
    return parsed && typeof parsed.id === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

export function saveSession(session: CloudflareSession): void {
  if (!session?.token || !session.user?.id) {
    throw new Error('The server returned an invalid login session.');
  }
  const normalizedUser = { ...session.user, uid: session.user.uid || session.user.id };
  localStorage.setItem(TOKEN_KEY, session.token);
  localStorage.setItem(USER_KEY, JSON.stringify(normalizedUser));
  window.dispatchEvent(new CustomEvent('chutki:auth-changed'));
}

export function clearSession(): void {
  try {
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(USER_KEY);
  } finally {
    window.dispatchEvent(new CustomEvent('chutki:auth-changed'));
  }
}

export async function apiRequest<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    body?: unknown;
    authenticated?: boolean;
    signal?: AbortSignal;
  } = {},
): Promise<T> {
  const headers = new Headers({ Accept: 'application/json' });
  if (options.body !== undefined) headers.set('Content-Type', 'application/json');

  if (options.authenticated !== false) {
    const token = getAccessToken();
    if (token) headers.set('Authorization', `Bearer ${token}`);
  }

  let response: Response;
  try {
    response = await fetch(`${getBaseUrl()}${path.startsWith('/') ? path : `/${path}`}`, {
      method: options.method || 'GET',
      headers,
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch {
    throw new Error('Chutki server is unreachable. Check your internet connection and try again.');
  }

  const payload = (await response.json().catch(() => ({}))) as ApiResult<T>;
  if (response.status === 401 && options.authenticated !== false) {
    clearSession();
  }
  if (!response.ok || payload.success === false) {
    throw new Error(
      typeof payload.message === 'string'
        ? payload.message
        : `Request failed (${response.status}). Please try again.`,
    );
  }
  return payload as T;
}

export async function loginWithCloudflare(email: string, password: string): Promise<CloudflareSession> {
  const result = await apiRequest<CloudflareSession>('/api/auth/login', {
    method: 'POST',
    authenticated: false,
    body: { email: email.trim().toLowerCase(), password },
  });
  saveSession(result);
  return result;
}

export async function registerWithCloudflare(input: {
  name: string;
  email: string;
  phone: string;
  password: string;
  address: string;
  location_link?: string;
  latitude?: number | null;
  longitude?: number | null;
}): Promise<CloudflareSession> {
  const result = await apiRequest<CloudflareSession>('/api/auth/register', {
    method: 'POST',
    authenticated: false,
    body: input,
  });
  saveSession(result);
  return result;
}

export function getCloudflareSession(): CloudflareSession | null {
  const token = getAccessToken();
  const user = getStoredUser();
  return token && user ? { token, user, expiresIn: 0 } : null;
}

export function getCurrentCloudflareUser(): CloudflareUser | null {
  return getStoredUser();
}

export async function getCurrentUserFromServer(): Promise<CloudflareUser> {
  const result = await apiRequest<{ success: boolean; user: CloudflareUser }>('/api/auth/me');
  const user = result.user;
  return { ...user, uid: user.uid || user.id };
}

export async function getPublicCatalog<T = unknown>(): Promise<T> {
  return apiRequest<T>('/api/catalog', { authenticated: false });
}

export async function getPublicSettings<T = unknown>(): Promise<T> {
  return apiRequest<T>('/api/public-settings', { authenticated: false });
}

export async function getCustomerOrders<T = unknown>(): Promise<T> {
  return apiRequest<T>('/api/orders');
}


export interface CustomerProfile {
  id: string;
  name: string;
  email: string;
  phone: string;
  current_latitude: number | null;
  current_longitude: number | null;
  address: string;
  location_link: string;
  referral_code?: string | null;
  referred_by?: string | null;
}

export interface CustomerWallet {
  balance_paise: number;
  updated_at: string | null;
  transactions: Array<Record<string, unknown>>;
  requests: Array<Record<string, unknown>>;
}

export interface CustomerFeedback {
  id: string;
  subject: string;
  message: string;
  status: string;
  admin_reply: string;
  created_at: string;
  updated_at: string;
}

export interface CustomerRefund {
  id: string;
  order_id: string;
  amount_paise: number;
  reason: string;
  status: string;
  admin_note: string;
  created_at: string;
  updated_at: string;
}

export async function getCustomerProfile(): Promise<CustomerProfile> {
  const result = await apiRequest<{ success: boolean; profile: CustomerProfile }>('/api/customer/profile');
  return result.profile;
}

export async function updateCustomerProfile(input: {
  name: string;
  phone: string;
  address: string;
  location_link?: string;
  latitude?: number | null;
  longitude?: number | null;
}): Promise<void> {
  await apiRequest('/api/customer/profile', { method: 'PUT', body: input });
}

export async function getCustomerFavorites<T = unknown>(): Promise<T> {
  return apiRequest<T>('/api/customer/favorites');
}

export async function addCustomerFavorite(type: 'product' | 'store', itemId: string): Promise<void> {
  await apiRequest('/api/customer/favorites', {
    method: 'POST',
    body: { type, item_id: itemId },
  });
}

export async function removeCustomerFavorite(type: 'product' | 'store', itemId: string): Promise<void> {
  await apiRequest('/api/customer/favorites', {
    method: 'DELETE',
    body: { type, item_id: itemId },
  });
}

export async function getCustomerWallet(): Promise<CustomerWallet> {
  return apiRequest<CustomerWallet>('/api/customer/wallet');
}

export async function createCustomerWalletRequest(input: {
  type: 'DEPOSIT' | 'WITHDRAWAL';
  amount_paise: number;
  utr?: string;
  payout_upi_id?: string;
}): Promise<{ success: boolean; request_id: string; message: string }> {
  return apiRequest('/api/customer/wallet/requests', { method: 'POST', body: input });
}

export async function getCustomerFeedback(): Promise<CustomerFeedback[]> {
  const result = await apiRequest<{ success: boolean; feedback: CustomerFeedback[] }>('/api/customer/feedback');
  return result.feedback || [];
}

export async function submitCustomerFeedback(input: { subject: string; message: string }): Promise<void> {
  await apiRequest('/api/customer/feedback', { method: 'POST', body: input });
}

export async function getCustomerRefunds(): Promise<CustomerRefund[]> {
  const result = await apiRequest<{ success: boolean; refunds: CustomerRefund[] }>('/api/customer/refunds');
  return result.refunds || [];
}

export async function createCustomerRefund(input: { order_id: string; reason: string }): Promise<void> {
  await apiRequest('/api/customer/refunds', { method: 'POST', body: input });
}

export async function getCustomerMembership<T = unknown>(): Promise<T> {
  return apiRequest<T>('/api/customer/membership');
}

export async function logoutFromCloudflare(): Promise<void> {
  clearSession();
}
