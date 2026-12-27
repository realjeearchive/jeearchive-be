-- Step 7.6. Safe to run more than once (MySQL 8.4 and MariaDB: the index is
-- dropped only if information_schema lists it).

-- 1. user.password was UNIQUE: pointless for salted bcrypt hashes (and an
--    extra index on every sign-up / password change).
SET @ddl := IF((SELECT COUNT(*) FROM information_schema.statistics
                WHERE table_schema = DATABASE() AND LOWER(table_name) = LOWER('user')
                  AND index_name = 'user_password_key') > 0,
  'DROP INDEX `user_password_key` ON `user`', 'DO 0');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- 2. uniqueTestAttempts used to add the number of questions attempted on
--    every test. It now counts distinct papers completed; recompute it from
--    the analyzed tests. One row per student; nothing reads it yet.
UPDATE `StudentOverallAnalytics` s
SET s.`uniqueTestAttempts` = (
  SELECT COUNT(DISTINCT t.`paperId`) FROM `testStatus` t
  WHERE t.`studentId` = s.`studentId` AND t.`isAnalyzed` = 1
);
