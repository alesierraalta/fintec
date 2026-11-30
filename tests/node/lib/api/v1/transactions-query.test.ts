/**
 * @jest-environment node
 */
import {
  DEFAULT_PAGE_SIZE,
  MAX_PAGE_SIZE,
  parsePageRequest,
  toPageMeta,
} from '@/lib/api/v1/pagination';
import {
  parseTransactionQuery,
  toTransactionContract,
} from '@/lib/api/v1/transactions-query';
import { ValidationError } from '@/lib/errors/validation-error';

/**
 * Contract tests for the T3 transaction read query (#148, S1b/S4).
 */

function params(query: string): URLSearchParams {
  return new URLSearchParams(query);
}

describe('parsePageRequest', () => {
  it('defaults to the first page with the default page size', () => {
    expect(parsePageRequest(params(''))).toEqual({
      page: 1,
      limit: DEFAULT_PAGE_SIZE,
    });
  });

  it('accepts an explicit page and limit', () => {
    expect(parsePageRequest(params('page=3&limit=25'))).toEqual({
      page: 3,
      limit: 25,
    });
  });

  it('accepts the maximum page size', () => {
    expect(parsePageRequest(params(`limit=${MAX_PAGE_SIZE}`)).limit).toBe(
      MAX_PAGE_SIZE
    );
  });

  it.each([
    ['page=0', 'page must be at least 1'],
    ['page=-2', 'page must be at least 1'],
    ['page=1.5', 'page must be an integer'],
    ['page=abc', 'page must be an integer'],
    ['limit=0', 'limit must be at least 1'],
    ['limit=201', 'limit must be at most 200'],
    ['limit=x', 'limit must be an integer'],
  ])('rejects %s', (query, message) => {
    expect(() => parsePageRequest(params(query))).toThrow(ValidationError);
    expect(() => parsePageRequest(params(query))).toThrow(message);
  });
});

describe('toPageMeta', () => {
  it('reports the offset and the next page', () => {
    expect(toPageMeta({ page: 2, limit: 25 }, 120)).toEqual({
      page: 2,
      limit: 25,
      offset: 25,
      total: 120,
      totalPages: 5,
      hasMore: true,
      nextPage: 3,
    });
  });

  it('reports no next page on the last page', () => {
    expect(toPageMeta({ page: 3, limit: 25 }, 60)).toMatchObject({
      hasMore: false,
      nextPage: null,
    });
  });

  it('reports zero pages for an empty result', () => {
    expect(toPageMeta({ page: 1, limit: 25 }, 0)).toMatchObject({
      totalPages: 0,
      hasMore: false,
      nextPage: null,
    });
  });
});

describe('parseTransactionQuery', () => {
  it('returns empty filters and the default page for an empty query', () => {
    expect(parseTransactionQuery(params(''))).toEqual({
      filters: {},
      pagination: { page: 1, limit: 50, sortBy: 'date', sortOrder: 'desc' },
      page: { page: 1, limit: 50 },
    });
  });

  it('parses the full filter set', () => {
    const query = parseTransactionQuery(
      params(
        'dateFrom=2026-12-01&dateTo=2026-12-31&type=EXPENSE,INCOME' +
          '&accountId=account-1&categoryId=cat-1,cat-2&q=coffee&page=2&limit=10'
      )
    );

    expect(query.filters).toEqual({
      dateFrom: '2026-12-01',
      dateTo: '2026-12-31',
      types: ['EXPENSE', 'INCOME'],
      accountIds: ['account-1'],
      categoryIds: ['cat-1', 'cat-2'],
      search: 'coffee',
    });
    expect(query.pagination).toEqual({
      page: 2,
      limit: 10,
      sortBy: 'date',
      sortOrder: 'desc',
    });
    expect(query.page).toEqual({ page: 2, limit: 10 });
  });

  it('normalises a single date into an inclusive one-day range', () => {
    expect(parseTransactionQuery(params('date=2026-12-02')).filters).toEqual({
      dateFrom: '2026-12-02',
      dateTo: '2026-12-02',
    });
  });

  it.each([
    ['dateFrom=2026-13-45', 'dateFrom must be a valid ISO date'],
    ['dateTo=yesterday', 'dateTo must be a valid ISO date'],
    [
      'dateFrom=2026-12-31&dateTo=2026-12-01',
      'dateFrom must not be after dateTo',
    ],
    [
      'type=NOPE',
      'type must be one of: INCOME, EXPENSE, TRANSFER_OUT, TRANSFER_IN',
    ],
    ['type=', 'type must not be empty'],
    ['q=', 'q must not be blank'],
  ])('rejects %s', (query, message) => {
    expect(() => parseTransactionQuery(params(query))).toThrow(ValidationError);
    expect(() => parseTransactionQuery(params(query))).toThrow(message);
  });

  it('caps the free-text filter length', () => {
    expect(() => parseTransactionQuery(params(`q=${'a'.repeat(201)}`))).toThrow(
      'q must be at most 200 characters'
    );
  });
});

describe('toTransactionContract', () => {
  it('projects minor units, their currency and the nullable members', () => {
    expect(
      toTransactionContract({
        id: 'tx-1',
        type: 'TRANSFER_OUT' as never,
        accountId: 'account-1',
        currencyCode: 'VES',
        amountMinor: 4150,
        amountBaseMinor: 1130,
        exchangeRate: 41.2,
        date: '2026-12-02',
        transferId: 'transfer-1',
        pending: true,
        createdAt: '2026-12-02T12:00:00.000Z',
        updatedAt: '2026-12-02T12:00:00.000Z',
      })
    ).toEqual({
      id: 'tx-1',
      type: 'TRANSFER_OUT',
      accountId: 'account-1',
      categoryId: null,
      currencyCode: 'VES',
      amountMinor: 4150,
      amount: 41.5,
      amountBaseMinor: 1130,
      exchangeRate: 41.2,
      date: '2026-12-02',
      description: null,
      transferId: 'transfer-1',
      pending: true,
      createdAt: '2026-12-02T12:00:00.000Z',
    });
  });
});
