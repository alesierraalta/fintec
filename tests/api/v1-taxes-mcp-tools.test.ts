/**
 * @jest-environment node
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';

import type { FetchLike } from '@/mcp/src/client';
import { createFintecServer } from '@/mcp/src/server';

/**
 * The tax tools of `fintec-mcp` (#164, S8).
 *
 * The tools are exercised over the real MCP protocol (SDK in-memory transport),
 * so what is asserted is what an agent receives: the advertised tool list, and
 * the exact `/api/v1/taxes/*` call each tool makes for the token owner.
 */

const TOKEN = 'ftk_tax_tools_token_never_printed_41a7';
const BASE_URL = 'http://fintec.test:3000';

interface RecordedRequest {
  url: string;
  method: string;
  authorization: string | undefined;
}

function recordRequests(handler: (request: RecordedRequest) => Response): {
  fetchImpl: FetchLike;
  requests: RecordedRequest[];
} {
  const requests: RecordedRequest[] = [];

  const fetchImpl: FetchLike = async (url, init) => {
    const headers = new Headers(init.headers as HeadersInit | undefined);
    const request: RecordedRequest = {
      url,
      method: (init.method ?? 'GET').toUpperCase(),
      authorization: headers.get('authorization') ?? undefined,
    };
    requests.push(request);
    return handler(request);
  };

  return { fetchImpl, requests };
}

function jsonResponse(data: unknown): Response {
  return new Response(
    JSON.stringify({
      data,
      error: null,
      meta: { timestamp: '2026-12-01T00:00:00.000Z' },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

const SUMMARY = {
  year: 2026,
  baseCurrencyCode: 'USD',
  notice: 'Estimación',
  hasData: true,
  totals: { vesMinor: 0, ves: 0, baseMinor: 4_600, base: 46 },
  categories: [],
  rules: {},
};

async function connectTestClient(server: Server): Promise<Client> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const client = new Client({
    name: 'fintec-tax-tools-test',
    version: '0.0.0',
  });
  await client.connect(clientTransport);
  return client;
}

async function callTool(
  client: Client,
  name: string,
  args: Record<string, unknown> = {}
): Promise<{ isError: boolean; data: unknown; text: string }> {
  const result = (await client.callTool({ name, arguments: args })) as {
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

describe('fintec-mcp tax tools', () => {
  let client: Client | undefined;

  afterEach(async () => {
    await client?.close();
    client = undefined;
  });

  async function start(handler: (request: RecordedRequest) => Response) {
    const recorder = recordRequests(handler);
    const server = createFintecServer({
      config: { apiUrl: BASE_URL, token: TOKEN },
      fetchImpl: recorder.fetchImpl,
    });
    client = await connectTestClient(server);
    return recorder;
  }

  it('advertises the three read-only tax tools', async () => {
    await start(() => jsonResponse(SUMMARY));

    const { tools } = await client!.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect([...byName.keys()]).toEqual(
      expect.arrayContaining([
        'get_tax_summary',
        'get_igtf_estimate',
        'get_islr_estimate',
      ])
    );

    for (const name of [
      'get_tax_summary',
      'get_igtf_estimate',
      'get_islr_estimate',
    ]) {
      const tool = byName.get(name);
      expect(tool?.description).toContain('year');
      expect(tool?.inputSchema.type).toBe('object');
      expect(tool?.inputSchema.properties).toHaveProperty('year');
      expect(tool?.inputSchema.additionalProperties).toBe(false);
    }
  });

  it('maps get_tax_summary to GET /api/v1/taxes/summary with the year', async () => {
    const recorder = await start(() => jsonResponse(SUMMARY));

    const result = await callTool(client!, 'get_tax_summary', { year: 2026 });

    expect(result.isError).toBe(false);
    expect(result.data).toEqual(SUMMARY);
    expect(recorder.requests).toHaveLength(1);
    expect(recorder.requests[0].method).toBe('GET');
    expect(recorder.requests[0].authorization).toBe(`Bearer ${TOKEN}`);

    const url = new URL(recorder.requests[0].url);
    expect(url.pathname).toBe('/api/v1/taxes/summary');
    expect(url.searchParams.get('year')).toBe('2026');
  });

  it('maps get_igtf_estimate to GET /api/v1/taxes/igtf', async () => {
    const recorder = await start(() => jsonResponse({ year: 2026 }));

    const result = await callTool(client!, 'get_igtf_estimate', { year: 2025 });

    expect(result.isError).toBe(false);
    const url = new URL(recorder.requests[0].url);
    expect(url.pathname).toBe('/api/v1/taxes/igtf');
    expect(url.searchParams.get('year')).toBe('2025');
  });

  it('leaves the year out so the API applies its documented default', async () => {
    const recorder = await start(() => jsonResponse({ year: 2026 }));

    await callTool(client!, 'get_islr_estimate');

    const url = new URL(recorder.requests[0].url);
    expect(url.pathname).toBe('/api/v1/taxes/islr');
    expect(url.searchParams.has('year')).toBe(false);
  });

  it('rejects an unknown argument instead of ignoring it', async () => {
    const recorder = await start(() => jsonResponse(SUMMARY));

    const result = await callTool(client!, 'get_tax_summary', {
      year: 2026,
      user: 'someone-else',
    });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('user');
    expect(recorder.requests).toHaveLength(0);
  });

  it('surfaces the API message when the estimate cannot be read', async () => {
    await start(
      () =>
        new Response(
          JSON.stringify({
            data: null,
            error: {
              code: 'INSUFFICIENT_SCOPE',
              message: 'API token is missing the required scope: read',
            },
            meta: { timestamp: '2026-12-01T00:00:00.000Z' },
          }),
          { status: 403, headers: { 'content-type': 'application/json' } }
        )
    );

    const result = await callTool(client!, 'get_igtf_estimate', { year: 2026 });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('missing the required scope: read');
  });
});
