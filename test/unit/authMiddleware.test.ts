// Who req.user is: the student profile on the website (Developers included),
// the account on admin tokens.
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import jwt from "jsonwebtoken";

const lookup = vi.fn<(userId: string) => Promise<string | null>>();
vi.mock("../../src/services/studentIdCache", () => ({ studentIdCache: { get: (id: string) => lookup(id) } }));
vi.mock("../../src/lib/metrics", () => ({ metrics: { inc: () => {} } }));

let authMiddleware: (req: any, res: any, next: any) => Promise<unknown>;
beforeAll(async () => {
  process.env.JWT_SECRET_ACCESS_TOKEN = "unit-secret";
  process.env.JWT_ALGORITHM_ACCESS_TOKEN = "HS256";
  process.env.JWT_TEMP_EXPIRES_IN_ACCESS_TOKEN = "15m";
  ({ authMiddleware } = await import("../../src/middlewares/auth"));
});

beforeEach(() => lookup.mockReset());

const token = (payload: object) => jwt.sign(payload, "unit-secret", { algorithm: "HS256" });

async function run(payload: object) {
  const req: any = { headers: { authorization: `Bearer ${token(payload)}` } };
  const res: any = { statusCode: 200, status(c: number) { this.statusCode = c; return this; }, json() { return this; }, setHeader() {} };
  const next = vi.fn();
  await authMiddleware(req, res, next);
  return { req, res, next };
}

describe("authMiddleware", () => {
  it("a student token acts as the student profile", async () => {
    const { req, next } = await run({ id: "u1", sid: "s1", type: "Student" });
    expect(next).toHaveBeenCalled();
    expect(req.user).toBe("s1");
    expect(req.accountId).toBe("u1");
  });

  it("a Developer's website token acts as their student profile", async () => {
    const { req, next } = await run({ id: "u2", sid: "s2", type: "Developer" });
    expect(next).toHaveBeenCalled();
    expect(req.user).toBe("s2");
    expect(req.type).toBe("Developer");
    expect(req.mfa).toBe(false);
  });

  it("an older Developer token without sid looks the student profile up", async () => {
    lookup.mockResolvedValue("s3");
    const { req, next } = await run({ id: "u3", type: "Developer" });
    expect(lookup).toHaveBeenCalledWith("u3");
    expect(next).toHaveBeenCalled();
    expect(req.user).toBe("s3");
  });

  it("a Developer with no student profile still gets in as the account", async () => {
    lookup.mockResolvedValue(null);
    const { req, next } = await run({ id: "u4", type: "Developer" });
    expect(next).toHaveBeenCalled();
    expect(req.user).toBe("u4");
  });

  it("an admin token (2-step code) acts as the account, never the profile", async () => {
    const { req, next } = await run({ id: "u5", type: "Developer", mfa: true });
    expect(lookup).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalled();
    expect(req.user).toBe("u5");
    expect(req.mfa).toBe(true);
  });

  it("a student without a profile is still refused", async () => {
    lookup.mockResolvedValue(null);
    const { res, next } = await run({ id: "u6", type: "Student" });
    expect(next).not.toHaveBeenCalled();
    expect(res.statusCode).toBe(401);
  });
});
