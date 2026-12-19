import { studentIdCache } from "../services/studentIdCache";
import { IssuedToken, refreshSessionService } from "../services/refreshSessionService";
import { database } from "../lib/database";
import { OTP_EXPIRE_TIME, GOOGLE_CLIENT_ID } from "../config/env";
import { OAuth2Client } from "google-auth-library";
import crypto from "crypto";
import { NotificationTypes, PrismaClient } from "@prisma/client";
import { emailProducer } from "../rabbitmq/producers/email-producer";
import { user } from "../repositories/user.db";

import { jwtPayloadAccessToken } from "../types/jwt.types";
import { userDetails, userSignInputDetails } from "../types/user.types";
import ApiError from "../utils/ApiError";
import ApiResponse from "../utils/ApiResponse";
import { random6digitnumber } from "../utils/generateOtp";
import {
  generateAccessToken,
  verifiyingRefeshToken,
} from "../utils/jwtToken";
import { comparePasswords, hashPassword } from "../utils/password";
import { redisConfig } from "../lib/redis";
import redisManager from "../lib/redisManager"; // Fixed the import typo here
import { NotificationMessage } from "../interfaces/notificationInterface";
import { NotificationBuilder } from "../interfaces/notificationBuilder";

// Refresh cookie lives exactly as long as its token (step 1.7).
function refreshCookieOptions() {
  const isProduction = process.env.NODE_ENV === "production";
  return {
    httpOnly: true,
    secure: isProduction,
    sameSite: (isProduction ? "none" : "lax") as "none" | "lax",
    path: "/",
  };
}

function setRefreshCookie(res: any, issued: IssuedToken) {
  res.cookie("refreshToken", issued.token, { ...refreshCookieOptions(), maxAge: issued.maxAgeMs });
}

function clearRefreshCookie(res: any) {
  res.clearCookie("refreshToken", refreshCookieOptions());
}

/**
 * Access-token payload. Student tokens carry `sid` (studentProfile.id) so the
 * auth middleware needs no DB read (step 1.6). `knownSid` skips the lookup
 * when the caller just created/upserted the profile.
 */
async function accessTokenPayload(
  u: { id: string; email: string; name: string; type: string },
  knownSid?: string,
): Promise<jwtPayloadAccessToken> {
  const payload: jwtPayloadAccessToken = { id: u.id, email: u.email, name: u.name, type: u.type };
  if (u.type === "Student") {
    if (knownSid) studentIdCache.set(u.id, knownSid);
    const sid = knownSid ?? (await studentIdCache.get(u.id));
    if (sid) payload.sid = sid;
  }
  return payload;
}

export class AuthController {
  private db: PrismaClient | any;

  constructor(dbClient: PrismaClient | any) {
    this.db = dbClient;
  }

  public createUser = async (req: any, res: any) => {
    // `type` in the body is ignored: everyone signs up as a Student (step 2.1).
    const { name, email, password } = req.body;

    try {
      const hashedPassword: string = await hashPassword(password);
      const signinPayload: userSignInputDetails = {
        name: name,
        email: email,
        password: hashedPassword,
      };

      const checkingUserPresent = await user.checkingUserPresent(email);
      if (checkingUserPresent && checkingUserPresent.is_verified) {
        return res.status(409).json(new ApiError("User already exists"));
      }
      if (!checkingUserPresent) {
        await user.creatingUser(signinPayload);
      } else {
        await user.resetUnverifiedUser(signinPayload);
      }

      const otp = random6digitnumber();
      const redis_key = redisConfig.getRedisEmailKey(email);
      const otp_expire_time = Number(OTP_EXPIRE_TIME) || 300;


      const payload: NotificationMessage = (new NotificationBuilder()).setToEmail(email)
        .setSubject("Verify Account")
        .setContent(`Your verification OTP is ${otp} and it will expire after ${otp_expire_time / 60
          } minutes`).setType(NotificationTypes.VerificationEmail).build();

      await emailProducer.send(payload);

      // 1. Get the correct Redis Auth instance for this specific email
      const redisClient = redisManager.getAuthRedis(email);

      console.log(
        `4. Saving to Redis Node [${redisManager.authRing.getNodeConfig(email)?.host}]...`,
      );

      // 2. Use setEx for modern node-redis syntax
      await redisClient.setEx(redis_key, otp_expire_time, String(otp));

      console.log("5. Saved to Redis");
      return res.status(200).json(new ApiResponse("OTP is Sent Successfully"));
    } catch (err: any) {
      return res
        .status(500)
        .json(new ApiError("Error in user creation or sending the OTP", err));
    }
  };

  public verifySignupOtp = async (req: any, res: any) => {
    const { email, otp } = req.body;

    try {
      const key = redisConfig.getRedisEmailKey(email);

      // Fetch the specific Redis instance assigned to this email
      const redisClient = redisManager.getAuthRedis(email);
      const storedOtp = await redisClient.get(key);

      if (!storedOtp || storedOtp !== String(otp)) {
        return res.status(404).json(new ApiError("OTP is expired or invalid"));
      }

      // OTP verified, now delete it to prevent reuse
      await redisClient.del(key);

      await user.changingIsVerifiedStatus(email);
      const informationOfUser: any = await user.checkingUserPresent(email);

      // creating the student right now always
      const studentId = await user.creatingStudent(informationOfUser.id);
      const accessToken: string = generateAccessToken(
        await accessTokenPayload(informationOfUser, studentId),
      );

      setRefreshCookie(
        res,
        await refreshSessionService.issue(informationOfUser.id, false, req.headers?.["user-agent"]),
      );

      return res.status(200).json(
        new ApiResponse("Account verified and logged in successfully", {
          accessToken: accessToken,
        }),
      );
    } catch (err: any) {
      return res
        .status(500)
        .json(new ApiError("Error in verifying signup OTP", err));
    }
  };

  public verifyForgotPasswordOtp = async (req: any, res: any) => {
    const { email, otp } = req.body;

    if (!email || !otp) {
      return res.status(400).json(new ApiError("Email and OTP are required"));
    }

    try {
      const key = redisConfig.getRedisEmailKey(email);

      // Fetch the correct Redis instance
      const redisClient = redisManager.getAuthRedis(email);
      const storedOtp = await redisClient.get(key);

      if (!storedOtp || storedOtp !== String(otp)) {
        return res.status(400).json(new ApiError("OTP is expired or invalid"));
      }

      // Delete OTP after successful verification
      await redisClient.del(key);

      const userDetails = await user.userDetails(email);

      if (!userDetails) {
        return res.status(404).json(new ApiError("User account not found"));
      }

      const accessToken: string = generateAccessToken(await accessTokenPayload(userDetails));

      return res.status(200).json(
        new ApiResponse("Your Password is Changed, Please Login Again", {
          accessToken: accessToken,
        }),
      );
    } catch (err: any) {
      return res
        .status(500)
        .json(new ApiError("Error verifying forgot password OTP", err));
    }
  };

  public forgotPasswordVerification = async (req: any, res: any) => {
    const { email } = req.body;
    try {
      const userDetails: any = await user.checkingUserPresent(email);
      if (userDetails) {
        const otp = random6digitnumber();
        const redis_key = redisConfig.getRedisEmailKey(email);
        const otp_expire_time = Number(OTP_EXPIRE_TIME) || 300;

        const payload: NotificationMessage = (new NotificationBuilder()).setToEmail(email)
          .setSubject("Forgot Password OTP")
          .setContent(`OTP To Reset Password is ${otp}, it will expire after ${otp_expire_time / 60
            } minutes`).setType(NotificationTypes.ForgotPassword)
          .build();

        await emailProducer.send(payload);

        // Fetch the correct Redis instance
        const redisClient = redisManager.getAuthRedis(email);
        await redisClient.setEx(redis_key, otp_expire_time, String(otp));
      }

      return res
        .status(200)
        .json(
          new ApiResponse(
            "If an account exists, a code has been sent to your email.",
          ),
        );
    } catch (err: any) {
      return res
        .status(404)
        .json(
          new ApiError("Error in sending the otp for the forgotPassword", err),
        );
    }
  };

  public forgotPasswordChange = async (req: any, res: any) => {
    const { password } = req.body;
    try {
      const accessToken = req.headers["authorization"]?.split(" ")[1];
      let originalUserId = req.user;

      if (accessToken) {
        const { verifyAccessToken } = require("../utils/jwtToken");
        const decoded = verifyAccessToken(accessToken);
        if (decoded && decoded.id) {
          originalUserId = decoded.id;
        }
      }

      const userId = originalUserId;

      const userDetails = await user.userDetailsThroughId(userId);
      if (!userDetails) {
        return res
          .status(404)
          .json(new ApiError("User not found during password change."));
      }

      const hashedPassword: string = await hashPassword(password);
      await user.updatePassword(userId, hashedPassword);
      // A new password logs out every device (someone may know the old one).
      await refreshSessionService.revokeAll(userId);
      clearRefreshCookie(res);

      return res
        .status(200)
        .json(
          new ApiResponse(
            "Password is changed successfully. Please log in again.",
          ),
        );
    } catch (err: any) {
      return res
        .status(404)
        .json(new ApiError("Error in changing the password", err));
    }
  };

  public login = async (req: any, res: any) => {
    const { email, password, remberMe } = req.body;
    try {
      const userdetails: userDetails | null = await user.userDetails(email);
      if (!userdetails) {
        return res.status(404).json(new ApiError("No Such user is found out"));
      }

      const valid = await comparePasswords(password, userdetails.password);
      if (!valid) {
        return res.status(404).json(new ApiError("Invalid Password"));
      }

      const userId: string = userdetails.id;

      const jwtPayloadAccessToken = await accessTokenPayload(userdetails);

      const accessToken: string = generateAccessToken(jwtPayloadAccessToken);
      // Cookie and token now expire together: 30 days with "remember me", else 7.
      setRefreshCookie(
        res,
        await refreshSessionService.issue(userId, !!remberMe, req.headers?.["user-agent"]),
      );
      return res.status(200).json(
        new ApiResponse("User is found, and successfully logged in", {
          accessToken: accessToken,
        }),
      );
    } catch (err: any) {
      return res
        .status(500)
        .json(new ApiError("Error in verifying the user", err));
    }
  };

  public refershToken = async (req: any, res: any) => {
    const incomingRefreshToken =
      req.cookies?.refreshToken || req.body?.refreshToken;

    if (!incomingRefreshToken) {
      return res
        .status(401)
        .json(new ApiError("Unauthorized. Please login again."));
    }

    const sessionExpired = (err?: any) => {
      clearRefreshCookie(res);
      return res
        .status(401)
        .json(new ApiError("Session expired. Please login again.", err));
    };

    // 1. The token itself (verifiyingRefeshToken returns, not throws, errors).
    const decoded: any = await verifiyingRefeshToken(incomingRefreshToken);
    if (!decoded || decoded instanceof Error || typeof decoded.id !== "string") {
      return sessionExpired();
    }

    // 2. Rotate the device's session (step 1.7). A DB outage is a 503 and
    //    keeps the cookie, so a blip doesn't log anyone out (step 1.6).
    try {
      const result = await refreshSessionService.rotate(incomingRefreshToken, req.headers?.["user-agent"]);
      if (result.kind === "invalid" || result.userId !== decoded.id) {
        return sessionExpired();
      }

      let userDetails: any;
      try {
        userDetails = await user.userDetailsThroughId(result.userId);
      } catch (err) {
        if (err instanceof ApiError) return sessionExpired(); // user deleted
        throw err;
      }

      // "raced": another tab rotated this token a moment ago and the browser
      // already holds the new cookie, so only the access token is returned.
      if (result.kind === "rotated") setRefreshCookie(res, result.next);

      const newAccessToken = generateAccessToken(await accessTokenPayload(userDetails));

      return res.status(200).json(
        new ApiResponse("Access token refreshed", {
          accessToken: newAccessToken,
        }),
      );
    } catch (err: any) {
      console.error("Refresh failed (not a token problem):", err?.message ?? err);
      res.setHeader("Retry-After", "5");
      return res.status(503).json(new ApiError("Service temporarily unavailable"));
    }
  };

   
  public googleLogin = async (req: any, res: any) => {
    const { idToken } = req.body;
    
    if (!idToken) {
      return res.status(400).json(new ApiError("idToken is required"));
    }

    try {
      const client = new OAuth2Client(GOOGLE_CLIENT_ID);
      const ticket = await client.verifyIdToken({
        idToken,
        audience: GOOGLE_CLIENT_ID,
      });
      const payload = ticket.getPayload();

      if (!payload) {
        return res.status(400).json(new ApiError("Invalid Google token payload"));
      }

      const { email, name, email_verified } = payload;

      if (!email || !email_verified) {
        return res.status(400).json(new ApiError("Google email not verified or missing"));
      }

      let informationOfUser = await user.checkingUserPresent(email);

      if (!informationOfUser) {
        // User does not exist, create a new one with random dummy password
        const randomPassword = crypto.randomBytes(16).toString("hex");
        const hashedPassword = await hashPassword(randomPassword);

        const signinPayload: userSignInputDetails = {
          name: name || "User",
          email: email,
          password: hashedPassword,
        };

        await user.creatingUser(signinPayload);
        // creatingUser sets is_verified to false by default, so we immediately set it to true
        await user.changingIsVerifiedStatus(email);
        informationOfUser = await user.checkingUserPresent(email);
        
        if (informationOfUser) {
           await user.creatingStudent(informationOfUser.id);
        }
      } else if (!informationOfUser.is_verified) {
        // User exists but is not verified (started manual signup but didn't finish).
        // Whoever started it may not be this Google user: drop the password
        // they chose before verifying (step 2.1).
        await user.resetUnverifiedUser({
          name: informationOfUser.name || name || "User",
          email,
          password: await hashPassword(crypto.randomBytes(16).toString("hex")),
        });
        await user.changingIsVerifiedStatus(email);
        await user.creatingStudent(informationOfUser.id);
        informationOfUser.is_verified = true;
      }

      if (!informationOfUser) {
        return res.status(500).json(new ApiError("Failed to fetch or create user"));
      }

      // Generate JWTs
      const jwtPayload = await accessTokenPayload(informationOfUser);

      const accessToken = generateAccessToken(jwtPayload);
      setRefreshCookie(
        res,
        await refreshSessionService.issue(informationOfUser.id, true, req.headers?.["user-agent"]),
      );

      return res.status(200).json(
        new ApiResponse("Logged in successfully with Google", {
          accessToken,
        })
      );
    } catch (err: any) {
      console.error("Google Auth Error:", err);
      return res.status(500).json(new ApiError("Error verifying Google Token", err));
    }
  };

  public logout = async (req: any, res: any) => {
    try {
      const incomingRefreshToken =
        req.cookies?.refreshToken || req.body?.refreshToken;

      // 1. Revoke this device's session only; other devices stay logged in.
      if (incomingRefreshToken) {
        await refreshSessionService.revoke(incomingRefreshToken);
      }

      // 2. Clear the cookie from the browser
      clearRefreshCookie(res);

      // 3. Return a successful response
      return res
        .status(200)
        .json(new ApiResponse("User logged out successfully"));
    } catch (err: any) {
      return res
        .status(500)
        .json(new ApiError("Error occurred during logout", err));
    }
  };
  


}

export const authController = new AuthController(database);
