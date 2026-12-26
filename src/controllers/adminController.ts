// =================================================================
// controllers/adminController.ts
// The admin panel's own API (/api/admin). Phase 0: who am I.
// Later phases add papers, students, overview… (see ADMIN_PLAN.md).
// =================================================================

import { database } from "../lib/database";
import ApiError from "../utils/ApiError";
import ApiResponse from "../utils/ApiResponse";

export class AdminController {
  /** GET /api/admin/me: the signed-in Developer. */
  public me = async (req: any, res: any) => {
    try {
      const account = await database.user.findUnique({
        where: { id: req.user },
        select: { id: true, name: true, email: true, created_at: true, adminTwoFactor: { select: { enabled_at: true } } },
      });
      if (!account) return res.status(404).json(new ApiError("Account not found"));
      return res.status(200).json(
        new ApiResponse("OK", {
          id: account.id,
          name: account.name,
          email: account.email,
          joinedAt: account.created_at,
          twoFactorEnabledAt: account.adminTwoFactor?.enabled_at ?? null,
        }),
      );
    } catch (err) {
      console.error("[Admin] me failed:", (err as Error)?.message ?? err);
      return res.status(500).json(new ApiError("Could not load your account"));
    }
  };
}

export const adminController = new AdminController();
