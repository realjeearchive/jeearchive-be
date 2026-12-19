import { Router } from "express";
import { authMiddleware } from "../middlewares/auth";
import { userController } from "../controllers/userController";
import { TokenBucket } from "../middlewares/RateLimiters/tokenBucket";
import { RATE_LIMITS } from "../config/rateLimits";

const router = Router() ; 


const getUserLimiter = new TokenBucket('getUserLimiter', RATE_LIMITS.userGet) ; 
const stage1UserLimiter = new TokenBucket('stage1UserLimiter', RATE_LIMITS.userStage) ; 
const stage2UserLimiter = new TokenBucket('stage2UserLimiter', RATE_LIMITS.userStage) ; 
const stage3UserLimiter = new TokenBucket('stage3UserLimiter', RATE_LIMITS.userStage) ; 
const updateUserLimiter = new TokenBucket('updateUserLimiter', RATE_LIMITS.userUpdate) ; 
const getNumberUserLimiter = new TokenBucket('getNumberUserLimiter', RATE_LIMITS.userStageNumber) ; 
router.get('/get' , authMiddleware ,getUserLimiter.limit ,  userController.studentProfile ) ;

router.post('/stage1' , authMiddleware , stage1UserLimiter.limit  ,  userController.stage1) ; 

router.post('/stage2' , authMiddleware ,stage2UserLimiter.limit  ,  userController.stage2) ; 

router.post('/stage3' , authMiddleware ,stage3UserLimiter.limit  ,  userController.stage3) ;

router.get('/stageNumber' , authMiddleware ,getNumberUserLimiter.limit  ,  userController.stageNumber) ;


router.post('/update' , authMiddleware ,updateUserLimiter.limit  ,  userController.updateData ) ; 



export const userRoutes = router;