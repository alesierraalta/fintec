import type { NextRequest } from 'next/server';
import {
  MAX_AUDIO_BYTES,
  MAX_IMAGE_BYTES,
  MAX_NOTE_LENGTH,
  MAX_TEXT_LENGTH,
  parseCaptureBody,
  toCaptureView,
  toIdempotentCaptureRequest,
} from '@/lib/api/capture-inbox/payload';
import type { CaptureInboxItem } from '@/repositories/supabase/capture-inbox-repository';

function dataUrl(mimeType: string, bytes: Uint8Array): string {
  return `data:${mimeType};base64,${Buffer.from(bytes).toString('base64')}`;
}

function expectAppError(
  action: () => unknown,
  code: string,
  statusCode: number
) {
  expect(action).toThrow(expect.objectContaining({ code, statusCode }));
}

describe('parseCaptureBody', () => {
  it('parses an image data URL into bytes and mime type', () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const parsed = parseCaptureBody({
      image: dataUrl('image/png', bytes),
      note: '  lunch with Ana  ',
      source: 'share',
    });

    expect(parsed.kind).toBe('image');
    expect(parsed.media?.mimeType).toBe('image/png');
    expect(Array.from(parsed.media?.data ?? [])).toEqual([1, 2, 3, 4]);
    expect(parsed.note).toBe('lunch with Ana');
    expect(parsed.source).toBe('share');
  });

  it('parses a text capture and defaults the source to terminal', () => {
    const parsed = parseCaptureBody({ text: '  gasté 10 en café  ' });

    expect(parsed.kind).toBe('text');
    expect(parsed.text).toBe('gasté 10 en café');
    expect(parsed.source).toBe('terminal');
    expect(parsed.media).toBeUndefined();
  });

  it(`rejects an image larger than ${MAX_IMAGE_BYTES} bytes with 413`, () => {
    const oversized = new Uint8Array(MAX_IMAGE_BYTES + 1);
    expectAppError(
      () => parseCaptureBody({ image: dataUrl('image/png', oversized) }),
      'PAYLOAD_TOO_LARGE',
      413
    );
  });

  it(`rejects an audio larger than ${MAX_AUDIO_BYTES} bytes with 413`, () => {
    const oversized = new Uint8Array(MAX_AUDIO_BYTES + 1);
    expectAppError(
      () => parseCaptureBody({ audio: dataUrl('audio/webm', oversized) }),
      'PAYLOAD_TOO_LARGE',
      413
    );
  });

  it('rejects a non-image payload sent as image', () => {
    expectAppError(
      () =>
        parseCaptureBody({ image: dataUrl('audio/webm', new Uint8Array([1])) }),
      'VALIDATION_ERROR',
      400
    );
  });

  it('rejects a non-audio payload sent as audio', () => {
    expectAppError(
      () =>
        parseCaptureBody({ audio: dataUrl('image/png', new Uint8Array([1])) }),
      'VALIDATION_ERROR',
      400
    );
  });

  it('requires a data URL so the mime type is explicit', () => {
    expectAppError(
      () => parseCaptureBody({ image: 'not-a-data-url' }),
      'VALIDATION_ERROR',
      400
    );
  });

  it('accepts exactly one of image, audio or text', () => {
    expectAppError(
      () =>
        parseCaptureBody({
          image: dataUrl('image/png', new Uint8Array([1])),
          text: 'also this',
        }),
      'VALIDATION_ERROR',
      400
    );
    expectAppError(() => parseCaptureBody({}), 'VALIDATION_ERROR', 400);
  });

  it('rejects an unknown source and over-long note/text', () => {
    expectAppError(
      () => parseCaptureBody({ text: 'hi', source: 'dropbox' }),
      'VALIDATION_ERROR',
      400
    );
    expectAppError(
      () =>
        parseCaptureBody({ text: 'hi', note: 'x'.repeat(MAX_NOTE_LENGTH + 1) }),
      'VALIDATION_ERROR',
      400
    );
    expectAppError(
      () => parseCaptureBody({ text: 'x'.repeat(MAX_TEXT_LENGTH + 1) }),
      'VALIDATION_ERROR',
      400
    );
  });
});

describe('toIdempotentCaptureRequest', () => {
  it('rewrites a multipart upload as the canonical JSON body', async () => {
    const form = new FormData();
    form.set(
      'image',
      new File([new Uint8Array([9, 8, 7])], 'shot.png', { type: 'image/png' })
    );
    form.set('note', 'lunch');
    form.set('source', 'gmail');

    const request = new Request('http://localhost/api/v1/captures', {
      method: 'POST',
      body: form,
      headers: { authorization: 'Bearer ftk_valid' },
    });

    const rewritten = await toIdempotentCaptureRequest(
      request as unknown as NextRequest
    );
    const body = JSON.parse(await rewritten.text()) as Record<string, unknown>;

    expect(rewritten.headers.get('content-type')).toContain('application/json');
    expect(rewritten.headers.get('authorization')).toBe('Bearer ftk_valid');
    expect(body.image).toBe(dataUrl('image/png', new Uint8Array([9, 8, 7])));
    expect(body.note).toBe('lunch');
    expect(body.source).toBe('gmail');
  });

  it('leaves a JSON request untouched so the wrapper reads it directly', async () => {
    const request = new Request('http://localhost/api/v1/captures', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'coffee' }),
    });

    const rewritten = await toIdempotentCaptureRequest(
      request as unknown as NextRequest
    );

    expect(rewritten).toBe(request);
  });
});

describe('toCaptureView', () => {
  const row: CaptureInboxItem = {
    id: 'cap-1',
    userId: 'user-a',
    source: 'terminal',
    kind: 'image',
    storagePath: 'user-a/image/cap-1.png',
    mimeType: 'image/png',
    status: 'extracted',
    extraction: {
      movements: [
        {
          date: '2026-12-04',
          dateInferred: false,
          amount: 12.5,
          currency: 'USD',
          type: 'EXPENSE',
          description: 'Lunch',
          categoryId: null,
          accountId: null,
          sourceImage: 0,
          confidence: 'HIGH',
          merchant: 'Cafe',
        },
      ],
      pendingItemIds: ['pi-1'],
      extractedAt: '2026-12-04T12:00:00.000Z',
    },
    pendingItemId: 'pi-1',
    createdAt: '2026-12-04T11:59:00.000Z',
    updatedAt: '2026-12-04T12:00:00.000Z',
  };

  it('exposes the proposal, pending item ids and error from the extraction', () => {
    const view = toCaptureView(row);

    expect(view.id).toBe('cap-1');
    expect(view.pendingItemIds).toEqual(['pi-1']);
    expect(view.proposal.map((movement) => movement.description)).toEqual([
      'Lunch',
    ]);
    expect(view.error).toBeNull();
  });

  it('degrades safely when extraction is missing or malformed', () => {
    const view = toCaptureView({ ...row, extraction: null });

    expect(view.proposal).toEqual([]);
    expect(view.pendingItemIds).toEqual([]);
  });

  it('surfaces the failure reason of a failed capture', () => {
    const view = toCaptureView({
      ...row,
      status: 'failed',
      extraction: {
        movements: [],
        pendingItemIds: [],
        error: 'model unavailable',
        extractedAt: '2026-12-04T12:00:00.000Z',
      },
    });

    expect(view.status).toBe('failed');
    expect(view.error).toBe('model unavailable');
  });
});
