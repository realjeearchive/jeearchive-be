import { submittedReportCache } from "../services/submittedReportCache";
import { reportCache } from "../services/reportCache";
import { analytics } from "../repositories/analytics.db";
import { reportService } from "../services/reportService";
import ApiError from "../utils/ApiError";
import ApiResponse from "../utils/ApiResponse";
import { streakCacheService } from "../services/streakCacheService";
import { encryptPayload } from "../utils/encryption";
class AnalyticsController {

    constructor() {}


    public testAnalytics = async (req: any, res: any) => {
        try {
            // created_at is still accepted (the frontend sends it) but no longer needed.
            const { testId } = req.query;
            const studentId = req.user;

            if (!testId) {
                return res.status(400).json(
                    new ApiError("testId is required")
                );
            }

            // Report made at submit, until the worker has built analytics (step 1.5).
            const pending = await submittedReportCache.get(studentId, String(testId));
            if (pending) {
                return res.status(200).json(
                    new ApiResponse("Test data from cache", encryptPayload(pending))
                );
            }

            const data = await analytics.getFullTestSummaryReport(testId, studentId);

            if (!data) {
                return res.status(404).json(
                    new ApiError("Test report not found")
                );
            }

            return res.status(200).json(
                new ApiResponse("Test data from DB", encryptPayload(data))
            );

        } catch (err: any) {
            return res.status(500).json(
                new ApiError("Error in getting the test", err)
            );
        }
    };

    
    public analyticsData = async (req: any, res: any) => {   
        try {
            const studentId = req.user;                     

            // Cached 10 min per student; cleared on submits (step 4.2).
            const finalDashboard = await reportCache.getOrCompute(studentId, "dashboard", () => reportService.fullDashboard(studentId));

            return res.status(200).json(
                new ApiResponse("Full analytics", encryptPayload(finalDashboard))
            );

        } catch (err: any) {
            return res.status(500).json(
                new ApiError("Error in getting analytics", err)
            );
        }
    };

    
    public studentReport = async (req: any, res: any) => {
        try {
            const studentId = req.user;                      

            const studentReport = await reportCache.getOrCompute(studentId, "snapshot", () => reportService.studentSnapshot(studentId));

            return res.status(200).json(
                new ApiResponse("Student report generated", encryptPayload(studentReport))
            );

        } catch (err: any) {
            console.error(err) ; 
            return res.status(500).json(
                new ApiError("Error in generating the report", err)
            );
        }   
    };

    public getStreakStatus = async (req: any, res: any) => {
        try {
            const studentId = req.user;
            const streakData = await streakCacheService.getStreakStatus(studentId);
            return res.status(200).json(
                new ApiResponse("Streak data retrieved successfully", encryptPayload(streakData))
            );
        } catch (err: any) {
            console.error(err);
            return res.status(500).json(
                new ApiError("Error in retrieving streak status", err)
            );
        }
    };
}

export const analyticsController = new AnalyticsController();