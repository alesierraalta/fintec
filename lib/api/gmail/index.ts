/**
 * Gmail channel into the capture inbox — module map (spec T6, #151; S2 and S6).
 *
 * The user files a bank email/screenshot under a Gmail label (default
 * `FinTec`); a cron run reads that label, downloads the usable attachments and
 * hands each one to `receiveCapture({ source: 'gmail', ... })`, so a Gmail
 * capture is indistinguishable from a terminal upload or a phone share: it
 * becomes an inbox row plus pending items, and the user confirms it in the app
 * (spec S2a / L5 — nothing outside writes money).
 *
 * FILES
 * -----
 * - `crypto.ts`       AES-256-GCM envelope for the refresh token at rest.
 * - `oauth.ts`        Authorization URL (offline access, `gmail.readonly`) and
 *                     code exchange.
 * - `client.ts`       Read-only Gmail REST calls over `fetch` (no SDK).
 * - `sync.ts`         One user's run: claim, download, `receiveCapture`.
 * - `cron.ts`         The multi-user loop (one line per user, never aborts).
 * - `dependencies.ts` Production wiring, including the service client.
 *
 * ENVIRONMENT
 * -----------
 * `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`, `GMAIL_REDIRECT_URI`,
 * `GMAIL_TOKEN_ENCRYPTION_KEY` (32 bytes, base64 or 64-char hex) and the
 * existing `CRON_SECRET`. Rotating the encryption key invalidates stored
 * tokens: the affected users reconnect Gmail.
 *
 * WHAT A FOLLOW-UP NEEDS TO WIRE THE OAUTH UI
 * -------------------------------------------
 * The HTTP routes `app/api/gmail/connect` and `app/api/gmail/callback` are NOT
 * part of this task. They are small shells over this module and every backend
 * piece they need already exists:
 *
 * 1. `GET /api/gmail/connect` (session authenticated, the app's own user):
 *    - create a random `state` (e.g. `crypto.randomUUID()`), store it in an
 *      HttpOnly, `SameSite=Lax`, short-lived cookie bound to the session;
 *    - redirect to `buildGmailAuthorizationUrl({ state, loginHint })`.
 * 2. `GET /api/gmail/callback?code=...&state=...`:
 *    - compare `state` with the cookie and reject a mismatch (CSRF);
 *    - `exchangeGmailAuthorizationCode({ code })`; if `refreshToken` is null the
 *      user did not grant offline access — ask them to retry with consent;
 *    - `encryptRefreshToken(refreshToken)` and store it with
 *      `new SupabaseGmailCredentialsRepository(serviceClient).upsertConnection({
 *      userId, email, encryptedRefreshToken })`. The client must be the
 *      service-role one, obtained outside `app/api/**` (see
 *      `lib/api/gmail/dependencies.ts`), because the browser role has no
 *      INSERT grant on the ciphertext column by design;
 *    - redirect back into the app. The email shown in the UI can come from
 *      `GET /gmail/v1/users/me/profile` (the `emailAddress` field) or be asked
 *      from the user; it is display metadata only.
 * 3. Cron registration (Vercel) for `GET /api/cron/gmail` with
 *    `Authorization: Bearer $CRON_SECRET`, every few minutes.
 * 4. An in-app screen listing `findForUser(userId)` and offering "disconnect"
 *    (delete) plus "reconnect"; it must never need the refresh token itself.
 */

export {
  GMAIL_TOKEN_ENCRYPTION_KEY_ENV,
  decryptRefreshToken,
  encryptRefreshToken,
} from './crypto';
export {
  GMAIL_READONLY_SCOPE,
  buildGmailAuthorizationUrl,
  exchangeGmailAuthorizationCode,
  readGmailOAuthConfig,
} from './oauth';
export {
  DEFAULT_MAX_MESSAGES_PER_RUN,
  createGmailClient,
  type GmailAttachmentPart,
  type GmailClient,
  type GmailMessage,
} from './client';
export {
  MAX_GMAIL_AUDIO_BYTES,
  MAX_GMAIL_IMAGE_BYTES,
  syncGmailForUser,
  usableAttachment,
  type GmailSyncDependencies,
  type GmailSyncSummary,
  type ReceiveGmailCaptureFn,
} from './sync';
export {
  runGmailCron,
  type GmailCronDependencies,
  type GmailCronResult,
} from './cron';
export {
  createGmailCronDependencies,
  createGmailSyncDependencies,
  runGmailChannelCron,
} from './dependencies';
