// True when a write failed because a unique column already holds that value.
// With the TCP driver Prisma reports P2002; the TiDB HTTP driver passes
// TiDB's own error through, so its text ("Error 1062 ... Duplicate entry")
// is checked too, on the error and on its causes.
export function isUniqueViolation(err: unknown): boolean {
  let e: any = err;
  for (let depth = 0; e && depth < 5; depth++, e = e.cause) {
    if (e.code === "P2002" || e.errno === 1062 || e.kind === "UniqueConstraintViolation") return true;
    if (/Duplicate entry|Unique constraint failed|\b1062\b/i.test(String(e.message ?? ""))) return true;
  }
  return false;
}
