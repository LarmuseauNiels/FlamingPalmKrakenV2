import type { Session } from "../../auth";
import {
  addMusic,
  controlMusic,
  getMusic,
  moveMusic,
  playQueued,
  removeMusic,
  type LoopMode,
  type MusicControl,
  type MusicPerson,
  type MusicPlacement,
  type MusicReply,
  type MusicState,
  type MusicTrack,
  type QueuedTrack,
} from "../../api";
import { ApiError } from "../../http";
import { toast } from "../../ui";

const POLL_MS = 3000;
/** While a song is starting, so its clock starts close to the sound. */
const LOADING_POLL_MS = 1500;
const POLL_TIMEOUT_MS = 10000;
/** Joining a channel and starting a stream can take a while; past this something is wrong. */
const ACTION_TIMEOUT_MS = 45000;
/** One failed poll is noise; only say so once it has gone on for a while. */
const OFFLINE_AFTER_MS = 8000;
/** Differences below this are network jitter, not a seek: keep the local clock. */
const JITTER_MS = 1500;

/** A queue entry as shown. Ours are drawn before the server has given them an ID. */
export interface Entry extends QueuedTrack {
  pending?: boolean;
  /** The ID its artwork is served under, while `id` is a placeholder. */
  artId?: string;
}

/** The server's state with the viewer's unconfirmed actions applied on top. */
export interface MusicView extends Omit<MusicState, "queue" | "current"> {
  current: Entry | null;
  queue: Entry[];
  /** performance.now() at which `positionMs` was right. */
  at: number;
  /** The bot is on its way to the viewer's channel. */
  joining: boolean;
  /** Actions waiting for an answer, e.g. "shuffle". */
  busy: ReadonlySet<string>;
  offline: boolean;
}

interface Action {
  name: string;
  /** Replaces a waiting action of the same name instead of queueing behind it. */
  latestWins: boolean;
  sent: boolean;
  /** The page already shows it, so its confirmation would only cover things up. */
  quiet: boolean;
  apply(view: MusicView): MusicView;
  send(signal: AbortSignal): Promise<MusicReply>;
}

export interface Player {
  readonly view: MusicView;
  subscribe(listener: (view: MusicView) => void): void;
  /** Position in the current song right now. */
  positionMs(): number;
  /** The ID the server gave to one of our placeholders; any other ID as it is. */
  idOf(id: string): string;
  refresh(): Promise<void>;
  add(tracks: MusicTrack[], placement: MusicPlacement): void;
  move(id: string, beforeId: string | null): void;
  remove(id: string): void;
  playNow(id: string): void;
  setPaused(paused: boolean): void;
  skip(): void;
  setLoop(loop: LoopMode): void;
  setVolume(volume: number): void;
  control(action: "shuffle" | "clear" | "stop" | "follow" | "unfollow"): void;
}

/** A sentence for the viewer; fetch's own ("Failed to fetch") isn't one. */
export function explain(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof DOMException && err.name === "TimeoutError") return "That took too long. Try again in a moment.";
  return "Couldn't reach the bot. Check your connection and try again.";
}

function positionOf(view: MusicView): number {
  const running = view.current !== null && !view.paused && !view.loading;
  const position = view.positionMs + (running ? performance.now() - view.at : 0);
  const duration = view.current?.duration;
  return duration ? Math.min(position, duration * 1000) : position;
}

function withQueue(view: MusicView, queue: Entry[]): MusicView {
  return {
    ...view,
    queue,
    queueLength: queue.length,
    queueSeconds: queue.reduce((sum, track) => sum + (track.duration ?? 0), 0),
  };
}

function startSong(view: MusicView, current: Entry | null): MusicView {
  return { ...view, current, positionMs: 0, paused: false, loading: current !== null };
}

/**
 * Keeps the tab in step with the bot. Actions show at once and are sent one at
 * a time, in order; whatever the server answers replaces the guess. A failed
 * action simply drops out, which is the rollback.
 */
export function createPlayer(session: Session, first: MusicState, isAlive: () => boolean): Player {
  const me: MusicPerson = { id: session.userId, name: session.username, avatar: session.avatar };
  const listeners: ((view: MusicView) => void)[] = [];
  const actions: Action[] = [];
  let pumping = false;
  let placeholders = 0;
  /** Placeholder → the server's ID, for actions and drags that began before it was known. */
  const realIds = new Map<string, string>();
  const idOf = (id: string): string => realIds.get(id) ?? id;
  /** Changes whenever an action starts or ends, so a poll that overlapped one can be told apart. */
  let epoch = 0;
  let polls = 0;
  let timer = 0;
  let failingSince = 0;
  let offline = false;

  const received = (state: MusicState, previous?: MusicView): MusicView => {
    const next: MusicView = {
      ...state,
      queue: state.queue ?? previous?.queue ?? [],
      at: performance.now(),
      joining: false,
      busy: new Set(),
      offline: false,
    };
    // Each answer is late by a different amount; following every one makes the clock stutter.
    if (previous && previous.current?.id === next.current?.id && !previous.loading && !next.loading && !next.paused) {
      const expected = positionOf(previous);
      if (!previous.paused && Math.abs(expected - next.positionMs) < JITTER_MS) next.positionMs = expected;
    }
    return next;
  };

  let server = received(first);
  let view = server;

  const redraw = (): void => {
    view = actions.reduce((state, action) => action.apply(state), server);
    view = { ...view, offline, busy: new Set(actions.map((action) => action.name)) };
    for (const listener of listeners) listener(view);
  };

  const schedule = (): void => {
    clearTimeout(timer);
    timer = window.setTimeout(() => void refresh(), view.loading ? LOADING_POLL_MS : POLL_MS);
  };

  const refresh = async (): Promise<void> => {
    clearTimeout(timer);
    // The tab was switched away: let the loop end here.
    if (!isAlive()) return;
    // An action's own answer carries the full state, so there's nothing to ask meanwhile.
    if (document.hidden || pumping) return;
    const started = epoch;
    const poll = ++polls;
    try {
      const state = await getMusic(session.token, server.queueRev, AbortSignal.timeout(POLL_TIMEOUT_MS));
      if (!isAlive()) return;
      failingSince = 0;
      offline = false;
      // Asked before an action finished or a newer poll, so it may describe the time before it.
      if (epoch !== started || poll !== polls) return;
      server = received(state, server);
      redraw();
    } catch (err) {
      if (!isAlive()) return;
      console.error("Music refresh failed", err);
      failingSince ||= performance.now();
      if (!offline && performance.now() - failingSince > OFFLINE_AFTER_MS) {
        offline = true;
        redraw();
      }
    }
    if (epoch === started && poll === polls) schedule();
  };

  const pump = async (): Promise<void> => {
    if (pumping) return;
    pumping = true;
    clearTimeout(timer);
    let failed = false;
    while (actions.length > 0) {
      const action = actions[0];
      action.sent = true;
      epoch++;
      try {
        const reply = await action.send(AbortSignal.timeout(ACTION_TIMEOUT_MS));
        server = received(reply.state, server);
        failingSince = 0;
        offline = false;
        failed = false;
        if (reply.message && !action.quiet) toast(reply.message);
      } catch (err) {
        failed = true;
        toast(explain(err), "bad");
      }
      actions.shift();
      epoch++;
      redraw();
    }
    pumping = false;
    // Our picture was probably out of date, or it wouldn't have failed.
    if (failed) void refresh();
    else schedule();
  };

  const act = (
    name: string,
    apply: Action["apply"],
    send: Action["send"],
    { latestWins = false, quiet = false } = {}
  ): void => {
    const action: Action = { name, latestWins, quiet, sent: false, apply, send };
    const last = actions[actions.length - 1];
    if (latestWins && last && !last.sent && last.name === name) actions[actions.length - 1] = action;
    else actions.push(action);
    redraw();
    void pump();
  };

  const control = (body: MusicControl, apply: Action["apply"], latestWins = false): void =>
    act(body.action, apply, (signal) => controlMusic(session.token, body, signal), { latestWins });

  document.addEventListener("visibilitychange", function onVisible() {
    if (!isAlive()) document.removeEventListener("visibilitychange", onVisible);
    else if (!document.hidden) void refresh();
  });
  schedule();

  return {
    get view() {
      return view;
    },
    subscribe(listener) {
      listeners.push(listener);
      listener(view);
    },
    positionMs: () => positionOf(view),
    idOf,
    refresh,

    add(tracks, placement) {
      const entries: Entry[] = tracks.map((track) => ({
        ...track,
        id: `pending-${++placeholders}`,
        artId: track.id,
        pending: true,
        requestedBy: me,
      }));
      act(
        "add",
        (state) => {
          let next = state;
          let rest = entries;
          if (!state.channel) next = { ...next, channel: state.you.channel, listeners: [me], listenerCount: 1, joining: true };
          if (!state.follow && (placement === "now" || !state.current)) {
            next = startSong(next, entries[0]);
            rest = entries.slice(1);
          }
          return withQueue(next, placement === "end" ? [...next.queue, ...rest] : [...rest, ...next.queue]);
        },
        async (signal) => {
          const known = new Set([server.current, ...server.queue].map((entry) => entry?.id));
          const reply = await addMusic(session.token, tracks.map((track) => track.id), placement, signal);
          const added = [reply.state.current, ...(reply.state.queue ?? [])].filter(
            (entry): entry is QueuedTrack => entry !== null && !known.has(entry.id) && entry.requestedBy.id === me.id
          );
          for (const entry of entries) {
            const at = added.findIndex((candidate) => candidate.url === entry.url);
            if (at !== -1) realIds.set(entry.id, added.splice(at, 1)[0].id);
          }
          return reply;
        },
        // Its button turns to "Added", and people add several in a row.
        { quiet: tracks.length === 1 && placement === "end" && view.current !== null && !view.follow }
      );
    },

    move(id, beforeId) {
      act(
        `move ${id}`,
        (state) => {
          const track = state.queue.find((entry) => entry.id === idOf(id));
          if (!track) return state;
          const queue = state.queue.filter((entry) => entry !== track);
          const index = beforeId === null ? -1 : queue.findIndex((entry) => entry.id === idOf(beforeId));
          queue.splice(index === -1 ? queue.length : index, 0, track);
          return withQueue(state, queue);
        },
        (signal) => moveMusic(session.token, idOf(id), beforeId && idOf(beforeId), signal),
        { latestWins: true }
      );
    },

    remove(id) {
      act(
        "remove",
        (state) => withQueue(state, state.queue.filter((entry) => entry.id !== id)),
        (signal) => removeMusic(session.token, id, signal)
      );
    },

    playNow(id) {
      act(
        "play",
        (state) => {
          const track = state.queue.find((entry) => entry.id === id);
          return track
            ? withQueue(startSong(state, track), state.queue.filter((entry) => entry !== track))
            : state;
        },
        (signal) => playQueued(session.token, id, signal)
      );
    },

    setPaused(paused) {
      const positionMs = positionOf(view);
      const at = performance.now();
      control({ action: paused ? "pause" : "resume" }, (state) => ({ ...state, paused, positionMs, at }));
    },

    skip() {
      const song = view.current;
      if (!song) return;
      act(
        "skip",
        (state) => {
          // It already ended, or someone else skipped it.
          if (state.current?.id !== idOf(song.id)) return state;
          const queue = state.loop === "queue" && state.current ? [...state.queue, state.current] : state.queue;
          return withQueue(startSong(state, queue[0] ?? null), queue.slice(1));
        },
        // Ours may only have got its real ID since the press; actions go out in order, so it's known by now.
        async (signal) => {
          const value = idOf(song.id);
          // It was never added, so there's nothing of ours to skip.
          if (song.pending && value === song.id) {
            return { message: null, state: await getMusic(session.token, undefined, signal) };
          }
          return controlMusic(session.token, { action: "skip", value }, signal);
        }
      );
    },

    setLoop: (loop) => control({ action: "loop", value: loop }, (state) => ({ ...state, loop }), true),
    setVolume: (volume) => control({ action: "volume", value: volume }, (state) => ({ ...state, volume }), true),

    control(action) {
      control({ action }, (state) => {
        switch (action) {
          case "clear":
            return withQueue(state, []);
          case "unfollow":
            return { ...state, follow: null };
          case "stop":
            return withQueue(
              {
                ...startSong(state, null),
                channel: null,
                listeners: [],
                listenerCount: 0,
                follow: null,
                you: { ...state.you, canControl: false },
              },
              []
            );
          default:
            // Shuffled orders and Spotify songs can't be guessed; wait for the answer.
            return state;
        }
      });
    },
  };
}
