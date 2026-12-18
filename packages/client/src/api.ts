import { Conversation, Message, Contact, AccountSyncStatus, TelemetryStats } from './types';

const API_BASE = (typeof window !== 'undefined' && window.location.protocol === 'file:')
  ? 'http://127.0.0.1:3001/api'
  : '/api';

let cachedSessionToken: string | null = null;
let pendingTokenPromise: Promise<string> | null = null;

async function fetchFreshSessionToken(): Promise<string> {
  if (pendingTokenPromise) return pendingTokenPromise;
  pendingTokenPromise = (async () => {
    try {
      const res = await fetch(`${API_BASE}/auth/session`);
      if (res.ok) {
        const data = await res.json();
        if (typeof data.token === 'string' && data.token) {
          const token: string = data.token;
          cachedSessionToken = token;
          return token;
        }
      }
    } catch (err) {
      console.warn('[Auth] Failed to acquire session token', err);
    } finally {
      pendingTokenPromise = null;
    }
    return '';
  })();
  return pendingTokenPromise;
}

async function getSessionToken(): Promise<string> {
  if (cachedSessionToken) return cachedSessionToken;
  return fetchFreshSessionToken();
}

async function secureFetch(url: string, init: RequestInit = {}, allowRetry = true): Promise<Response> {
  const token = await getSessionToken();
  const headers = new Headers(init.headers || {});
  if (token && !headers.has('x-threads-session-token')) {
    headers.set('x-threads-session-token', token);
  }
  const response = await fetch(url, { ...init, headers });

  // Automatically recover once if the server restarted and invalidated the in-memory session token
  if (response.status === 401 && allowRetry) {
    cachedSessionToken = null;
    const freshToken = await fetchFreshSessionToken();
    if (freshToken) {
      const retryHeaders = new Headers(init.headers || {});
      retryHeaders.set('x-threads-session-token', freshToken);
      return fetch(url, { ...init, headers: retryHeaders });
    }
  }

  return response;
}

export async function fetchConversations(
  category = 'all',
  archivedMode: 'exclude' | 'include' | 'only' = 'exclude'
): Promise<Conversation[]> {
  try {
    const params = new URLSearchParams({ category });
    if (archivedMode === 'only') {
      params.set('archived', 'only');
    } else if (archivedMode === 'include') {
      params.set('archived', 'true');
    }
    const res = await secureFetch(`${API_BASE}/conversations?${params.toString()}`);
    if (!res.ok) throw new Error('API fetch failed');
    const data = await res.json();
    return Array.isArray(data.conversations) ? data.conversations : [];
  } catch (err) {
    console.warn('Backend fetch failed, using local offline fallback', err);
    return [];
  }
}

export async function fetchMessages(conversationId: string): Promise<Message[]> {
  try {
    const res = await secureFetch(`${API_BASE}/conversations/${encodeURIComponent(conversationId)}/messages`);
    if (!res.ok) throw new Error('API fetch failed');
    const data = await res.json();
    return Array.isArray(data.messages) ? data.messages : [];
  } catch (err) {
    console.warn('Backend fetch failed', err);
    return [];
  }
}

export async function sendMessage(conversationId: string, text: string): Promise<Message | null> {
  try {
    const res = await secureFetch(`${API_BASE}/conversations/${encodeURIComponent(conversationId)}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!res.ok) throw new Error('Send failed');
    const data = await res.json();
    return data.message ?? null;
  } catch (err) {
    console.error('Failed to send message', err);
    return null;
  }
}

export async function archiveConversation(conversationId: string): Promise<{ ok: boolean; isArchived: boolean }> {
  try {
    const res = await secureFetch(`${API_BASE}/conversations/${encodeURIComponent(conversationId)}/archive`, {
      method: 'POST',
    });
    if (!res.ok) return { ok: false, isArchived: false };
    const data = await res.json();
    return { ok: true, isArchived: Boolean(data.isArchived) };
  } catch (err) {
    console.error('Failed to archive', err);
    return { ok: false, isArchived: false };
  }
}

export async function markAsRead(conversationId: string): Promise<boolean> {
  try {
    const res = await secureFetch(`${API_BASE}/conversations/${encodeURIComponent(conversationId)}/read`, {
      method: 'POST',
    });
    return res.ok;
  } catch (err) {
    console.error('Failed to mark read', err);
    return false;
  }
}

export async function fetchContact(contactId: string): Promise<{ contact: Contact; sharedAttachments: any[] } | null> {
  try {
    const res = await secureFetch(`${API_BASE}/contacts/${encodeURIComponent(contactId)}`);
    if (!res.ok) throw new Error('Contact fetch failed');
    return await res.json();
  } catch (err) {
    console.error('Failed to fetch contact', err);
    return null;
  }
}

export async function fetchAccounts(): Promise<AccountSyncStatus[]> {
  try {
    const res = await secureFetch(`${API_BASE}/accounts`);
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data.accounts) ? data.accounts : [];
  } catch (err) {
    console.error('Failed to fetch accounts', err);
    return [];
  }
}

export async function createConversation(
  recipient: string,
  subject: string,
  body: string
): Promise<{ conversation: Conversation; message: Message } | null> {
  try {
    const res = await secureFetch(`${API_BASE}/conversations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recipient, subject, body }),
    });
    if (!res.ok) throw new Error('Create conversation failed');
    const data = await res.json();
    return { conversation: data.conversation, message: data.message };
  } catch (err) {
    console.error('Failed to create conversation', err);
    return null;
  }
}

export interface AddAccountResult {
  success: boolean;
  account?: AccountSyncStatus;
  error?: string;
}

export async function addAccount(
  email: string,
  provider?: 'gmail' | 'yandex' | 'imap',
  password?: string,
  imapHost?: string
): Promise<AddAccountResult> {
  try {
    const res = await secureFetch(`${API_BASE}/accounts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, provider, password, imapHost }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return { success: false, error: data.error || `Ошибка подключения (${res.status})` };
    }
    return { success: true, account: data.account };
  } catch (err: any) {
    console.error('Failed to add account', err);
    return {
      success: false,
      error: 'Не удалось связаться с сервером. Проверьте подключение и попробуйте снова.',
    };
  }
}

export async function deleteAccount(id: string): Promise<boolean> {
  try {
    const res = await secureFetch(`${API_BASE}/accounts/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
    return res.ok;
  } catch (err) {
    console.error('Failed to delete account', err);
    return false;
  }
}

export async function fetchCategories(): Promise<Record<string, number>> {
  try {
    const res = await secureFetch(`${API_BASE}/categories`);
    if (!res.ok) return { all: 0, human: 0, service: 0, receipt: 0, action: 0 };
    const data = await res.json();
    return data.counts || { all: 0, human: 0, service: 0, receipt: 0, action: 0 };
  } catch (err) {
    console.error('Failed to fetch categories', err);
    return { all: 0, human: 0, service: 0, receipt: 0, action: 0 };
  }
}

export async function fetchTelemetry(): Promise<TelemetryStats | null> {
  try {
    const res = await secureFetch(`${API_BASE}/telemetry/stats`);
    if (!res.ok) return null;
    const data = await res.json();
    return data.telemetry ?? null;
  } catch (err) {
    console.error('Failed to fetch telemetry', err);
    return null;
  }
}
