-- Personal raid invites (modules/RaidInvites.ts). One row per raid and invited
-- member, so nobody is invited to the same raid twice.
--
-- No foreign keys: the first version of this migration had them and failed on
-- the production database. MySQL doesn't roll back a CREATE TABLE, so drop what
-- that attempt may have left behind; the bot never ran with it, so it is empty.
DROP TABLE IF EXISTS `RaidInvites`;

CREATE TABLE `RaidInvites` (
    `RaidId` INTEGER NOT NULL,
    `MemberId` VARCHAR(25) NOT NULL,
    `InvitedBy` VARCHAR(25) NOT NULL,
    `Status` TINYINT NOT NULL DEFAULT 1,
    `CreationTime` DATETIME(0) NOT NULL DEFAULT CURRENT_TIMESTAMP(0),

    INDEX `RaidInvites_MemberId_index`(`MemberId`),
    INDEX `RaidInvites_InvitedBy_CreationTime_index`(`InvitedBy`, `CreationTime`),
    PRIMARY KEY (`RaidId`, `MemberId`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
