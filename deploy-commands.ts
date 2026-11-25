/**
 * Registers the slash commands and context menus with Discord by hand.
 * The bot already does this on every start (events/clientReady.ts), so this
 * is only needed with REGISTER_COMMANDS_ON_START=false or to re-sync without
 * a restart.
 */
import "dotenv/config";
import { registerCommands } from "./utils/commandRegistration";
import { createLogger } from "./utils/logger";

registerCommands().catch((error) => {
  createLogger("DeployCommands").error("Couldn't register commands:", error);
  process.exitCode = 1;
});
