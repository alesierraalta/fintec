import { createCaptureInboxDependencies } from '@/lib/api/capture-inbox/dependencies';
import { receiveCapture } from '@/lib/api/capture-inbox/receive-capture';
import { getExternalApiServiceClient } from '@/lib/api/tokens/service-client';
import { SupabaseGmailCredentialsRepository } from '@/repositories/supabase/gmail-credentials-repository';
import { createGmailClient } from './client';
import type { GmailCronDependencies } from './cron';
import { runGmailCron, type GmailCronResult } from './cron';
import { syncGmailForUser, type GmailSyncDependencies } from './sync';

/**
 * Production wiring for the Gmail channel.
 *
 * The service-role client is obtained here and not in `app/api/**`, because
 * `scripts/guardrails/check-rls-boundary.js` forbids importing
 * `@/lib/supabase/admin` from a route handler (same route as `lib/api/tokens`,
 * spec L6). Every repository call still passes an explicit `user_id`.
 *
 * The client is built lazily per call: constructing these dependencies must not
 * require the service-role key (tests and type checks import this module
 * without a database).
 */

function gmailRepository(): SupabaseGmailCredentialsRepository {
  return new SupabaseGmailCredentialsRepository(getExternalApiServiceClient());
}

export function createGmailSyncDependencies(
  repository: SupabaseGmailCredentialsRepository = gmailRepository()
): GmailSyncDependencies {
  return {
    credentials: repository,
    gmail: createGmailClient(),
    // One capture path for every channel: the Gmail upload goes through the very
    // same receiver, extraction pipeline and pending-item creation as a
    // terminal upload or a phone share (spec S2c).
    receive: (userId, body) =>
      receiveCapture({ userId, body }, createCaptureInboxDependencies(userId)),
  };
}

export function createGmailCronDependencies(): GmailCronDependencies {
  return {
    connections: () => gmailRepository().listSyncTargets(),
    sync: (connection) => {
      const repository = gmailRepository();
      return syncGmailForUser(
        { connection },
        createGmailSyncDependencies(repository)
      );
    },
  };
}

/** Entry point used by `app/api/cron/gmail`. */
export function runGmailChannelCron(): Promise<GmailCronResult> {
  return runGmailCron(createGmailCronDependencies());
}
