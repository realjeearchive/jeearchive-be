-- Step 7.3: indexes for hot queries (measured first; see BACKEND_PLAN.md).
-- Safe to re-run and on databases that already have them: each index is
-- created only if information_schema doesn't list it (MySQL 8.4 and MariaDB).

-- "Your attempts at this question": WHERE studentId = ? AND questionId = ?
SET @ddl := IF((SELECT COUNT(*) FROM information_schema.statistics
                WHERE table_schema = DATABASE() AND LOWER(table_name) = LOWER('testQuestionAttemptStatus')
                  AND index_name = 'testQuestionAttemptStatus_studentId_questionId_idx') = 0,
  'CREATE INDEX `testQuestionAttemptStatus_studentId_questionId_idx` ON `testQuestionAttemptStatus`(`studentId`, `questionId`)', 'DO 0');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Open / autosave / submit a test: WHERE testStatusId = ?. Same name as the
-- foreign key's own index, so nothing is created where that already exists.
SET @ddl := IF((SELECT COUNT(*) FROM information_schema.statistics
                WHERE table_schema = DATABASE() AND LOWER(table_name) = LOWER('testQuestionAttemptStatus')
                  AND index_name = 'testQuestionAttemptStatus_testStatusId_fkey') = 0,
  'CREATE INDEX `testQuestionAttemptStatus_testStatusId_fkey` ON `testQuestionAttemptStatus`(`testStatusId`)', 'DO 0');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Measured and left out: TestChapterAnalytics (testStatusId). The unique key
-- (studentId, chapterId, testStatusId) already narrows one report to the
-- student's rows and filters inside the index: same rows read, no faster.
-- chapterWiseQuestionAttemptStatus (studentId, isCorrect), userNotifications
-- and TestAttemptSummary (studentId, created_at): few rows per student or a
-- rare query; an index would only add write cost.
