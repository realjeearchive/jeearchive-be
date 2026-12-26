// =================================================================
// services/twoFactorService.ts
// The admin's 2-step code: TOTP (RFC 6238), the 6-digit code an
// authenticator app (Google Authenticator, Authy, 1Password…) shows.
//
// - Setup: a secret is made and shown once as a QR code; it becomes active
//   only after the first correct code, so a mistyped setup can't lock you out.
// - Each code works once (lastUsedStep), so a code seen over your shoulder
//   can't be reused in the same 30 seconds.
// - Secrets are encrypted with ADMIN_2FA_KEY (AES-256-GCM). That key lives
//   only on the server; ENCRYPTION_KEY can't be used, the frontend has it.
// - Lost phone: `npm run script:developers -- reset-2fa <email>`.
// =================================================================

import { PrismaClient } from "@prisma/client";
import { Secret } from "otpauth";
import { database } from "../lib/database";
import { keyFrom, matchingStep, normaliseCode, seal, totpFor, unseal } from "../utils/totp";

export { TwoFactorNotConfigured } from "../utils/totp";

export type TwoFactorState = "off" | "pending" | "on";

export class TwoFactorService {
  constructor(
    private db: PrismaClient,
    private readKey: () => string | undefined = () => process.env.ADMIN_2FA_KEY,
    private now: () => number = Date.now,
  ) {}

  private key() {
    return keyFrom(this.readKey());
  }

  async state(userId: string): Promise<TwoFactorState> {
    this.key(); // fail early (503) when the server isn't set up
    const row = await this.db.adminTwoFactor.findUnique({ where: { userId } });
    if (row?.secret && row.enabled_at) return "on";
    return row?.pendingSecret ? "pending" : "off";
  }

  /**
   * Secret for the authenticator app. Asking again during setup returns the
   * same secret, so a QR code already scanned stays valid.
   */
  async beginSetup(userId: string, email: string): Promise<{ secret: string; otpauthUrl: string }> {
    const key = this.key();
    const row = await this.db.adminTwoFactor.findUnique({ where: { userId } });
    if (row?.secret && row.enabled_at) throw new Error("2-step login is already on for this account");

    let base32 = row?.pendingSecret ? unseal(row.pendingSecret, key) : null;
    if (!base32) {
      base32 = new Secret({ size: 20 }).base32;
      const pendingSecret = seal(base32, key);
      await this.db.adminTwoFactor.upsert({
        where: { userId },
        create: { userId, pendingSecret },
        update: { pendingSecret, secret: null, enabled_at: null, lastUsedStep: null },
      });
    }
    return { secret: base32, otpauthUrl: totpFor(base32, email).toString() };
  }

  /** First code during setup. Right code → 2-step login is on. */
  async confirmSetup(userId: string, code: unknown): Promise<boolean> {
    const key = this.key();
    const digits = normaliseCode(code);
    const row = await this.db.adminTwoFactor.findUnique({ where: { userId } });
    if (!digits || !row?.pendingSecret) return false;

    const now = this.now();
    const step = matchingStep(unseal(row.pendingSecret, key), digits, now);
    if (step === null) return false;

    const turnedOn = await this.db.adminTwoFactor.updateMany({
      where: { userId, pendingSecret: row.pendingSecret, enabled_at: null },
      data: { secret: row.pendingSecret, pendingSecret: null, enabled_at: new Date(now), lastUsedStep: step },
    });
    return turnedOn.count === 1;
  }

  /** A code at sign-in. Each code is accepted once. */
  async verify(userId: string, code: unknown): Promise<boolean> {
    const key = this.key();
    const digits = normaliseCode(code);
    const row = await this.db.adminTwoFactor.findUnique({ where: { userId } });
    if (!digits || !row?.secret || !row.enabled_at) return false;

    const step = matchingStep(unseal(row.secret, key), digits, this.now());
    if (step === null) return false;

    // Atomic: two requests with the same code can't both win.
    const used = await this.db.adminTwoFactor.updateMany({
      where: { userId, OR: [{ lastUsedStep: null }, { lastUsedStep: { lt: step } }] },
      data: { lastUsedStep: step },
    });
    return used.count === 1;
  }

  /** Turns it off (lost phone). The next admin sign-in sets it up again. */
  async reset(userId: string): Promise<void> {
    await this.db.adminTwoFactor.deleteMany({ where: { userId } });
  }
}

export const twoFactorService = new TwoFactorService(database);
