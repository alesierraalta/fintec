/**
 * The MCP server contract (spec T4 / S1, S3, S4).
 *
 * The tools are exercised over the real protocol (SDK in-memory transport), so
 * what is asserted here is what an agent would receive: the advertised tool
 * list, the note that a query read maps to the right HTTP call, the
 * `Idempotency-Key` on every write, and the API message preserved on failure.
 */
import {
  BASE_URL,
  TOKEN,
  apiErrorResponse,
  callTool,
  connectTestClient,
  jsonResponse,
  recordRequests,
} from './support/harness';

import { DEFAULT_AUTONOMY_POLICY } from '@/lib/ai/hitl/autonomy-policy';
import {
  DEFAULT_APPROVAL_THRESHOLD_MAJOR,
  requiresApproval,
} from '@/mcp/src/approval';
import { FintecConfigError, loadConfig } from '@/mcp/src/config';
import { createFintecServer } from '@/mcp/src/server';

const ACCOUNTS = {
  accounts: [
    {
      id: 'account-1',
      name: 'Wallet',
      currencyCode: 'USD',
      balanceMinor: 12345,
      balance: 123.45,
    },
    {
      id: 'account-2',
      name: 'Ahorros',
      currencyCode: 'VES',
      balanceMinor: 5000,
      balance: 50,
    },
  ],
  count: 2,
};

const UUID_V4 =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

describe('fintec-mcp server tools', () => {
  let client: Awaited<ReturnType<typeof connectTestClient>>;

  afterEach(async () => {
    await client?.close();
  });

  async function start(
    handler: Parameters<typeof recordRequests>[0] = () => jsonResponse(ACCOUNTS)
  ) {
    const recorder = recordRequests(handler);
    const server = createFintecServer({
      config: { apiUrl: BASE_URL, token: TOKEN },
      fetchImpl: recorder.fetchImpl,
    });
    client = await connectTestClient(server);
    return recorder;
  }

  it('advertises the ten tools with typed input schemas', async () => {
    await start();

    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'capture_upload',
      'create_expense',
      'create_transfer',
      'get_balance',
      'get_fixed_expenses',
      'get_igtf_estimate',
      'get_islr_estimate',
      'get_tax_summary',
      'list_accounts',
      'list_pending',
      'query_transactions',
      'save_fixed_expense',
    ]);

    for (const tool of tools) {
      expect(tool.description).toBeTruthy();
      expect(tool.inputSchema.type).toBe('object');
    }

    expect(byName.get('get_balance')?.inputSchema.required).toEqual(['query']);
    expect(
      Object.keys(byName.get('create_expense')?.inputSchema.properties ?? {})
    ).toEqual(
      expect.arrayContaining([
        'accountId',
        'categoryId',
        'description',
        'amountMajor',
        'date',
        'idempotencyKey',
        'approved',
      ])
    );
  });

  it('maps list_accounts to GET /api/v1/accounts', async () => {
    const recorder = await start();

    const result = await callTool(client, 'list_accounts');

    expect(result.isError).toBe(false);
    expect(recorder.requests).toHaveLength(1);
    expect(recorder.requests[0].method).toBe('GET');
    expect(new URL(recorder.requests[0].url).pathname).toBe('/api/v1/accounts');
    expect(result.data).toEqual(ACCOUNTS);
  });

  it('resolves get_balance by account name', async () => {
    const recorder = await start();

    const result = await callTool(client, 'get_balance', { query: 'wallet' });

    expect(result.isError).toBe(false);
    expect(recorder.requests).toHaveLength(1);
    expect(new URL(recorder.requests[0].url).pathname).toBe('/api/v1/accounts');
    expect(result.data.matchedBy).toBe('name');
    expect(result.data.account).toEqual(ACCOUNTS.accounts[0]);
  });

  it('resolves get_balance by account id', async () => {
    await start();

    const result = await callTool(client, 'get_balance', {
      query: 'account-2',
    });

    expect(result.data.matchedBy).toBe('id');
    expect(result.data.account.name).toBe('Ahorros');
  });

  it('reports an unknown account as a tool error naming the accounts it does know', async () => {
    await start();

    const result = await callTool(client, 'get_balance', { query: 'Nequi' });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('Account not found: Nequi');
    expect(result.text).toContain('Wallet');
    expect(result.text).not.toContain(TOKEN);
  });

  it('maps query_transactions to the read surface filters', async () => {
    const recorder = await start(() =>
      jsonResponse({ transactions: [], count: 0 })
    );

    const result = await callTool(client, 'query_transactions', {
      dateFrom: '2024-12-01',
      dateTo: '2024-12-31',
      type: 'expense',
      accountId: ['account-1', 'account-2'],
      q: 'coffee',
      page: 2,
      limit: 5,
    });

    expect(result.isError).toBe(false);
    const url = new URL(recorder.requests[0].url);
    expect(recorder.requests[0].method).toBe('GET');
    expect(url.pathname).toBe('/api/v1/transactions');
    expect(url.searchParams.get('dateFrom')).toBe('2024-12-01');
    expect(url.searchParams.get('dateTo')).toBe('2024-12-31');
    expect(url.searchParams.get('type')).toBe('expense');
    expect(url.searchParams.getAll('accountId')).toEqual([
      'account-1',
      'account-2',
    ]);
    expect(url.searchParams.get('q')).toBe('coffee');
    expect(url.searchParams.get('page')).toBe('2');
    expect(url.searchParams.get('limit')).toBe('5');
  });

  it('maps list_pending to the pending read with its filters', async () => {
    const recorder = await start(() => jsonResponse({ items: [], count: 0 }));

    const result = await callTool(client, 'list_pending', {
      kind: 'receipt',
      currency: 'usd',
    });

    expect(result.isError).toBe(false);
    const url = new URL(recorder.requests[0].url);
    expect(url.pathname).toBe('/api/v1/pending');
    expect(url.searchParams.get('kind')).toBe('receipt');
    expect(url.searchParams.get('currency')).toBe('USD');
  });

  it('creates an expense with a JSON body and a fresh UUID v4 idempotency key', async () => {
    const recorder = await start(() =>
      jsonResponse({ transaction: { id: 'tx-1' } }, 201)
    );

    const result = await callTool(client, 'create_expense', {
      accountId: 'account-1',
      categoryId: 'cat-food',
      description: 'Coffee',
      amountMajor: 12.5,
      date: '2024-12-01',
    });

    expect(result.isError).toBe(false);
    expect(result.data).toEqual({ transaction: { id: 'tx-1' } });

    const request = recorder.requests[0];
    const key = request.headers['idempotency-key'];
    expect(request.method).toBe('POST');
    expect(new URL(request.url).pathname).toBe('/api/v1/expenses');
    expect(key).toMatch(UUID_V4);
    expect(request.json).toEqual({
      accountId: 'account-1',
      categoryId: 'cat-food',
      description: 'Coffee',
      amountMajor: 12.5,
      date: '2024-12-01',
      type: 'expense',
    });
  });

  it('replays a caller-supplied idempotency key instead of minting a new one', async () => {
    const recorder = await start(() =>
      jsonResponse({ transaction: { id: 'tx-1' } }, 201)
    );

    await callTool(client, 'create_expense', {
      accountId: 'account-1',
      categoryId: 'cat-food',
      description: 'Coffee',
      amountMajor: 12.5,
      date: '2024-12-01',
      idempotencyKey: 'agent-retry-key-0001',
    });

    expect(recorder.requests[0].headers['idempotency-key']).toBe(
      'agent-retry-key-0001'
    );
  });

  it('maps create_transfer to the transfer write with a fresh key', async () => {
    const recorder = await start(() =>
      jsonResponse({ transfer: { id: 'transfer-1' } }, 201)
    );

    const result = await callTool(client, 'create_transfer', {
      fromAccountId: 'account-1',
      toAccountId: 'account-2',
      amountMajor: 40,
      exchangeRate: 36.5,
      description: 'Move to savings',
      date: '2024-12-01',
    });

    expect(result.isError).toBe(false);
    const request = recorder.requests[0];
    expect(new URL(request.url).pathname).toBe('/api/v1/transfers');
    expect(request.headers['idempotency-key']).toMatch(UUID_V4);
    expect(request.json).toEqual({
      fromAccountId: 'account-1',
      toAccountId: 'account-2',
      amountMajor: 40,
      exchangeRate: 36.5,
      description: 'Move to savings',
      date: '2024-12-01',
    });
  });

  it('requires an explicit approval above the autonomy threshold and sends nothing', async () => {
    const recorder = await start();

    const result = await callTool(client, 'create_transfer', {
      fromAccountId: 'account-1',
      toAccountId: 'account-2',
      amountMajor: DEFAULT_APPROVAL_THRESHOLD_MAJOR,
    });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('Approval required');
    expect(result.text).toContain(String(DEFAULT_APPROVAL_THRESHOLD_MAJOR));
    expect(recorder.requests).toHaveLength(0);
  });

  it('sends the write once the caller confirms the approval', async () => {
    const recorder = await start(() =>
      jsonResponse({ transfer: { id: 'transfer-1' } }, 201)
    );

    const result = await callTool(client, 'create_transfer', {
      fromAccountId: 'account-1',
      toAccountId: 'account-2',
      amountMajor: DEFAULT_APPROVAL_THRESHOLD_MAJOR,
      approved: true,
    });

    expect(result.isError).toBe(false);
    expect(recorder.requests).toHaveLength(1);
  });

  it('gates a large expense too, and lets a small one through', async () => {
    const recorder = await start(() =>
      jsonResponse({ transaction: { id: 'tx-1' } }, 201)
    );

    const gated = await callTool(client, 'create_expense', {
      accountId: 'account-1',
      categoryId: 'cat-food',
      description: 'Rent',
      amountMajor: 500,
      date: '2024-12-01',
    });
    expect(gated.isError).toBe(true);
    expect(recorder.requests).toHaveLength(0);

    const small = await callTool(client, 'create_expense', {
      accountId: 'account-1',
      categoryId: 'cat-food',
      description: 'Coffee',
      amountMajor: 99.99,
      date: '2024-12-01',
    });
    expect(small.isError).toBe(false);
    expect(recorder.requests).toHaveLength(1);
  });

  it('mirrors the in-app autonomy policy threshold', () => {
    const amount = DEFAULT_APPROVAL_THRESHOLD_MAJOR;
    const below = amount - 0.01;

    expect(
      DEFAULT_AUTONOMY_POLICY.createTransfer.autoApprove({ amount: below })
    ).toBe(true);
    expect(DEFAULT_AUTONOMY_POLICY.createTransfer.autoApprove({ amount })).toBe(
      false
    );
    expect(requiresApproval(below)).toBe(false);
    expect(requiresApproval(amount)).toBe(true);
  });

  it('surfaces a 409 from the API as a tool error with the API message', async () => {
    await start(() =>
      apiErrorResponse(
        409,
        'IDEMPOTENCY_KEY_CONFLICT',
        'This idempotency key was used with a different request body'
      )
    );

    const result = await callTool(client, 'create_expense', {
      accountId: 'account-1',
      categoryId: 'cat-food',
      description: 'Coffee',
      amountMajor: 12.5,
      date: '2024-12-01',
      idempotencyKey: 'agent-retry-key-0001',
    });

    expect(result.isError).toBe(true);
    expect(result.text).toBe(
      'This idempotency key was used with a different request body'
    );
  });

  it('surfaces a 403 scope failure as a tool error with the API message', async () => {
    await start(() =>
      apiErrorResponse(
        403,
        'INSUFFICIENT_SCOPE',
        'Token is missing the write scope'
      )
    );

    const result = await callTool(client, 'create_expense', {
      accountId: 'account-1',
      categoryId: 'cat-food',
      description: 'Coffee',
      amountMajor: 12.5,
      date: '2024-12-01',
    });

    expect(result.isError).toBe(true);
    expect(result.text).toBe('Token is missing the write scope');
  });

  it('surfaces a 400 validation failure as a tool error with the API message', async () => {
    await start(() =>
      apiErrorResponse(400, 'VALIDATION_ERROR', 'accountId is required', {
        field: 'accountId',
      })
    );

    const result = await callTool(client, 'create_transfer', {
      fromAccountId: 'account-1',
      toAccountId: 'account-2',
      amountMajor: 10,
    });

    expect(result.isError).toBe(true);
    expect(result.text).toBe('accountId is required');
  });

  it('rejects an unknown argument before any request', async () => {
    const recorder = await start();

    const result = await callTool(client, 'create_expense', {
      accountId: 'account-1',
      categoryId: 'cat-food',
      description: 'Coffee',
      amountMajor: 1,
      date: '2024-12-01',
      ammount: 5,
    });

    expect(result.isError).toBe(true);
    expect(result.text).toContain('Unknown argument: ammount');
    expect(recorder.requests).toHaveLength(0);
  });

  it('reports an unknown tool as a protocol error', async () => {
    await start();

    await expect(
      client.callTool({ name: 'read_database', arguments: {} })
    ).rejects.toThrow(/Unknown tool: read_database/);
  });

  it('never prints the token in a tool result', async () => {
    await start();

    const ok = await callTool(client, 'list_accounts');
    expect(ok.text).not.toContain(TOKEN);

    const error = await callTool(client, 'get_balance', { query: 'nah' });
    expect(error.text).not.toContain(TOKEN);
  });
});

describe('fintec-mcp configuration', () => {
  it('reads FINTEC_API_URL and FINTEC_TOKEN from the environment', () => {
    const config = loadConfig({
      env: { FINTEC_API_URL: BASE_URL, FINTEC_TOKEN: `  ${TOKEN}  ` },
      homeDir: '/home/tester',
    });

    expect(config.apiUrl).toBe(BASE_URL);
    expect(config.token).toBe(TOKEN);
  });

  it('falls back to the local API url when FINTEC_API_URL is unset', () => {
    const config = loadConfig({
      env: { FINTEC_TOKEN: TOKEN },
      homeDir: '/home/tester',
    });

    expect(config.apiUrl).toBe('http://localhost:3000');
  });

  it('fails before any request when there is no token anywhere', async () => {
    const recorder = recordRequests(() => jsonResponse(ACCOUNTS));
    const unreadable = () => {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    };

    expect(() =>
      loadConfig({
        env: {},
        homeDir: '/home/tester',
        readTextFile: unreadable,
      })
    ).toThrow(FintecConfigError);

    expect(() =>
      createFintecServer({
        config: loadConfig({
          env: { FINTEC_API_URL: BASE_URL },
          homeDir: '/home/tester',
          readTextFile: unreadable,
        }),
        fetchImpl: recorder.fetchImpl,
      })
    ).toThrow(/FINTEC_TOKEN/);

    expect(recorder.requests).toHaveLength(0);
  });

  it('refuses a blank token file instead of calling the API unauthenticated', () => {
    expect(() =>
      loadConfig({
        env: {},
        homeDir: '/home/tester',
        readTextFile: () => '   \n',
      })
    ).toThrow(/empty/i);
  });
});
