-- When a member was last asked to vote on a raid's times
-- (modules/RaidVoteReminders.ts), so nobody is asked more than once a day.
ALTER TABLE `RaidAttendees` ADD COLUMN `VoteReminderAt` DATETIME(0) NULL;
