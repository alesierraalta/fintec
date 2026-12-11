import type { OpenCaptureFile } from './capture';
import type { FetchLike } from './client';
import { FintecClient } from './client';
import { FintecConfigError, loadConfig } from './config';
import { createFintecTools, type FintecToolName } from './tools';

/**
 * The `fintec` CLI (spec T4 / S1, S3, S4).
 *
 * Same seven operations as the MCP server, over the same `/api/v1` surface and
 * the same tool definitions — it is the terminal front end, not a second
 * integration. `--json` prints the API payload untouched so the output can be
 * piped; without it each command prints a compact human line.
 *
 * The token comes from `FINTEC_TOKEN` or `~/.config/fintec/token` and is never
 * printed, not even inside an error.
 */

export interface CliDeps {
  env?: Record<string, string | undefined>;
  homeDir?: string;
  readTextFile?: (path: string) => string;
  openFile?: OpenCaptureFile;
  fetchImpl?: FetchLike;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

const USAGE = `fintec — FinTec from the terminal (structured JSON over /api/v1)

Usage:
  fintec accounts [--json]
  fintec balance <account name or id> [--json]
  fintec tx [--from <iso-date>] [--to <iso-date>] [--type <type>]... [--account <id>]...
            [--category <id>]... [-q <text>] [--page <n>] [--limit <n>] [--json]
  fintec expense --account <id> --category <id> --amount <major> --description <text>
                 --date <iso-date> [--type expense|income] [--currency <code>]
                 [--approve] [--idempotency-key <key>] [--json]
  fintec transfer --from <account id> --to <account id> --amount <major>
                  [--rate <exchange-rate>] [--description <text>] [--date <iso-date>]
                  [--approve] [--idempotency-key <key>] [--json]
  fintec pending [--kind purchase|payment|receipt] [--currency <code>]
                 [--page <n>] [--limit <n>] [--json]
  fintec capture <file> [--note <text>] [--source terminal|gmail|share]
                  [--mime-type <mime>] [--idempotency-key <key>] [--json]
  fintec taxes [--year <yyyy>] [--json]
  fintec igtf [--year <yyyy>] [--json]
  fintec islr [--year <yyyy>] [--json]

Options:
  --json              print the API payload as JSON instead of a summary
  --approve           confirm a write at or above the autonomy threshold
  --idempotency-key   replay a previous attempt instead of creating a new one
  -h, --help          show this help

Environment:
  FINTEC_TOKEN        personal access token (ftk_...). Falls back to ~/.config/fintec/token
  FINTEC_API_URL      base url of the FinTec API (default http://localhost:3000)`;

const EXIT_OK = 0;
const EXIT_RUNTIME_ERROR = 1;
const EXIT_USAGE_ERROR = 2;

const BOOLEAN_FLAGS = new Set(['json', 'help', 'approve']);
const NUMERIC_ARGUMENTS = new Set([
  'page',
  'limit',
  'amountMajor',
  'exchangeRate',
  'year',
]);

interface CommandSpec {
  tool: FintecToolName;
  /** Positional arguments this command requires, in order. */
  positionals: readonly string[];
  /** CLI flag name (without dashes) → tool argument name. */
  flags: Record<string, string>;
  /** Extra flag spellings that mean the same thing. */
  aliases?: Record<string, string>;
}

const COMMANDS: Record<string, CommandSpec> = {
  accounts: { tool: 'list_accounts', positionals: [], flags: {} },
  balance: {
    tool: 'get_balance',
    positionals: ['query'],
    flags: {},
  },
  tx: {
    tool: 'query_transactions',
    positionals: [],
    flags: {
      from: 'dateFrom',
      to: 'dateTo',
      type: 'type',
      account: 'accountId',
      category: 'categoryId',
      q: 'q',
      query: 'q',
      page: 'page',
      limit: 'limit',
    },
  },
  expense: {
    tool: 'create_expense',
    positionals: [],
    flags: {
      account: 'accountId',
      category: 'categoryId',
      amount: 'amountMajor',
      description: 'description',
      date: 'date',
      type: 'type',
      currency: 'currencyCode',
      approve: 'approved',
      'idempotency-key': 'idempotencyKey',
    },
  },
  transfer: {
    tool: 'create_transfer',
    positionals: [],
    flags: {
      from: 'fromAccountId',
      'from-account': 'fromAccountId',
      to: 'toAccountId',
      'to-account': 'toAccountId',
      amount: 'amountMajor',
      rate: 'exchangeRate',
      description: 'description',
      date: 'date',
      approve: 'approved',
      'idempotency-key': 'idempotencyKey',
    },
  },
  pending: {
    tool: 'list_pending',
    positionals: [],
    flags: {
      kind: 'kind',
      currency: 'currency',
      page: 'page',
      limit: 'limit',
    },
  },
  capture: {
    tool: 'capture_upload',
    positionals: ['path'],
    flags: {
      note: 'note',
      source: 'source',
      'mime-type': 'mimeType',
      'idempotency-key': 'idempotencyKey',
    },
  },
  taxes: {
    tool: 'get_tax_summary',
    positionals: [],
    flags: { year: 'year' },
  },
  igtf: {
    tool: 'get_igtf_estimate',
    positionals: [],
    flags: { year: 'year' },
  },
  islr: {
    tool: 'get_islr_estimate',
    positionals: [],
    flags: { year: 'year' },
  },
};

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

interface ParsedArgv {
  flags: Record<string, string | boolean | string[]>;
  positionals: string[];
}

function shortAlias(name: string): string {
  if (name === 'q') return 'q';
  if (name === 'd') return 'description';
  if (name === 'h') return 'help';
  return name;
}

function setFlag(
  flags: ParsedArgv['flags'],
  name: string,
  value: string | boolean
): void {
  const existing = flags[name];

  if (existing === undefined) {
    flags[name] = value;
    return;
  }

  if (Array.isArray(existing)) {
    existing.push(String(value));
    return;
  }

  flags[name] = [String(existing), String(value)];
}

function parseArgv(argv: readonly string[]): ParsedArgv {
  const parsed: ParsedArgv = { flags: {}, positionals: [] };

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];

    if (token === '--') {
      parsed.positionals.push(...argv.slice(index + 1));
      break;
    }

    if (!token.startsWith('-')) {
      parsed.positionals.push(token);
      continue;
    }

    const isLong = token.startsWith('--');
    const body = token.slice(isLong ? 2 : 1);
    expectContent(isLong, body);

    const equalsAt = body.indexOf('=');
    const rawName = equalsAt === -1 ? body : body.slice(0, equalsAt);
    const inlineValue = equalsAt === -1 ? undefined : body.slice(equalsAt + 1);
    const name = isLong ? rawName : shortAlias(rawName);

    if (BOOLEAN_FLAGS.has(name)) {
      if (inlineValue !== undefined) {
        throw new UsageError(`--${name} does not take a value`);
      }
      setFlag(parsed.flags, name, true);
      continue;
    }

    if (inlineValue !== undefined) {
      setFlag(parsed.flags, name, inlineValue);
      continue;
    }

    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new UsageError(`--${name} requires a value`);
    }

    setFlag(parsed.flags, name, next);
    index += 1;
  }

  return parsed;
}

function expectContent(isLong: boolean, body: string): void {
  if (body.length === 0) {
    throw new UsageError(
      isLong ? 'Missing flag name after --' : 'Missing flag name after -'
    );
  }
}

function toToolArguments(
  command: string,
  spec: CommandSpec,
  parsed: ParsedArgv
): Record<string, unknown> {
  const allowedFlags = new Set([
    ...Object.keys(spec.flags),
    ...Object.keys(spec.aliases ?? {}),
  ]);

  for (const name of Object.keys(parsed.flags)) {
    if (name === 'json' || name === 'help') continue;
    if (!allowedFlags.has(name)) {
      throw new UsageError(
        `Unknown option for ${command}: --${name}${usageHintFor(spec)}`
      );
    }
  }

  const positionals = parsed.positionals;
  if (positionals.length > spec.positionals.length) {
    const extra = positionals.slice(spec.positionals.length).join(' ');
    throw new UsageError(`Unexpected argument for ${command}: ${extra}`);
  }

  if (positionals.length < spec.positionals.length) {
    throw new UsageError(requiredPositionalMessage(command, spec));
  }

  const args: Record<string, unknown> = {};

  spec.positionals.forEach((argument, index) => {
    args[argument] = positionals[index];
  });

  for (const [flagName, value] of Object.entries(parsed.flags)) {
    const argument = spec.aliases?.[flagName] ?? spec.flags[flagName];
    if (!argument) continue;

    if (argument === 'approved') {
      args[argument] = true;
      continue;
    }

    if (NUMERIC_ARGUMENTS.has(argument) && !Array.isArray(value)) {
      const numeric = Number(value);
      if (!Number.isFinite(numeric)) {
        throw new UsageError(`--${flagName} must be a number`);
      }
      args[argument] = numeric;
      continue;
    }

    args[argument] = value;
  }

  return args;
}

function usageHintFor(spec: CommandSpec): string {
  const flags = Object.keys(spec.flags)
    .filter((name) => name !== 'approve' && name !== 'idempotency-key')
    .map((name) => `--${name}`);
  return flags.length ? `. Available: ${flags.join(', ')}` : '';
}

function requiredPositionalMessage(command: string, spec: CommandSpec): string {
  if (command === 'balance') return 'balance requires an account name or id';
  if (command === 'capture') return 'capture requires a file path';
  return `${command} requires: ${spec.positionals.join(', ')}`;
}

function formatAccounts(data: unknown): string {
  const accounts = readArray(data, 'accounts');
  if (accounts.length === 0) return 'No accounts.';

  return accounts
    .map((account) => {
      const name = readString(account, 'name');
      const currency = readString(account, 'currencyCode');
      const balance = readNumber(account, 'balance');
      const id = readString(account, 'id');
      return `${name}  ${balance} ${currency}  (${id})`;
    })
    .join('\n');
}

function formatTransactions(data: unknown): string {
  const transactions = readArray(data, 'transactions');
  if (transactions.length === 0) return 'No transactions match those filters.';

  return transactions
    .map((transaction) => {
      const date = readString(transaction, 'date');
      const type = readString(transaction, 'type');
      const amount = readNumber(transaction, 'amount');
      const currency = readString(transaction, 'currencyCode');
      const description = readString(transaction, 'description');
      return `${date}  ${type.padEnd(12)}  ${amount} ${currency}  ${description}`;
    })
    .join('\n');
}

function formatPending(data: unknown): string {
  const items = readArray(data, 'items');
  if (items.length === 0) return 'Nothing is waiting for confirmation.';

  return items
    .map((item) => {
      const kind = readString(item, 'kind');
      const name = readString(item, 'name');
      const id = readString(item, 'id');
      return `${kind.padEnd(8)}  ${name}  (${id})`;
    })
    .join('\n');
}

function formatTaxSummary(data: unknown): string {
  const summary = readObject(data);
  const year = readNumber(summary, 'year');
  const currency = readString(summary, 'baseCurrencyCode');
  const totals = readObject(summary.totals);

  if (summary.hasData !== true) {
    return `${year}: no hay cargos en «Impuestos» ni «Comisiones bancarias».`;
  }

  const categories = readArray(summary, 'categories')
    .map(
      (category) =>
        `${readString(category, 'category')} ${readNumber(category, 'base')} ${currency}`
    )
    .join('  ·  ');

  return `${year}: ${categories}  ·  total ${readNumber(totals, 'base')} ${currency}`;
}

function formatIgtfEstimate(data: unknown): string {
  const payload = readObject(data);
  const estimate = readObject(payload.estimate);
  const currency = readString(payload, 'baseCurrencyCode');

  if (payload.hasData !== true) {
    return `${readString(payload, 'year')}: no hay pagos en divisas que causen IGTF.`;
  }

  const rules = readObject(payload.rules);
  return `${readString(payload, 'year')}: base ${readNumber(estimate, 'base')} ${currency} × ${readNumber(rules, 'ratePercent')}% = ${readNumber(estimate, 'igtf')} ${currency} (${readNumber(estimate, 'paymentCount')} pagos) — estimación`;
}

/** Art. 80 verdict of the API, in the user's language. */
const FILING_VERDICT_TEXT: Record<string, string> = {
  must_file: 'sí',
  may_need_to_file: 'posiblemente (depende de tus costos)',
  not_required: 'no',
};

function formatIslrEstimate(data: unknown): string {
  const payload = readObject(data);
  const estimate = readObject(payload.estimate);
  const income = readObject(payload.income);

  if (payload.hasData !== true) {
    return `${readString(payload, 'year')}: no hay ingresos registrados para estimar el ISLR.`;
  }

  const verdict =
    FILING_VERDICT_TEXT[readString(estimate, 'filingVerdict')] ??
    'no determinado';
  const missing = readNumber(income, 'missingRateCount');
  const caveat =
    typeof missing === 'number' && missing > 0
      ? `  (${missing} ingreso(s) sin tasa, excluidos)`
      : '';

  return `${readString(payload, 'year')}: ISLR estimado ${formatMinorVes(readNumber(estimate, 'impuestoAPagarVesMinor'))} VES sobre ${formatMinorVes(readNumber(income, 'totalVesMinor'))} VES de ingresos · declarar: ${verdict}${caveat} — estimación`;
}

/** Integer minor units to a decimal bolívar string, without floats. */
function formatMinorVes(value: number | string): string {
  const minor = typeof value === 'number' ? Math.trunc(value) : 0;
  const negative = minor < 0;
  const absolute = Math.abs(minor);
  const whole = Math.trunc(absolute / 100);
  const fraction = absolute % 100;

  return `${negative ? '-' : ''}${whole},${String(fraction).padStart(2, '0')}`;
}

function readObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}

function readArray(
  value: unknown,
  key: string
): Array<Record<string, unknown>> {
  const items = readObject(value)[key];
  return Array.isArray(items)
    ? items.filter(
        (item): item is Record<string, unknown> =>
          item !== null && typeof item === 'object'
      )
    : [];
}

function readString(value: unknown, key: string): string {
  const raw = readObject(value)[key];
  return typeof raw === 'string' ? raw : '';
}

function readNumber(value: unknown, key: string): number | string {
  const raw = readObject(value)[key];
  return typeof raw === 'number' ? raw : '';
}

function formatData(command: string, data: unknown): string {
  switch (command) {
    case 'accounts':
      return formatAccounts(data);
    case 'balance': {
      const account = readObject(readObject(data).account);
      return `${readString(account, 'name')}: ${readNumber(account, 'balance')} ${readString(account, 'currencyCode')}  (${readString(account, 'id')})`;
    }
    case 'tx':
      return formatTransactions(data);
    case 'pending':
      return formatPending(data);
    case 'expense': {
      const transaction = readObject(readObject(data).transaction);
      return `expense recorded: ${readString(transaction, 'id')}  ${readNumber(transaction, 'amount')} ${readString(transaction, 'currencyCode')}  ${readString(transaction, 'date')}`;
    }
    case 'transfer': {
      const transfer = readObject(readObject(data).transfer);
      return `transfer recorded: ${readString(transfer, 'id')}  ${readNumber(transfer, 'amount')} ${readString(transfer, 'currencyCode')}`;
    }
    case 'capture': {
      const capture = readObject(readObject(data).capture ?? data);
      return `capture stored: ${readString(capture, 'id')}  ${readString(capture, 'kind')}`;
    }
    case 'taxes':
      return formatTaxSummary(data);
    case 'igtf':
      return formatIgtfEstimate(data);
    case 'islr':
      return formatIslrEstimate(data);
    default:
      return JSON.stringify(data, null, 2);
  }
}

/**
 * Runs one CLI invocation and returns its exit code: 0 success, 1 runtime
 * failure (missing token, API error), 2 usage error.
 */
export async function runCli(
  argv: readonly string[],
  deps: CliDeps = {}
): Promise<number> {
  const stdout =
    deps.stdout ??
    ((line: string) => {
      process.stdout.write(`${line}\n`);
    });
  const stderr =
    deps.stderr ??
    ((line: string) => {
      process.stderr.write(`${line}\n`);
    });

  let spec: CommandSpec;
  let command: string;
  let parsed: ParsedArgv;
  let toolArguments: Record<string, unknown>;

  try {
    const [rawCommand, ...rest] = argv;

    if (!rawCommand) {
      stderr(USAGE);
      return EXIT_USAGE_ERROR;
    }

    if (
      rawCommand === '--help' ||
      rawCommand === '-h' ||
      rawCommand === 'help'
    ) {
      stdout(USAGE);
      return EXIT_OK;
    }

    const commandSpec = COMMANDS[rawCommand];
    if (!commandSpec) {
      throw new UsageError(`Unknown command: ${rawCommand}`);
    }

    command = rawCommand;
    spec = commandSpec;
    parsed = parseArgv(rest);

    if (parsed.flags.help === true) {
      stdout(USAGE);
      return EXIT_OK;
    }

    toolArguments = toToolArguments(command, spec, parsed);
  } catch (error) {
    if (error instanceof UsageError) {
      stderr(`fintec: ${error.message}`);
      stderr(USAGE);
      return EXIT_USAGE_ERROR;
    }
    throw error;
  }

  let client: FintecClient;
  try {
    const config = loadConfig({
      env: deps.env,
      homeDir: deps.homeDir,
      readTextFile: deps.readTextFile,
    });

    client = new FintecClient({
      apiUrl: config.apiUrl,
      token: config.token,
      fetchImpl: deps.fetchImpl,
    });
  } catch (error) {
    if (error instanceof FintecConfigError) {
      stderr(`fintec: ${error.message}`);
      return EXIT_RUNTIME_ERROR;
    }
    throw error;
  }

  const tool = createFintecTools({ client, openFile: deps.openFile }).find(
    (candidate) => candidate.name === spec.tool
  );

  if (!tool) {
    stderr(`fintec: tool ${spec.tool} is not available`);
    return EXIT_RUNTIME_ERROR;
  }

  try {
    const data = await tool.run(toolArguments);
    stdout(
      parsed.flags.json === true
        ? JSON.stringify(data, null, 2)
        : formatData(command, data)
    );
    return EXIT_OK;
  } catch (error) {
    stderr(
      `fintec: ${error instanceof Error && error.message ? error.message : String(error)}`
    );
    return EXIT_RUNTIME_ERROR;
  }
}

/** Entry point for `bin/fintec.js`. */
export async function main(argv = process.argv.slice(2)): Promise<void> {
  process.exitCode = await runCli(argv);
}

export { USAGE };
