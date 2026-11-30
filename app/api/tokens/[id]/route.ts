import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { revokeToken } from '@/lib/api/tokens/token-service';
import { withErrorHandling } from '@/lib/api-middleware';
import { successResponse } from '@/lib/api-response';
import { AuthError } from '@/lib/errors/auth-error';
import { ValidationError } from '@/lib/errors/validation-error';

type TokenRouteContext = { params: Promise<{ id: string }> };

// DELETE /api/tokens/[id] - Revoke a personal access token (no row delete).
// Cookie-authenticated and idempotent: revoking twice returns the original
// revocation timestamp.
export const DELETE = withErrorHandling<[TokenRouteContext]>(
  async (_request: NextRequest, { params }) => {
    const supabase = await createClient();
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      throw new AuthError('Unauthorized');
    }

    const { id } = await params;
    if (!id) {
      throw new ValidationError('Token id is required');
    }

    const revoked = await revokeToken({ tokenId: id, userId: user.id });

    return NextResponse.json(
      successResponse({ id: revoked.id, revokedAt: revoked.revokedAt })
    );
  }
);
