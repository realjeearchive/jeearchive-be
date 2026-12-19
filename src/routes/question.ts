import { Router } from "express";
import { authMiddleware } from "../middlewares/auth";
import { developerRoleMiddleware } from "../middlewares/developerRole";
// Large bodies are parsed only here, after the Developer check (step 2.7).
import { uploadBodyParsers } from "../middlewares/security";
import { questionController } from "../controllers/questionController";

const router = Router();


router.post("/create", authMiddleware, developerRoleMiddleware, ...uploadBodyParsers, questionController.createSingleQuestion);


router.post("/uploadingPaper", authMiddleware, developerRoleMiddleware, ...uploadBodyParsers, questionController.uploadingAllQuestion);


router.delete("/delete/:questionId", authMiddleware, developerRoleMiddleware, questionController.deleteQuestion);


router.get("/get", authMiddleware, questionController.getQuestions);

router.get("/paperQuestions/:paperId" , authMiddleware , questionController.getPaperQuestions) ; 

// router.post("/update" ,authMiddleware , developerRoleMiddleware , questionController.updatingQuestion) ; 


export const questionRoutes = router;