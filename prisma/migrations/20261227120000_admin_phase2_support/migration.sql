-- Admin phase 2: the support inbox.
-- A support message is Open until a developer marks it Resolved, and a
-- developer's reply (a notification to that student) points back to the
-- message it answers. Existing messages start Open.

ALTER TABLE `supportMessage` ADD COLUMN `status` ENUM('Open', 'Resolved') NOT NULL DEFAULT 'Open';
ALTER TABLE `supportMessage` ADD COLUMN `resolvedAt` DATETIME(3) NULL;
ALTER TABLE `supportMessage` ADD COLUMN `resolvedBy` VARCHAR(191) NULL;
CREATE INDEX `supportMessage_status_created_at_idx` ON `supportMessage`(`status`, `created_at`);

ALTER TABLE `userNotifications` ADD COLUMN `supportMessageId` VARCHAR(191) NULL;
CREATE INDEX `userNotifications_supportMessageId_idx` ON `userNotifications`(`supportMessageId`);
ALTER TABLE `userNotifications` ADD CONSTRAINT `userNotifications_supportMessageId_fkey` FOREIGN KEY (`supportMessageId`) REFERENCES `supportMessage`(`id`) ON DELETE SET NULL ON UPDATE CASCADE;
