import { searchMusic, type MusicPlacement, type MusicSearch, type MusicTrack } from "../../api";
import type { Session } from "../../auth";
import { ApiError } from "../../http";
import { icon } from "../../icons";
import { button, el, emptyState, plural } from "../../ui";
import { openMenu, type MenuItem } from "./menu";
import { artwork, gate, iconButton, lengthOf, openSource, setText, span } from "./parts";
import { explain, type MusicView, type Player } from "./player";

const LINK = /^https?:\/\/\S+$/i;
/** Songs of a long playlist shown before "Show all". */
const FOLD_AT = 12;
/** A second press this soon is a double click, not a wish for the song twice. */
const DOUBLE_CLICK_MS = 700;
/** The bot allows one search each. One we just cancelled may still be winding down there. */
const BUSY_RETRIES = 6;
const BUSY_RETRY_MS = 1200;

/** Where a song already is, going by its page. */
type Whereabouts = "current" | "queue" | null;

interface Card {
  url: string;
  node: HTMLElement;
  draw(view: MusicView, where: Whereabouts): void;
}

export function createFinder(root: HTMLElement, player: Player, session: Session): HTMLElement {
  const node = el("section", "panel finder");
  node.setAttribute("aria-labelledby", "finder-title");
  const heading = el("h3", "finder-title");
  heading.id = "finder-title";
  const lead = el("p", "muted finder-lead");

  // ── Search field ──

  const form = el("form", "finder-form");
  form.setAttribute("role", "search");
  const box = el("div", "search");
  const input = el("input");
  input.type = "search";
  // The long one gets cut off on the narrowest phones.
  input.placeholder = matchMedia("(max-width: 360px)").matches ? "Search or paste a link" : "Search YouTube or paste a link";
  input.setAttribute("aria-label", "Search YouTube or paste a link");
  input.enterKeyHint = "search";
  input.maxLength = 500;
  input.autocomplete = "off";
  input.spellcheck = false;
  const clear = el("button", "btn ghost search-clear");
  clear.type = "button";
  clear.append(icon("close"));
  clear.setAttribute("aria-label", "Clear search");
  clear.hidden = true;
  box.append(icon("search"), input, clear);
  const submit = button("Search", "", "search");
  submit.type = "submit";
  form.append(box, submit);

  const spotify = el("div", "spotify");
  const spotifyText = el("div", "spotify-text");
  const spotifySong = el("strong");
  spotifySong.dir = "auto";
  spotifyText.append(el("span", "muted", "You're listening to"), spotifySong);
  const followMine = button("Follow my Spotify", "secondary");
  followMine.title = "The bot plays whatever you play on Spotify";
  followMine.addEventListener("click", () => player.control("follow"));
  spotify.append(icon("spotify"), spotifyText, followMine);

  const results = el("div", "results");
  const recent = el("div", "recent");
  const recentGrid = el("div", "recent-grid");
  recent.append(el("h4", "section-label", "Recently played"), recentGrid);
  const said = el("p", "sr-only");
  said.setAttribute("role", "status");

  node.append(heading, lead, form, said, spotify, results, recent);

  // ── Adding ──

  let cards: Card[] = [];
  let lastAdd = { id: "", at: 0 };
  const add = (tracks: MusicTrack[], placement: MusicPlacement): void => {
    const now = performance.now();
    if (lastAdd.id === tracks[0].id && now - lastAdd.at < DOUBLE_CLICK_MS) return;
    lastAdd = { id: tracks[0].id, at: now };
    player.add(tracks, placement);
    if (tracks.length === 1) said.textContent = `Added ${tracks[0].title}.`;
  };

  const addReason = (view: MusicView): string | null => {
    if (!view.you.canAdd) return view.you.hint ?? "Join a voice channel first.";
    return view.queueLength >= view.maxQueue ? `The queue is full (${view.maxQueue} songs).` : null;
  };
  /** With nothing playing, adding a song starts it. */
  const startsNow = (view: MusicView): boolean => !view.current && !view.follow;

  const placements = (tracks: MusicTrack[]): MenuItem[] => {
    const view = player.view;
    const reason = addReason(view);
    const waits = view.follow ? "Unfollow Spotify first; it picks the songs for now." : null;
    const many = tracks.length > 1;
    const items: MenuItem[] = [
      { label: many ? "Play all next" : "Play next", icon: "playNext", reason, run: () => add(tracks, "next") },
      { label: many ? "Play all now" : "Play now", icon: "play", reason: reason ?? waits, run: () => add(tracks, "now") },
    ];
    if (!many) {
      if (whereabouts(view, tracks[0])) {
        items.push({ label: "Add again", icon: "plus", reason, run: () => add(tracks, "end") });
      }
      items.push({ label: "Open the page", icon: "external", run: () => openSource(session, tracks[0].url) });
    }
    return items;
  };

  const whereabouts = (view: MusicView, track: MusicTrack): Whereabouts => {
    if (view.current?.url === track.url) return "current";
    return view.queue.some((entry) => entry.url === track.url) ? "queue" : null;
  };

  const resultRow = (track: MusicTrack): Card => {
    const row = el("li", "track result");
    const text = el("div", "track-text");
    const title = el("span", "track-title", track.title);
    title.dir = "auto";
    const meta = el("span", "track-meta");
    const length = lengthOf(track);
    if (length) meta.append(el("span", track.isLive ? "track-length live" : "track-length", length));
    if (track.author) {
      const author = el("span", "track-author", track.author);
      author.dir = "auto";
      meta.append(author);
    }
    text.append(title, meta);

    const next = iconButton(`Play ${track.title} next`, "playNext", "wide-only");
    next.title = "Play next";
    next.addEventListener("click", () => add([track], "next"));
    const now = iconButton(`Play ${track.title} now`, "play", "wide-only");
    now.title = "Play now";
    now.addEventListener("click", () => add([track], "now"));

    const main = button("Add", "secondary add-btn", "plus");
    main.addEventListener("click", () => add([track], "end"));
    const more = iconButton(`More for ${track.title}`, "more");
    more.title = "More";
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    more.addEventListener("click", () => openMenu(root, more, track.title, placements([track])));
    row.append(artwork(track), text, next, now, main, more);

    let shown = "";
    return {
      url: track.url,
      node: row,
      draw(view, where) {
        const label = where === "current" ? "Playing" : where === "queue" ? "Added" : startsNow(view) ? "Play" : "Add";
        const reason = addReason(view);
        next.hidden = now.hidden = startsNow(view);
        gate(next, reason);
        gate(now, reason ?? (view.follow ? "Unfollow Spotify first; it picks the songs for now." : null));
        gate(main, where ? (where === "queue" ? "It's already up next." : "It's playing right now.") : reason);
        if (label === shown) return;
        shown = label;
        setText(main.querySelector("span")!, label);
        main.setAttribute("aria-label", where ? `${track.title}: ${label.toLowerCase()}` : `${label} ${track.title}`);
        main.classList.toggle("done", where !== null);
        main.querySelector(".icon")!.replaceWith(icon(where ? "check" : label === "Play" ? "play" : "plus"));
      },
    };
  };

  /** Recently played: the whole card is the button. */
  const recentCard = (track: MusicTrack): Card => {
    const card = el("button", "recent-card");
    card.type = "button";
    const art = artwork(track);
    const badge = el("span", "recent-badge");
    badge.append(icon("plus"));
    art.append(badge);
    if (track.duration) art.append(el("span", "recent-length", lengthOf(track)));
    const title = el("span", "track-title", track.title);
    title.dir = "auto";
    const author = el("span", "track-author", track.author ?? "");
    author.dir = "auto";
    card.append(art, title, author);
    // Looked up at click time: polls hand out fresh IDs for the same song.
    card.addEventListener("click", () => {
      const fresh = player.view.recent.find((other) => other.url === track.url) ?? track;
      add([fresh], "end");
    });
    let shown = "";
    return {
      url: track.url,
      node: card,
      draw(view, where) {
        const verb = startsNow(view) ? "Play" : "Add";
        gate(card, where ? (where === "queue" ? "It's already up next." : "It's playing right now.") : addReason(view));
        const label = where ?? verb;
        if (label === shown) return;
        shown = label;
        card.classList.toggle("done", where !== null);
        card.setAttribute(
          "aria-label",
          where ? `${track.title}, ${where === "queue" ? "already up next" : "playing now"}` : `${verb} ${track.title}`
        );
        badge.replaceChildren(icon(where ? "check" : verb === "Play" ? "play" : "plus"));
      },
    };
  };

  // ── Searching ──

  /** The search on screen; anything answering for another one is dropped. */
  let running: AbortController | null = null;

  const setSearching = (on: boolean): void => {
    node.classList.toggle("searching", on);
    results.setAttribute("aria-busy", String(on));
    setText(submit.querySelector("span")!, on ? "Cancel" : "Search");
    submit.querySelector(".icon")!.replaceWith(icon(on ? "close" : "search"));
    submit.classList.toggle("secondary", on);
  };

  const closeResults = (): void => {
    running?.abort();
    running = null;
    cards = [];
    setSearching(false);
    results.replaceChildren();
    draw(player.view);
  };

  const search = async (query: string): Promise<void> => {
    running?.abort();
    const mine = (running = new AbortController());
    const isLink = LINK.test(query);
    cards = [];
    setSearching(true);
    const wait = isLink ? "Looking up the link…" : "Searching YouTube…";
    said.textContent = wait;
    const skeleton = el("div", "results-loading");
    skeleton.setAttribute("aria-hidden", "true");
    for (let i = 0; i < (isLink ? 1 : 5); i++) {
      const row = el("div", "track");
      const lines = el("div", "track-text");
      lines.append(el("span", "skeleton-block"), el("span", "skeleton-block"));
      row.append(el("span", "art skeleton-block"), lines);
      skeleton.append(row);
    }
    results.replaceChildren(resultsHead(wait), skeleton);
    draw(player.view);

    try {
      let found: MusicSearch | null = null;
      for (let attempt = 0; !found; attempt++) {
        try {
          found = await searchMusic(session.token, query, mine.signal);
        } catch (err) {
          const busy = err instanceof ApiError && err.status === 429;
          if (!busy || attempt >= BUSY_RETRIES || running !== mine) throw err;
          await new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_MS));
          if (running !== mine) return;
        }
      }
      if (running !== mine) return;
      setSearching(false);
      showResults(query, isLink, found);
    } catch (err) {
      if (running !== mine) return;
      setSearching(false);
      const again = button("Try again", "secondary", "restart");
      again.addEventListener("click", () => void search(query));
      const failure = emptyState("alert", "The search didn't work", explain(err), again);
      failure.classList.add("empty-error");
      results.replaceChildren(failure);
      said.textContent = `The search didn't work. ${explain(err)}`;
    }
  };

  const resultsHead = (title: string, detail = "", ...actions: HTMLElement[]): HTMLElement => {
    const head = el("div", "results-head");
    const text = el("div", "results-title");
    const name = el("h4", undefined, title);
    name.dir = "auto";
    text.append(name);
    if (detail) text.append(el("p", "muted", detail));
    head.append(text, ...actions);
    return head;
  };

  const showResults = (query: string, isLink: boolean, found: MusicSearch): void => {
    const songs = found.results;
    if (songs.length === 0) {
      results.replaceChildren(
        isLink
          ? emptyState("search", "Nothing playable there", "Check the link, or search for the song by name.")
          : emptyState("search", "Nothing found", `YouTube has no songs for "${query}". Try fewer or other words.`)
      );
      said.textContent = "Nothing found.";
      return;
    }

    const done = button("Done", "ghost results-done");
    done.setAttribute("aria-label", "Close the search results");
    done.addEventListener("click", () => {
      input.value = "";
      clear.hidden = true;
      closeResults();
      input.focus({ preventScroll: true });
    });

    const list = el("ul", "track-list");
    list.setAttribute("aria-label", "Search results");
    cards = songs.map(resultRow);
    const show = (count: number): void => list.append(...cards.slice(list.childElementCount, count).map((c) => c.node));

    const page: HTMLElement[] = [];
    if (found.playlistTitle !== null) {
      const seconds = songs.reduce((sum, song) => sum + (song.duration ?? 0), 0);
      page.push(
        resultsHead(
          found.playlistTitle || "Playlist",
          `Playlist · ${plural(songs.length, "song")}${seconds ? ` · ${span(seconds)}` : ""}`,
          done
        ),
        playlistActions(songs)
      );
    } else {
      page.push(resultsHead(isLink ? "From your link" : `Results for “${query}”`, "", done));
    }
    page.push(list);
    show(FOLD_AT);
    if (songs.length > FOLD_AT) {
      const rest = button(`Show all ${songs.length} songs`, "ghost show-all");
      rest.addEventListener("click", () => {
        show(songs.length);
        rest.remove();
        cards[FOLD_AT].node.querySelector<HTMLElement>(".add-btn")!.focus({ preventScroll: true });
      });
      page.push(rest);
    }
    results.replaceChildren(...page);
    said.textContent = found.playlistTitle
      ? `${found.playlistTitle}, ${plural(songs.length, "song")}.`
      : `${plural(songs.length, "result")}.`;
    draw(player.view);
  };

  let playlistButton: HTMLButtonElement | null = null;
  let allAdded = false;
  const playlistActions = (songs: MusicTrack[]): HTMLElement => {
    const row = el("div", "playlist-actions");
    const all = button(`Add all ${songs.length}`, "", "plus");
    all.addEventListener("click", () => add(songs, "end"));
    playlistButton = all;
    allAdded = false;
    const more = iconButton("More for this playlist", "more");
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");
    more.addEventListener("click", () => openMenu(root, more, "Playlist", placements(songs)));
    row.append(all, more);
    return row;
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (running && node.classList.contains("searching")) {
      closeResults();
      input.focus({ preventScroll: true });
      return;
    }
    const query = input.value.trim();
    if (!query) {
      input.focus();
      return;
    }
    // Puts the phone keyboard away, so the results aren't behind it.
    if (matchMedia("(pointer: coarse)").matches) input.blur();
    void search(query);
  });
  // Enter while a search runs means "search for this instead"; only the button cancels.
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing && node.classList.contains("searching")) {
      event.preventDefault();
      const query = input.value.trim();
      if (query) void search(query);
    } else if (event.key === "Escape" && (input.value || results.childElementCount > 0)) {
      event.preventDefault();
      input.value = "";
      clear.hidden = true;
      closeResults();
    }
  });
  input.addEventListener("input", () => (clear.hidden = !input.value));
  input.addEventListener("paste", (event) => {
    // A pasted link can only mean one thing.
    const text = event.clipboardData?.getData("text").trim() ?? "";
    if (!LINK.test(text) || text.length > input.maxLength) return;
    event.preventDefault();
    input.value = text;
    clear.hidden = false;
    void search(text);
  });
  clear.addEventListener("click", () => {
    input.value = "";
    clear.hidden = true;
    closeResults();
    input.focus();
  });

  // ── Drawing ──

  let recentCards: Card[] = [];
  let recentKey = "";

  function draw(view: MusicView): void {
    const nothingOn = !view.channel;
    setText(heading, nothingOn ? "What do you want to hear?" : "Add songs");
    lead.hidden = !nothingOn;
    if (nothingOn) {
      setText(
        lead,
        view.you.channel
          ? `Pick a song and the bot joins you in ${view.you.channel.name}.`
          : "Have a look around. To play something, join a voice channel first."
      );
    }

    const urls = new Set(view.queue.map((entry) => entry.url));
    const where = (url: string): Whereabouts =>
      view.current?.url === url ? "current" : urls.has(url) ? "queue" : null;

    for (const card of cards) card.draw(view, where(card.url));
    if (playlistButton?.isConnected) {
      const all = cards.every((card) => where(card.url));
      const free = view.maxQueue - view.queueLength;
      const tooMany = cards.length > free ? `Only ${plural(free, "more song")} fit in the queue.` : null;
      gate(playlistButton, all ? "They're all up next." : addReason(view) ?? tooMany);
      setText(playlistButton.querySelector("span")!, all ? "All added" : `Add all ${cards.length}`);
      if (playlistButton.classList.toggle("done", all) !== allAdded) {
        allAdded = all;
        playlistButton.querySelector(".icon")!.replaceWith(icon(all ? "check" : "plus"));
      }
    }

    const open = results.childElementCount > 0;
    // The song that's on is in there too, but offering it again helps nobody.
    const played = view.recent.filter((track) => track.url !== view.current?.url);
    recent.hidden = open || played.length === 0;
    const key = played.map((track) => `${track.url} ${track.hasArt}`).join("\n");
    if (key !== recentKey) {
      recentKey = key;
      const focused = recentCards.find((card) => card.node === document.activeElement);
      const byUrl = new Map(recentCards.map((card) => [card.url, card]));
      recentCards = played.map((track) => byUrl.get(track.url) ?? recentCard(track));
      recentGrid.replaceChildren(...recentCards.map((card) => card.node));
      // Re-inserting a node drops its focus.
      if (focused?.node.isConnected) focused.node.focus({ preventScroll: true });
    }
    for (const card of recentCards) card.draw(view, where(card.url));

    const listening = view.you.spotify;
    spotify.hidden = open || !listening || view.follow?.id === session.userId;
    if (listening) {
      setText(spotifySong, listening.artists ? `${listening.title} · ${listening.artists}` : listening.title);
      const starting = view.busy.has("follow");
      setText(followMine.querySelector("span")!, starting ? "Starting…" : "Follow my Spotify");
      gate(followMine, starting ? "Still starting." : view.you.canAdd ? null : view.you.hint);
    }
  }

  player.subscribe(draw);
  return node;
}
