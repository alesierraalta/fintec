import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { createToken } from '@/lib/api/tokens/token-service';
import { withErrorHandling } from '@/lib/api-middleware';
import { successResponse } from '@/lib/api-response';
import { AuthError } from '@/lib/errors/auth-error';
import { ValidationError } from '@/lib/errors/validation-error';

type CreateTokenBody = {
  label?: unknown;
  scopes?: unknown;
};

async function readBody(request: NextRequest): Promise<CreateTokenBody> {
  try {
    const body = await request.json();
    if (!body || typeof body !== 'object') {
      throw new ValidationError('Request body must be a JSON object');
    }
    return body as CreateTokenBody;
  } catch (error) {
    if (error instanceof ValidationError) {
      throw error;
    }
    throw new ValidationError('Request body must be valid JSON');
  }
}

// POST /api/tokens - Issue a personal access token for an external client.
// Cookie-authenticated: issuance is a user action inside the app, never
// something a bearer token can do. The raw token is returned exactly once.
export const POST = withErrorHandling(async (request: NextRequest) => {
  const supabase = await createClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    throw new AuthError('Unauthorized');
  }

  const body = await readBody(request);

  const label = typeof body.label === 'string' ? body.label.trim() : '';
  if (!label) {
    throw new ValidationError('Missing required field: label');
  }

  const created = await createToken({
    userId: user.id,
    label,
    scopes: body.scopes,
  });

  // Explicit projection: the hash never leaves the service layer.
  return NextResponse.json(
    successResponse({
      id: created.row.id,
      label: created.row.label,
      scopes: created.row.scopes,
      createdAt: created.row.createdAt,
      token: created.token,
    }),
    { status: 201 }
  );
});
