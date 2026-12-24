import type { LoopMode } from "../../api";
import type { Session } from "../../auth";
import { icon, type IconName } from "../../icons";
import { avatar, confirmButton, button, el, tint } from "../../ui";
import { artUrl, artwork, clock, gate, openSource, setText } from "./parts";
import type { MusicView, Player } from "./player";

const TICK_MS = 500;
/** Pause between volume requests while the slider is moving. */
const VOLUME_DEBOUNCE_MS = 200;

const LOOPS: Record<LoopMode, { caption: string; icon: IconName; next: LoopMode; hint: string }> = {
  off: { caption: "Loop off", icon: "loop", next: "queue", hint: "Loop is off. Loop the queue" },
  queue: { caption: "Loop queue", icon: "loop", next: "track", hint: "Looping the queue. Loop this song instead" },
  track: { caption: "Loop song", icon: "loopOne", next: "off", hint: "Looping this song. Turn loop off" },
};

/** Transport button: an icon with a short caption, so nobody has to know the symbols. */
function transportButton(caption: string, iconName: IconName): HTMLButtonElement {
  const node = el("button", "transport-btn");
  node.type = "button";
  node.append(icon(iconName), el("span", undefined, caption));
  return node;
}

function setIcon(node: HTMLElement, name: IconName): void {
  if (node.dataset.icon === name) return;
  node.dataset.icon = name;
  node.querySelector(".icon")!.replaceWith(icon(name));
}

/** Play/pause, used in the panel and in the bar that stands in for it. */
export function playButton(player: Player, className: string): { node: HTMLButtonElement; draw(view: MusicView): void } {
  const node = el("button", className);
  node.type = "button";
  node.append(icon("play"));
  node.addEventListener("click", () => player.setPaused(!player.view.paused));
  return {
    node,
    draw(view) {
      const label = view.paused ? "Play" : "Pause";
      setIcon(node, view.paused ? "play" : "pause");
      node.setAttribute("aria-label", label);
      node.title = label;
      gate(node, controlReason(view) ?? (view.loading ? "This song is still starting." : null));
    },
  };
}

/** Why the player can't be controlled right now, or null when it can. */
export function controlReason(view: MusicView): string | null {
  if (view.joining) return `Still joining ${view.channel?.name ?? "your channel"}.`;
  if (view.you.canControl) return null;
  return view.you.hint ?? `Join ${view.channel?.name ?? "the bot's voice channel"} to control the music.`;
}

export function createNowPlaying(player: Player, session: Session): { node: HTMLElement; transport: HTMLElement } {
  const node = el("section", "panel now");
  node.setAttribute("aria-label", "Now playing");

  const ambience = el("div", "now-ambience");
  ambience.setAttribute("aria-hidden", "true");
  const artBox = el("div", "now-art");

  const text = el("div", "now-text");
  const status = el("p", "now-status");
  const wave = el("span", "wave");
  wave.setAttribute("aria-hidden", "true");
  wave.append(el("i"), el("i"), el("i"));
  const statusText = el("span");
  status.append(wave, statusText);
  const title = el("h3", "now-title");
  const link = el("button");
  link.type = "button";
  link.title = "Open where it came from";
  const linkText = el("span");
  linkText.dir = "auto";
  const linkBox = el("span");
  linkBox.append(linkText, icon("external"));
  link.append(linkBox);
  link.addEventListener("click", () => {
    if (player.view.current) openSource(session, player.view.current.url);
  });
  const plainTitle = el("span");
  title.append(link, plainTitle);
  const author = el("p", "now-author");
  author.dir = "auto";
  const by = el("p", "now-by");
  text.append(status, title, author, by);

  const progress = el("div", "now-progress");
  const elapsed = el("span");
  const track = el("div", "bar");
  track.setAttribute("role", "progressbar");
  track.setAttribute("aria-label", "Position in the song");
  const fill = el("div", "bar-fill");
  track.append(fill);
  const total = el("span");
  progress.append(elapsed, track, total);

  const follow = el("div", "now-follow");
  const followText = el("div");
  const followTitle = el("strong");
  const followDetail = el("p");
  followText.append(followTitle, followDetail);
  const unfollow = button("Unfollow", "secondary");
  unfollow.addEventListener("click", () => player.control("unfollow"));
  follow.append(icon("spotify"), followText, unfollow);

  const transport = el("div", "transport");
  transport.setAttribute("role", "group");
  transport.setAttribute("aria-label", "Playback");
  const play = playButton(player, "play-btn");
  const loop = transportButton("Loop off", "loop");
  loop.addEventListener("click", () => player.setLoop(LOOPS[player.view.loop].next));
  const skip = transportButton("Skip", "skip");
  skip.addEventListener("click", () => player.skip());
  transport.append(loop, play.node, skip);

  const volume = createVolume(player);
  const stop = confirmButton("Stop and leave", "ghost danger now-stop", "leave", () => player.control("stop"));

  const bottom = el("div", "now-bottom");
  bottom.append(transport, stop, volume.node);
  node.append(ambience, artBox, text, progress, follow, bottom);

  // ── Drawing ──

  let artKey = "";
  const drawArt = (view: MusicView): void => {
    const song = view.current;
    // By page, not ID: a song keeps its art when the server's entry replaces our placeholder.
    const key = song ? `${song.url} ${song.hasArt}` : "";
    if (key === artKey) return;
    artKey = key;
    if (!song) {
      artBox.replaceChildren();
      ambience.replaceChildren();
      return;
    }
    tint(node, song.title);
    const art = artwork(song, "", false);
    // Holds the last shape until the new picture is in, so the text doesn't jump twice.
    const shape = artBox.querySelector<HTMLElement>(".art")?.dataset.shape;
    if (shape && song.hasArt) art.dataset.shape = shape;
    artBox.replaceChildren(art);

    const old = [...ambience.children];
    if (!song.hasArt) {
      ambience.replaceChildren();
      return;
    }
    const glow = el("img");
    glow.alt = "";
    glow.addEventListener("load", () => {
      glow.classList.add("loaded");
      setTimeout(() => old.forEach((img) => img.remove()), 800);
    });
    glow.addEventListener("error", () => {
      glow.remove();
      old.forEach((img) => img.remove());
    });
    glow.src = artUrl(song);
    ambience.append(glow);
  };

  let shownSong: string | undefined;
  let clockedOut: string | undefined;
  const drawClock = (view: MusicView): void => {
    const song = view.current;
    if (!song) return;
    const seconds = Math.floor(player.positionMs() / 1000);
    setText(elapsed, clock(seconds));
    if (!song.duration || song.isLive) return;
    const ratio = Math.min(player.positionMs() / 1000 / song.duration, 1);
    // A new song starts from the left at once instead of sweeping back.
    const jump = shownSong !== song.id;
    shownSong = song.id;
    fill.classList.toggle("jump", jump);
    fill.style.transform = `scaleX(${ratio.toFixed(4)})`;
    track.setAttribute("aria-valuenow", String(Math.round(ratio * 100)));
    track.setAttribute("aria-valuetext", `${clock(seconds)} of ${clock(song.duration)}`);
    if (ratio === 1 && clockedOut !== song.id) {
      clockedOut = song.id;
      // It just ended here; don't sit on a full bar until the next poll.
      setTimeout(() => void player.refresh(), 700);
    }
  };

  let byKey = "";
  const draw = (view: MusicView): void => {
    const song = view.current;
    node.hidden = !view.channel;
    if (!view.channel) return;

    const state = !song ? "idle" : view.loading ? "loading" : view.paused ? "paused" : song.isLive ? "live" : "playing";
    node.dataset.state = state;
    drawArt(view);

    const following = view.follow;
    setText(
      statusText,
      view.joining
        ? `Joining ${view.channel.name}…`
        : { idle: "Nothing playing", loading: "Starting…", paused: "Paused", live: "Live", playing: "Now playing" }[state]
    );
    link.hidden = !song;
    plainTitle.hidden = !!song;
    if (song) {
      setText(linkText, song.title);
      link.setAttribute("aria-label", `${song.title}, open where it came from`);
      setText(author, song.author ?? "");
    } else {
      setText(plainTitle, following ? "Waiting for the next song" : "Pick the next song");
      setText(author, following ? "It starts when Spotify does." : `The bot is still in ${view.channel.name} and starts right away.`);
    }
    author.hidden = !author.textContent;

    by.hidden = !song || !!following;
    if (song) {
      const key = `${song.requestedBy.id} ${song.requestedBy.name} ${song.requestedBy.avatar}`;
      if (key !== byKey) {
        byKey = key;
        const mine = song.requestedBy.id === session.userId;
        by.replaceChildren(
          avatar(song.requestedBy),
          el("span", undefined, `Requested by ${mine ? "you" : song.requestedBy.name}`)
        );
        by.classList.toggle("mine", mine);
      }
    }

    const timed = !!song && !song.isLive && song.duration !== null;
    progress.hidden = !song || song.isLive;
    track.hidden = total.hidden = !timed;
    if (timed) setText(total, clock(song.duration!));
    drawClock(view);

    const reason = controlReason(view);
    follow.hidden = !following;
    if (following) {
      const mine = following.id === session.userId;
      setText(followTitle, mine ? "Following your Spotify" : `Following ${following.name}'s Spotify`);
      setText(
        followDetail,
        (mine ? "Pick and skip songs in Spotify." : `${following.name} picks the songs in Spotify, so there's no skipping here.`) +
          " The queue waits until you unfollow."
      );
      gate(unfollow, reason);
    }

    transport.hidden = !song;
    // While following, Spotify decides what's next, so these would do nothing.
    skip.hidden = loop.hidden = !!following;
    play.draw(view);
    gate(skip, reason);
    gate(loop, reason);
    const mode = LOOPS[view.loop];
    setIcon(loop, mode.icon);
    setText(loop.querySelector("span")!, mode.caption);
    loop.setAttribute("aria-label", mode.hint);
    loop.title = mode.hint;
    loop.classList.toggle("on", view.loop !== "off");

    volume.draw(view, reason);
    gate(stop, reason);
  };

  player.subscribe(draw);
  const timer = setInterval(() => {
    if (!node.isConnected) clearInterval(timer);
    else if (!document.hidden) drawClock(player.view);
  }, TICK_MS);

  return { node, transport };
}

function createVolume(player: Player): { node: HTMLElement; draw(view: MusicView, reason: string | null): void } {
  const node = el("label", "volume");
  const input = el("input");
  input.type = "range";
  input.min = "1";
  input.max = "150";
  input.setAttribute("aria-label", "Volume");
  const value = el("span", "volume-value");
  node.append(icon("volume"), input, value);

  const show = (volume: number): void => {
    setText(value, `${volume}%`);
    input.setAttribute("aria-valuetext", `${volume}%`);
    input.style.setProperty("--fill", `${((volume - 1) / 149) * 100}%`);
    setIcon(node, volume < 50 ? "volumeLow" : "volume");
  };

  /** The slider belongs to the hand on it; polls wait until it's let go. */
  let held = false;
  let timer = 0;
  const send = (): void => {
    clearTimeout(timer);
    timer = 0;
    const next = Number(input.value);
    if (next !== player.view.volume) player.setVolume(next);
  };
  input.addEventListener("pointerdown", () => (held = true));
  const release = (): void => {
    if (!held) return;
    held = false;
    send();
  };
  input.addEventListener("pointerup", release);
  input.addEventListener("pointercancel", release);
  input.addEventListener("input", () => {
    show(Number(input.value));
    // Trailing, but not restarted: listeners hear it change while it's being dragged.
    timer ||= window.setTimeout(send, VOLUME_DEBOUNCE_MS);
  });
  input.addEventListener("change", send);

  return {
    node,
    draw(view, reason) {
      input.disabled = reason !== null;
      node.title = reason ?? "";
      if (held || timer) return;
      if (Number(input.value) !== view.volume || !value.textContent) {
        input.value = String(view.volume);
        show(view.volume);
      }
    },
  };
}
