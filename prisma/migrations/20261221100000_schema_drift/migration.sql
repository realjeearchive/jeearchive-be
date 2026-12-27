-- Step 7.2: changes that were made in schema.prisma (and most likely pushed
-- to the database with `prisma db push`) but never written as migrations.
-- Every statement is safe to run whether the database already has the
-- change or not: additions first look in information_schema (works on
-- MySQL 8.4 and MariaDB); MODIFY to the same definition is a no-op.

-- Email.isEmailSended (used by the email sender).
SET @ddl := IF((SELECT COUNT(*) FROM information_schema.columns
                WHERE table_schema = DATABASE() AND LOWER(table_name) = LOWER('Email')
                  AND column_name = 'isEmailSended') = 0,
  'ALTER TABLE `Email` ADD COLUMN `isEmailSended` BOOLEAN NOT NULL DEFAULT false', 'DO 0');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- Notification text longer than 191 chars, and the Announcement type.
ALTER TABLE `userNotifications` MODIFY `content` TEXT NOT NULL,
    MODIFY `type` ENUM('TechnicalGlitch', 'Update', 'Review', 'VerificationEmail', 'ForgotPassword', 'Announcement') NOT NULL;

-- In the schema since early on; no migration created it. Used by the
-- watchdog's "completed but not analyzed" sweep.
SET @ddl := IF((SELECT COUNT(*) FROM information_schema.statistics
                WHERE table_schema = DATABASE() AND LOWER(table_name) = LOWER('testStatus')
                  AND index_name = 'testStatus_status_updated_at_idx') = 0,
  'CREATE INDEX `testStatus_status_updated_at_idx` ON `testStatus`(`status`, `updated_at`)', 'DO 0');
PREPARE stmt FROM @ddl;
EXECUTE stmt;
DEALLOCATE PREPARE stmt;

-- paperMarkingScheme: kept (now declared in schema.prisma as legacy).
