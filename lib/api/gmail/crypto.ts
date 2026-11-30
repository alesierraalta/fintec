import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { AppError } from '@/lib/errors/app-error';

/**
 * Encryption of the Gmail refresh token at rest (spec T6 / S6).
 *
 * The refresh token is the only long-lived credential the Gmail channel holds,
 * so it never touches the database in clear:
 * - AES-256-GCM, a 32-byte server-side key from `GMAIL_TOKEN_ENCRYPTION_KEY`
 *   (base64 or 64-char hex), a fresh 12-byte IV per encryption.
 * - The stored value is the self-describing envelope
 *   `v1.<base64 iv>.<base64 auth tag>.<base64 ciphertext>`; the migration CHECK
 *   only accepts that prefix, so a plaintext token cannot be stored by mistake.
 * - The key lives only in the server environment: a database dump alone does
 *   not yield a usable Gmail credential. Rotating the key means the user
 *   reconnects Gmail, which is the intended trade-off.
 *
 * GCM is authenticated, so a tampered or foreign-key envelope fails loudly
 * instead of decrypting to garbage that Google would then reject.
 */

export const GMAIL_TOKEN_ENCRYPTION_KEY_ENV = 'GMAIL_TOKEN_ENCRYPTION_KEY';

const ENVELOPE_VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const KEY_BYTES = 32;
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;

function keyMissing(): AppError {
  return new AppError(
    `Gmail token encryption key is not configured (${GMAIL_TOKEN_ENCRYPTION_KEY_ENV})`,
    'GMAIL_ENCRYPTION_KEY_MISSING',
    500
  );
}

function keyInvalid(reason: string): AppError {
  return new AppError(
    `Gmail token encryption key is invalid: ${reason}`,
    'GMAIL_ENCRYPTION_KEY_INVALID',
    500
  );
}

function decryptFailed(reason: string): AppError {
  return new AppError(
    `Stored Gmail refresh token could not be decrypted: ${reason}`,
    'GMAIL_TOKEN_DECRYPT_FAILED',
    500
  );
}

/**
 * Reads the key for every operation instead of caching it at module load, so a
 * test (or a rotated secret in a long-lived process) is picked up immediately
 * and a missing key fails at the call site with a typed error.
 */
function readKey(): Buffer {
  const raw = process.env[GMAIL_TOKEN_ENCRYPTION_KEY_ENV]?.trim();
  if (!raw) throw keyMissing();

  if (/^[0-9a-fA-F]{64}$/.test(raw)) {
    return Buffer.from(raw, 'hex');
  }

  const base64 = Buffer.from(raw, 'base64');
  // `Buffer.from(x, 'base64')` never throws: it silently drops invalid input,
  // so the length check is what actually validates the key.
  if (base64.length !== KEY_BYTES) {
    throw keyInvalid(
      `expected ${KEY_BYTES} bytes as base64 or ${KEY_BYTES * 2} hex characters`
    );
  }

  return base64;
}

export function encryptRefreshToken(plaintext: string): string {
  const token = plaintext?.trim();
  if (!token) {
    throw new AppError(
      'Refusing to encrypt an empty Gmail refresh token',
      'GMAIL_TOKEN_MISSING',
      400
    );
  }

  const key = readKey();
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(token, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();

  return [
    ENVELOPE_VERSION,
    iv.toString('base64'),
    authTag.toString('base64'),
    ciphertext.toString('base64'),
  ].join('.');
}

export function decryptRefreshToken(envelope: string): string {
  const key = readKey();
  const parts = (envelope ?? '').split('.');

  if (parts.length !== 4 || parts[0] !== ENVELOPE_VERSION) {
    throw decryptFailed(
      'malformed envelope, expected v1.<iv>.<tag>.<ciphertext>'
    );
  }

  const iv = Buffer.from(parts[1], 'base64');
  const authTag = Buffer.from(parts[2], 'base64');
  const ciphertext = Buffer.from(parts[3], 'base64');

  if (iv.length !== IV_BYTES || authTag.length !== AUTH_TAG_BYTES) {
    throw decryptFailed('malformed envelope, bad iv or auth tag length');
  }

  try {
    const decipher = createDecipheriv(ALGORITHM, key, iv);
    decipher.setAuthTag(authTag);
    return Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    // Never surface the crypto error itself: it can hint at key material.
    throw decryptFailed('wrong key or tampered ciphertext');
  }
}
