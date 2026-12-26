-- Admin panel, phase 0: the 2-step code, the audit log, admin sessions.

-- AlterTable
ALTER TABLE `refreshSession` ADD COLUMN `mfa_at` DATETIME(3) NULL;

-- CreateTable
CREATE TABLE `adminTwoFactor` (
    `userId` VARCHAR(191) NOT NULL,
    `secret` VARCHAR(255) NULL,
    `pendingSecret` VARCHAR(255) NULL,
    `enabled_at` DATETIME(3) NULL,
    `lastUsedStep` INTEGER NULL,
    `updated_at` DATETIME(3) NOT NULL,

    PRIMARY KEY (`userId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `adminAudit` (
    `id` VARCHAR(191) NOT NULL,
    `userId` VARCHAR(191) NULL,
    `action` VARCHAR(120) NOT NULL,
    `target` VARCHAR(191) NULL,
    `status` INTEGER NOT NULL,
    `ip` VARCHAR(64) NULL,
    `userAgent` VARCHAR(255) NULL,
    `details` JSON NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `adminAudit_created_at_idx`(`created_at`),
    INDEX `adminAudit_userId_created_at_idx`(`userId`, `created_at`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- AddForeignKey
ALTER TABLE `adminTwoFactor` ADD CONSTRAINT `adminTwoFactor_userId_fkey` FOREIGN KEY (`userId`) REFERENCES `user`(`id`) ON DELETE CASCADE ON UPDATE CASCADE;
