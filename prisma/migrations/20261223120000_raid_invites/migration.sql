-- Personal raid invites (modules/RaidInvites.ts). One row per raid and invited
-- member, so nobody is invited to the same raid twice. Deleting a raid deletes
-- its invites.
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

-- AddForeignKey
ALTER TABLE `RaidInvites` ADD CONSTRAINT `RaidInvites_Raids_ID_fk` FOREIGN KEY (`RaidId`) REFERENCES `Raids`(`ID`) ON DELETE CASCADE ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `RaidInvites` ADD CONSTRAINT `RaidInvites_Members_ID_fk` FOREIGN KEY (`MemberId`) REFERENCES `Members`(`ID`) ON DELETE NO ACTION ON UPDATE NO ACTION;

-- AddForeignKey
ALTER TABLE `RaidInvites` ADD CONSTRAINT `RaidInvites_Inviter_ID_fk` FOREIGN KEY (`InvitedBy`) REFERENCES `Members`(`ID`) ON DELETE NO ACTION ON UPDATE NO ACTION;
