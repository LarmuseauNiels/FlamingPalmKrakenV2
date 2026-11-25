import { Presence } from "discord.js";
import { IEvent } from "../interfaces/IEvent";
import { onPresenceUpdate } from "../modules/Music/SpotifyFollow";
import { createLogger } from "../utils/logger";

const log = createLogger("PresenceUpdate");

export default class presenceUpdate implements IEvent {
  name = "presenceUpdate";
  async execute(oldPresence: Presence | null, newPresence: Presence) {
    try {
      // Lets the music player follow a member's Spotify (/music follow).
      onPresenceUpdate(oldPresence, newPresence);
    } catch (err) {
      log.error("Failed to handle presence update", err);
    }
  }
}
