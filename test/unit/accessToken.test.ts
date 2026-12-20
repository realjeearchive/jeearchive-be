// Access tokens (step 1.6): the algorithm is pinned and every bad token throws.
import { beforeAll, describe, expect, it } from "vitest";
import jwt from "jsonwebtoken";

let decodeAccessToken: (t: string) => any;
beforeAll(async () => {
  process.env.JWT_SECRET_ACCESS_TOKEN = "unit-secret";
  process.env.JWT_ALGORITHM_ACCESS_TOKEN = "HS256";
  process.env.JWT_TEMP_EXPIRES_IN_ACCESS_TOKEN = "15m";
  ({ decodeAccessToken } = await import("../../src/utils/jwtToken"));
});

describe("decodeAccessToken", () => {
  it("accepts a token signed with the secret", () => {
    const t = jwt.sign({ id: "u1", sid: "s1", type: "Student" }, "unit-secret", { algorithm: "HS256" });
    expect(decodeAccessToken(t)).toMatchObject({ id: "u1", sid: "s1" });
  });
  it("rejects a wrong secret, an expired token, alg none and garbage", () => {
    const wrong = jwt.sign({ id: "u1" }, "other", { algorithm: "HS256" });
    const expired = jwt.sign({ id: "u1", exp: Math.floor(Date.now() / 1000) - 10 }, "unit-secret", { algorithm: "HS256" });
    const none = jwt.sign({ id: "u1" }, "", { algorithm: "none" as any });
    const hs512 = jwt.sign({ id: "u1" }, "unit-secret", { algorithm: "HS512" });
    for (const t of [wrong, expired, none, hs512, "not-a-token"]) {
      expect(() => decodeAccessToken(t)).toThrow(jwt.JsonWebTokenError);
    }
  });
});
