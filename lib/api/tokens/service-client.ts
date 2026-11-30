import type { SupabaseClient } from '@supabase/supabase-js';
import { createServiceClient } from '@/lib/supabase/admin';

/**
 * Service-role Supabase client for the external API surface.
 *
 * Kept under `lib/api/tokens/**` on purpose: `scripts/guardrails/check-rls-boundary.js`
 * forbids importing `@/lib/supabase/admin` from `app/api/**`, so route handlers
 * receive the service client through this module instead (spec L6, route A).
 *
 * Every caller must pass an explicit `userId` to the repository or query it
 * runs; the service role bypasses RLS, so ownership is enforced by the code,
 * not by policies. Financial RPCs keep their own `auth.uid()` guards.
 */
export function getExternalApiServiceClient(): SupabaseClient {
  // SAFETY: `createServiceClient()` is typed with the hand-maintained
  // `Database` type, which does not declare `api_tokens` yet. The untyped
  // client is required to address it; same cast as
  // repositories/supabase/orders-repository-impl.ts.
  return createServiceClient() as unknown as SupabaseClient;
}
