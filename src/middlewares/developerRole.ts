import { UserType } from "@prisma/client";
import ApiError from "../utils/ApiError";

// Only Developers. Anyone else gets 403 Forbidden (was 500, step 2.7).
export const developerRoleMiddleware = (req: any, res: any, next: any) => {
    if (req.type === UserType.Developer) return next();
    return res.status(403).json(new ApiError("Unauthorised Access", 403));
};
