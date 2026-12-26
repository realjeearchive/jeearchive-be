import { Router } from "express";
import { authMiddleware } from "../middlewares/auth";
import { developerRoleMiddleware } from "../middlewares/developerRole";
import { questionController } from "../controllers/questionController";
import ApiError from "../utils/ApiError";

const router = Router();

// Switched off at the admin panel's go-live (owner's call, 26 Dec 2026).
// Both made a new chapter, with made-up details, for any chapter name they
// didn't know, so a typo became a junk chapter students saw. Papers and
// questions are uploaded in the admin now, which asks about unknown names.
// The body is never read (see RETIRED_UPLOAD_PATHS).
const retired = (_req: any, res: any) =>
  res.status(410).json(new ApiError("This upload is switched off. Upload papers and questions in the admin panel.", 410));
router.post("/create", authMiddleware, developerRoleMiddleware, retired);
router.post("/uploadingPaper", authMiddleware, developerRoleMiddleware, retired);


router.delete("/delete/:questionId", authMiddleware, developerRoleMiddleware, questionController.deleteQuestion);


router.get("/get", authMiddleware, questionController.getQuestions);

router.get("/paperQuestions/:paperId" , authMiddleware , questionController.getPaperQuestions) ; 

// router.post("/update" ,authMiddleware , developerRoleMiddleware , questionController.updatingQuestion) ; 


export const questionRoutes = router;