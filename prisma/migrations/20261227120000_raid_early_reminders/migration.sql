-- Reminder DMs one day and two hours before a raid, next to the existing
-- "starts soon" one (ReminderSent). One flag each, claimed before sending.
ALTER TABLE `Raids`
  ADD COLUMN `DayReminderSent` BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN `HoursReminderSent` BOOLEAN NOT NULL DEFAULT false;
