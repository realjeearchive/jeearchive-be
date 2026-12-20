-- Step 7.1: testStatus unique key per student.
-- (paperId, created_at) made two different students who start the same
-- paper in the same millisecond collide. New key: (studentId, paperId,
-- created_at). Existing rows can't violate it (it is less strict).
-- IF [NOT] EXISTS: safe whether or not the database already matches
-- (TiDB and MariaDB support it).

-- The paperId foreign key used the old index; give it its own first.
CREATE INDEX IF NOT EXISTS `testStatus_paperId_idx` ON `testStatus`(`paperId`);

CREATE UNIQUE INDEX IF NOT EXISTS `testStatus_studentId_paperId_created_at_key` ON `testStatus`(`studentId`, `paperId`, `created_at`);

DROP INDEX IF EXISTS `testStatus_paperId_created_at_key` ON `testStatus`;
