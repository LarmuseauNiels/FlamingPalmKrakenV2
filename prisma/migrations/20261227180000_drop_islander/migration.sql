-- The Islander game was removed from the bot on 2026-12-24, so drop its tables.
--
-- Tables with foreign keys go before the ones they point to. IF EXISTS makes a
-- re-run safe, because MySQL doesn't roll back a DROP TABLE.
DROP TABLE IF EXISTS `i_Raid`;
DROP TABLE IF EXISTS `i_Unit_Island`;
DROP TABLE IF EXISTS `i_Building_Island`;
DROP TABLE IF EXISTS `i_BuildingLevel`;
DROP TABLE IF EXISTS `i_Unit`;
DROP TABLE IF EXISTS `i_Building`;
DROP TABLE IF EXISTS `i_Island`;
