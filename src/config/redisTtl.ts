// Shared Redis TTLs (step 5.1). In its own file so scripts can use it
// without loading the services (which connect to Redis and the DB).

/** Student solved-question bitmaps: a copy of DB data, rebuilt when missing. */
export const BITMAP_TTL_SEC = 30 * 86400;
