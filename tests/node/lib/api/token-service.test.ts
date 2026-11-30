import { createHash } from 'node:crypto';
import {
  API_TOKEN_PREFIX,
  createToken,
  generateRawToken,
  hasScope,
  hashToken,
  normalizeScopes,
  resolveToken,
  revokeToken,
  type ApiTokenScope,
} from '@/lib/api/tokens/token-service';
import { ValidationError } from '@/lib/errors/validation-error';
import { NotFoundError } from '@/lib/errors/not-found-error';

type TokenRow = {
  id: string;
  user_id: string;
  label: string;
  token_hash: string;
  scopes: string[];
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

type RecordedOperation =
  | { op: 'insert'; payload: Record<string, unknown> }
  | { op: 'update'; payload: Record<string, unknown> }
  | { op: 'eq'; payload: { column: string; value: unknown } };

const FIXED_NOW = '2026-12-01T12:00:00.000Z';

function tokenRow(overrides: Partial<TokenRow> = {}): TokenRow {
  return {
    id: 'token-1',
    user_id: 'user-a',
    label: 'laptop',
    token_hash: hashToken('ftk_seeded'),
    scopes: ['read'],
    created_at: FIXED_NOW,
    last_used_at: null,
    revoked_at: null,
    ...overrides,
  };
}

/**
 * Minimal in-memory stand-in for the subset of the Supabase client that the
 * token service uses. Recorded operations let the tests assert that every
 * user-scoped query carries an explicit `user_id` filter.
 */
function createFakeTokenClient(seed: TokenRow[] = []) {
  const rows = seed.map((row) => ({ ...row, scopes: [...row.scopes] }));
  const operations: RecordedOperation[] = [];
  let idSequence = rows.length;

  const from = (table: string) => {
    if (table !== 'api_tokens') {
      throw new Error(`unexpected table in token service: ${table}`);
    }

    let mode: 'select' | 'insert' | 'update' = 'select';
    let payload: Record<string, unknown> | null = null;
    const filters: Array<[string, unknown]> = [];

    const matches = () =>
      rows.filter((row) =>
        filters.every(
          ([column, value]) =>
            (row as Record<string, unknown>)[column] === value
        )
      );

    const execute = (): TokenRow | null => {
      if (mode === 'insert') {
        idSequence += 1;
        const inserted: TokenRow = {
          id: `token-${idSequence}`,
          user_id: String(payload?.user_id),
          label: String(payload?.label),
          token_hash: String(payload?.token_hash),
          scopes: [...((payload?.scopes as string[]) ?? [])],
          created_at: FIXED_NOW,
          last_used_at: null,
          revoked_at: null,
        };
        rows.push(inserted);
        return { ...inserted, scopes: [...inserted.scopes] };
      }

      const matched = matches();

      if (mode === 'update') {
        if (matched.length === 0) return null;
        matched.forEach((row) => Object.assign(row, payload));
        return { ...matched[0], scopes: [...matched[0].scopes] };
      }

      if (matched.length === 0) return null;
      return { ...matched[0], scopes: [...matched[0].scopes] };
    };

    const builder = {
      select: () => builder,
      insert: (value: Record<string, unknown>) => {
        mode = 'insert';
        payload = value;
        operations.push({ op: 'insert', payload: value });
        return builder;
      },
      update: (value: Record<string, unknown>) => {
        mode = 'update';
        payload = value;
        operations.push({ op: 'update', payload: value });
        return builder;
      },
      eq: (column: string, value: unknown) => {
        filters.push([column, value]);
        operations.push({ op: 'eq', payload: { column, value } });
        return builder;
      },
      single: async () => {
        const data = execute();
        if (!data) {
          return {
            data: null,
            error: { code: 'PGRST116', message: 'no rows returned' },
          };
        }
        return { data, error: null };
      },
      maybeSingle: async () => ({ data: execute(), error: null }),
    };

    return builder;
  };

  return {
    client: { from } as never,
    rows,
    operations,
  };
}

function filteredColumns(operations: RecordedOperation[]): string[] {
  return operations
    .filter((operation) => operation.op === 'eq')
    .map((operation) => (operation.payload as { column: string }).column);
}

describe('token-service token format', () => {
  it('generates ftk_ prefixed tokens with 32 random bytes of base64url', () => {
    const token = generateRawToken();

    expect(token.startsWith(`${API_TOKEN_PREFIX}`)).toBe(true);

    const body = token.slice(API_TOKEN_PREFIX.length);
    expect(Buffer.from(body, 'base64url')).toHaveLength(32);
    expect(generateRawToken()).not.toBe(token);
  });

  it('hashes tokens with SHA-256 hex', () => {
    const token = 'ftk_abc';
    const expected = createHash('sha256').update(token).digest('hex');

    expect(hashToken(token)).toBe(expected);
    expect(hashToken(token)).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('createToken', () => {
  it('returns the raw token once and a row without the hash', async () => {
    const { client, rows } = createFakeTokenClient();

    const created = await createToken(
      { userId: 'user-a', label: 'laptop', scopes: ['read', 'capture'] },
      { supabase: client }
    );

    expect(created.token.startsWith(API_TOKEN_PREFIX)).toBe(true);
    expect(created.row).toMatchObject({
      userId: 'user-a',
      label: 'laptop',
      scopes: ['read', 'capture'],
      revokedAt: null,
      lastUsedAt: null,
    });
    expect(Object.keys(created.row)).not.toContain('tokenHash');
    expect(JSON.stringify(created.row)).not.toContain(hashToken(created.token));

    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).toBe(hashToken(created.token));
    expect(rows[0].token_hash).not.toBe(created.token);
  });

  it('defaults to the read scope when none is provided', async () => {
    const { client } = createFakeTokenClient();

    const created = await createToken(
      { userId: 'user-a', label: 'laptop' },
      { supabase: client }
    );

    expect(created.row.scopes).toEqual(['read']);
  });

  it('rejects empty labels and unknown scopes', async () => {
    const { client } = createFakeTokenClient();

    await expect(
      createToken({ userId: 'user-a', label: '   ' }, { supabase: client })
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(
      createToken(
        { userId: 'user-a', label: 'laptop', scopes: ['admin'] },
        { supabase: client }
      )
    ).rejects.toBeInstanceOf(ValidationError);

    await expect(
      createToken(
        { userId: 'user-a', label: 'laptop', scopes: [] },
        { supabase: client }
      )
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('resolveToken', () => {
  it('resolves a valid token to its owner, scopes and token id', async () => {
    const { client, rows, operations } = createFakeTokenClient([
      tokenRow({
        token_hash: hashToken('ftk_valid'),
        scopes: ['read', 'write'],
      }),
    ]);

    const resolved = await resolveToken('ftk_valid', { supabase: client });

    expect(resolved).toEqual({
      tokenId: 'token-1',
      userId: 'user-a',
      scopes: ['read', 'write'],
    });
    expect(rows[0].last_used_at).not.toBeNull();

    // The last_used_at touch must stay scoped to the token owner.
    expect(filteredColumns(operations)).toContain('user_id');
  });

  it('returns null for an unknown token', async () => {
    const { client } = createFakeTokenClient([tokenRow()]);

    await expect(
      resolveToken('ftk_unknown', { supabase: client })
    ).resolves.toBeNull();
  });

  it('returns null for a revoked token', async () => {
    const { client, rows } = createFakeTokenClient([
      tokenRow({ token_hash: hashToken('ftk_revoked'), revoked_at: FIXED_NOW }),
    ]);

    await expect(
      resolveToken('ftk_revoked', { supabase: client })
    ).resolves.toBeNull();
    expect(rows[0].last_used_at).toBeNull();
  });

  it('returns null for tokens without the ftk_ prefix', async () => {
    const { client } = createFakeTokenClient([
      tokenRow({ token_hash: hashToken('not-a-token') }),
    ]);

    await expect(
      resolveToken('not-a-token', { supabase: client })
    ).resolves.toBeNull();
    await expect(resolveToken('', { supabase: client })).resolves.toBeNull();
  });
});

describe('revokeToken', () => {
  it('stamps revoked_at for the owning user', async () => {
    const { client, rows } = createFakeTokenClient([tokenRow()]);

    const revoked = await revokeToken(
      { tokenId: 'token-1', userId: 'user-a' },
      { supabase: client }
    );

    expect(revoked.revokedAt).not.toBeNull();
    expect(rows[0].revoked_at).toBe(revoked.revokedAt);
  });

  it('is idempotent and keeps the original revocation timestamp', async () => {
    const { client, rows } = createFakeTokenClient([
      tokenRow({ revoked_at: '2026-11-01T00:00:00.000Z' }),
    ]);

    const first = await revokeToken(
      { tokenId: 'token-1', userId: 'user-a' },
      { supabase: client }
    );
    const second = await revokeToken(
      { tokenId: 'token-1', userId: 'user-a' },
      { supabase: client }
    );

    expect(first.revokedAt).toBe('2026-11-01T00:00:00.000Z');
    expect(second.revokedAt).toBe('2026-11-01T00:00:00.000Z');
    expect(rows[0].revoked_at).toBe('2026-11-01T00:00:00.000Z');
  });

  it('refuses to revoke another user token', async () => {
    const { client, rows } = createFakeTokenClient([tokenRow()]);

    await expect(
      revokeToken(
        { tokenId: 'token-1', userId: 'user-b' },
        { supabase: client }
      )
    ).rejects.toBeInstanceOf(NotFoundError);

    expect(rows[0].revoked_at).toBeNull();
  });
});

describe('scope helpers', () => {
  it('normalizes and validates scopes', () => {
    expect(normalizeScopes(undefined)).toEqual(['read']);
    expect(normalizeScopes(['write', 'read'])).toEqual(['write', 'read']);
    expect(() => normalizeScopes(['nope'])).toThrow(ValidationError);
    expect(() => normalizeScopes('read')).toThrow(ValidationError);
  });

  it('enforces literal scope membership', () => {
    const scopes: ApiTokenScope[] = ['read'];

    expect(hasScope(scopes, 'read')).toBe(true);
    expect(hasScope(scopes, 'write')).toBe(false);
    expect(hasScope(['capture'], 'read')).toBe(false);
  });
});
