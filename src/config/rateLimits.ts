// =================================================================
// config/rateLimits.ts
// Every per-user token-bucket limit in one place (plan step 1.2).
//
// Each bucket is per user per route: `burst` requests are allowed at once,
// then one more every `everySec` seconds. Limits are sized to stop scripts
// and runaway loops, never a normal student. Frontend call patterns
// (jeearchive-frontend, Dec 2026) are noted next to each limit.
//
// Before 1.2 most routes allowed 1 request then 1 per 1-4 s, and (until
// 1.1/0.1) the key was the proxy IP, so the whole site shared those numbers.
// =================================================================

export interface BucketLimit {
  burst: number; // bucket capacity
  everySec: number; // seconds per refilled token
}

export const RATE_LIMITS = {
  // ── Test engine ─────────────────────────────────────────────────
  // Autosave every 2 min + a flush on every tab hide/pagehide.
  // A 429 here means answers wait for the next save, so allow bursts.
  testUpdate: { burst: 6, everySec: 10 },
  // Test page + solutions page + reloads.
  testGetPaper: { burst: 5, everySec: 5 },
  testCreate: { burst: 3, everySec: 20 },
  testSubmit: { burst: 3, everySec: 20 },
  testLastDetails: { burst: 10, everySec: 2 },
  testPaperAttempts: { burst: 5, everySec: 2 },

  // ── Analytics (heavy: ~10-14 DB queries each until step 4.2) ─────
  analyticsDashboard: { burst: 3, everySec: 10 },
  analyticsWindow: { burst: 3, everySec: 10 },
  analyticsTest: { burst: 5, everySec: 5 },

  // ── Chapter-wise practice ───────────────────────────────────────
  chapterInfo: { burst: 5, everySec: 5 },
  // Fetched on every "next question" click.
  chapterAttempts: { burst: 20, everySec: 1 },
  chapterSubmit: { burst: 10, everySec: 1 },

  // ── Small reads/writes ──────────────────────────────────────────
  banner: { burst: 5, everySec: 5 },
  bookmarkGet: { burst: 5, everySec: 2 },
  bookmarkAdd: { burst: 10, everySec: 1 },
  bookmarkCheck: { burst: 10, everySec: 1 },
  userGet: { burst: 5, everySec: 5 },
  userStage: { burst: 3, everySec: 10 },
  userUpdate: { burst: 3, everySec: 10 },
  userStageNumber: { burst: 5, everySec: 2 },

  // ── Admin panel (one bucket per Developer for all of /api/admin) ──
  // A paper upload sends ~8 batch requests; lists page through quickly.
  admin: { burst: 60, everySec: 1 },

  // ── Notifications (the bell) ────────────────────────────────────
  // Unread count: every 90 s per open tab, and when a tab gets focus.
  notificationCount: { burst: 10, everySec: 10 },
  // The list: opening the bell, "Load more".
  notificationList: { burst: 10, everySec: 3 },
  // Clicking notifications, "Mark all as read".
  notificationRead: { burst: 20, everySec: 1 },
  // Help & Support: each message is an email to the support inbox, from
  // the Brevo quota that OTP emails need. 3 at once, then 1 per 5 min.
  supportMessage: { burst: 3, everySec: 300 },
} satisfies Record<string, BucketLimit>;

export type RateLimitName = keyof typeof RATE_LIMITS;
