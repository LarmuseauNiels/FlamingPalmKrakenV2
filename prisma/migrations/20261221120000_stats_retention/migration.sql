-- Retention for the 15-minute stats tables (modules/StatsRetention.ts).
-- VoiceConnected is rolled up per member per day into VoiceDailyActivity before
-- its raw rows are deleted; the table starts empty and the daily job backfills it.
-- The Presence index lets the job delete old rows in batches without a scan.
-- Adding a secondary index is an online operation in InnoDB.

-- CreateTable
CREATE TABLE `VoiceDailyActivity` (
    `MemberId` VARCHAR(25) NOT NULL,
    `Day` DATE NOT NULL,
    `Samples` INTEGER NOT NULL,
    `LastSeen` TIMESTAMP(0) NOT NULL DEFAULT CURRENT_TIMESTAMP(0),

    INDEX `VoiceDailyActivity_Day_index`(`Day`),
    PRIMARY KEY (`MemberId`, `Day`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateIndex
CREATE INDEX `Presence_TimeStamp_index` ON `Presence`(`TimeStamp`);

