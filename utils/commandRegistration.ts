import { REST, Routes } from "discord.js";
import fs from "fs";
import path from "path";
import { IHandler } from "../interfaces/IHandler";
import { requiredEnv } from "./config";
import { createLogger } from "./logger";

const log = createLogger("CommandRegistration");

/** Discord's command PUTs are small; one that hangs shouldn't hold anything up for long. */
const REGISTER_TIMEOUT_MS = 30_000;

export interface CommandPayloads {
  /** Slash commands, registered application-wide. */
  commands: unknown[];
  /** Context menus, registered on GUILD_ID. */
  guildCommands: unknown[];
}

/** The `data` of every handler file in interactionHandlers/<dir>. */
function handlerData(dir: string): unknown[] {
  const folder = path.join(__dirname, "..", "interactionHandlers", dir);
  return fs
    .readdirSync(folder)
    // .ts when run with ts-node, .js from bin/; never the .d.ts declarations.
    .filter((file) => (file.endsWith(".ts") && !file.endsWith(".d.ts")) || file.endsWith(".js"))
    .flatMap((file) => {
      const source = require(path.join(folder, file));
      const handler: IHandler = new source.default();
      return handler.data != null ? [handler.data.toJSON()] : [];
    });
}

/** What `registerCommands()` sends: built from the handler files, so it always matches the code. */
export function collectCommands(): CommandPayloads {
  const commands = handlerData("commands");

  // Discord Activity entry point command (type 4 = PRIMARY_ENTRY_POINT,
  // handler 2 = DISCORD_LAUNCH_ACTIVITY). Discord opens the Activity itself, so
  // no interaction reaches the bot and there is no handler file for this one.
  //
  // Gated behind ACTIVITY_ENABLED because registering an entry point command for
  // an app that doesn't have Activities switched on in the developer portal
  // fails the whole PUT — which would take every other command down with it.
  // Note the inverse too: once Activities are on, Discord auto-creates a default
  // entry point command, and a PUT that omits this entry would delete it.
  if (process.env.ACTIVITY_ENABLED === "true") {
    commands.push({
      name: "shop",
      description: "Open the FlamingPalm points store",
      type: 4,
      handler: 2,
    });
  }

  return { commands, guildCommands: handlerData("contextmenus") };
}

/**
 * Overwrites the bot's registered commands with the ones in the code. A bulk
 * overwrite with unchanged commands changes nothing on Discord's side, so this
 * is safe to run on every start. Failures are logged, never thrown: the bot
 * keeps running with whatever commands Discord already has.
 */
export async function registerCommands(): Promise<void> {
  const { commands, guildCommands } = collectCommands();
  const clientId = requiredEnv("CLIENT_ID");
  const rest = new REST({ version: "9", timeout: REGISTER_TIMEOUT_MS }).setToken(requiredEnv("TOKEN"));
  if (process.env.ACTIVITY_ENABLED === "true") {
    log.info("Including the Activity entry point command (ACTIVITY_ENABLED=true).");
  }

  await Promise.all([
    rest
      .put(Routes.applicationCommands(clientId), { body: commands })
      .then(() => log.info(`Registered ${commands.length} application commands.`))
      .catch((e) => log.error("Failed to register application commands:", e)),
    rest
      .put(Routes.applicationGuildCommands(clientId, requiredEnv("GUILD_ID")), { body: guildCommands })
      .then(() => log.info(`Registered ${guildCommands.length} guild commands.`))
      .catch((e) => log.error("Failed to register guild commands:", e)),
  ]);
}
