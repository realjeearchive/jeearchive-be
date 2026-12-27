import { UserType } from "@prisma/client";
import jwt from "jsonwebtoken";
import ApiError from "../utils/ApiError";
import { decodeAccessToken } from "../utils/jwtToken";
import { studentIdCache } from "../services/studentIdCache";
import { metrics } from "../lib/metrics";

const unauthorized = (res: any, message: string) =>
  res.status(401).json(new ApiError(message, ["Unauthorized"]));

// Step 1.6: only a bad token is a 401 (the frontend then refreshes and, if
// that fails, logs the user out). A DB/Redis problem is a 503, which the
// frontend retries, so a short outage no longer logs everyone out.
export const authMiddleware = async (req: any, res: any, next: any) => {
  const accessToken: string | undefined = req.headers["authorization"]?.split(" ")[1];

  if (!accessToken) {
    return unauthorized(res, "Access token is required");
  }

  let decoded: ReturnType<typeof decodeAccessToken>;
  try {
    decoded = decodeAccessToken(accessToken);
  } catch (err) {
    if (!(err instanceof jwt.JsonWebTokenError)) {
      // Not a token problem (shouldn't happen): don't log the user out.
      console.error("Auth middleware: unexpected verify error:", (err as Error)?.message);
      return res.status(503).json(new ApiError("Service temporarily unavailable"));
    }
    return unauthorized(res, "Invalid or expired access token");
  }

  if (!decoded.id) {
    return unauthorized(res, "Invalid or expired access token");
  }

  req.type = decoded.type;
  // Admin tokens (2-step code checked); /api/admin requires it.
  req.mfa = decoded.mfa === true;
  // The account (user.id), whatever req.user is below.
  req.accountId = decoded.id;

  // Admin tokens act as the account: the admin API works with user ids.
  if (req.mfa) {
    req.user = decoded.id;
    return next();
  }

  // Website tokens act as the student profile, Developers included: an
  // admin is a student on jeearchive.com too. Before, a Developer's req.user
  // was the account id, so every student route (stage, dashboard, tests,
  // practice) failed for them and they were stuck on the login page.

  // New tokens carry the student id: no lookup.
  if (decoded.sid) {
    req.user = decoded.sid;
    return next();
  }

  // Tokens issued before 1.6: cached lookup (at most one DB read per user per hour).
  metrics.inc("auth.sidLookup");
  let sid: string | null;
  try {
    sid = await studentIdCache.get(decoded.id);
  } catch (err) {
    metrics.inc("auth.lookupFailed");
    console.error("Auth middleware: student lookup failed:", (err as Error)?.message);
    res.setHeader("Retry-After", "5");
    return res.status(503).json(new ApiError("Service temporarily unavailable"));
  }

  if (!sid) {
    // A Developer with no student profile can still use the developer routes.
    if (decoded.type !== UserType.Student) {
      req.user = decoded.id;
      return next();
    }
    // No student profile yet: same answer as before.
    return unauthorized(res, "No student profile for this account");
  }

  req.user = sid;
  return next();
};
