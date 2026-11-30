import {
  GMAIL_TOKEN_ENCRYPTION_KEY_ENV,
  decryptRefreshToken,
  encryptRefreshToken,
} from '@/lib/api/gmail/crypto';
import { AppError } from '@/lib/errors/app-error';

const KEY_BYTES = Buffer.alloc(32, 7);
const KEY_BASE64 = KEY_BYTES.toString('base64');
const KEY_HEX = KEY_BYTES.toString('hex');

const REFRESH_TOKEN = '1//0gL-example-refresh-token-value';

function withKey(value: string | undefined): void {
  if (value === undefined) {
    delete process.env[GMAIL_TOKEN_ENCRYPTION_KEY_ENV];
    return;
  }
  process.env[GMAIL_TOKEN_ENCRYPTION_KEY_ENV] = value;
}

describe('gmail refresh-token encryption (T6, #151)', () => {
  const originalKey = process.env[GMAIL_TOKEN_ENCRYPTION_KEY_ENV];

  afterEach(() => {
    withKey(originalKey);
  });

  it('round-trips a refresh token through AES-256-GCM', () => {
    withKey(KEY_BASE64);

    const envelope = encryptRefreshToken(REFRESH_TOKEN);

    expect(decryptRefreshToken(envelope)).toBe(REFRESH_TOKEN);
  });

  it('never returns the plaintext from the stored envelope', () => {
    withKey(KEY_BASE64);

    const envelope = encryptRefreshToken(REFRESH_TOKEN);

    expect(envelope).not.toContain(REFRESH_TOKEN);
    expect(envelope.startsWith('v1.')).toBe(true);
    expect(decryptRefreshToken(envelope)).not.toBe(envelope);
  });

  it('uses a fresh IV per encryption so equal tokens never share a ciphertext', () => {
    withKey(KEY_BASE64);

    const first = encryptRefreshToken(REFRESH_TOKEN);
    const second = encryptRefreshToken(REFRESH_TOKEN);

    expect(first).not.toBe(second);
    expect(decryptRefreshToken(first)).toBe(REFRESH_TOKEN);
    expect(decryptRefreshToken(second)).toBe(REFRESH_TOKEN);
  });

  it('accepts a 64 character hex key as well as base64', () => {
    withKey(KEY_HEX);

    const envelope = encryptRefreshToken(REFRESH_TOKEN);

    expect(decryptRefreshToken(envelope)).toBe(REFRESH_TOKEN);
  });

  it('rejects a tampered envelope instead of returning garbage', () => {
    withKey(KEY_BASE64);

    const envelope = encryptRefreshToken(REFRESH_TOKEN);
    const parts = envelope.split('.');
    const tamperedCiphertext = Buffer.from(parts[3], 'base64');
    tamperedCiphertext[0] = tamperedCiphertext[0] ^ 0xff;
    const tampered = [
      parts[0],
      parts[1],
      parts[2],
      tamperedCiphertext.toString('base64'),
    ].join('.');

    expect(() => decryptRefreshToken(tampered)).toThrow(AppError);
    expect(() => decryptRefreshToken(tampered)).toThrow(/decrypt/i);
  });

  it('rejects an envelope produced with a different key', () => {
    withKey(KEY_BASE64);
    const envelope = encryptRefreshToken(REFRESH_TOKEN);

    withKey(Buffer.alloc(32, 9).toString('base64'));

    expect(() => decryptRefreshToken(envelope)).toThrow(AppError);
  });

  it('fails loudly when the server key is missing', () => {
    withKey(undefined);

    expect(() => encryptRefreshToken(REFRESH_TOKEN)).toThrow(AppError);
    try {
      encryptRefreshToken(REFRESH_TOKEN);
    } catch (error) {
      expect((error as AppError).code).toBe('GMAIL_ENCRYPTION_KEY_MISSING');
    }
  });

  it('rejects a key that is not 32 bytes', () => {
    withKey(Buffer.alloc(16, 1).toString('base64'));

    expect(() => encryptRefreshToken(REFRESH_TOKEN)).toThrow(AppError);
    try {
      encryptRefreshToken(REFRESH_TOKEN);
    } catch (error) {
      expect((error as AppError).code).toBe('GMAIL_ENCRYPTION_KEY_INVALID');
    }
  });

  it('refuses to encrypt an empty token', () => {
    withKey(KEY_BASE64);

    expect(() => encryptRefreshToken('  ')).toThrow(AppError);
  });

  it('refuses a malformed envelope', () => {
    withKey(KEY_BASE64);

    expect(() => decryptRefreshToken('not-an-envelope')).toThrow(AppError);
    expect(() => decryptRefreshToken('v2.a.b.c')).toThrow(AppError);
  });
});
