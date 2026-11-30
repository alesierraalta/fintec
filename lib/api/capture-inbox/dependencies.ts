import type { IdempotencyStore } from '@/lib/api/idempotency/with-idempotency';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { RequestContext } from '@/lib/cache/request-context';
import { createServerAppRepository } from '@/repositories/factory';
import { SupabaseCaptureInboxRepository } from '@/repositories/supabase/capture-inbox-repository';
import { SupabaseIdempotencyRepository } from '@/repositories/supabase/idempotency-repository';
import { extractCapture } from './extract';
import type {
  CaptureAppData,
  CaptureInboxStore,
  ExtractCaptureFn,
} from './types';

/**
 * Builds the external (bearer-token) dependencies for the capture routes.
 *
 * Route A from spec L6: the token resolves to a `user_id`, and every adapter
 * receives that id explicitly. The service-role client is obtained outside
 * `app/api/**` because the RLS guardrail forbids importing the admin client
 * from a route handler.
 */
export interface CaptureInboxDependencies {
  captures: CaptureInboxStore;
  app: CaptureAppData;
  idempotency: IdempotencyStore;
  extract: ExtractCaptureFn;
}

export function createCaptureInboxDependencies(
  userId: string
): CaptureInboxDependencies {
  const client = getExternalApiServiceClient();
  const repository = createServerAppRepository({
    supabase: client,
    requestContext: new RequestContext(userId),
  });

  return {
    captures: new SupabaseCaptureInboxRepository(client),
    app: repository,
    idempotency: new SupabaseIdempotencyRepository(),
    extract: extractCapture,
  };
}
