// Same-origin fetch with the existing HttpOnly session cookie. No token is read or stored here.
import type { ApiErrorBody } from './types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly module: string | null;

  constructor(status: number, body: ApiErrorBody | null) {
    super(body?.message || `Request failed (${status})`);
    this.name = 'ApiError';
    this.status = status;
    this.code = body?.code ?? null;
    this.module = body?.module ?? null;
  }

  get signedOut(): boolean { return this.status === 401; }
  get moduleDisabled(): boolean { return this.status === 403 && this.code === 'MODULE_DISABLED'; }
  get forbidden(): boolean { return this.status === 403 && !this.moduleDisabled; }
}

function isErrorBody(value: unknown): value is ApiErrorBody {
  return typeof value === 'object' && value !== null;
}

export async function api<T>(url: string, init: RequestInit = {}, signal?: AbortSignal): Promise<T> {
  const response = await fetch(url, {
    ...init,
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', ...(init.headers ?? {}) },
    signal: signal ?? init.signal ?? null
  });
  let body: unknown = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  if (!response.ok) throw new ApiError(response.status, isErrorBody(body) ? body : null);
  return body as T;
}

export const isAbort = (error: unknown): boolean => error instanceof DOMException && error.name === 'AbortError';
