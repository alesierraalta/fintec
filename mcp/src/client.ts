import { FintecConfigError } from './config';

/**
 * The HTTP layer of `fintec-mcp` (spec T4 / S5).
 *
 * Every tool and CLI command is a thin call over `/api/v1`, so this is the one
 * place the external contract lives: bearer auth, the `{data, error, meta}`
 * envelope, and an error that carries the API's own message so a failure is
 * never silently swallowed.
 *
 * The token only ever travels in the `Authorization` header. It is not logged
 * and not embedded in any `FintecApiError`.
 */

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

export type QueryValue =
  | string
  | number
  | boolean
  | readonly (string | number)[]
  | null
  | undefined;

export type QueryParams = Record<string, QueryValue>;

export interface FintecClientOptions {
  apiUrl: string;
  token: string;
  /** Injected in tests; defaults to the global `fetch`. */
  fetchImpl?: FetchLike;
}

export interface FintecApiErrorOptions {
  status: number;
  code?: string | null;
  details?: Record<string, unknown>;
}

/** An API failure, carrying the status, the envelope code and its message. */
export class FintecApiError extends Error {
  readonly status: number;
  readonly code: string | null;
  readonly details: Record<string, unknown> | undefined;

  constructor(message: string, options: FintecApiErrorOptions) {
    super(message);
    this.name = 'FintecApiError';
    this.status = options.status;
    this.code = options.code ?? null;
    this.details = options.details;
  }
}

interface EnvelopeError {
  code?: string;
  message?: string;
  details?: Record<string, unknown>;
}

interface Envelope {
  data: unknown;
  error: EnvelopeError | null;
}

const MAX_BODY_IN_MESSAGE = 500;

function defaultFetch(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, init);
}

function buildUrl(apiUrl: string, path: string, query?: QueryParams): string {
  const base = apiUrl.replace(/\/+$/, '');
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  const url = `${base}${normalizedPath}`;

  if (!query) return url;

  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === null || value === undefined) continue;

    if (Array.isArray(value)) {
      for (const item of value) {
        if (item === null || item === undefined) continue;
        search.append(key, String(item));
      }
      continue;
    }

    search.append(key, String(value));
  }

  const serialized = search.toString();
  return serialized ? `${url}?${serialized}` : url;
}

function parseEnvelope(raw: string): Envelope | null {
  if (!raw.trim()) return null;

  try {
    const parsed = JSON.parse(raw) as unknown;
    if (
      parsed !== null &&
      typeof parsed === 'object' &&
      'data' in parsed &&
      'error' in parsed
    ) {
      return parsed as Envelope;
    }
  } catch {
    return null;
  }

  return null;
}

function describeFailure(
  response: Response,
  raw: string,
  envelope: Envelope | null
): string {
  const apiMessage = envelope?.error?.message?.trim();
  if (apiMessage) return apiMessage;

  const body = raw.trim();
  if (body) return body.slice(0, MAX_BODY_IN_MESSAGE);

  return `${response.status} ${response.statusText}`.trim();
}

export class FintecClient {
  private readonly apiUrl: string;
  private readonly token: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: FintecClientOptions) {
    if (!options.token?.trim()) {
      throw new FintecConfigError(
        'A FinTec API token is required to talk to the API.'
      );
    }

    this.apiUrl = options.apiUrl.replace(/\/+$/, '');
    this.token = options.token.trim();
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
  }

  /** `GET` returning the envelope `data`. */
  get<T>(path: string, query?: QueryParams): Promise<T> {
    return this.request<T>('GET', path, { query });
  }

  /** `POST` returning the envelope `data`; a key is required by the write surface. */
  post<T>(
    path: string,
    options: { body?: unknown; form?: FormData; idempotencyKey: string }
  ): Promise<T> {
    return this.request<T>('POST', path, {
      json: options.form ? undefined : options.body,
      form: options.form,
      idempotencyKey: options.idempotencyKey,
    });
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    options: {
      query?: QueryParams;
      json?: unknown;
      form?: FormData;
      idempotencyKey?: string;
    }
  ): Promise<T> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.token}`,
      accept: 'application/json',
    };

    let body: string | FormData | undefined;
    if (options.form) {
      // fetch sets `content-type: multipart/form-data; boundary=...` itself; a
      // hand-written header would drop the boundary and break the upload.
      body = options.form;
    } else if (options.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(options.json);
    }

    if (options.idempotencyKey) {
      headers['idempotency-key'] = options.idempotencyKey;
    }

    const response = await this.send(
      buildUrl(this.apiUrl, path, options.query),
      { method, headers, body }
    );

    const raw = await response.text();
    const envelope = parseEnvelope(raw);

    if (!response.ok || envelope?.error) {
      throw new FintecApiError(describeFailure(response, raw, envelope), {
        status: response.status,
        code: envelope?.error?.code ?? null,
        details: envelope?.error?.details,
      });
    }

    if (!envelope) {
      throw new FintecApiError(
        `Unexpected response from ${method} ${path}: not a FinTec API envelope`,
        { status: response.status }
      );
    }

    return envelope.data as T;
  }

  /**
   * A connection failure has no status and no envelope, so it is surfaced with
   * the API url the caller configured (never the token): "fetch failed" alone
   * leaves an agent guessing whether the server is down or the token is wrong.
   */
  private async send(url: string, init: RequestInit): Promise<Response> {
    try {
      return await this.fetchImpl(url, init);
    } catch (error) {
      const reason =
        error instanceof Error && error.message
          ? error.message
          : 'unknown error';
      throw new FintecApiError(
        `Could not reach the FinTec API at ${this.apiUrl}: ${reason}`,
        { status: 0 }
      );
    }
  }
}
