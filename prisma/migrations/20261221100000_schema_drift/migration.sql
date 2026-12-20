-- Step 7.2: changes that were made in schema.prisma (and most likely pushed
-- to the database with `prisma db push`) but never written as migrations.
-- Every statement is safe to run whether the database already has the
-- change or not (TiDB and MariaDB support IF NOT EXISTS here; MODIFY to the
-- same definition is a no-op).

-- Email.isEmailSended (used by the email sender).
ALTER TABLE `Email` ADD COLUMN IF NOT EXISTS `isEmailSended` BOOLEAN NOT NULL DEFAULT false;

-- Notification text longer than 191 chars, and the Announcement type.
ALTER TABLE `userNotifications` MODIFY `content` TEXT NOT NULL,
    MODIFY `type` ENUM('TechnicalGlitch', 'Update', 'Review', 'VerificationEmail', 'ForgotPassword', 'Announcement') NOT NULL;

-- In the schema since early on; no migration created it. Used by the
-- watchdog's "completed but not analyzed" sweep.
CREATE INDEX IF NOT EXISTS `testStatus_status_updated_at_idx` ON `testStatus`(`status`, `updated_at`);

-- paperMarkingScheme: kept (now declared in schema.prisma as legacy).
