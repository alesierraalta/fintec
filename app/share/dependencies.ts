import type {
  CaptureAppData,
  CaptureInboxStore,
  ExtractCaptureFn,
} from '@/lib/api/capture-inbox/types';
import { extractCapture } from '@/lib/api/capture-inbox/extract';
import { RequestContext } from '@/lib/cache/request-context';
import { createClient } from '@/lib/supabase/server';
import { createServerAppRepository } from '@/repositories/factory';
import { SupabaseCaptureInboxRepository } from '@/repositories/supabase/capture-inbox-repository';

/**
 * Dependencies for the phone share target.
 *
 * History / why this exists instead of reusing `createCaptureInboxDependencies`:
 * that builder serves the external `/api/v1` surface, where a bearer token is
 * resolved to a `user_id` and the service-role client is allowed to run with an
 * explicit owner (spec L6, route A). A phone share is NOT that case: the user is
 * signed in with the normal Supabase session in the browser, so the share route
 * runs on the cookie-authenticated server client and therefore under RLS. The
 * inbox table and the private `captures` bucket both grant `authenticated` and
 * check `auth.uid() = user_id` (migration `20261204120000_capture_inbox.sql`),
 * which is exactly the double check we want: the explicit `userId` filters in
 * the repository AND the database policy.
 *
 * The `userId` argument always comes from the session helper, never from the
 * submitted form, so one user can never write into another user's inbox.
 */

export interface ShareDependencies {
  captures: CaptureInboxStore;
  app: CaptureAppData;
  extract: ExtractCaptureFn;
}

export async function createShareDependencies(
  userId: string
): Promise<ShareDependencies> {
  const supabase = await createClient();
  const repository = createServerAppRepository({
    supabase,
    requestContext: new RequestContext(userId),
  });

  return {
    captures: new SupabaseCaptureInboxRepository(supabase),
    app: repository,
    extract: extractCapture,
  };
}
