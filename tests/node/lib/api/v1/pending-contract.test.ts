/**
 * @jest-environment node
 */
import {
  PENDING_KINDS,
  parsePendingQuery,
  toPendingContract,
} from '@/lib/api/v1/pending';
import { ValidationError } from '@/lib/errors/validation-error';
import type { PendingItem } from '@/types/pending-item';

/**
 * Contract tests for the T3 pending read (#148, S1b/S4/S5).
 */

const ITEM: PendingItem = {
  id: 'pending-1',
  userId: 'user-a',
  kind: 'purchase',
  name: 'supermarket',
  amountBaseMinor: 4500,
  done: false,
  doneAt: null,
  convertedTransactionId: null,
  createdAt: '2026-12-02T10:00:00.000Z',
};

function params(query: string): URLSearchParams {
  return new URLSearchParams(query);
}

describe('parsePendingQuery', () => {
  it('defaults to no kind filter, no currency and the first page', () => {
    expect(parsePendingQuery(params(''))).toEqual({
      kind: null,
      currencyCode: null,
      page: { page: 1, limit: 50 },
    });
  });

  it('accepts a known kind and a supported currency', () => {
    expect(parsePendingQuery(params('kind=receipt&currency=ves'))).toEqual({
      kind: 'receipt',
      currencyCode: 'VES',
      page: { page: 1, limit: 50 },
    });
  });

  it('knows every pending kind', () => {
    expect(PENDING_KINDS).toEqual(['purchase', 'payment', 'receipt']);
  });

  it('rejects an unknown kind', () => {
    expect(() => parsePendingQuery(params('kind=lottery'))).toThrow(
      ValidationError
    );
  });

  it('rejects an unsupported currency', () => {
    expect(() => parsePendingQuery(params('currency=XXX'))).toThrow(
      ValidationError
    );
  });
});

describe('toPendingContract', () => {
  it('projects the proposed amount in minor units and major units', () => {
    expect(toPendingContract(ITEM, { currencyCode: 'USD' })).toEqual({
      id: 'pending-1',
      kind: 'purchase',
      name: 'supermarket',
      proposed: { currencyCode: 'USD', amountMinor: 4500, amount: 45 },
      done: false,
      doneAt: null,
      convertedTransactionId: null,
      createdAt: '2026-12-02T10:00:00.000Z',
    });
  });

  it('leaves the major amount null when no currency is known', () => {
    expect(toPendingContract(ITEM, { currencyCode: null }).proposed).toEqual({
      currencyCode: null,
      amountMinor: 4500,
      amount: null,
    });
  });

  it('keeps an unknown amount as an explicit null', () => {
    expect(
      toPendingContract(
        { ...ITEM, amountBaseMinor: null },
        { currencyCode: 'USD' }
      ).proposed
    ).toEqual({ currencyCode: 'USD', amountMinor: null, amount: null });
  });
});
