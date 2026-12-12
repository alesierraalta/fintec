import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();

const SKIP_DIRS = new Set([
  '.claude',
  '.git',
  '.next',
  'node_modules',
  'dist',
  'build',
  'coverage',
  'android',
  'ios',
]);

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx']);

const ALLOWED_PREFIXES = [
  'repositories/supabase/',
  'tests/',
  // Evaluation runners intentionally use an authenticated Supabase client to
  // observe production seams and assert real database state.
  'evals/',
  'supabase/functions/',
  // Page-visits analytics is server-only: service_role via createServiceClient,
  // RLS denies anon/authenticated, admin-only aggregation via RPC.
  'lib/page-visits/',
];

const ALLOWED_FILES = new Set([
  'lib/payment-orders/order-service.ts',
  'lib/supabase/subscriptions.ts',
  // Auth context needs direct user profile access for base_currency
  'contexts/auth-context.tsx',
  // Payment order route handler uses service client for admin operations
  'app/api/payment-orders/[id]/initiate-pagoflash/route.ts',
  // One-off maintenance script; runs outside the app with a service-role
  // client to batch-read/write embeddings across all users
  'scripts/backfill-embeddings.ts',
  // Admin maintenance script; runs outside the app with a service-role
  // client to delete test users scoped to one exact target project
  'scripts/admin/delete-test-users.ts',
  // AI tool resolver calls the dedicated RLS-scoped query_transactions RPC;
  // pending extraction into a repository adapter
  'lib/ai/tools/resolvers.ts',
  // Chat needs the request user's base currency to build its tool context.
  'app/api/chat/route.ts',
  // The tax API needs the token owner's base currency to label every estimate;
  // the users-profile repository exposes no read.
  'lib/taxes/server/tax-data.ts',
  // The tax API reads the token owner's `tax_settings` row (the same data the
  // page reads in the browser) and cannot use the client module in a route
  // handler; the service role bypasses RLS, so the explicit `user_id` in the
  // query is what enforces ownership.
  'lib/taxes/server/tax-settings.ts',
  // The «Impuestos» page reads and writes its own `tax_settings` row with the
  // browser client; RLS gates every statement by `auth.uid() = user_id`.
  'lib/taxes/tax-settings.ts',
  'lib/taxes/reminders/persistence.ts',
  // The «Guardar papeles» section reads and writes its own `tax_declarations`
  // and `tax_documents` rows and its private bucket objects with the browser
  // client; RLS gates every table statement by `auth.uid() = user_id` and every
  // storage object by the owner's folder.
  'lib/taxes/documents/persistence.ts',
  // The daily tax-reminder cron runs without a session: it reads one user's
  // settings and reminder log by explicit id and claims each reminder through
  // the `send_tax_reminder` RPC (same shape as the Gmail cron).
  'lib/notifications/tax-reminders.ts',
  // Legal acceptance routes
  'app/api/legal/acceptance/route.ts',
  'lib/legal/user-data.ts',
]);

const DB_CALL_PATTERNS = [
  /\.from\(\s*['"`]/g,
  /\.rpc\(\s*['"`]/g,
  // A table name held in a constant (`.from(TABLE)`) is the same direct read;
  // matching only a literal quoted name would let it through.
  /\.from\(\s*[A-Z][A-Z0-9_]*\s*\)/g,
];

function toRelative(filePath) {
  return filePath.replaceAll('\\', '/');
}

function isSourceFile(filePath) {
  return SOURCE_EXTENSIONS.has(path.extname(filePath));
}

function shouldSkipDir(dirName) {
  return SKIP_DIRS.has(dirName);
}

function isAllowedPath(relativePath) {
  if (ALLOWED_FILES.has(relativePath)) {
    return true;
  }

  return ALLOWED_PREFIXES.some((prefix) => relativePath.startsWith(prefix));
}

function walk(directory, files = []) {
  const entries = fs.readdirSync(directory, { withFileTypes: true });

  for (const entry of entries) {
    if (entry.isDirectory() && shouldSkipDir(entry.name)) {
      continue;
    }

    const absolutePath = path.join(directory, entry.name);

    if (entry.isDirectory()) {
      walk(absolutePath, files);
      continue;
    }

    if (!entry.isFile() || !isSourceFile(absolutePath)) {
      continue;
    }

    files.push(absolutePath);
  }

  return files;
}

function findViolations(filePath) {
  const relativePath = toRelative(path.relative(ROOT, filePath));
  if (isAllowedPath(relativePath)) {
    return [];
  }

  const content = fs.readFileSync(filePath, 'utf8');
  const lines = content.split(/\r?\n/);
  const violations = [];

  lines.forEach((line, index) => {
    for (const pattern of DB_CALL_PATTERNS) {
      if (pattern.test(line)) {
        violations.push({
          path: relativePath,
          line: index + 1,
          code: line.trim(),
        });
      }
      pattern.lastIndex = 0;
    }
  });

  return violations;
}

const sourceFiles = walk(ROOT);
const violations = sourceFiles.flatMap(findViolations);

if (violations.length > 0) {
  console.error(
    'Direct DB calls detected outside allowed adapter boundaries:\n'
  );
  for (const violation of violations) {
    console.error(`${violation.path}:${violation.line}`);
    console.error(`  ${violation.code}`);
  }
  console.error(
    '\nMove DB access to repository adapters under repositories/supabase/ (or add a temporary allowlist entry with justification).'
  );
  process.exit(1);
}

console.log('DB access guard passed.');
