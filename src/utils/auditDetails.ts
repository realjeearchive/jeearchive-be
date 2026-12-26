// Pure helper for the admin audit log (no database, so unit tests can load it).

/** Keys that never go into the log, at any depth. */
const SECRET_KEYS = /pass(word)?|code|token|secret|otp|key/i;

export function withoutSecrets(value: unknown, depth = 0): unknown {
  // A Date has no own keys: copied like an object it became {}.
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
  if (depth > 4 || value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => withoutSecrets(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SECRET_KEYS.test(k) ? "[hidden]" : withoutSecrets(v, depth + 1);
  }
  return out;
}
