/**
 * The `fintec` CLI (spec T4 / S1, S3, S4).
 *
 * `runCli` is driven directly with an injected environment, home directory and
 * `fetch`, so each assertion is about the command's real HTTP effect, its exit
 * code and what it prints — including that it never prints the token.
 */
import {
  BASE_URL,
  TOKEN,
  apiErrorResponse,
  jsonResponse,
  recordRequests,
} from './support/harness';

import type { OpenCaptureFile } from '@/mcp/src/capture';
import { runCli } from '@/mcp/src/cli';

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

interface CliRun {
  code: number;
  stdout: string;
  stderr: string;
}

describe('fintec CLI', () => {
  function createRunner(
    options: {
      handler?: Parameters<typeof recordRequests>[0];
      env?: Record<string, string | undefined>;
      homeDir?: string;
      readTextFile?: (path: string) => string;
      openFile?: OpenCaptureFile;
    } = {}
  ) {
    const recorder = recordRequests(
      options.handler ?? (() => jsonResponse(ACCOUNTS))
    );

    async function run(argv: readonly string[]): Promise<CliRun> {
      const out: string[] = [];
      const err: string[] = [];

      const code = await runCli(argv, {
        env: options.env ?? {
          FINTEC_API_URL: BASE_URL,
          FINTEC_TOKEN: TOKEN,
        },
        homeDir: options.homeDir ?? '/home/tester',
        readTextFile: options.readTextFile,
        openFile: options.openFile,
        fetchImpl: recorder.fetchImpl,
        stdout: (line) => out.push(line),
        stderr: (line) => err.push(line),
      });

      return { code, stdout: out.join('\n'), stderr: err.join('\n') };
    }

    return { run, requests: recorder.requests };
  }

  it('prints the accounts as JSON with --json', async () => {
    const { run, requests } = createRunner();

    const result = await run(['accounts', '--json']);

    expect(result.code).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0].method).toBe('GET');
    expect(new URL(requests[0].url).pathname).toBe('/api/v1/accounts');
    expect(requests[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(result.stdout)).toEqual(ACCOUNTS);
  });

  it('prints a readable account list without --json', async () => {
    const { run } = createRunner();

    const result = await run(['accounts']);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('Wallet');
    expect(result.stdout).toContain('123.45');
    expect(result.stdout).not.toContain(TOKEN);
  });

  it('reads the token from ~/.config/fintec/token when the env is empty', async () => {
    const readPaths: string[] = [];
    const { run, requests } = createRunner({
      env: { FINTEC_API_URL: BASE_URL },
      homeDir: '/home/tester',
      readTextFile: (path) => {
        readPaths.push(path);
        return `${TOKEN}\n`;
      },
    });

    const result = await run(['accounts', '--json']);

    expect(result.code).toBe(0);
    expect(readPaths).toEqual(['/home/tester/.config/fintec/token']);
    expect(requests[0].headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('fails with a non-zero exit before any request when there is no token', async () => {
    const { run, requests } = createRunner({
      env: { FINTEC_API_URL: BASE_URL },
      readTextFile: () => {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      },
    });

    const result = await run(['accounts', '--json']);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('FINTEC_TOKEN');
    expect(requests).toHaveLength(0);
  });

  it('asks for an account balance by name and by id', async () => {
    const { run, requests } = createRunner();

    const byName = await run(['balance', 'Ahorros', '--json']);
    expect(byName.code).toBe(0);
    expect(JSON.parse(byName.stdout).account.id).toBe('account-2');

    const byId = await run(['balance', 'account-1', '--json']);
    expect(byId.code).toBe(0);
    expect(JSON.parse(byId.stdout).account.name).toBe('Wallet');

    expect(requests).toHaveLength(2);
    expect(new URL(requests[0].url).pathname).toBe('/api/v1/accounts');
  });

  it('maps the tx flags onto the transaction query', async () => {
    const { run, requests } = createRunner({
      handler: () => jsonResponse({ transactions: [], count: 0 }),
    });

    const result = await run([
      'tx',
      '--from',
      '2024-12-01',
      '--to',
      '2024-12-31',
      '--type',
      'expense',
      '--account',
      'account-1',
      '-q',
      'coffee',
      '--page',
      '2',
      '--limit',
      '5',
      '--json',
    ]);

    expect(result.code).toBe(0);
    const url = new URL(requests[0].url);
    expect(url.pathname).toBe('/api/v1/transactions');
    expect(url.searchParams.get('dateFrom')).toBe('2024-12-01');
    expect(url.searchParams.get('dateTo')).toBe('2024-12-31');
    expect(url.searchParams.get('type')).toBe('expense');
    expect(url.searchParams.get('accountId')).toBe('account-1');
    expect(url.searchParams.get('q')).toBe('coffee');
    expect(url.searchParams.get('page')).toBe('2');
    expect(url.searchParams.get('limit')).toBe('5');
  });

  it('creates an expense and prints the created transaction', async () => {
    const { run, requests } = createRunner({
      handler: () =>
        jsonResponse({ transaction: { id: 'tx-1', amount: 12.5 } }, 201),
    });

    const result = await run([
      'expense',
      '--account',
      'account-1',
      '--category',
      'cat-food',
      '--amount',
      '12.5',
      '--description',
      'Coffee',
      '--date',
      '2024-12-01',
      '--json',
    ]);

    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({
      transaction: { id: 'tx-1', amount: 12.5 },
    });

    const request = requests[0];
    expect(request.method).toBe('POST');
    expect(new URL(request.url).pathname).toBe('/api/v1/expenses');
    expect(request.headers['idempotency-key']).toMatch(UUID_V4);
    expect(request.json).toEqual({
      accountId: 'account-1',
      categoryId: 'cat-food',
      amountMajor: 12.5,
      description: 'Coffee',
      date: '2024-12-01',
      type: 'expense',
    });
  });

  it('stops an expense above the autonomy threshold until --approve is passed', async () => {
    const { run, requests } = createRunner({
      handler: () => jsonResponse({ transaction: { id: 'tx-1' } }, 201),
    });

    const base = [
      'expense',
      '--account',
      'account-1',
      '--category',
      'cat-food',
      '--amount',
      '250',
      '--description',
      'Rent',
      '--date',
      '2024-12-01',
    ];

    const blocked = await run(base);
    expect(blocked.code).toBe(1);
    expect(blocked.stderr).toContain('Approval required');
    expect(requests).toHaveLength(0);

    const approved = await run([...base, '--approve', '--json']);
    expect(approved.code).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0].json).toMatchObject({ amountMajor: 250 });
  });

  it('creates a transfer, accepting --from/--to as account aliases', async () => {
    const { run, requests } = createRunner({
      handler: () => jsonResponse({ transfer: { id: 'transfer-1' } }, 201),
    });

    const result = await run([
      'transfer',
      '--from',
      'account-1',
      '--to',
      'account-2',
      '--amount',
      '40',
      '--rate',
      '36.5',
      '--description',
      'Move to savings',
      '--date',
      '2024-12-01',
      '--json',
    ]);

    expect(result.code).toBe(0);
    const request = requests[0];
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

  it('replays a supplied --idempotency-key', async () => {
    const { run, requests } = createRunner({
      handler: () => jsonResponse({ transaction: { id: 'tx-1' } }, 201),
    });

    const result = await run([
      'expense',
      '--account',
      'account-1',
      '--category',
      'cat-food',
      '--amount',
      '12.5',
      '--description',
      'Coffee',
      '--date',
      '2024-12-01',
      '--idempotency-key',
      'cli-retry-key-0001',
      '--json',
    ]);

    expect(result.code).toBe(0);
    expect(requests[0].headers['idempotency-key']).toBe('cli-retry-key-0001');
  });

  it('lists the pending inbox with its filters', async () => {
    const { run, requests } = createRunner({
      handler: () => jsonResponse({ items: [], count: 0 }),
    });

    const result = await run([
      'pending',
      '--kind',
      'receipt',
      '--currency',
      'USD',
      '--json',
    ]);

    expect(result.code).toBe(0);
    const url = new URL(requests[0].url);
    expect(url.pathname).toBe('/api/v1/pending');
    expect(url.searchParams.get('kind')).toBe('receipt');
    expect(url.searchParams.get('currency')).toBe('USD');
  });

  it('uploads a capture file as multipart', async () => {
    const openFile: OpenCaptureFile = async (_path, mimeType) =>
      new Blob(['bytes'], { type: mimeType });
    const { run, requests } = createRunner({
      handler: () => jsonResponse({ capture: { id: 'capture-1' } }, 201),
      openFile,
    });

    const result = await run([
      'capture',
      '/tmp/receipt.png',
      '--note',
      'mercado',
      '--json',
    ]);

    expect(result.code).toBe(0);
    const request = requests[0];
    expect(new URL(request.url).pathname).toBe('/api/v1/captures');
    expect(request.headers['idempotency-key']).toMatch(UUID_V4);
    expect(request.form!.get('image')).toBeInstanceOf(Blob);
    expect((request.form!.get('image') as File).type).toBe('image/png');
    expect(request.form!.get('note')).toBe('mercado');
  });

  it('exits non-zero with the API message on a failed command', async () => {
    const { run } = createRunner({
      handler: () =>
        apiErrorResponse(
          403,
          'INSUFFICIENT_SCOPE',
          'Token is missing the write scope'
        ),
    });

    const result = await run(['accounts', '--json']);

    expect(result.code).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Token is missing the write scope');
    expect(result.stderr).not.toContain(TOKEN);
  });

  it('rejects an unknown command with a usage error and no request', async () => {
    const { run, requests } = createRunner();

    const result = await run(['sql', 'select * from accounts']);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('Unknown command: sql');
    expect(requests).toHaveLength(0);
  });

  it('prints usage for --help and touches no network', async () => {
    const { run, requests } = createRunner();

    const result = await run(['--help']);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain('fintec');
    expect(result.stdout).toContain('accounts');
    expect(result.stdout).toContain('FINTEC_TOKEN');
    expect(result.stdout).not.toContain(TOKEN);
    expect(requests).toHaveLength(0);
  });

  it('requires a query for balance', async () => {
    const { run, requests } = createRunner();

    const result = await run(['balance']);

    expect(result.code).toBe(2);
    expect(result.stderr).toContain('balance requires an account name or id');
    expect(requests).toHaveLength(0);
  });
});
