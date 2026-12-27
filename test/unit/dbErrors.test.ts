import { describe, expect, it } from "vitest";
import { isUniqueViolation } from "../../src/utils/dbErrors";

describe("isUniqueViolation", () => {
  it("recognises Prisma's P2002", () => {
    expect(isUniqueViolation({ code: "P2002", message: "Unique constraint failed on the fields: (`phone`)" })).toBe(true);
  });

  it("recognises a raw MySQL/TiDB duplicate-entry error, also as a cause", () => {
    expect(isUniqueViolation({ errno: 1062 })).toBe(true);
    const tidb = new Error("Error 1062 (23000): Duplicate entry '9000000001' for key 'studentProfile.phone'");
    expect(isUniqueViolation(new Error("Invalid `prisma.studentProfile.update()` invocation", { cause: tidb }))).toBe(true);
  });

  it("is false for other errors", () => {
    expect(isUniqueViolation(new Error("Connection lost"))).toBe(false);
    expect(isUniqueViolation({ code: "P2025" })).toBe(false);
    expect(isUniqueViolation(null)).toBe(false);
  });
});
