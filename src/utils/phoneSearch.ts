// Phone numbers to look up for an admin search like "+91 98765 43210",
// "098765-43210" or "9876543210". Phones are stored as a number without
// the country code (that has its own column); a search that isn't a
// phone number gives none.
export function phoneCandidates(q: string): bigint[] {
  if (!/^[+\d\s()-]+$/.test(q)) return [];
  const digits = q.replace(/\D/g, "");
  if (digits.length < 6 || digits.length > 15) return [];
  const out = new Set([digits.replace(/^0+/, "")]);
  if (digits.length > 10) out.add(digits.slice(-10)); // without the country code
  return [...out].filter(Boolean).map((d) => BigInt(d));
}
