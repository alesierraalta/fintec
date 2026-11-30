import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/api-middleware';
import { successResponse } from '@/lib/api-response';
import { withIdempotency } from '@/lib/api/idempotency/with-idempotency';
import { createCaptureInboxDependencies } from '@/lib/api/capture-inbox/dependencies';
import { toIdempotentCaptureRequest } from '@/lib/api/capture-inbox/payload';
import { receiveCapture } from '@/lib/api/capture-inbox/receive-capture';
import { toCaptureView } from '@/lib/api/capture-inbox/view';
import { requireToken } from '@/lib/api/tokens/require-token';

/**
 * POST /api/v1/captures — upload an image, an audio note or a text note.
 *
 * Bearer authenticated (scope: `capture`) and idempotent: the request must
 * carry an `Idempotency-Key`, and a retry replays the original answer instead
 * of storing a second capture (spec S2b). Multipart and JSON are normalised to
 * one canonical body before the key is claimed, so both transports dedupe.
 *
 * Nothing here writes money: the movements become pending items and are
 * confirmed in the app (spec S2a).
 */
export const POST = withErrorHandling(async (request: NextRequest) => {
  const auth = await requireToken(request, 'capture');
  const canonicalRequest = await toIdempotentCaptureRequest(request);
  const dependencies = createCaptureInboxDependencies(auth.userId);

  const write = withIdempotency(
    {
      // The bearer token was already resolved above; the wrapper only needs
      // the owner, so it does not look the token up a second time.
      authenticate: async () => ({ userId: auth.userId }),
      store: dependencies.idempotency,
    },
    async (_request, context) => {
      const result = await receiveCapture(
        { userId: context.userId, body: context.body },
        dependencies
      );

      return { status: 201, body: successResponse(result) };
    }
  );

  return write(canonicalRequest);
});

/**
 * GET /api/v1/captures — the caller's inbox, newest first (scope: `read`).
 */
export const GET = withErrorHandling(async (request: NextRequest) => {
  const auth = await requireToken(request, 'read');
  const dependencies = createCaptureInboxDependencies(auth.userId);

  const captures = await dependencies.captures.findByUser(auth.userId);
  const data = captures.map(toCaptureView);

  return NextResponse.json(
    successResponse({ captures: data, count: data.length })
  );
});

export const dynamic = 'force-dynamic';
