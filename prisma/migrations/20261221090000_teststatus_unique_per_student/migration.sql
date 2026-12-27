-- Step 7.1: testStatus unique key per student.
-- (paperId, created_at) made two different students who start the same
-- paper in the same millisecond collide. New key: (studentId, paperId,
-- created_at). Existing rows can't violate it (it is less strict).
-- Safe whether or not the database already matches: each change first looks
-- in information_schema (MySQL has no IF [NOT] EXISTS for indexes; this form
-- works on MySQL 8.4 and MariaDB alike).

-- The paperId foreign key used the old index; give it its own first.
SET @ddl := IF((SELECT COUNT(*) FROM information_schema.statistics
                WHERE table_schema = DATABASE() AND LOWER(table_name) = LOWER('testStatus')
                  AND index_name = 'testStatus_paperId_idx') = 0,
  'CREATE INDEX `testStatus_paperId_idx` ON `testStatus`(`paperId`)', 'DO 0');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @ddl := IF((SELECT COUNT(*) FROM information_schema.statistics
                WHERE table_schema = DATABASE() AND LOWER(table_name) = LOWER('testStatus')
                  AND index_name = 'testStatus_studentId_paperId_created_at_key') = 0,
  'CREATE UNIQUE INDEX `testStatus_studentId_paperId_created_at_key` ON `testStatus`(`studentId`, `paperId`, `created_at`)', 'DO 0');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

SET @ddl := IF((SELECT COUNT(*) FROM information_schema.statistics
                WHERE table_schema = DATABASE() AND LOWER(table_name) = LOWER('testStatus')
                  AND index_name = 'testStatus_paperId_created_at_key') > 0,
  'DROP INDEX `testStatus_paperId_created_at_key` ON `testStatus`', 'DO 0');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;
