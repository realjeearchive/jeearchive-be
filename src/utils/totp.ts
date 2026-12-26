// =================================================================
// utils/totp.ts
// Pure helpers for the admin's 2-step code (no database, so unit tests can
// load them). Used by services/twoFactorService.ts.
// =================================================================

import { createCipheriv, createDecipheriv, randomBytes } from "crypto";
import { Secret, TOTP } from "otpauth";

export const TOTP_PERIOD_SEC = 30;
const ISSUER = "JEE Archive Admin";
/** Accept the previous and next code too: phones' clocks drift a little. */
const WINDOW = 1;

export class TwoFactorNotConfigured extends Error {
  constructor() {
    super("ADMIN_2FA_KEY is not set: the admin's 2-step login can't work.");
  }
}

/** 32-byte key from ADMIN_2FA_KEY: 64 hex characters or base64 of 32 bytes. */
export function keyFrom(raw: string | undefined): Buffer {
  if (!raw) throw new TwoFactorNotConfigured();
  const value = raw.trim();
  const key = /^[0-9a-f]{64}$/i.test(value) ? Buffer.from(value, "hex") : Buffer.from(value, "base64");
  if (key.length !== 32) throw new Error("ADMIN_2FA_KEY must be 32 bytes (64 hex characters or base64).");
  return key;
}

export function seal(plain: string, key: Buffer): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return `v1:${Buffer.concat([iv, cipher.getAuthTag(), data]).toString("base64")}`;
}

export function unseal(sealed: string, key: Buffer): string {
  if (!sealed.startsWith("v1:")) throw new Error("Unknown secret format");
  const raw = Buffer.from(sealed.slice(3), "base64");
  const decipher = createDecipheriv("aes-256-gcm", key, raw.subarray(0, 12));
  decipher.setAuthTag(raw.subarray(12, 28));
  return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString("utf8");
}

/** "123 456" → "123456"; anything that isn't 6 digits → null. */
export function normaliseCode(code: unknown): string | null {
  if (typeof code !== "string" && typeof code !== "number") return null;
  const digits = String(code).replace(/\s+/g, "");
  return /^\d{6}$/.test(digits) ? digits : null;
}

export const totpFor = (base32: string, label = "admin") =>
  new TOTP({ issuer: ISSUER, label, algorithm: "SHA1", digits: 6, period: TOTP_PERIOD_SEC, secret: Secret.fromBase32(base32) });

/** The 30-second step a code belongs to, or null if it's wrong. */
export function matchingStep(base32: string, code: string, nowMs: number): number | null {
  const delta = totpFor(base32).validate({ token: code, timestamp: nowMs, window: WINDOW });
  return delta === null ? null : Math.floor(nowMs / 1000 / TOTP_PERIOD_SEC) + delta;
}
