-- Step 7.3: indexes for hot queries (measured first; see BACKEND_PLAN.md).
-- IF NOT EXISTS: safe to re-run and on databases that already have them.

-- "Your attempts at this question": WHERE studentId = ? AND questionId = ?
CREATE INDEX IF NOT EXISTS `testQuestionAttemptStatus_studentId_questionId_idx` ON `testQuestionAttemptStatus`(`studentId`, `questionId`);

-- Open / autosave / submit a test: WHERE testStatusId = ?. Same name as the
-- foreign key's own index, so nothing is created where that already exists.
CREATE INDEX IF NOT EXISTS `testQuestionAttemptStatus_testStatusId_fkey` ON `testQuestionAttemptStatus`(`testStatusId`);

-- Measured and left out: TestChapterAnalytics (testStatusId). The unique key
-- (studentId, chapterId, testStatusId) already narrows one report to the
-- student's rows and filters inside the index: same rows read, no faster.
-- chapterWiseQuestionAttemptStatus (studentId, isCorrect), userNotifications
-- and TestAttemptSummary (studentId, created_at): few rows per student or a
-- rare query; an index would only add write cost.
