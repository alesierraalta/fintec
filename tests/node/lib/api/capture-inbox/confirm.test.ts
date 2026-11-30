import type { CreateTransactionDTO } from '@/types/domain';
import { TransactionType } from '@/types/domain';
import { confirmCapture } from '@/lib/api/capture-inbox/confirm';
import type { CaptureView } from '@/lib/api/capture-inbox/types';

function movement(description: string, amount = 12.5) {
  return {
    date: '2026-12-04',
    dateInferred: false,
    amount,
    currency: 'USD',
    type: 'EXPENSE' as const,
    description,
    categoryId: null,
    accountId: 'acc-1',
    sourceImage: null,
    confidence: 'HIGH' as const,
    merchant: null,
  };
}

function captureView(overrides: Partial<CaptureView> = {}): CaptureView {
  return {
    id: 'cap-1',
    userId: 'user-a',
    source: 'terminal',
    kind: 'text',
    status: 'extracted',
    mimeType: null,
    storagePath: null,
    pendingItemId: 'pi-1',
    pendingItemIds: ['pi-1'],
    proposal: [movement('Almuerzo')],
    error: null,
    createdAt: '2026-12-04T12:00:00.000Z',
    updatedAt: '2026-12-04T12:00:00.000Z',
    ...overrides,
  };
}

const transaction: CreateTransactionDTO = {
  type: TransactionType.EXPENSE,
  accountId: 'acc-1',
  currencyCode: 'USD',
  amountMinor: 1250,
  date: '2026-12-04',
  description: 'Almuerzo',
};

describe('confirmCapture', () => {
  it('settles the pending item and marks the capture confirmed', async () => {
    const settle = jest.fn(async () => 'tx-1');
    const update = jest.fn(
      async (id: string, userId: string, patch: Record<string, unknown>) => ({
        ...captureView(),
        ...patch,
      })
    );
    const capture = captureView();

    const result = await confirmCapture({
      userId: 'user-a',
      capture,
      pendingItemId: 'pi-1',
      transaction,
      pendingItems: { settle },
      captures: { update },
    });

    expect(settle).toHaveBeenCalledWith('pi-1', transaction);
    expect(update).toHaveBeenCalledWith(
      'cap-1',
      'user-a',
      expect.objectContaining({ status: 'confirmed', pendingItemId: null })
    );
    expect(result?.transactionId).toBe('tx-1');
    expect(result?.capture.status).toBe('confirmed');
    expect(result?.capture.pendingItemIds).toEqual([]);
  });

  it('settles a pending item exactly once, even when confirmation is retried', async () => {
    const settle = jest.fn(async () => 'tx-1');
    const update = jest.fn(
      async (id: string, userId: string, patch: Record<string, unknown>) => ({
        ...captureView(),
        ...patch,
      })
    );
    const capture = captureView();

    const first = await confirmCapture({
      userId: 'user-a',
      capture,
      pendingItemId: 'pi-1',
      transaction,
      pendingItems: { settle },
      captures: { update },
    });

    const retry = await confirmCapture({
      userId: 'user-a',
      capture: first!.capture,
      pendingItemId: 'pi-1',
      transaction,
      pendingItems: { settle },
      captures: { update },
    });

    expect(retry).toBeNull();
    expect(settle).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
  });

  it('keeps the capture extracted until every pending item is settled', async () => {
    const settle = jest.fn(async () => 'tx-1');
    const update = jest.fn(
      async (id: string, userId: string, patch: Record<string, unknown>) => ({
        ...captureView(),
        ...patch,
      })
    );
    const capture = captureView({
      pendingItemId: 'pi-1',
      pendingItemIds: ['pi-1', 'pi-2'],
      proposal: [movement('Almuerzo'), movement('Taxi', 3)],
    });

    const first = await confirmCapture({
      userId: 'user-a',
      capture,
      pendingItemId: 'pi-1',
      transaction,
      pendingItems: { settle },
      captures: { update },
    });

    expect(first?.capture.status).toBe('extracted');
    expect(first?.capture.pendingItemIds).toEqual(['pi-2']);
    expect(first?.capture.pendingItemId).toBe('pi-2');
    expect(first?.capture.proposal.map((item) => item.description)).toEqual([
      'Taxi',
    ]);
  });

  it("refuses to confirm another user's capture", async () => {
    const settle = jest.fn(async () => 'tx-1');
    const update = jest.fn();
    const capture = captureView({ userId: 'user-b' });

    await expect(
      confirmCapture({
        userId: 'user-a',
        capture,
        pendingItemId: 'pi-1',
        transaction,
        pendingItems: { settle },
        captures: { update },
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', statusCode: 404 });

    expect(settle).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('never inserts a transaction directly: settlement is the only write', async () => {
    const settle = jest.fn(async () => 'tx-1');
    const update = jest.fn(
      async (id: string, userId: string, patch: Record<string, unknown>) => ({
        ...captureView(),
        ...patch,
      })
    );

    await confirmCapture({
      userId: 'user-a',
      capture: captureView(),
      pendingItemId: 'pi-1',
      transaction,
      pendingItems: { settle },
      captures: { update },
    });

    expect(settle).toHaveBeenCalledTimes(1);
    expect(update).toHaveBeenCalledTimes(1);
  });
});
