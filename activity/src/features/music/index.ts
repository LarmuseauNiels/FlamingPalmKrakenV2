import "./music.css";
import { getMusic } from "../../api";
import type { Session } from "../../auth";
import { icon } from "../../icons";
import type { Feature } from "../../shell";
import { avatar, el, pageHead, renderSkeleton, toast } from "../../ui";
import { createFinder } from "./finder";
import { createNowPlaying, controlReason, playButton } from "./nowPlaying";
import { artwork, explainGated, gate, iconButton, setText } from "./parts";
import { createPlayer, type MusicView, type Player } from "./player";
import { createQueue } from "./queue";

/** Faces in the header before the rest becomes "+N". */
const MAX_FACES = 5;

async function showMusic(view: HTMLElement, session: Session): Promise<void> {
  const loading = el("div", "music-loading");
  renderSkeleton(loading, "rows", "Loading the music…");
  view.replaceChildren(loading);
  const first = await getMusic(session.token);

  const root = el("div", "music");
  const player = createPlayer(session, first, () => root.isConnected);
  // "It's already up next" is good news; the rest is something standing in the way.
  explainGated(root, (reason, control) => toast(reason, control.classList.contains("done") ? "ok" : "bad"));

  const listeners = createListeners();
  const head = pageHead("Music", "", listeners.node);
  const subtitle = head.querySelector("p")!;
  const offline = el("span", "music-offline");
  offline.setAttribute("role", "status");
  subtitle.after(offline);

  const notice = el("p", "music-notice");
  const noticeText = el("span");
  notice.append(icon("headphones"), noticeText);

  const now = createNowPlaying(player, session);
  const queue = createQueue(root, player, session);
  root.append(head, notice, now.node, createFinder(root, player, session), queue);
  view.replaceChildren(root);
  root.append(createMiniPlayer(root, player, now, queue));

  player.subscribe((state) => {
    root.classList.toggle("nothing-on", !state.channel);
    setText(
      subtitle,
      state.channel
        ? state.joining
          ? `On the way to ${state.channel.name}`
          : `In ${state.channel.name}`
        : state.you.channel
          ? `You're in ${state.you.channel.name}`
          : "Play songs together in voice"
    );
    setText(offline, state.offline ? "Reconnecting…" : "");
    offline.hidden = !state.offline;
    listeners.draw(state);
    const hint = state.channel ? controlReason(state) : state.you.hint;
    notice.hidden = !hint || state.joining;
    setText(noticeText, hint ?? "");
  });
}

/** Who hears the music: a few faces and the rest as a number. */
function createListeners(): { node: HTMLElement; draw(view: MusicView): void } {
  const node = el("div", "faces listeners");
  let shown = "";
  return {
    node,
    draw({ listeners, listenerCount }) {
      const key = JSON.stringify([listeners, listenerCount]);
      if (key === shown) return;
      shown = key;
      node.hidden = listenerCount === 0;
      const faces = listeners.slice(0, MAX_FACES);
      const names = listeners.map((person) => person.name);
      if (listenerCount > names.length) names.push(`${listenerCount - names.length} more`);
      node.title = names.join(", ");
      node.replaceChildren(el("span", "sr-only", `Listening: ${names.join(", ")}`), ...faces.map(avatar));
      if (listenerCount > faces.length) {
        const more = el("span", "more", `+${listenerCount - faces.length}`);
        more.setAttribute("aria-hidden", "true");
        node.append(more);
      }
    },
  };
}

/** Keeps play and skip within reach once the panel has scrolled away. */
function createMiniPlayer(
  root: HTMLElement,
  player: Player,
  now: { node: HTMLElement; transport: HTMLElement },
  queue: HTMLElement
): HTMLElement {
  const node = el("aside", "mini");
  node.setAttribute("aria-label", "Playback controls");
  node.hidden = true;

  const song = el("button", "mini-song");
  song.type = "button";
  const text = el("span", "track-text");
  const title = el("span", "track-title");
  title.dir = "auto";
  const status = el("span", "track-author");
  text.append(title, status);
  song.append(text);
  const smooth = (): ScrollBehavior =>
    matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth";
  song.addEventListener("click", () => window.scrollTo({ top: 0, behavior: smooth() }));

  const toQueue = el("button", "mini-queue");
  toQueue.type = "button";
  toQueue.addEventListener("click", () => queue.scrollIntoView({ block: "start", behavior: smooth() }));

  const play = playButton(player, "icon-btn mini-play");
  const skip = iconButton("Skip", "skip");
  skip.addEventListener("click", () => player.skip());
  node.append(song, toQueue, play.node, skip);

  let covered = false;
  let artKey = "";
  const draw = (view: MusicView): void => {
    const { current } = view;
    node.hidden = !covered || !current;
    root.classList.toggle("has-mini", !node.hidden);
    if (!current) return;
    const key = `${current.url} ${current.hasArt}`;
    if (key !== artKey) {
      artKey = key;
      song.querySelector(".art")?.remove();
      song.prepend(artwork(current, "", false));
    }
    setText(title, current.title);
    setText(status, view.loading ? "Starting…" : view.paused ? "Paused" : current.author ?? "Now playing");
    song.setAttribute("aria-label", `${current.title}, back to the player`);
    setText(toQueue, `${view.queueLength} up next`);
    play.draw(view);
    skip.hidden = view.follow !== null;
    gate(skip, controlReason(view));
  };

  // The top bar covers the first stretch of the page, so controls under it don't count as visible.
  const topbar = Math.ceil(document.querySelector(".topbar")?.getBoundingClientRect().height ?? 0);
  new IntersectionObserver(
    ([entry]) => {
      covered = !entry.isIntersecting && entry.boundingClientRect.height > 0 && entry.boundingClientRect.top < window.innerHeight / 2;
      draw(player.view);
    },
    { rootMargin: `-${topbar}px 0px 0px 0px` }
  ).observe(now.transport);

  player.subscribe(draw);
  return node;
}

export const music: Feature = {
  id: "music",
  label: "Music",
  icon: "music",
  mount(view, session) {
    return showMusic(view, session);
  },
};
