import { NextRequest, NextResponse } from 'next/server';
import { withErrorHandling } from '@/lib/api-middleware';
import { successResponse } from '@/lib/api-response';
import { receiveCapture } from '@/lib/api/capture-inbox/receive-capture';
import { getAuthenticatedUser } from '@/lib/auth/get-authenticated-user';
import { AppError } from '@/lib/errors/app-error';
import { createShareDependencies } from './dependencies';
import { assertMultipartShare, toShareCaptureBody } from './payload';

/**
 * The phone share target: `POST /share` (spec T7 / S6, S7).
 *
 * A PWA share sheet posts `multipart/form-data` to the `action` declared in
 * `public/manifest.json` (`share_target`), so the user shares a screenshot or
 * an audio note from the gallery / recorder straight into FinTec instead of
 * opening the app and navigating (the friction S7 describes).
 *
 * Contract:
 * - Auth is the normal Supabase session cookie, resolved by
 *   `getAuthenticatedUser` (never a query/form parameter), so the route cannot
 *   write into another user's inbox.
 * - The form is normalised by `./payload` and handed to `receiveCapture` with
 *   `source: 'share'`, i.e. the same inbox, extraction pipeline and pending
 *   items as the terminal and Gmail channels (spec S2c).
 * - NO money is written here. `receiveCapture` only creates a capture row and
 *   `receipt` pending items; the user confirms each proposed movement on
 *   `/capturas` through `settle_pending_expense`, which requires `auth.uid()`
 *   (spec S2a / L5).
 * - Success is a 303 redirect to `/capturas` so the phone lands on the
 *   confirmation screen in one tap; a caller that asks for JSON (Accept:
 *   application/json) gets the same capture as a typed envelope. Rejections are
 *   always typed envelopes (`UNSUPPORTED_MEDIA_TYPE` 415, `PAYLOAD_TOO_LARGE`
 *   413, `VALIDATION_ERROR` 400, `AUTH_ERROR` 401).
 *
 * Why there is no `app/share/page.tsx`: Next does not allow a `route.ts` and a
 * `page.tsx` in the same route segment, and the share sheet needs a POST
 * handler at exactly `/share`. The GET fallback (a browser that cannot share to
 * a PWA, or a bookmark) therefore redirects to `/capturas`, which renders the
 * same explanation (`components/share/share-fallback.tsx`) above the inbox.
 *
 * A native shell would not need this route's manifest plumbing:
 * - Android/Capacitor: an `<intent-filter>` for `android.intent.action.SEND`
 *   with `image/*` / `audio/*` in `android/app/src/main/AndroidManifest.xml`,
 *   then a small Capacitor plugin (or `App.addListener('appUrlOpen')` plus
 *   `handleOnNewIntent`) that reads `EXTRA_STREAM` / `EXTRA_TEXT` from the
 *   `Intent`, resolves the content URI, and POSTs the bytes to `/share`
 *   carrying the stored session or a `capture`-scoped personal token.
 * - iOS: a Share Extension target writing the item into an App Group container,
 *   because iOS exposes no share target for web apps at all.
 * That is deliberately NOT implemented here; the web share target already
 * covers "from the phone" without shipping a native build.
 */

const CAPTURES_PATH = '/capturas';

function wantsJson(request: NextRequest): boolean {
  const accept = (request.headers.get('accept') ?? '').toLowerCase();
  return accept.includes('application/json');
}

export const POST = withErrorHandling(async (request: NextRequest) => {
  // Session first: an unauthenticated share never reaches the parser.
  const userId = await getAuthenticatedUser(request);

  assertMultipartShare(request.headers.get('content-type'));

  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    throw new AppError(
      'The shared form could not be read',
      'MALFORMED_SHARE',
      400,
      { expected: 'multipart/form-data with title, text or files' }
    );
  }

  const body = await toShareCaptureBody(form);
  const dependencies = await createShareDependencies(userId);
  const { capture } = await receiveCapture({ userId, body }, dependencies);

  if (wantsJson(request)) {
    return NextResponse.json(successResponse({ capture }), { status: 201 });
  }

  return NextResponse.redirect(new URL(CAPTURES_PATH, request.url), 303);
});

export const GET = withErrorHandling(async (request: NextRequest) => {
  // No data is read here, so no session is required: an unsupported browser (or
  // a bookmark of the share action) is simply sent to the explanation + inbox.
  return NextResponse.redirect(new URL(CAPTURES_PATH, request.url), 303);
});

export const dynamic = 'force-dynamic';
