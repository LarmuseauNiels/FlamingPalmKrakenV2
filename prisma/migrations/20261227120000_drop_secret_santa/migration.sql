-- The Secret Santa commands are gone, so drop their tables. This also deletes
-- the shipping addresses members entered (SSReceiver.Address).
--
-- SSLink goes first: it has foreign keys to the other two. IF EXISTS makes a
-- re-run safe, because MySQL doesn't roll back a DROP TABLE.
DROP TABLE IF EXISTS `SSLink`;
DROP TABLE IF EXISTS `SSSender`;
DROP TABLE IF EXISTS `SSReceiver`;
