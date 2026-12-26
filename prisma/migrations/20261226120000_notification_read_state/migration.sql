-- Notifications phase 1: read state on the server, links, and support
-- messages in their own table.

-- "Mark all as read": notifications created at or before this are read.
ALTER TABLE `studentProfile` ADD COLUMN `notificationsReadAt` DATETIME(3) NULL;

-- A site path for the notification's button, e.g. /dashboard.
ALTER TABLE `userNotifications` ADD COLUMN `link` VARCHAR(500) NULL;
ALTER TABLE `broadcastNotification` ADD COLUMN `link` VARCHAR(500) NULL;

-- One row per notification read after notificationsReadAt.
CREATE TABLE `notificationRead` (
    `studentId` VARCHAR(191) NOT NULL,
    `notificationId` VARCHAR(191) NOT NULL,
    `readAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    PRIMARY KEY (`studentId`, `notificationId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

CREATE TABLE `supportMessage` (
    `id` VARCHAR(191) NOT NULL,
    `studentId` VARCHAR(191) NOT NULL,
    `type` ENUM('TechnicalGlitch', 'Update', 'Review', 'VerificationEmail', 'ForgotPassword', 'Announcement') NOT NULL,
    `subject` VARCHAR(500) NOT NULL,
    `content` TEXT NOT NULL,
    `emailQueued` BOOLEAN NOT NULL DEFAULT false,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `supportMessage_studentId_created_at_idx`(`studentId`, `created_at`),
    INDEX `supportMessage_created_at_idx`(`created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

ALTER TABLE `notificationRead` ADD CONSTRAINT `notificationRead_studentId_fkey` FOREIGN KEY (`studentId`) REFERENCES `studentProfile`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE `supportMessage` ADD CONSTRAINT `supportMessage_studentId_fkey` FOREIGN KEY (`studentId`) REFERENCES `studentProfile`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;

-- Students' messages to support were stored with the notifications they
-- receive (from = 'User'). Move them.
INSERT INTO `supportMessage` (`id`, `studentId`, `type`, `subject`, `content`, `emailQueued`, `created_at`)
    SELECT `id`, `studentId`, `type`, `subject`, `content`, true, `created_at`
    FROM `userNotifications` WHERE `from` = 'User';
DELETE FROM `userNotifications` WHERE `from` = 'User';

-- Read state used to be kept only in each browser. Count everything sent
-- before this release as read, so no student gets a badge full of old news.
UPDATE `studentProfile` SET `notificationsReadAt` = CURRENT_TIMESTAMP(3);
