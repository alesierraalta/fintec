import {
  extractCapturedTransactions,
  isAudioCaptureAvailable,
} from '@/lib/ai/voice-capture/capture-service';
import { AppError } from '@/lib/errors/app-error';
import type { ExtractCaptureFn } from './types';

// Same ceiling the in-app capture route uses: one screenshot plus audio has
// taken 15-58 s, and the project runs on a 300 s platform limit.
export const EXTRACTION_TIMEOUT_MS = 280_000;

/**
 * The one extraction entry point for every inbox kind. Images, audio and text
 * all run through the existing capture pipeline (`extractCapturedTransactions`),
 * which already normalises dates, currencies and ownership of ids (spec S2c).
 */
export const extractCapture: ExtractCaptureFn = async (input) => {
  if (input.kind === 'audio' && !isAudioCaptureAvailable()) {
    throw new AppError(
      'Audio capture is not available. Write the explanation as text.',
      'AUDIO_CAPTURE_UNAVAILABLE',
      503
    );
  }

  const images =
    input.kind === 'image' && input.media
      ? [{ data: input.media.data, mediaType: input.media.mimeType }]
      : [];
  const audio =
    input.kind === 'audio' && input.media
      ? { data: input.media.data, mediaType: input.media.mimeType }
      : undefined;
  const note = input.kind === 'text' ? input.text : input.note;

  return extractCapturedTransactions({
    images,
    audio,
    note,
    accounts: input.accounts,
    categories: input.categories,
    today: input.today,
    abortSignal: AbortSignal.timeout(EXTRACTION_TIMEOUT_MS),
  });
};
