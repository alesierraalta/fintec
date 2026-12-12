import type { SupabaseClient } from '@supabase/supabase-js';
import type { Budget, SavingsGoal } from '@/types';
import { createServerAppRepository } from '@/repositories/factory';
import { TAX_DOCUMENT_BUCKET } from '@/lib/taxes/documents';
import { logger } from '@/lib/utils/logger';

/**
 * Data-subject request support.
 *
 * The Privacy Policy promises access, portability and erasure. These helpers
 * are what make those promises executable instead of decorative.
 */

export interface UserDataExport {
  exportedAt: string;
  userId: string;
  profile: {
    id: string;
    email: string | undefined;
    createdAt: string | undefined;
  };
  accounts: unknown[];
  transactions: unknown[];
  budgets: unknown[];
  goals: unknown[];
  categories: unknown[];
  legalAcceptances: unknown[];
}

/**
 * Collects every record tied to a user in a portable, structured format
 * (GDPR art. 15 access and art. 20 portability).
 */
export async function collectUserData(
  supabase: SupabaseClient<any>,
  userId: string,
  profile: { email?: string; createdAt?: string }
): Promise<UserDataExport> {
  const repository = createServerAppRepository({ supabase });

  const accounts = await repository.accounts.findByUserId(userId);
  const accountIds = accounts.map((account) => account.id);

  const allTransactions = await repository.transactions.findAll();
  const transactions = allTransactions.filter((transaction) =>
    accountIds.includes(transaction.accountId)
  );

  const allBudgets = await repository.budgets.findAll();
  const budgets = allBudgets.filter(
    (budget: Budget) => budget.userId === userId
  );

  const allGoals = await repository.goals.findAll();
  const goals = allGoals.filter((goal: SavingsGoal) =>
    goal.accountId ? accountIds.includes(goal.accountId) : true
  );

  const categories = await repository.categories.findAll();

  const { data: legalAcceptances } = await supabase
    .from('legal_acceptances')
    .select(
      'legal_version, terms_version, privacy_version, accepted_at, source'
    )
    .eq('user_id', userId);

  return {
    exportedAt: new Date().toISOString(),
    userId,
    profile: {
      id: userId,
      email: profile.email,
      createdAt: profile.createdAt,
    },
    accounts,
    transactions,
    budgets,
    goals,
    categories,
    legalAcceptances: legalAcceptances ?? [],
  };
}

export interface PurgeCounts {
  transactions: number;
  budgets: number;
  goals: number;
  accounts: number;
}

/** Storage lists and removes at most this many entries per call. */
const STORAGE_PAGE_SIZE = 100;

/**
 * The files a deleted account leaves in the private `tax-documents` bucket.
 *
 * The metadata rows cascade away with the auth user, but a storage object is
 * not a row of a table: nothing cascades into the bucket. Without this the
 * receipts stay behind, unreadable but not erased, which is not what the
 * Privacy Policy promises.
 *
 * Objects live under `<user_id>/<fiscal_year>/<file>` — the first segment is
 * the access rule itself — so the owner folder is listed page by page and
 * every folder inside it is walked; a single `list` call would stop at the
 * first page and silently keep the rest.
 *
 * Nothing is swallowed: a listing or removal error is thrown, so the caller can
 * refuse to report the account as erased. Because the files are removed only
 * after the user's rows are already gone and before the auth identity, the
 * removal is retryable: a failure leaves the account alive, and a re-run of the
 * erasure lists what is still in the bucket — the batches already removed are
 * no longer listed — and finishes the rest. No receipt is ever erased while its
 * owner is still a live account with its financial data intact.
 */
export async function purgeUserTaxDocuments(
  supabase: SupabaseClient<any>,
  userId: string
): Promise<number> {
  const storage = supabase.storage.from(TAX_DOCUMENT_BUCKET);
  const paths: string[] = [];

  const collectPaths = async (prefix: string): Promise<void> => {
    let offset = 0;
    for (;;) {
      const { data, error } = await storage.list(prefix, {
        limit: STORAGE_PAGE_SIZE,
        offset,
      });

      if (error) {
        throw new Error(
          `Could not list the tax documents: ${error.message ?? 'unknown error'}`
        );
      }

      const entries = data ?? [];
      for (const entry of entries) {
        const path = `${prefix}/${entry.name}`;
        // A folder has no object id; everything else here is a file.
        if (entry.id === null || entry.id === undefined) {
          await collectPaths(path);
        } else {
          paths.push(path);
        }
      }

      if (entries.length < STORAGE_PAGE_SIZE) return;
      offset += entries.length;
    }
  };

  await collectPaths(userId);

  // Removal happens after the whole tree is known: deleting while paging would
  // shift the offsets and skip the entries that moved into the used range.
  for (let index = 0; index < paths.length; index += STORAGE_PAGE_SIZE) {
    const batch = paths.slice(index, index + STORAGE_PAGE_SIZE);
    const { error } = await storage.remove(batch);

    if (error) {
      throw new Error(
        `Could not delete the tax documents: ${error.message ?? 'unknown error'}`
      );
    }
  }

  return paths.length;
}

/**
 * Deletes every financial record owned by the user, in foreign-key-safe
 * order. Shared by the "clear data" action and account erasure so both paths
 * can never drift apart.
 */
export async function purgeUserData(
  supabase: SupabaseClient<any>,
  userId: string
): Promise<PurgeCounts> {
  const repository = createServerAppRepository({ supabase });
  const counts: PurgeCounts = {
    transactions: 0,
    budgets: 0,
    goals: 0,
    accounts: 0,
  };

  const accounts = await repository.accounts.findByUserId(userId);
  const accountIds = accounts.map((account) => account.id);

  const allTransactions = await repository.transactions.findAll();
  const userTransactions = allTransactions.filter((transaction) =>
    accountIds.includes(transaction.accountId)
  );
  if (userTransactions.length > 0) {
    await repository.transactions.deleteMany(userTransactions.map((t) => t.id));
    counts.transactions = userTransactions.length;
  }

  const allBudgets = await repository.budgets.findAll();
  const userBudgets = allBudgets.filter(
    (budget: Budget) => budget.userId === userId
  );
  if (userBudgets.length > 0) {
    await repository.budgets.deleteMany(
      userBudgets.map((budget: Budget) => budget.id)
    );
    counts.budgets = userBudgets.length;
  }

  const allGoals = await repository.goals.findAll();
  const userGoals = allGoals.filter((goal: SavingsGoal) =>
    goal.accountId ? accountIds.includes(goal.accountId) : true
  );
  if (userGoals.length > 0) {
    await repository.goals.deleteMany(
      userGoals.map((goal: SavingsGoal) => goal.id)
    );
    counts.goals = userGoals.length;
  }

  if (accountIds.length > 0) {
    await repository.accounts.deleteMany(accountIds);
    counts.accounts = accountIds.length;
  }

  try {
    await repository.notifications.deleteByUserId(userId);
  } catch (error) {
    // The notifications table is optional in some environments.
    logger.info('Notifications deletion skipped', { userId, error });
  }

  return counts;
}
