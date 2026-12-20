// Refresh-token rotation (step 1.7): one-time tokens, a short grace for two
// tabs refreshing at once, and theft detection that logs out every device.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { database } from "../../src/lib/database";
import { hashToken, refreshSessionService } from "../../src/services/refreshSessionService";
import { seedStudent, tag } from "../helpers/seed";

const db: any = database;
let userId: string;
beforeAll(async () => {
  ({ userId } = await seedStudent(db, tag()));
});
afterAll(async () => {
  await database.$disconnect();
});

const row = (token: string) => db.refreshSession.findUnique({ where: { tokenHash: hashToken(token) } });

describe("refresh token rotation", () => {
  it("rotate: new token, old one revoked and linked", async () => {
    const first = await refreshSessionService.issue(userId, false);
    const r = await refreshSessionService.rotate(first.token);
    expect(r.kind).toBe("rotated");
    if (r.kind !== "rotated") return;
    expect(r.next.token).not.toBe(first.token);
    const old = await row(first.token);
    expect(old.revoked_at).not.toBeNull();
    expect(old.replaced_by).toBe((await row(r.next.token)).id);
    expect(old.tokenHash).not.toContain(first.token.slice(0, 20)); // only the hash is stored
  });

  it("two tabs refreshing with the same token: the second is a race, not a logout", async () => {
    const t = await refreshSessionService.issue(userId, true);
    const [a, b] = await Promise.all([refreshSessionService.rotate(t.token), refreshSessionService.rotate(t.token)]);
    expect([a.kind, b.kind].sort()).toEqual(["raced", "rotated"]);
  });

  it("an old token used after the grace period → every session revoked", async () => {
    const t = await refreshSessionService.issue(userId, false);
    const other = await refreshSessionService.issue(userId, false); // another device
    const r = await refreshSessionService.rotate(t.token);
    expect(r.kind).toBe("rotated");
    await db.refreshSession.update({ where: { tokenHash: hashToken(t.token) }, data: { revoked_at: new Date(Date.now() - 5 * 60_000) } });
    expect(await refreshSessionService.rotate(t.token)).toEqual({ kind: "invalid", reuse: true });
    expect((await row(other.token)).revoked_at).not.toBeNull();
    if (r.kind === "rotated") expect((await refreshSessionService.rotate(r.next.token)).kind).toBe("invalid");
  });

  it("expired, logged-out and unknown tokens are invalid", async () => {
    const t = await refreshSessionService.issue(userId, false);
    await db.refreshSession.update({ where: { tokenHash: hashToken(t.token) }, data: { expires_at: new Date(Date.now() - 1000) } });
    expect((await refreshSessionService.rotate(t.token)).kind).toBe("invalid");
    const u = await refreshSessionService.issue(userId, false);
    await refreshSessionService.revoke(u.token);
    expect(await refreshSessionService.rotate(u.token)).toEqual({ kind: "invalid" });
    expect((await refreshSessionService.rotate("no-such-token")).kind).toBe("invalid");
  });

  it("remember me lasts 30 days, otherwise 7", async () => {
    expect((await refreshSessionService.issue(userId, true)).maxAgeMs).toBe(30 * 86_400_000);
    expect((await refreshSessionService.issue(userId, false)).maxAgeMs).toBe(7 * 86_400_000);
  });
});
