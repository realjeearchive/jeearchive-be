// Admin panel phase 0: the 2-step code, admin sessions, the admin sign-in
// over HTTP, the guards on /api/admin, and the audit log.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Secret, TOTP } from "otpauth";
import { database } from "../../src/lib/database";
import { TwoFactorService } from "../../src/services/twoFactorService";
import { ADMIN_SESSION_MAX_MS, hashToken, refreshSessionService } from "../../src/services/refreshSessionService";
import { hashPassword } from "../../src/utils/password";
import { TEST_ENV } from "../helpers/env";
import { Proc, start, stop, waitFor } from "../helpers/api";
import { seedStudent, tag } from "../helpers/seed";
import jwt from "jsonwebtoken";

const db: any = database;
const PASSWORD = "Correct-horse-9";
const API_PORT = 42_000 + Math.floor(Math.random() * 1000);
const BASE = `http://127.0.0.1:${API_PORT}`;
let api: Proc | undefined;

const codeFor = (base32: string, ms = Date.now()) =>
  new TOTP({ secret: Secret.fromBase32(base32), digits: 6, period: 30 }).generate({ timestamp: ms });

async function seedDeveloper(t: string) {
  const u = await db.user.create({
    data: { id: `d-${t}`, name: "Dev Tester", email: `dev-${t}@example.test`, password: await hashPassword(PASSWORD), is_verified: true, type: "Developer" },
  });
  return { userId: u.id as string, email: u.email as string };
}

beforeAll(async () => {
  api = start("server.ts", { PORT: String(API_PORT) });
  await waitFor("api health", async () => (await fetch(`${BASE}/health`).catch(() => null))?.status === 200, 90_000);
}, 120_000);
afterAll(async () => {
  await stop(api);
  await database.$disconnect();
});

// ── The 2-step code, against the database ─────────────────────────────
describe("2-step code (service)", () => {
  let now = 1_798_300_000_000;
  const svc = new TwoFactorService(db, () => TEST_ENV.ADMIN_2FA_KEY, () => now);

  it("setup: same secret until confirmed, stored encrypted; wrong code doesn't turn it on", async () => {
    const { userId, email } = await seedDeveloper(tag());
    expect(await svc.state(userId)).toBe("off");
    const a = await svc.beginSetup(userId, email);
    const b = await svc.beginSetup(userId, email);
    expect(b.secret).toBe(a.secret);
    expect(a.otpauthUrl).toMatch(/^otpauth:\/\/totp\/JEE%20Archive%20Admin:/);
    const row = await db.adminTwoFactor.findUnique({ where: { userId } });
    expect(row.pendingSecret).not.toContain(a.secret);
    expect(await svc.state(userId)).toBe("pending");

    const right = codeFor(a.secret, now);
    const wrong = String((Number(right) + 1) % 1_000_000).padStart(6, "0");
    expect(await svc.confirmSetup(userId, wrong)).toBe(false);
    expect(await svc.confirmSetup(userId, codeFor(a.secret, now))).toBe(true);
    expect(await svc.state(userId)).toBe("on");
    await expect(svc.beginSetup(userId, email)).rejects.toThrow(/already on/);
  });

  it("sign-in codes: right code once; the same code again is refused; the next one works", async () => {
    const { userId, email } = await seedDeveloper(tag());
    const { secret } = await svc.beginSetup(userId, email);
    expect(await svc.confirmSetup(userId, codeFor(secret, now))).toBe(true);
    // The setup code can't be replayed to sign in.
    expect(await svc.verify(userId, codeFor(secret, now))).toBe(false);
    now += 30_000;
    const c = codeFor(secret, now);
    const [x, y] = await Promise.all([svc.verify(userId, c), svc.verify(userId, c)]);
    expect([x, y].sort()).toEqual([false, true]);
    expect(await svc.verify(userId, "12345")).toBe(false);
    now += 30_000;
    expect(await svc.verify(userId, codeFor(secret, now))).toBe(true);
  });

  it("reset turns it off; the next setup gives a new secret", async () => {
    const { userId, email } = await seedDeveloper(tag());
    const first = await svc.beginSetup(userId, email);
    await svc.confirmSetup(userId, codeFor(first.secret, now));
    await svc.reset(userId);
    expect(await svc.state(userId)).toBe("off");
    expect((await svc.beginSetup(userId, email)).secret).not.toBe(first.secret);
  });

  it("no ADMIN_2FA_KEY → a clear error, nothing written", async () => {
    const { userId, email } = await seedDeveloper(tag());
    const broken = new TwoFactorService(db, () => undefined);
    await expect(broken.beginSetup(userId, email)).rejects.toThrow(/ADMIN_2FA_KEY/);
    expect(await db.adminTwoFactor.findUnique({ where: { userId } })).toBeNull();
  });
});

// ── Admin sessions ──────────────────────────────────────────────────────
describe("admin sessions", () => {
  it("keep their 2-step time across rotations and end 12 hours after it", async () => {
    const { userId } = await seedDeveloper(tag());
    const issued = await refreshSessionService.issue(userId, false, "ua", { mfa: true });
    expect(issued.maxAgeMs).toBeLessThanOrEqual(ADMIN_SESSION_MAX_MS);
    const r = await refreshSessionService.rotate(issued.token);
    expect(r.kind).toBe("rotated");
    if (r.kind !== "rotated") return;
    expect(r.mfaAt).toBeInstanceOf(Date);

    // 12 hours after the code: over, even though the token itself is fresh.
    await db.refreshSession.update({
      where: { tokenHash: hashToken(r.next.token) },
      data: { mfa_at: new Date(Date.now() - ADMIN_SESSION_MAX_MS - 1000) },
    });
    expect((await refreshSessionService.rotate(r.next.token)).kind).toBe("invalid");
  });

  it("student sessions are unchanged (no 2-step time)", async () => {
    const { userId } = await seedStudent(db, tag());
    const issued = await refreshSessionService.issue(userId, true);
    expect(issued.maxAgeMs).toBe(30 * 86_400_000);
    const r = await refreshSessionService.rotate(issued.token);
    expect(r.kind === "rotated" && r.mfaAt).toBe(null);
  });

  it("revokeAdminSessions ends admin sessions only", async () => {
    const { userId } = await seedDeveloper(tag());
    const admin = await refreshSessionService.issue(userId, false, "ua", { mfa: true });
    const normal = await refreshSessionService.issue(userId, false, "ua");
    await refreshSessionService.revokeAdminSessions(userId);
    expect((await db.refreshSession.findUnique({ where: { tokenHash: hashToken(admin.token) } })).revoked_at).not.toBeNull();
    expect((await db.refreshSession.findUnique({ where: { tokenHash: hashToken(normal.token) } })).revoked_at).toBeNull();
  });
});

// ── Over HTTP, like the admin panel ─────────────────────────────────────
const post = (path: string, body?: any, headers: Record<string, string> = {}) =>
  fetch(`${BASE}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
const cookieFrom = (res: Response) => (res.headers.get("set-cookie") ?? "").split(";")[0];
const refreshHeaders = (cookie: string) => ({ Cookie: cookie, Origin: "http://localhost:5173", "X-Requested-With": "fetch" });

describe("admin sign-in over HTTP", () => {
  it("first sign-in: setup → code → signed in; then /me works; refresh and sign-out", async () => {
    const { userId, email } = await seedDeveloper(tag());

    const wrong = await post("/api/admin/auth/login", { email, password: "nope" });
    expect(wrong.status).toBe(401);

    const setup = await post("/api/admin/auth/login", { email, password: PASSWORD });
    expect(setup.status).toBe(200);
    const s = (await setup.json()).data;
    expect(s.step).toBe("setup");
    expect(s.otpauthUrl).toContain(encodeURIComponent(email));

    const wrongCode = String((Number(codeFor(s.secret)) + 500_000) % 1_000_000).padStart(6, "0");
    const bad = await post("/api/admin/auth/login", { email, password: PASSWORD, code: wrongCode });
    expect(bad.status).toBe(401);
    expect((await bad.json()).errors.code).toBe("BAD_CODE");

    const done = await post("/api/admin/auth/login", { email, password: PASSWORD, code: codeFor(s.secret) });
    expect(done.status).toBe(200);
    const d = (await done.json()).data;
    expect(d.step).toBe("done");
    expect(d.user).toEqual({ name: "Dev Tester", email });
    const cookie = cookieFrom(done);
    expect(cookie).toMatch(/^jeeAdminRefresh=/);
    expect(done.headers.get("set-cookie")).toContain("Path=/api/admin/auth");
    expect(done.headers.get("set-cookie")).toContain("HttpOnly");
    expect((jwt.decode(d.accessToken) as any).mfa).toBe(true);

    const me = await fetch(`${BASE}/api/admin/me`, { headers: { Authorization: `Bearer ${d.accessToken}` } });
    expect(me.status).toBe(200);
    const meData = (await me.json()).data;
    expect(meData).toMatchObject({ id: userId, email, name: "Dev Tester" });
    expect(meData.twoFactorEnabledAt).toBeTruthy();

    // Second sign-in asks for the code (no new QR code).
    const again = await post("/api/admin/auth/login", { email, password: PASSWORD });
    expect((await again.json()).data).toEqual({ step: "code" });

    // Refresh: needs the cookie, an allowed site and the AJAX header.
    expect((await post("/api/admin/auth/refresh", undefined, { Cookie: cookie, Origin: "https://evil.example", "X-Requested-With": "x" })).status).toBe(403);
    expect((await post("/api/admin/auth/refresh", undefined, { Cookie: cookie, Origin: "http://localhost:5173" })).status).toBe(400);
    const refreshed = await post("/api/admin/auth/refresh", undefined, refreshHeaders(cookie));
    expect(refreshed.status).toBe(200);
    const r = (await refreshed.json()).data;
    expect((jwt.decode(r.accessToken) as any).mfa).toBe(true);
    const cookie2 = cookieFrom(refreshed);
    expect(cookie2).not.toBe(cookie);

    // Sign out ends the session.
    expect((await post("/api/admin/auth/logout", undefined, refreshHeaders(cookie2))).status).toBe(200);
    expect((await post("/api/admin/auth/refresh", undefined, refreshHeaders(cookie2))).status).toBe(401);

    // The audit log has the setup, the sign-in, the failures and the sign-out.
    const actions = (await db.adminAudit.findMany({ where: { userId }, orderBy: { created_at: "asc" } })).map((a: any) => a.action);
    expect(actions).toEqual(expect.arrayContaining(["auth.login.failed", "auth.2fa.enabled", "auth.login", "auth.logout"]));
    const rows = await db.adminAudit.findMany({ where: { userId } });
    expect(JSON.stringify(rows)).not.toContain(PASSWORD);
  });

  it("a student account can't sign in to the admin, even with the right password", async () => {
    const t = tag();
    await db.user.create({ data: { id: `u2-${t}`, name: "S", email: `st-${t}@example.test`, password: await hashPassword(PASSWORD), is_verified: true } });
    const res = await post("/api/admin/auth/login", { email: `st-${t}@example.test`, password: PASSWORD });
    expect(res.status).toBe(403);
  });

  it("/api/admin needs an admin token: none → 401, a student → 403, a Developer without the code → 403", async () => {
    const { userId, email } = await seedDeveloper(tag());
    expect((await fetch(`${BASE}/api/admin/me`)).status).toBe(401);

    const sign = (claims: object) => jwt.sign(claims, TEST_ENV.JWT_SECRET_ACCESS_TOKEN, { algorithm: "HS256", expiresIn: "5m" });
    const student = sign({ id: "u-x", sid: "s-x", type: "Student", mfa: true });
    expect((await fetch(`${BASE}/api/admin/me`, { headers: { Authorization: `Bearer ${student}` } })).status).toBe(403);

    // A normal Developer token (Postman login) isn't enough for /api/admin.
    const plainDev = sign({ id: userId, email, name: "Dev", type: "Developer" });
    const res = await fetch(`${BASE}/api/admin/me`, { headers: { Authorization: `Bearer ${plainDev}` } });
    expect(res.status).toBe(403);
    expect((await res.json()).errors.code).toBe("MFA_REQUIRED");
  });

  it("a student-site refresh cookie can't be used to refresh the admin", async () => {
    const { userId } = await seedDeveloper(tag());
    const normal = await refreshSessionService.issue(userId, false, "ua");
    const res = await post("/api/admin/auth/refresh", undefined, refreshHeaders(`jeeAdminRefresh=${normal.token}`));
    expect(res.status).toBe(401);
  });
});
