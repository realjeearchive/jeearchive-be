-- Step 7.6. Safe to run more than once (TiDB, MySQL 8.0.29+ with IF EXISTS, MariaDB).

-- 1. user.password was UNIQUE: pointless for salted bcrypt hashes (and an
--    extra index on every sign-up / password change).
DROP INDEX IF EXISTS `user_password_key` ON `user`;

-- 2. uniqueTestAttempts used to add the number of questions attempted on
--    every test. It now counts distinct papers completed; recompute it from
--    the analyzed tests. One row per student; nothing reads it yet.
UPDATE `StudentOverallAnalytics` s
SET s.`uniqueTestAttempts` = (
  SELECT COUNT(DISTINCT t.`paperId`) FROM `testStatus` t
  WHERE t.`studentId` = s.`studentId` AND t.`isAnalyzed` = 1
);
