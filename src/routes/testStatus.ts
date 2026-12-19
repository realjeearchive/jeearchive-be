import { Router } from "express";
import { authMiddleware } from "../middlewares/auth";
import { testController } from "../controllers/testController";
import { TokenBucket } from "../middlewares/RateLimiters/tokenBucket";
import { RATE_LIMITS } from "../config/rateLimits";

const router = Router();
const getPaperLimiter = new TokenBucket('getPaperLimiter', RATE_LIMITS.testGetPaper) ; 
const createPaperLimiter = new TokenBucket('createPaperLimiter', RATE_LIMITS.testCreate) ; 
const updatePaperLimiter = new TokenBucket('updatePaperLimiter', RATE_LIMITS.testUpdate) ; 
const lastTestDetailsPaperLimiter = new TokenBucket('lastTestDetailsPaperLimiter', RATE_LIMITS.testLastDetails) ;
const paperAttemptsDetailsPaperLimiter = new TokenBucket('paperAttemptsDetailsPaperLimiter', RATE_LIMITS.testPaperAttempts); 
const submitTestPaperLimiter = new TokenBucket('submitTestPaperLimiter', RATE_LIMITS.testSubmit) ; 
 0
router.get('/getPaper', authMiddleware, getPaperLimiter.limit ,  testController.gettingQuestionAndDetails);

router.post('/create', authMiddleware, createPaperLimiter.limit ,  testController.createTestStatus); 


router.post('/update', authMiddleware,  updatePaperLimiter.limit ,  testController.updatingTheDetails); 


router.get('/lastTestDetails', authMiddleware,  lastTestDetailsPaperLimiter.limit ,  testController.LastTestDetails);

router.get('/paperAttemptsDetails' , authMiddleware ,  paperAttemptsDetailsPaperLimiter.limit ,  testController.getPapersWithStatus ) ; 
router.post('/submitTest' , authMiddleware , submitTestPaperLimiter.limit , testController.submitTest) ; 

export const testStatusRoutes = router;