import { Router } from "express";
import { authMiddleware } from "../middlewares/auth";
import { bookMarkedController } from "../controllers/bookMarkedController";
import { TokenBucket } from "../middlewares/RateLimiters/tokenBucket";
import { RATE_LIMITS } from "../config/rateLimits";

const getBookMarkedLimiter = new TokenBucket('getBookMarked', RATE_LIMITS.bookmarkGet) ; 
const addBookMarkedLimiter = new TokenBucket('addBookMarked', RATE_LIMITS.bookmarkAdd) ; 
const checkBookMarkedLimiter = new TokenBucket('checkBookMarked', RATE_LIMITS.bookmarkCheck) ; 
const router = Router() ; 

router.get('/get' , authMiddleware , getBookMarkedLimiter.limit ,  bookMarkedController.get) ; 
router.post('/add' , authMiddleware , addBookMarkedLimiter.limit ,  bookMarkedController.create) ; 
router.delete('/remove' , authMiddleware , bookMarkedController.remove) ;
router.post('/check' , authMiddleware , checkBookMarkedLimiter.limit ,  bookMarkedController.checking) ; 


export const bookMarkedRoutes = router ;