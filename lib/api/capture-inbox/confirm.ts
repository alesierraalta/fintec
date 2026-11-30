import { NotFoundError } from '@/lib/errors/not-found-error';
import { ValidationError } from '@/lib/errors/validation-error';
import type { CreateTransactionDTO } from '@/types/domain';
import { toCaptureView } from './view';
import type {
  CaptureInboxItem,
  CaptureExtractionRecord,
  CaptureView,
  UpdateCaptureInput,
} from './types';

/**
 * Confirmation is an APP action, never an external one.
 *
 * The external API only creates the pending items; the user confirms each one
 * here, and `repository.pendingItems.settle` reaches
 * `settle_pending_expense`, which requires `auth.uid()` and is idempotent in
 * the database (spec S2a / L5). This helper adds the two guarantees the screen
 * needs:
 * - an owner check before any write;
 * - a settled pending item is removed from `pendingItemIds`, so a double tap
 *   or a retry cannot settle it twice (the RPC would return the same
 *   transaction, but the UI must not even ask).
 */

export interface ConfirmCaptureInput {
  userId: string;
  capture: CaptureView;
  /** Defaults to the capture's first unsettled pending item. */
  pendingItemId?: string | null;
  transaction: CreateTransactionDTO;
  pendingItems: {
    settle(id: string, transaction: CreateTransactionDTO): Promise<string>;
  };
  captures: {
    update(
      id: string,
      userId: string,
      patch: UpdateCaptureInput
    ): Promise<CaptureInboxItem>;
  };
}

export interface ConfirmCaptureResult {
  transactionId: string;
  capture: CaptureView;
}

export async function confirmCapture(
  input: ConfirmCaptureInput
): Promise<ConfirmCaptureResult | null> {
  const { capture, userId } = input;

  if (capture.userId !== userId) {
    throw new NotFoundError('Capture not found', { captureId: capture.id });
  }

  const pendingItemId = input.pendingItemId ?? capture.pendingItemId;
  if (!pendingItemId) {
    throw new ValidationError('Capture has no pending item to confirm', {
      captureId: capture.id,
    });
  }

  const index = capture.pendingItemIds.indexOf(pendingItemId);
  if (index === -1) {
    // Already settled by the app: nothing to do, and definitely no second
    // settlement request.
    return null;
  }

  const transactionId = await input.pendingItems.settle(
    pendingItemId,
    input.transaction
  );

  const remainingPendingItemIds = capture.pendingItemIds.filter(
    (id) => id !== pendingItemId
  );
  const remainingMovements = capture.proposal.filter(
    (_movement, movementIndex) => movementIndex !== index
  );

  const extraction: CaptureExtractionRecord = {
    movements: remainingMovements,
    pendingItemIds: remainingPendingItemIds,
    extractedAt: new Date().toISOString(),
  };

  const updated = await input.captures.update(capture.id, userId, {
    status: remainingPendingItemIds.length === 0 ? 'confirmed' : 'extracted',
    extraction,
    pendingItemId: remainingPendingItemIds[0] ?? null,
  });

  return { transactionId, capture: toCaptureView(updated) };
}
