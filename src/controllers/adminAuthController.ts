// =================================================================
// controllers/adminAuthController.ts
// Sign-in for the admin panel (admin.jeearchive.com): Developer accounts
// only, password + the 6-digit code from an authenticator app.
//
// POST /api/admin/auth/login  { email, password, code? }
//   → { step: "code" }                          password right, code needed
//   → { step: "setup", secret, otpauthUrl }     first time: scan this, then
//                                               send the first code
//   → { step: "done", accessToken, user }       signed in
// POST /api/admin/auth/refresh  (cookie)        → { accessToken, user }
// POST /api/admin/auth/logout   (cookie)
//
// The admin has its own refresh cookie (jeeAdminRefresh, sent only to
// /api/admin/auth), so signing in or out of the admin never touches a
// student-site session in the same browser, and the other way round.
// =================================================================

import { UserType } from "@prisma/client";
import { database } from "../lib/database";
import { user } from "../repositories/user.db";
import { refreshSessionService, IssuedToken } from "../services/refreshSessionService";
import { twoFactorService, TwoFactorNotConfigured } from "../services/twoFactorService";
import { adminAudit } from "../services/adminAudit";
import { comparePasswords, hashPassword } from "../utils/password";
import { generateAccessToken, verifiyingRefeshToken } from "../utils/jwtToken";
import ApiError from "../utils/ApiError";
import ApiResponse from "../utils/ApiResponse";
import crypto from "crypto";

export const ADMIN_COOKIE = "jeeAdminRefresh";
export const ADMIN_COOKIE_PATH = "/api/admin/auth";

function cookieOptions() {
  const isProduction = process.env.NODE_ENV === "production";
  return {
    httpOnly: true,
    secure: isProduction,
    sameSite: (isProduction ? "none" : "lax") as "none" | "lax",
    path: ADMIN_COOKIE_PATH,
  };
}

const setCookie = (res: any, issued: IssuedToken) =>
  res.cookie(ADMIN_COOKIE, issued.token, { ...cookieOptions(), maxAge: issued.maxAgeMs });
const clearCookie = (res: any) => res.clearCookie(ADMIN_COOKIE, cookieOptions());

let dummyHash: Promise<string> | null = null;
const dummyPasswordHash = () => (dummyHash ??= hashPassword(crypto.randomBytes(16).toString("hex")));

type Account = { id: string; email: string; name: string; type: string };

const adminToken = (u: Account) =>
  generateAccessToken({ id: u.id, email: u.email, name: u.name, type: u.type, mfa: true });

const who = (req: any) => ({ ip: req.ip, userAgent: req.headers?.["user-agent"] });

const BAD_CODE = "That code didn't work. Use the newest code in your authenticator app.";

export class AdminAuthController {
  public login = async (req: any, res: any) => {
    const { email, password, code } = req.body ?? {};
    if (typeof email !== "string" || !email.trim() || typeof password !== "string" || !password) {
      return res.status(400).json(new ApiError("Email and password are required"));
    }

    try {
      const account = await user.userDetails(email.trim());
      const valid = await comparePasswords(password, account?.password ?? (await dummyPasswordHash()));

      if (!account || !valid) {
        if (account?.type === UserType.Developer) {
          await adminAudit.record({ userId: account.id, action: "auth.login.failed", status: 401, details: { reason: "password" }, ...who(req) });
        }
        return res.status(401).json(new ApiError("Invalid email or password"));
      }
      if (account.type !== UserType.Developer) {
        return res.status(403).json(new ApiError("This account can't use the admin panel."));
      }

      const state = await twoFactorService.state(account.id);

      if (state !== "on") {
        if (code === undefined || code === null || code === "") {
          const setup = await twoFactorService.beginSetup(account.id, account.email);
          return res.status(200).json(new ApiResponse("Set up your 2-step code", { step: "setup", ...setup }));
        }
        if (!(await twoFactorService.confirmSetup(account.id, code))) {
          await adminAudit.record({ userId: account.id, action: "auth.login.failed", status: 401, details: { reason: "setup code" }, ...who(req) });
          return res.status(401).json(new ApiError(BAD_CODE, { code: "BAD_CODE" }));
        }
        await adminAudit.record({ userId: account.id, action: "auth.2fa.enabled", status: 200, ...who(req) });
      } else {
        if (code === undefined || code === null || code === "") {
          return res.status(200).json(new ApiResponse("Enter your 2-step code", { step: "code" }));
        }
        if (!(await twoFactorService.verify(account.id, code))) {
          await adminAudit.record({ userId: account.id, action: "auth.login.failed", status: 401, details: { reason: "code" }, ...who(req) });
          return res.status(401).json(new ApiError(BAD_CODE, { code: "BAD_CODE" }));
        }
      }

      setCookie(res, await refreshSessionService.issue(account.id, false, req.headers?.["user-agent"], { mfa: true }));
      await adminAudit.record({ userId: account.id, action: "auth.login", status: 200, ...who(req) });
      return res.status(200).json(
        new ApiResponse("Signed in", {
          step: "done",
          accessToken: adminToken(account),
          user: { name: account.name, email: account.email },
        }),
      );
    } catch (err) {
      if (err instanceof TwoFactorNotConfigured) {
        console.error("[AdminAuth]", err.message);
        return res.status(503).json(new ApiError("The admin sign-in isn't set up on the server yet."));
      }
      console.error("[AdminAuth] login failed:", (err as Error)?.message ?? err);
      return res.status(500).json(new ApiError("Could not sign in. Try again."));
    }
  };

  public refresh = async (req: any, res: any) => {
    const token: string | undefined = req.cookies?.[ADMIN_COOKIE];
    const expired = () => {
      clearCookie(res);
      return res.status(401).json(new ApiError("Your admin session has ended. Sign in again."));
    };
    if (!token) return expired();

    let decoded: any;
    try {
      decoded = await verifiyingRefeshToken(token);
    } catch {
      return expired();
    }

    try {
      const result = await refreshSessionService.rotate(token, req.headers?.["user-agent"]);
      // Only sessions made by the admin login (2-step code) refresh here.
      if (result.kind === "invalid" || result.userId !== decoded?.id || !result.mfaAt) return expired();

      const account = await database.user.findUnique({
        where: { id: result.userId },
        select: { id: true, email: true, name: true, type: true },
      });
      // Demoted, deleted, or 2-step code reset since: sign in again.
      if (!account || account.type !== UserType.Developer) return expired();
      if ((await twoFactorService.state(account.id)) !== "on") return expired();

      if (result.kind === "rotated") setCookie(res, result.next);
      return res.status(200).json(
        new ApiResponse("Session refreshed", {
          accessToken: adminToken(account),
          user: { name: account.name, email: account.email },
        }),
      );
    } catch (err) {
      // Database/Redis trouble: keep the cookie, the panel retries.
      console.error("[AdminAuth] refresh failed:", (err as Error)?.message ?? err);
      return res.status(503).json(new ApiError("Service temporarily unavailable"));
    }
  };

  public logout = async (req: any, res: any) => {
    const token: string | undefined = req.cookies?.[ADMIN_COOKIE];
    if (token) {
      await refreshSessionService.revoke(token);
      try {
        const decoded: any = await verifiyingRefeshToken(token);
        await adminAudit.record({ userId: decoded?.id ?? null, action: "auth.logout", status: 200, ...who(req) });
      } catch {
        /* an expired token still gets signed out */
      }
    }
    clearCookie(res);
    return res.status(200).json(new ApiResponse("Signed out"));
  };
}

export const adminAuthController = new AdminAuthController();
