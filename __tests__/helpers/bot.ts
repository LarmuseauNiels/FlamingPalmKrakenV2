/** The bot's real handlers and event routing on top of the fake Discord. Import helpers/env first. */
import { FpgClient } from "../../components/FpgClient";
import interactionCreate from "../../events/interactionCreate";
import { FakeDiscord, FakeInteractionOptions, fakeInteraction, settle } from "./index";

const WebApiModule = require("../../modules/WebApi.js");

/** A real FpgClient, never logged in, without its web server. */
export function bootClient(): FpgClient {
  const original = WebApiModule.WebApi;
  WebApiModule.WebApi = class {};
  try {
    return new FpgClient();
  } finally {
    WebApiModule.WebApi = original;
  }
}

let loaded: Pick<FpgClient, "commands" | "buttons" | "selects" | "modals" | "contextMenus"> | undefined;

/** Puts the handlers FpgClient loads at boot on the fake client. */
export function withHandlers<T extends Pick<FakeDiscord, "client">>(discord: T): T {
  if (!loaded) {
    const client = bootClient();
    const { commands, buttons, selects, modals, contextMenus } = client;
    loaded = { commands, buttons, selects, modals, contextMenus };
    void client.destroy();
  }
  return Object.assign(discord, { client: Object.assign(discord.client, loaded) });
}

/** What happens when Discord delivers this interaction. */
export async function send(kind: Parameters<typeof fakeInteraction>[0], options: FakeInteractionOptions) {
  const interaction = fakeInteraction(kind, options);
  await new interactionCreate().execute(interaction);
  await settle();
  return interaction;
}
