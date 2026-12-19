-- Step 3.6: one row per broadcast instead of one notification row per student.
CREATE TABLE `broadcastNotification` (
    `id` VARCHAR(191) NOT NULL,
    `subject` VARCHAR(255) NOT NULL,
    `content` TEXT NOT NULL,
    `type` ENUM('TechnicalGlitch', 'Update', 'Review', 'VerificationEmail', 'ForgotPassword', 'Announcement') NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `createdBy` VARCHAR(191) NULL,
    `sendEmail` BOOLEAN NOT NULL DEFAULT true,
    `emailDone` BOOLEAN NOT NULL DEFAULT false,
    `emailCursor` VARCHAR(191) NULL,
    `emailSent` INTEGER NOT NULL DEFAULT 0,
    `emailFailed` INTEGER NOT NULL DEFAULT 0,
    `emailDay` VARCHAR(10) NULL,
    `emailSentToday` INTEGER NOT NULL DEFAULT 0,
    `lockedUntil` DATETIME(3) NULL,

    INDEX `broadcastNotification_created_at_idx`(`created_at`),
    INDEX `broadcastNotification_emailDone_created_at_idx`(`emailDone`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
