// =================================================================
// services/refreshSessionService.ts
// Refresh tokens per device, with rotation (plan step 1.7).
//
// Before: one `user.refersh_token` column, so logging in on a second
// device logged the first one out; tokens were stored in plain text; the
// cookie said 30 days while the token expired after 1 day.
//
// Now: one refreshSession row per device, holding only the SHA-256 hash of
// its token. Every refresh revokes the used token and issues a new one.
// Presenting a token that was rotated away more than a few seconds ago
// means it was copied: every session of that user is revoked.
// =================================================================

import { createHash, randomUUID } from "crypto";
import jwt from "jsonwebtoken";
import { PrismaClient } from "@prisma/client";
import { database } from "../lib/database";
import { jwtConfigRefershToken } from "../config/jwt";
import { metrics } from "../lib/metrics";

const DAY_MS = 24 * 3600 * 1000;
/** "Remember me" and Google logins stay signed in for 30 days, others 7. */
export const REMEMBER_LIFETIME_MS = 30 * DAY_MS;
export const DEFAULT_LIFETIME_MS = 7 * DAY_MS;
/**
 * Two tabs share the cookie and may refresh with the same token at once.
 * The loser of that race sees a just-rotated token: inside this window it is
 * a race, not theft.
 */
const ROTATION_GRACE_MS = 60 * 1000;
/**
 * Admin sessions (signed in with the 2-step code) end this long after that
 * sign-in, however often they are refreshed.
 */
export const ADMIN_SESSION_MAX_MS = 12 * 3600 * 1000;
const MAX_SESSIONS_PER_USER = 20;

export const hashToken = (token: string) => createHash("sha256").update(token).digest("hex");

export interface IssuedToken {
  token: string;
  maxAgeMs: number;
}

export type RotateResult =
  /** `mfaAt`: when the 2-step code was checked (admin sessions only). */
  | { kind: "rotated"; userId: string; next: IssuedToken; mfaAt: Date | null }
  /** Concurrent refresh from another tab: issue an access token, leave the cookie. */
  | { kind: "raced"; userId: string; mfaAt: Date | null }
  /** Unknown, expired or revoked: log in again. `reuse` = all sessions revoked. */
  | { kind: "invalid"; reuse?: boolean };

class RefreshSessionService {
  constructor(private db: PrismaClient) {}

  private sign(userId: string, lifetimeMs: number): string {
    return jwt.sign({ id: userId }, jwtConfigRefershToken.secret_key, {
      algorithm: jwtConfigRefershToken.algorithm,
      expiresIn: Math.floor(lifetimeMs / 1000),
      jwtid: randomUUID(), // every token is unique, even within one second
    });
  }

  /**
   * New session for a login. Cleans the user's dead sessions first.
   * `mfa`: an admin session (the 2-step code was checked just now).
   */
  async issue(userId: string, remember: boolean, userAgent?: string, opts: { mfa?: boolean } = {}): Promise<IssuedToken> {
    const now = new Date();
    await this.db.refreshSession.deleteMany({
      where: {
        userId,
        OR: [{ expires_at: { lt: now } }, { revoked_at: { lt: new Date(now.getTime() - DAY_MS) } }],
      },
    });
    const created = await this.create(userId, remember, userAgent, opts.mfa ? now : null);

    // Cap devices: revoke the oldest active sessions beyond the limit.
    const active = await this.db.refreshSession.findMany({
      where: { userId, revoked_at: null },
      orderBy: { created_at: "desc" },
      select: { id: true },
      skip: MAX_SESSIONS_PER_USER,
    });
    if (active.length) {
      await this.db.refreshSession.updateMany({
        where: { id: { in: active.map((a) => a.id) } },
        data: { revoked_at: now },
      });
    }
    return created.issued;
  }

  private async create(userId: string, remember: boolean, userAgent?: string, mfaAt: Date | null = null) {
    // Admin sessions last until ADMIN_SESSION_MAX_MS after the 2-step code.
    const lifetimeMs = mfaAt
      ? Math.max(1000, ADMIN_SESSION_MAX_MS - (Date.now() - mfaAt.getTime()))
      : remember
        ? REMEMBER_LIFETIME_MS
        : DEFAULT_LIFETIME_MS;
    const token = this.sign(userId, lifetimeMs);
    const row = await this.db.refreshSession.create({
      data: {
        userId,
        tokenHash: hashToken(token),
        remember,
        userAgent: userAgent?.slice(0, 255) || null,
        expires_at: new Date(Date.now() + lifetimeMs),
        mfa_at: mfaAt,
      },
      select: { id: true },
    });
    return { id: row.id, issued: { token, maxAgeMs: lifetimeMs } };
  }

  /**
   * Exchanges a refresh token for a new one. The caller has already checked
   * the JWT signature. DB errors propagate (caller answers 503).
   */
  async rotate(token: string, userAgent?: string): Promise<RotateResult> {
    const now = Date.now();
    const session = await this.db.refreshSession.findUnique({ where: { tokenHash: hashToken(token) } });

    if (!session) {
      return this.rotateLegacy(token, userAgent);
    }
    if (session.expires_at.getTime() <= now) return { kind: "invalid" };
    const mfaAt: Date | null = session.mfa_at ?? null;
    if (mfaAt && now - mfaAt.getTime() >= ADMIN_SESSION_MAX_MS) return { kind: "invalid" };

    if (session.revoked_at) {
      const age = now - session.revoked_at.getTime();
      if (session.replaced_by && age <= ROTATION_GRACE_MS) {
        metrics.inc("auth.refresh.raced");
        return { kind: "raced", userId: session.userId, mfaAt };
      }
      if (session.replaced_by) {
        // A rotated-away token used again later: it was copied. Log out everywhere.
        metrics.inc("auth.refresh.reuse");
        console.warn(`Refresh token reuse detected for user ${session.userId}; revoking all sessions.`);
        await this.revokeAll(session.userId);
        return { kind: "invalid", reuse: true };
      }
      return { kind: "invalid" }; // logged out
    }

    // Create the replacement first, then claim the old row. If another
    // request claimed it in between, drop ours and treat it as a race.
    const next = await this.create(session.userId, session.remember, userAgent ?? session.userAgent ?? undefined, mfaAt);
    const claimed = await this.db.refreshSession.updateMany({
      where: { id: session.id, revoked_at: null },
      data: { revoked_at: new Date(), replaced_by: next.id },
    });
    if (claimed.count === 0) {
      await this.db.refreshSession.delete({ where: { id: next.id } }).catch(() => {});
      return { kind: "raced", userId: session.userId, mfaAt };
    }
    metrics.inc("auth.refresh.rotated");
    return { kind: "rotated", userId: session.userId, next: next.issued, mfaAt };
  }

  /**
   * Tokens issued before step 1.7 live in user.refersh_token. Accept one
   * once, move it to a session and clear the column.
   */
  private async rotateLegacy(token: string, userAgent?: string): Promise<RotateResult> {
    const owner = await this.db.user.findUnique({ where: { refersh_token: token }, select: { id: true } });
    if (!owner) return { kind: "invalid" };

    const cleared = await this.db.user.updateMany({
      where: { id: owner.id, refersh_token: token },
      data: { refersh_token: null },
    });
    if (cleared.count === 0) return { kind: "raced", userId: owner.id, mfaAt: null };

    // Old tokens were either 1 or 30 days: treat as "remember me" so nobody
    // who chose it is logged out early.
    const next = await this.create(owner.id, true, userAgent);
    metrics.inc("auth.refresh.legacyMigrated");
    return { kind: "rotated", userId: owner.id, next: next.issued, mfaAt: null };
  }

  /** Logout on this device only. Never throws. */
  async revoke(token: string) {
    const tokenHash = hashToken(token);
    await this.db.refreshSession
      .updateMany({ where: { tokenHash, revoked_at: null }, data: { revoked_at: new Date() } })
      .catch((err) => console.error("refresh revoke failed:", err?.message ?? err));
    await this.db.user
      .updateMany({ where: { refersh_token: token }, data: { refersh_token: null } })
      .catch((err) => console.error("legacy refresh revoke failed:", err?.message ?? err));
  }

  /** Signs the user out of the admin on every device (2-step code reset). */
  async revokeAdminSessions(userId: string) {
    await this.db.refreshSession.updateMany({
      where: { userId, revoked_at: null, mfa_at: { not: null } },
      data: { revoked_at: new Date() },
    });
  }

  /** Every device (password change, token theft). */
  async revokeAll(userId: string) {
    await this.db.refreshSession.updateMany({
      where: { userId, revoked_at: null },
      data: { revoked_at: new Date() },
    });
    await this.db.user.update({ where: { id: userId }, data: { refersh_token: null } });
  }
}

export const refreshSessionService = new RefreshSessionService(database);
