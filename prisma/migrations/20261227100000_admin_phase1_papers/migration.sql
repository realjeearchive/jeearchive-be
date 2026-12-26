-- Admin phase 1 (ADMIN_PLAN.md §2.3).
-- U9: paper status. Existing papers stay visible (default Published); the
-- admin creates new ones as Draft.
ALTER TABLE `papers` ADD COLUMN `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    ADD COLUMN `status` ENUM('Draft', 'Published', 'Hidden') NOT NULL DEFAULT 'Published',
    ADD COLUMN `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3);

-- U7/U8: one question per number in a paper, so a retry or a second paste
-- replaces instead of adding a duplicate.
--
-- Before the unique index: a question that shares its number with another
-- in the same paper gets the paper's next free number (nothing is deleted;
-- answers stay attached). On 27 Dec 2026 this was one question: JEE
-- Advanced 2025 Paper 2 had the same Physics question saved twice as Q1;
-- the copy becomes Q49 and can be deleted from the admin.
UPDATE `questions` q
JOIN (
  SELECT x.`id`, m.`mx` + ROW_NUMBER() OVER (PARTITION BY x.`paperId` ORDER BY x.`questionNumber`, x.`id`) AS `newNumber`
  FROM (
    SELECT `id`, `paperId`, `questionNumber`,
           ROW_NUMBER() OVER (PARTITION BY `paperId`, `questionNumber` ORDER BY `id`) AS `rn`
    FROM `questions` WHERE `paperId` IS NOT NULL
  ) x
  JOIN (SELECT `paperId`, MAX(`questionNumber`) AS `mx` FROM `questions` WHERE `paperId` IS NOT NULL GROUP BY `paperId`) m
    ON m.`paperId` = x.`paperId`
  WHERE x.`rn` > 1
) d ON d.`id` = q.`id`
SET q.`questionNumber` = d.`newNumber`;

CREATE UNIQUE INDEX `questions_paperId_questionNumber_key` ON `questions`(`paperId`, `questionNumber`);
