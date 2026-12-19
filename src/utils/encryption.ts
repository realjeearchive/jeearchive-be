import crypto from 'crypto';
import { ENCRYPTION_KEY, IV_LENGTH } from '../config/env';

/**
 * The response-encryption key from env. No built-in fallback any more
 * (step 2.7): a missing or wrong-length key is a configuration error, and
 * the API refuses to start (see assertEncryptionKey in server.ts).
 */
function encryptionKey(): Buffer {
  const rawKey = ENCRYPTION_KEY;
  if (!rawKey) throw new Error('ENCRYPTION_KEY is not set.');
  if (Buffer.byteLength(rawKey) !== 32) {
    throw new Error(`Invalid ENCRYPTION_KEY length. Expected 32 bytes, got ${Buffer.byteLength(rawKey)}.`);
  }
  return Buffer.from(rawKey);
}

/** Throws at startup if ENCRYPTION_KEY is missing or not 32 bytes. */
export function assertEncryptionKey(): void {
  encryptionKey();
}

export function encryptPayload(data: any): string {
  if (!data) return "";

  const text = JSON.stringify(data);
  const ivLengthVal = parseInt(String(IV_LENGTH || '16'), 10);
  const iv = crypto.randomBytes(ivLengthVal);
  const cipher = crypto.createCipheriv('aes-256-cbc', encryptionKey(), iv);

  let encrypted = cipher.update(text);
  encrypted = Buffer.concat([encrypted, cipher.final()]);

  return iv.toString('hex') + ':' + encrypted.toString('hex');
}
