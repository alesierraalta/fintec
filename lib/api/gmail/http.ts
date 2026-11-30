import { AppError } from '@/lib/errors/app-error';

/**
 * Minimal JSON/form transport for the Google endpoints.
 *
 * Everything Gmail needs is plain `fetch`, so no Google SDK dependency is
 * added (the task forbids one unless strictly required). These helpers keep the
 * error mapping in one place so both `oauth.ts` and `client.ts` report typed
 * failures instead of leaking `Response` objects.
 */

export interface JsonResult {
  ok: boolean;
  status: number;
  payload: Record<string, unknown> | null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export async function requestJson(
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string }
): Promise<JsonResult> {
  const response = await fetch(url, init);

  // Google returns JSON for every error we care about, but a proxy or a captive
  // portal can answer with HTML; a null payload keeps that distinguishable
  // from a decoded error body.
  const payload = await response
    .json()
    .then(asRecord)
    .catch(() => null);

  return { ok: response.ok, status: response.status, payload };
}

export async function requestBytes(
  url: string,
  init: { headers?: Record<string, string> }
): Promise<{ ok: boolean; status: number; bytes: Uint8Array }> {
  const response = await fetch(url, init);
  if (!response.ok) {
    return { ok: false, status: response.status, bytes: new Uint8Array() };
  }

  const buffer = await response.arrayBuffer();
  return { ok: true, status: response.status, bytes: new Uint8Array(buffer) };
}

export function googleErrorCode(
  payload: Record<string, unknown> | null
): string {
  const code = payload?.error;
  if (typeof code === 'string') return code;
  const nested = asRecord(code);
  if (nested && typeof nested.status === 'string') return nested.status;
  return 'unknown';
}

export function postForm(
  url: string,
  params: Record<string, string>
): Promise<JsonResult> {
  return requestJson(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/x-www-form-urlencoded',
      accept: 'application/json',
    },
    body: new URLSearchParams(params).toString(),
  });
}

export function getJson(url: string, accessToken: string): Promise<JsonResult> {
  return requestJson(url, {
    method: 'GET',
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json',
    },
  });
}

export function badGateway(message: string, code: string): AppError {
  return new AppError(message, code, 502);
}
