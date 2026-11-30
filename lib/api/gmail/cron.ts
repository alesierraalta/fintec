import { AppError } from '@/lib/errors/app-error';
import type { GmailSyncConnection } from '@/repositories/supabase/gmail-credentials-repository';
import type { GmailSyncSummary } from './sync';

/**
 * The Gmail cron run (spec T6, S6).
 *
 * Iterates every connected user, one sync per connection, and turns any
 * per-user failure into a summary line instead of aborting the run: one revoked
 * token must never stop the other mailboxes from reaching the inbox. The route
 * handler stays a thin shell around this function, which is also where the
 * "does not stop the loop" behaviour is tested.
 */

export interface GmailCronDependencies {
  /** The connected mailboxes. Service-role read, see the repository docs. */
  connections: () => Promise<GmailSyncConnection[]>;
  sync: (connection: GmailSyncConnection) => Promise<GmailSyncSummary>;
}

export interface GmailCronResult {
  connectedUsers: number;
  captures: number;
  failed: number;
  results: GmailSyncSummary[];
  /** One line per user, ready to be read from the cron response body. */
  summary: string[];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : 'Unknown Gmail sync error';
}

function errorCodeOf(error: unknown): string {
  if (error instanceof AppError) return error.code;
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : 'GMAIL_SYNC_FAILED';
}

function failedSummary(
  connection: GmailSyncConnection,
  error: unknown
): GmailSyncSummary {
  const errorCode = errorCodeOf(error);
  const message = messageOf(error);
  return {
    userId: connection.userId,
    email: connection.email,
    label: connection.label,
    status: 'failed',
    summary: `${connection.email}: failed — ${message} (${errorCode})`,
    messagesSeen: 0,
    capturesCreated: 0,
    alreadyProcessed: 0,
    skippedWithoutAttachment: 0,
    failedMessages: 0,
    error: message,
    errorCode,
  };
}

export async function runGmailCron(
  deps: GmailCronDependencies
): Promise<GmailCronResult> {
  const connections = await deps.connections();
  const results: GmailSyncSummary[] = [];

  for (const connection of connections) {
    try {
      results.push(await deps.sync(connection));
    } catch (error) {
      // Defensive: `syncGmailForUser` already reports per-user failures, but a
      // surprise (bad dependency, unexpected throw) must not end the run.
      results.push(failedSummary(connection, error));
    }
  }

  return {
    connectedUsers: connections.length,
    captures: results.reduce((total, item) => total + item.capturesCreated, 0),
    failed: results.filter((item) => item.status === 'failed').length,
    results,
    summary: results.map((item) => item.summary),
  };
}
