import { basename } from 'node:path';

import {
  InvalidArgumentError,
  assertKnownArguments,
  optionalBoolean,
  optionalInteger,
  optionalPositiveNumber,
  optionalString,
  optionalStringList,
  readArguments,
  requiredPositiveNumber,
  requiredString,
  type RawArguments,
} from './args';
import { assertWithinAutonomy } from './approval';
import {
  buildCaptureForm,
  defaultOpenCaptureFile,
  detectCaptureTarget,
  toDataUrl,
  type CaptureField,
  type OpenCaptureFile,
} from './capture';
import type { FintecClient, QueryParams } from './client';
import { resolveIdempotencyKey } from './idempotency';

/**
 * The twelve tools of `fintec-mcp` (spec T4 / S1, S3, S4; T5 / S8).
 *
 * One definition per operation, used by BOTH surfaces: the MCP server registers
 * them, and the `fintec` CLI turns a subcommand into the same argument object
 * and calls the same `run`. That is what keeps `fintec tx` and the
 * `query_transactions` tool from drifting apart.
 *
 * Each tool is a thin call over `/api/v1` — no Supabase, no SQL, no display
 * text parsing (spec S5). Every tax tool is read-only and carries the API's
 * estimate notice together with the base and the rules it used.
 */

export type FintecToolName =
  | 'list_accounts'
  | 'get_balance'
  | 'query_transactions'
  | 'create_expense'
  | 'create_transfer'
  | 'capture_upload'
  | 'list_pending'
  | 'get_tax_summary'
  | 'get_igtf_estimate'
  | 'get_islr_estimate'
  | 'get_fixed_expenses'
  | 'save_fixed_expense';

export interface JsonSchema {
  type: 'object';
  properties: Record<string, unknown>;
  required?: string[];
  additionalProperties: boolean;
  description?: string;
}

export interface FintecTool {
  name: FintecToolName;
  description: string;
  inputSchema: JsonSchema;
  run: (rawArguments: unknown) => Promise<unknown>;
}

export interface FintecToolContext {
  client: FintecClient;
  /** Injected in tests; defaults to `openAsBlob` on the real path. */
  openFile?: OpenCaptureFile;
}

export interface AccountSummary {
  id: string;
  name: string;
  currencyCode: string;
  balanceMinor: number;
  balance: number;
}

interface AccountsPayload {
  accounts: AccountSummary[];
  count: number;
}

const PENDING_KINDS = ['purchase', 'payment', 'receipt'] as const;
const CAPTURE_SOURCES = ['terminal', 'gmail', 'share'] as const;

const TAX_YEAR_PROPERTY = {
  type: 'integer',
  description:
    'Fiscal year of the estimate (January–December), e.g. 2026. Omitted: the current year, the API default.',
} as const;

/** A four-digit fiscal year, the only shape the API accepts. */
const TAX_YEAR_RANGE = { min: 1000, max: 9999 } as const;

const IDEMPOTENCY_PROPERTY = {
  type: 'string',
  description:
    'Reuse the key of a previous attempt to replay its response instead of creating a second movement. Omitted: a fresh UUID v4 is generated.',
} as const;

const APPROVED_PROPERTY = {
  type: 'boolean',
  description:
    'Set to true only after the user approved this write. Required at or above the autonomy threshold (100 major units).',
} as const;

function stringProperty(
  description: string,
  extra: Record<string, unknown> = {}
): Record<string, unknown> {
  return { type: 'string', description, ...extra };
}

function numberProperty(description: string): Record<string, unknown> {
  return { type: 'number', description };
}

function resolveAccount(
  accounts: readonly AccountSummary[],
  query: string
): { query: string; matchedBy: 'id' | 'name'; account: AccountSummary } {
  const byId = accounts.find((account) => account.id === query);
  if (byId) return { query, matchedBy: 'id', account: byId };

  const lowered = query.toLowerCase();
  const exact = accounts.filter(
    (account) => account.name.trim().toLowerCase() === lowered
  );

  if (exact.length === 1) {
    return { query, matchedBy: 'name', account: exact[0] };
  }
  if (exact.length > 1) {
    throw new InvalidArgumentError(
      `Ambiguous account: ${exact.length} accounts are named "${query}". Use one of these ids: ${exact.map((account) => account.id).join(', ')}`
    );
  }

  const partial = accounts.filter((account) =>
    account.name.toLowerCase().includes(lowered)
  );

  if (partial.length === 1) {
    return { query, matchedBy: 'name', account: partial[0] };
  }
  if (partial.length > 1) {
    throw new InvalidArgumentError(
      `Ambiguous account: "${query}" matches ${partial
        .map((account) => `${account.name} (${account.id})`)
        .join(', ')}`
    );
  }

  const known = accounts.length
    ? accounts.map((account) => account.name).join(', ')
    : 'none';

  throw new InvalidArgumentError(
    `Account not found: ${query}. Available accounts: ${known}`
  );
}

function capturePatch(
  args: RawArguments,
  options: { note?: string; source?: string }
): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (options.note) payload.note = options.note;
  if (options.source) payload.source = options.source;
  return payload;
}

export function createFintecTools(context: FintecToolContext): FintecTool[] {
  const { client } = context;
  const openFile = context.openFile ?? defaultOpenCaptureFile;

  return [
    {
      name: 'list_accounts',
      description:
        "List the user's own active accounts with their balances (minor and major units). Start here to learn account ids.",
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      run: async (rawArguments) => {
        const args = readArguments(rawArguments);
        assertKnownArguments(args, []);
        return client.get<AccountsPayload>('/api/v1/accounts');
      },
    },
    {
      name: 'get_balance',
      description:
        'Answer "how much do I have in X?" for one account, matched by name or id. The balance is in the account currency; no conversion is ever guessed.',
      inputSchema: {
        type: 'object',
        properties: {
          query: stringProperty(
            'Account name (case-insensitive, partial allowed) or exact account id.'
          ),
        },
        required: ['query'],
        additionalProperties: false,
      },
      run: async (rawArguments) => {
        const args = readArguments(rawArguments);
        assertKnownArguments(args, ['query']);
        const query = requiredString(args, 'query', { maxLength: 200 });

        const payload = await client.get<AccountsPayload>('/api/v1/accounts');
        const { matchedBy, account } = resolveAccount(
          payload.accounts ?? [],
          query
        );

        return { query, matchedBy, account };
      },
    },
    {
      name: 'query_transactions',
      description:
        'Query movements with the documented filters (date range, type, account, category, free text) and a bounded page. Read-only.',
      inputSchema: {
        type: 'object',
        properties: {
          dateFrom: stringProperty('ISO date, inclusive lower bound.'),
          dateTo: stringProperty('ISO date, inclusive upper bound.'),
          type: {
            description:
              'One type or a list: income, expense, transfer_out, transfer_in.',
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } },
            ],
          },
          accountId: {
            description: 'One account id or a list of account ids.',
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } },
            ],
          },
          categoryId: {
            description: 'One category id or a list of category ids.',
            oneOf: [
              { type: 'string' },
              { type: 'array', items: { type: 'string' } },
            ],
          },
          q: stringProperty('Free-text search over descriptions.'),
          page: { type: 'integer', minimum: 1, description: '1-based page.' },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 200,
            description: 'Page size, capped at 200 by the API.',
          },
        },
        additionalProperties: false,
      },
      run: async (rawArguments) => {
        const args = readArguments(rawArguments);
        assertKnownArguments(args, [
          'dateFrom',
          'dateTo',
          'type',
          'accountId',
          'categoryId',
          'q',
          'page',
          'limit',
        ]);

        const query: QueryParams = {
          dateFrom: optionalString(args, 'dateFrom', { maxLength: 40 }),
          dateTo: optionalString(args, 'dateTo', { maxLength: 40 }),
          type: optionalStringList(args, 'type'),
          accountId: optionalStringList(args, 'accountId'),
          categoryId: optionalStringList(args, 'categoryId'),
          q: optionalString(args, 'q', { maxLength: 200 }),
          page: optionalInteger(args, 'page', { min: 1 }),
          limit: optionalInteger(args, 'limit', { min: 1, max: 200 }),
        };

        return client.get('/api/v1/transactions', query);
      },
    },
    {
      name: 'create_expense',
      description:
        'Record an expense (or income) on one account. Money leaves the account immediately, so an amount at or above the autonomy threshold must be approved by the user first.',
      inputSchema: {
        type: 'object',
        properties: {
          accountId: stringProperty('Account id from list_accounts.'),
          categoryId: stringProperty('Category id for the movement.'),
          description: stringProperty('What the money was for.', {
            maxLength: 500,
          }),
          amountMajor: numberProperty(
            'Amount in major units of the account currency, e.g. 12.5.'
          ),
          date: stringProperty('ISO date of the movement.'),
          type: stringProperty('expense (default) or income.', {
            enum: ['expense', 'income'],
          }),
          currencyCode: stringProperty(
            'Optional guard: the API rejects it when it differs from the account currency.'
          ),
          idempotencyKey: IDEMPOTENCY_PROPERTY,
          approved: APPROVED_PROPERTY,
        },
        required: [
          'accountId',
          'categoryId',
          'description',
          'amountMajor',
          'date',
        ],
        additionalProperties: false,
      },
      run: async (rawArguments) => {
        const args = readArguments(rawArguments);
        assertKnownArguments(args, [
          'accountId',
          'categoryId',
          'description',
          'amountMajor',
          'date',
          'type',
          'currencyCode',
          'idempotencyKey',
          'approved',
        ]);

        const accountId = requiredString(args, 'accountId');
        const categoryId = requiredString(args, 'categoryId');
        const description = requiredString(args, 'description', {
          maxLength: 500,
        });
        const amountMajor = requiredPositiveNumber(args, 'amountMajor');
        const date = requiredString(args, 'date', { maxLength: 40 });
        const currencyCode = optionalString(
          args,
          'currencyCode'
        )?.toUpperCase();
        const approved = optionalBoolean(args, 'approved') ?? false;

        const type = optionalString(args, 'type') ?? 'expense';
        if (type !== 'expense' && type !== 'income') {
          throw new InvalidArgumentError('type must be "expense" or "income"');
        }

        assertWithinAutonomy({
          actionType: 'create_expense',
          amountMajor,
          approved,
        });

        const body: Record<string, unknown> = {
          accountId,
          categoryId,
          description,
          amountMajor,
          date,
          type,
        };
        if (currencyCode) body.currencyCode = currencyCode;

        return client.post('/api/v1/expenses', {
          body,
          idempotencyKey: resolveIdempotencyKey(
            optionalString(args, 'idempotencyKey')
          ),
        });
      },
    },
    {
      name: 'create_transfer',
      description:
        "Move money between two of the user's OWN accounts. Never use it to pay a third party — that is an expense. A cross-currency transfer needs an explicit positive exchangeRate; an amount at or above the autonomy threshold must be approved by the user first.",
      inputSchema: {
        type: 'object',
        properties: {
          fromAccountId: stringProperty('Source account id.'),
          toAccountId: stringProperty('Destination account id.'),
          amountMajor: numberProperty(
            'Amount in major units of the SOURCE account currency.'
          ),
          exchangeRate: numberProperty(
            'Required and positive when the currencies differ; rejected otherwise.'
          ),
          description: stringProperty('Optional note.', { maxLength: 500 }),
          date: stringProperty('ISO date of the transfer.'),
          idempotencyKey: IDEMPOTENCY_PROPERTY,
          approved: APPROVED_PROPERTY,
        },
        required: ['fromAccountId', 'toAccountId', 'amountMajor'],
        additionalProperties: false,
      },
      run: async (rawArguments) => {
        const args = readArguments(rawArguments);
        assertKnownArguments(args, [
          'fromAccountId',
          'toAccountId',
          'amountMajor',
          'exchangeRate',
          'description',
          'date',
          'idempotencyKey',
          'approved',
        ]);

        const fromAccountId = requiredString(args, 'fromAccountId');
        const toAccountId = requiredString(args, 'toAccountId');
        const amountMajor = requiredPositiveNumber(args, 'amountMajor');
        const exchangeRate = optionalPositiveNumber(args, 'exchangeRate');
        const description = optionalString(args, 'description', {
          maxLength: 500,
        });
        const date = optionalString(args, 'date', { maxLength: 40 });
        const approved = optionalBoolean(args, 'approved') ?? false;

        assertWithinAutonomy({
          actionType: 'create_transfer',
          amountMajor,
          approved,
        });

        const body: Record<string, unknown> = {
          fromAccountId,
          toAccountId,
          amountMajor,
        };
        if (exchangeRate !== undefined) body.exchangeRate = exchangeRate;
        if (description !== undefined) body.description = description;
        if (date !== undefined) body.date = date;

        return client.post('/api/v1/transfers', {
          body,
          idempotencyKey: resolveIdempotencyKey(
            optionalString(args, 'idempotencyKey')
          ),
        });
      },
    },
    {
      name: 'capture_upload',
      description:
        'Send a screenshot, an audio note or a text note to the capture inbox. Nothing is written to the ledger here: the items become pending and are confirmed in the app. Send exactly one of path, base64 or text.',
      inputSchema: {
        type: 'object',
        properties: {
          path: stringProperty(
            'Absolute path of an image or audio file to upload as multipart.'
          ),
          base64: stringProperty(
            'Base64 bytes (or a data URL) to upload as JSON; mimeType is required with it.'
          ),
          mimeType: stringProperty(
            'Content type, e.g. image/png or audio/mp4. Required with base64, optional with path.'
          ),
          text: stringProperty('A text note instead of media.', {
            maxLength: 4000,
          }),
          note: stringProperty('Optional context for the extraction.', {
            maxLength: 4000,
          }),
          source: stringProperty('Where it came from.', {
            enum: [...CAPTURE_SOURCES],
          }),
          idempotencyKey: IDEMPOTENCY_PROPERTY,
        },
        additionalProperties: false,
      },
      run: async (rawArguments) => {
        const args = readArguments(rawArguments);
        assertKnownArguments(args, [
          'path',
          'base64',
          'mimeType',
          'text',
          'note',
          'source',
          'idempotencyKey',
        ]);

        const path = optionalString(args, 'path');
        const base64 = optionalString(args, 'base64');
        const text = optionalString(args, 'text', { maxLength: 4000 });
        const note = optionalString(args, 'note', { maxLength: 4000 });
        const source = optionalString(args, 'source');
        const mimeTypeOverride = optionalString(args, 'mimeType');

        if (
          source !== undefined &&
          !(CAPTURE_SOURCES as readonly string[]).includes(source)
        ) {
          throw new InvalidArgumentError(
            `source must be one of: ${CAPTURE_SOURCES.join(', ')}`
          );
        }

        const provided = [
          path ? 'path' : null,
          base64 ? 'base64' : null,
          text ? 'text' : null,
        ].filter((field): field is string => field !== null);

        if (provided.length !== 1) {
          throw new InvalidArgumentError(
            'Send exactly one of path, base64 or text'
          );
        }

        const idempotencyKey = resolveIdempotencyKey(
          optionalString(args, 'idempotencyKey')
        );

        if (path) {
          const target = detectCaptureTarget(path, mimeTypeOverride);
          const blob = await openFile(path, target.mimeType);

          return client.post('/api/v1/captures', {
            form: buildCaptureForm({
              blob,
              filename: basename(path),
              field: target.field,
              note,
              source,
            }),
            idempotencyKey,
          });
        }

        if (base64) {
          if (!mimeTypeOverride) {
            throw new InvalidArgumentError(
              'mimeType is required with base64 (e.g. image/png)'
            );
          }

          const target = detectCaptureTarget('', mimeTypeOverride);
          const field: CaptureField = target.field;

          return client.post('/api/v1/captures', {
            body: {
              [field]: toDataUrl(base64, target.mimeType),
              ...capturePatch(args, { note, source }),
            },
            idempotencyKey,
          });
        }

        return client.post('/api/v1/captures', {
          body: { text, ...capturePatch(args, { note, source }) },
          idempotencyKey,
        });
      },
    },
    {
      name: 'list_pending',
      description:
        'List the items still waiting for confirmation in the app. Reads only: nothing here settles a pending item (that stays a user action).',
      inputSchema: {
        type: 'object',
        properties: {
          kind: stringProperty('Filter by item kind.', {
            enum: [...PENDING_KINDS],
          }),
          currency: stringProperty(
            'Currency of the major amount to compute, e.g. USD. Omitted, only minor units are returned.'
          ),
          page: { type: 'integer', minimum: 1, description: '1-based page.' },
          limit: {
            type: 'integer',
            minimum: 1,
            maximum: 200,
            description: 'Page size, capped at 200 by the API.',
          },
        },
        additionalProperties: false,
      },
      run: async (rawArguments) => {
        const args = readArguments(rawArguments);
        assertKnownArguments(args, ['kind', 'currency', 'page', 'limit']);

        const kind = optionalString(args, 'kind');
        if (
          kind !== undefined &&
          !(PENDING_KINDS as readonly string[]).includes(kind)
        ) {
          throw new InvalidArgumentError(
            `kind must be one of: ${PENDING_KINDS.join(', ')}`
          );
        }

        return client.get('/api/v1/pending', {
          kind,
          currency: optionalString(args, 'currency')?.toUpperCase(),
          page: optionalInteger(args, 'page', { min: 1 }),
          limit: optionalInteger(args, 'limit', { min: 1, max: 200 }),
        });
      },
    },
    {
      name: 'get_tax_summary',
      description:
        'Read, for one fiscal year, what the bank and the state already charged the user in the categories «Impuestos» and «Comisiones bancarias», broken down by charge type in bolívares and in the base currency. Read-only estimate.',
      inputSchema: {
        type: 'object',
        properties: { year: TAX_YEAR_PROPERTY },
        additionalProperties: false,
      },
      run: async (rawArguments) => {
        const args = readArguments(rawArguments);
        assertKnownArguments(args, ['year']);

        return client.get('/api/v1/taxes/summary', {
          year: optionalInteger(args, 'year', TAX_YEAR_RANGE),
        });
      },
    },
    {
      name: 'get_igtf_estimate',
      description:
        "Estimate the IGTF of one fiscal year: 3% of the payments made from the user's non-VES (foreign currency or crypto) accounts. Read-only; the answer carries the base, the rate with its legal source and the estimate notice.",
      inputSchema: {
        type: 'object',
        properties: { year: TAX_YEAR_PROPERTY },
        additionalProperties: false,
      },
      run: async (rawArguments) => {
        const args = readArguments(rawArguments);
        assertKnownArguments(args, ['year']);

        return client.get('/api/v1/taxes/igtf', {
          year: optionalInteger(args, 'year', TAX_YEAR_RANGE),
        });
      },
    },
    {
      name: 'get_islr_estimate',
      description:
        "Estimate the annual ISLR of one fiscal year for a resident individual: the year's incomes converted to bolívares, the UT value and Tarifa N° 1, the step-by-step breakdown and the filing verdict (`must_file`, `may_need_to_file` or `not_required`). Read-only estimate; it states the rules it used and the notice.",
      inputSchema: {
        type: 'object',
        properties: { year: TAX_YEAR_PROPERTY },
        additionalProperties: false,
      },
      run: async (rawArguments) => {
        const args = readArguments(rawArguments);
        assertKnownArguments(args, ['year']);

        return client.get('/api/v1/taxes/islr', {
          year: optionalInteger(args, 'year', TAX_YEAR_RANGE),
        });
      },
    },
    {
      name: 'get_fixed_expenses',
      description:
        "Read the user's fixed expenses: what they always have to pay but on no set date (monthly, yearly or occasional). Returns the expected totals, what was already paid of each one in the month with its last payment, and the rest of the month's spending by category, so it answers both «what is my minimum» and «what can I cut». It also returns the month's income (recurring and other), refunds, the amount saved and the savings rate; a recurring income paid in the first days of a month counts for the month before when its pay window crosses the end of the month. Loans, debt repayments and balance adjustments are neither spending nor income. Amounts are minor units of the base currency.",
      inputSchema: {
        type: 'object',
        properties: {
          month: stringProperty(
            'Month to read, YYYY-MM. Omitted: the current month.'
          ),
        },
        additionalProperties: false,
      },
      run: async (rawArguments) => {
        const args = readArguments(rawArguments);
        assertKnownArguments(args, ['month']);

        return client.get('/api/v1/fixed-expenses', {
          month: optionalString(args, 'month'),
        });
      },
    },
    {
      name: 'save_fixed_expense',
      description:
        'Create a fixed expense or a recurring income (direction: income), or change only the sent fields of the one with that name. A new one needs cadence, amount and at least one of category or matchTexts. Set active to false to remove it from the list. It never creates a movement: payments are recorded with create_expense and recognized by category and description.',
      inputSchema: {
        type: 'object',
        properties: {
          name: stringProperty('Name of the expense; it identifies the entry.'),
          direction: stringProperty('Omitted for a new one: expense.', {
            enum: ['expense', 'income'],
          }),
          payFromDay: {
            type: 'integer',
            description:
              'First day of the month its payment usually lands, 1-31. Send with payToDay; from 30 to 5 crosses the end of the month.',
          },
          payToDay: { type: 'integer', description: 'Last usual day, 1-31.' },
          cadence: stringProperty(
            'How often it is due. occasional = every few months, left out of the expected totals.',
            { enum: ['monthly', 'yearly', 'occasional'] }
          ),
          amount: numberProperty(
            'Approximate amount per month (or per year for yearly), in major units of the base currency.'
          ),
          category: stringProperty(
            'Existing category name its payments must have.'
          ),
          matchTexts: {
            type: 'array',
            items: { type: 'string' },
            description:
              'Texts that identify its payments: any of them inside the movement description, ignoring case and accents.',
          },
          note: stringProperty('Free note.'),
          active: { type: 'boolean', description: 'false removes it.' },
          idempotencyKey: IDEMPOTENCY_PROPERTY,
        },
        required: ['name'],
        additionalProperties: false,
      },
      run: async (rawArguments) => {
        const args = readArguments(rawArguments);
        assertKnownArguments(args, [
          'name',
          'direction',
          'payFromDay',
          'payToDay',
          'cadence',
          'amount',
          'category',
          'matchTexts',
          'note',
          'active',
          'idempotencyKey',
        ]);

        return client.post('/api/v1/fixed-expenses', {
          body: {
            name: requiredString(args, 'name'),
            direction: optionalString(args, 'direction'),
            payFromDay: optionalInteger(args, 'payFromDay', {
              min: 1,
              max: 31,
            }),
            payToDay: optionalInteger(args, 'payToDay', { min: 1, max: 31 }),
            cadence: optionalString(args, 'cadence'),
            amount: optionalPositiveNumber(args, 'amount'),
            category: optionalString(args, 'category'),
            matchTexts: optionalStringList(args, 'matchTexts'),
            note: optionalString(args, 'note'),
            active: optionalBoolean(args, 'active'),
          },
          idempotencyKey: resolveIdempotencyKey(
            optionalString(args, 'idempotencyKey')
          ),
        });
      },
    },
  ];
}

/** Looks one tool up by name, for the CLI and the server dispatcher. */
export function findFintecTool(
  tools: readonly FintecTool[],
  name: string
): FintecTool | undefined {
  return tools.find((tool) => tool.name === name);
}
