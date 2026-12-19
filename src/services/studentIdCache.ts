// =================================================================
// services/studentIdCache.ts
// userId -> studentProfile.id (step 1.6).
//
// New access tokens carry the student id as `sid`, so the auth middleware
// needs no lookup. This cache serves tokens issued before that (and the
// token issuers), so each user costs at most one DB read per hour per
// process instead of one per request.
// =================================================================

import { database } from "../lib/database";

const MAX_ENTRIES = 10_000;
const TTL_MS = 60 * 60 * 1000;

class StudentIdCache {
  private entries = new Map<string, { sid: string; expiresAt: number }>();
  private inFlight = new Map<string, Promise<string | null>>();

  /**
   * The student id, or null if the user has no student profile.
   * Throws on DB errors (callers answer 503, not 401).
   */
  async get(userId: string): Promise<string | null> {
    const hit = this.entries.get(userId);
    if (hit && hit.expiresAt > Date.now()) {
      // Map keeps insertion order: re-insert to mark as recently used.
      this.entries.delete(userId);
      this.entries.set(userId, hit);
      return hit.sid;
    }

    // Many parallel requests from one user share a single DB read.
    let pending = this.inFlight.get(userId);
    if (!pending) {
      pending = database.studentProfile
        .findUnique({ where: { user_id: userId }, select: { id: true } })
        .then((row) => {
          if (row?.id) this.set(userId, row.id);
          return row?.id ?? null;
        })
        .finally(() => this.inFlight.delete(userId));
      this.inFlight.set(userId, pending);
    }
    return pending;
  }

  set(userId: string, sid: string) {
    this.entries.delete(userId);
    this.entries.set(userId, { sid, expiresAt: Date.now() + TTL_MS });
    if (this.entries.size > MAX_ENTRIES) {
      // Evict the least recently used entry.
      const oldest = this.entries.keys().next().value;
      if (oldest !== undefined) this.entries.delete(oldest);
    }
  }

  get size() {
    return this.entries.size;
  }
}

export const studentIdCache = new StudentIdCache();
