/**
 * Test harness for the `fintec-mcp` package (spec T4 / S1, S3, S4).
 *
 * Two things are faked here, and only two:
 *  - `fetch`, so every assertion can be made on the real HTTP request the
 *    server/CLI produced (method, path, query, body, headers);
 *  - the transport between the MCP client and the MCP server, using the SDK's
 *    own linked in-memory pair, so the tools are exercised through the real
 *    protocol instead of by calling handlers directly.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';

import type { FetchLike } from '@/mcp/src/client';

export const TOKEN = 'ftk_test_token_must_never_be_printed_9f2c';

export const BASE_URL = 'http://fintec.test:3000';

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  /** Parsed JSON body, or null when the body is not JSON. */
  json: unknown;
  /** The multipart body, or null when the request is not multipart. */
  form: FormData | null;
  body: unknown;
}

export interface RequestRecorder {
  fetchImpl: FetchLike;
  requests: RecordedRequest[];
}

function toHeaderRecord(
  headers: RequestInit['headers']
): Record<string, string> {
  if (!headers) return {};

  if (typeof Headers !== 'undefined' && headers instanceof Headers) {
    const record: Record<string, string> = {};
    headers.forEach((value, key) => {
      record[key.toLowerCase()] = value;
    });
    return record;
  }

  if (Array.isArray(headers)) {
    return Object.fromEntries(
      headers.map(([key, value]) => [key.toLowerCase(), value])
    );
  }

  return Object.fromEntries(
    Object.entries(headers as Record<string, string>).map(([key, value]) => [
      key.toLowerCase(),
      value,
    ])
  );
}

/** Records every request the client under test performs. */
export function recordRequests(
  handler: (request: RecordedRequest) => Response | Promise<Response>
): RequestRecorder {
  const requests: RecordedRequest[] = [];

  const fetchImpl: FetchLike = async (url, init) => {
    const body = (init?.body ?? null) as unknown;
    const request: RecordedRequest = {
      url,
      method: (init?.method ?? 'GET').toUpperCase(),
      headers: toHeaderRecord(init?.headers),
      json: typeof body === 'string' ? JSON.parse(body) : null,
      form:
        typeof FormData !== 'undefined' && body instanceof FormData
          ? body
          : null,
      body,
    };

    requests.push(request);
    return handler(request);
  };

  return { fetchImpl, requests };
}

/** The `/api/v1` success envelope. */
export function jsonResponse(data: unknown, status = 200): Response {
  return new Response(
    JSON.stringify({
      data,
      error: null,
      meta: { timestamp: '2024-12-01T00:00:00.000Z' },
    }),
    { status, headers: { 'content-type': 'application/json' } }
  );
}

/** The `/api/v1` error envelope. */
export function apiErrorResponse(
  status: number,
  code: string,
  message: string,
  details?: Record<string, unknown>
): Response {
  return new Response(
    JSON.stringify({
      data: null,
      error: { code, message, details },
      meta: { timestamp: '2024-12-01T00:00:00.000Z' },
    }),
    { status, headers: { 'content-type': 'application/json' } }
  );
}

/** Links an MCP client to the given server over the SDK in-memory transport. */
export async function connectTestClient(server: Server): Promise<Client> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);

  const client = new Client({ name: 'fintec-mcp-test', version: '0.0.0' });
  await client.connect(clientTransport);

  return client;
}

export interface ToolCallResult {
  isError: boolean;
  /** Parsed JSON payload for a successful call; null for a tool error. */
  data: any;
  text: string;
}

/** Calls a tool over the protocol and decodes its JSON payload. */
export async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {}
): Promise<ToolCallResult> {
  const result = (await client.callTool({
    name,
    arguments: args,
  })) as {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };

  const text = (result.content ?? []).map((item) => item.text ?? '').join('');

  return {
    isError: Boolean(result.isError),
    data: result.isError ? null : JSON.parse(text),
    text,
  };
}
