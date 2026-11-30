import { AppError } from '@/lib/errors/app-error';
import { toMinorUnits } from '@/lib/money';
import type { CapturedTransaction } from '@/lib/ai/voice-capture/normalize';
import { parseCaptureBody, todayInCaracas } from './payload';
import { toCaptureView } from './view';
import type {
  CaptureAppData,
  CaptureExtractionRecord,
  CaptureInboxStore,
  CaptureView,
  ExtractCaptureFn,
} from './types';

/**
 * Turns one external upload into an inbox row plus one pending item per
 * extracted movement.
 *
 * Nothing here writes money: the movements become `receipt` pending items and
 * the user confirms each one in the app through `settle_pending_expense`
 * (spec S2a / L5). Currency is never converted: a movement whose currency is
 * not the ledger base (USD) keeps `amountBaseMinor: null`.
 */

export interface ReceiveCaptureInput {
  userId: string;
  body: Record<string, unknown>;
}

export interface ReceiveCaptureResult {
  capture: CaptureView;
}

export interface ReceiveCaptureDependencies {
  captures: CaptureInboxStore;
  app: CaptureAppData;
  extract: ExtractCaptureFn;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown capture error';
}

function pendingItemName(movement: CapturedTransaction): string {
  const description = movement.description?.trim();
  return (description || 'Movimiento').slice(0, 200);
}

/**
 * A pending item stores an approximate amount in the ledger base currency.
 * Only a USD movement can supply that number without a conversion; anything
 * else stays null so no exchange rate is invented here.
 */
function pendingItemAmount(movement: CapturedTransaction): number | null {
  if (movement.currency !== 'USD') return null;

  try {
    const amount = toMinorUnits(movement.amount, 'USD');
    return Number.isSafeInteger(amount) && amount > 0 ? amount : null;
  } catch {
    return null;
  }
}

async function markFailed(
  captures: CaptureInboxStore,
  captureId: string,
  userId: string,
  error: unknown
): Promise<void> {
  try {
    const extraction: CaptureExtractionRecord = {
      movements: [],
      pendingItemIds: [],
      extractedAt: new Date().toISOString(),
      error: messageOf(error),
    };
    await captures.update(captureId, userId, {
      status: 'failed',
      extraction,
      pendingItemId: null,
    });
  } catch {
    // The original failure is the useful one; a failed bookkeeping update must
    // not hide it (the row is still visible as `received` for the user).
  }
}

export async function receiveCapture(
  input: ReceiveCaptureInput,
  deps: ReceiveCaptureDependencies
): Promise<ReceiveCaptureResult> {
  const parsed = parseCaptureBody(input.body);

  const capture = await deps.captures.create({
    userId: input.userId,
    source: parsed.source,
    kind: parsed.kind,
    mimeType: parsed.media?.mimeType,
  });

  try {
    if (parsed.media) {
      if (!capture.storagePath) {
        throw new Error('Capture storage path was not generated');
      }
      await deps.captures.upload({
        userId: input.userId,
        path: capture.storagePath,
        data: parsed.media.data,
        mimeType: parsed.media.mimeType,
      });
    }

    // Accounts and categories always come from the server so the model can
    // never be steered toward ids the user does not own.
    const [accounts, categories] = await Promise.all([
      deps.app.accounts.findByUserId(input.userId),
      deps.app.categories.findActive(),
    ]);

    const movements = await deps.extract({
      kind: parsed.kind,
      media: parsed.media,
      text: parsed.text,
      note: parsed.note,
      accounts,
      categories: categories.map((category) => ({
        id: category.id,
        name: category.name,
        kind: category.kind,
      })),
      today: todayInCaracas(),
    });

    const pendingItemIds: string[] = [];
    for (const movement of movements) {
      const pendingItem = await deps.app.pendingItems.create(input.userId, {
        kind: 'receipt',
        name: pendingItemName(movement),
        amountBaseMinor: pendingItemAmount(movement),
      });
      pendingItemIds.push(pendingItem.id);
    }

    const extraction: CaptureExtractionRecord = {
      movements,
      pendingItemIds,
      extractedAt: new Date().toISOString(),
      ...(parsed.kind === 'text' && parsed.text ? { text: parsed.text } : {}),
      ...(parsed.note ? { note: parsed.note } : {}),
    };

    const updated = await deps.captures.update(capture.id, input.userId, {
      status: 'extracted',
      extraction,
      pendingItemId: pendingItemIds[0] ?? null,
    });

    return { capture: toCaptureView(updated) };
  } catch (error) {
    await markFailed(deps.captures, capture.id, input.userId, error);

    // A deterministic rejection (e.g. audio unavailable) keeps its own status;
    // anything else is reported as an extraction failure.
    if (error instanceof AppError) throw error;
    throw new AppError(
      'Capture extraction failed',
      'CAPTURE_EXTRACTION_FAILED',
      502,
      { captureId: capture.id }
    );
  }
}
