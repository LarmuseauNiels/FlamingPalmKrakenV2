import crypto from "crypto";
import type { Track } from "./MusicSource";

/**
 * Gives tracks an id for the web API. The Activity refers to a search result,
 * queue entry or recently played song by id only: it can't hand us links or
 * titles, and adding a result needs no second yt-dlp lookup.
 */

/** About twenty playlists' worth of search results; the oldest are forgotten first. */
const MAX_TRACKS = 2_000;
const ID_BYTES = 12;

const ids = new WeakMap<Track, string>();
const tracks = new Map<string, Track>();

/** The track's id, made on first use. Asking again keeps the track from being forgotten. */
export function trackId(track: Track): string {
  let id = ids.get(track);
  if (!id) {
    id = crypto.randomBytes(ID_BYTES).toString("base64url");
    ids.set(track, id);
  }
  // Re-inserting moves it to the back of the eviction order.
  tracks.delete(id);
  tracks.set(id, track);
  if (tracks.size > MAX_TRACKS) {
    for (const oldest of tracks.keys()) {
      tracks.delete(oldest);
      break;
    }
  }
  return id;
}

/** Whether `track` is the one known as `id`, also when it was forgotten since. */
export function hasTrackId(track: Track, id: string): boolean {
  return ids.get(track) === id;
}

/** The track with this id, or undefined when it was never given out or forgotten since. */
export function trackById(id: string): Track | undefined {
  return tracks.get(id);
}
