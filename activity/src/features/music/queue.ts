import type { Session } from "../../auth";
import { avatar, button, confirmButton, el, plural } from "../../ui";
import { icon } from "../../icons";
import { closeOrphanedMenu, openMenu } from "./menu";
import { controlReason } from "./nowPlaying";
import { artwork, gate, iconButton, lengthOf, openSource, setText, span } from "./parts";
import type { Entry, MusicView, Player } from "./player";

/** How far the pointer moves before a press on the handle becomes a drag. */
const DRAG_THRESHOLD = 4;
/** Distance from the frame's edge where dragging starts to scroll, and the top speed there in px/ms. */
const SCROLL_ZONE = 90;
const SCROLL_SPEED = 1.1;

interface Row {
  id: string;
  url: string;
  node: HTMLElement;
  handle: HTMLButtonElement;
  more: HTMLButtonElement;
  draw(entry: Entry, index: number, count: number, eta: string, waits: boolean): void;
}

interface Drag {
  row: Row;
  /** Rows as they were when it started; the page isn't reordered until the drop. */
  order: Row[];
  from: number;
  to: number;
  height: number;
  /** Pointer position within the row. */
  grab: number;
  pointerY: number;
  frame: number;
  /** When the last frame ran. */
  tick: number;
}

export function createQueue(root: HTMLElement, player: Player, session: Session): HTMLElement {
  const node = el("section", "panel queue");
  node.setAttribute("aria-labelledby", "queue-title");

  const head = el("div", "queue-head");
  const text = el("div", "queue-title");
  const title = el("h3", undefined, "Up next");
  title.id = "queue-title";
  title.tabIndex = -1;
  const summary = el("p", "muted");
  text.append(title, summary);
  const shuffle = button("Shuffle", "ghost", "shuffle");
  shuffle.addEventListener("click", () => player.control("shuffle"));
  const clear = confirmButton("Clear", "ghost danger", "close", () => player.control("clear"));
  clear.setAttribute("aria-label", "Clear the queue");
  // The label would hide "Confirm?" from screen readers while it's armed.
  new MutationObserver(() => {
    if (clear.dataset.armed) clear.removeAttribute("aria-label");
    else clear.setAttribute("aria-label", "Clear the queue");
  }).observe(clear, { attributeFilter: ["data-armed"] });
  head.append(text, shuffle, clear);

  const list = el("ol", "track-list queue-list");
  list.setAttribute("aria-labelledby", title.id);
  const slot = el("li", "drop-slot");
  slot.setAttribute("aria-hidden", "true");
  slot.hidden = true;

  const empty = el("div", "queue-empty");
  const emptyText = el("p", undefined, "Nothing up next");
  const emptyDetail = el("p", "muted", "Add a few songs so the music keeps going.");
  empty.append(icon("music"), emptyText, emptyDetail);

  const help = el("p", "sr-only", "Use the up and down arrow keys to move the song, Home and End for the ends of the queue.");
  help.id = "queue-help";
  const said = el("p", "sr-only");
  said.setAttribute("aria-live", "polite");

  node.append(head, empty, list, help, said);

  let rows: Row[] = [];
  let drag: Drag | null = null;

  // ── Rows ──

  const entryOf = (row: Row): Entry | undefined => 
    player.view.queue.find((entry) => entry.id === player.idOf(row.id));

  const moveTo = (row: Row, index: number): void => {
    const queue = player.view.queue;
    const from = queue.findIndex((entry) => entry.id === row.id);
    const to = Math.min(Math.max(index, 0), queue.length - 1);
    if (from === -1 || from === to) return;
    const others = queue.filter((entry) => entry.id !== row.id);
    player.move(row.id, others[to]?.id ?? null);
    said.textContent = `Moved to ${to + 1} of ${queue.length}.`;
  };

  const createRow = (entry: Entry): Row => {
    const li = el("li", "track queue-row");
    const handle = iconButton("", "grip", "handle");
    handle.title = "Drag to move";
    handle.setAttribute("aria-describedby", help.id);

    const body = el("div", "track-text");
    const name = el("span", "track-title", entry.title);
    name.dir = "auto";
    name.title = entry.title;
    const meta = el("span", "track-meta");
    const length = lengthOf(entry);
    if (length) meta.append(el("span", entry.isLive ? "track-length live" : "track-length", length));
    if (entry.author) {
      const author = el("span", "track-author", entry.author);
      author.dir = "auto";
      meta.append(author);
    }
    const mine = entry.requestedBy.id === session.userId;
    const by = el("span", mine ? "track-by mine" : "track-by");
    by.title = `Requested by ${mine ? "you" : entry.requestedBy.name}`;
    by.append(avatar(entry.requestedBy), el("span", undefined, mine ? "You" : entry.requestedBy.name));
    meta.append(by);
    body.append(name, meta);

    const time = el("span", "track-eta");

    const more = iconButton(`More for ${entry.title}`, "more");
    more.title = "More";
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", "false");

    // Mouse shortcuts for two things that are also in the menu, so keyboards
    // and screen readers aren't sent past four buttons per song.
    const quick = el("span", "quick");
    quick.setAttribute("aria-hidden", "true");
    const playIt = iconButton("Play now", "play");
    const removeIt = iconButton("Remove", "close", "danger");
    playIt.tabIndex = removeIt.tabIndex = -1;
    quick.append(playIt, removeIt);

    li.append(handle, artwork(entry), body, time, quick, more);

    let waiting = false;
    const row: Row = {
      id: entry.id,
      url: entry.url,
      node: li,
      handle,
      more,
      draw(current, index, count, eta, waits) {
        waiting = waits;
        li.classList.toggle("pending", current.pending === true);
        handle.setAttribute("aria-label", `Move ${current.title}, ${index + 1} of ${count}`);
        const busy = current.pending ? "Still adding this song." : null;
        gate(handle, busy);
        gate(more, busy);
        gate(removeIt, busy);
        gate(playIt, busy ?? (waits ? "Unfollow Spotify first; it picks the songs for now." : null));
        setText(time, eta);
      },
    };

    playIt.addEventListener("click", () => player.playNow(row.id));
    removeIt.addEventListener("click", () => player.remove(row.id));
    more.addEventListener("click", () => {
      const queue = player.view.queue;
      const index = queue.findIndex((other) => other.id === row.id);
      openMenu(root, more, entry.title, [
        {
          label: "Play now",
          icon: "play",
          reason: waiting ? "Unfollow Spotify first; it picks the songs for now." : null,
          run: () => player.playNow(row.id),
        },
        ...(index > 0 ? [{ label: "Move to the top", icon: "toTop" as const, run: () => moveTo(row, 0) }] : []),
        ...(index < queue.length - 1
          ? [{ label: "Move to the end", icon: "toBottom" as const, run: () => moveTo(row, queue.length - 1) }]
          : []),
        { label: "Open the page", icon: "external", run: () => openSource(session, entry.url) },
        {
          label: "Remove",
          icon: "close",
          danger: true,
          run: () => player.remove(row.id),
        },
      ]);
    });

    handle.addEventListener("keydown", (event) => {
      if (drag || handle.dataset.reason) return;
      const at = player.view.queue.findIndex((other) => other.id === row.id);
      const to = {
        ArrowUp: at - 1,
        ArrowDown: at + 1,
        Home: 0,
        End: player.view.queue.length - 1,
      }[event.key];
      if (to === undefined || at === -1) return;
      event.preventDefault();
      moveTo(row, to);
      row.node.scrollIntoView({ block: "nearest" });
    });
    handle.addEventListener("pointerdown", (event) => startDrag(event, row));
    return row;
  };

  // ── Dragging ──

  const frame = (): { top: number; bottom: number } => ({
    top: document.querySelector(".topbar")?.getBoundingClientRect().bottom ?? 0,
    bottom: window.innerHeight - (root.querySelector(".mini:not([hidden])")?.getBoundingClientRect().height ?? 0),
  });

  const shift = (row: Row, by: number): void => {
    row.node.style.transform = by ? `translateY(${by}px)` : "";
  };

  /** Puts the lifted row under the pointer and opens the gap where it would land. */
  const follow = (): void => {
    if (!drag) return;
    const top = list.getBoundingClientRect().top;
    const max = (drag.order.length - 1) * drag.height;
    const y = Math.min(Math.max(drag.pointerY - drag.grab - top, -drag.height / 3), max + drag.height / 3);
    shift(drag.row, y - drag.from * drag.height);
    const to = Math.min(Math.max(Math.round(y / drag.height), 0), drag.order.length - 1);
    if (to === drag.to) return;

    // Only rows between the old and the new place change sides.
    for (let i = Math.min(to, drag.to); i <= Math.max(to, drag.to); i++) {
      if (i === drag.from) continue;
      shift(drag.order[i], i > drag.from && i <= to ? -drag.height : i < drag.from && i >= to ? drag.height : 0);
    }
    drag.to = to;
    slot.style.transform = `translateY(${to * drag.height}px)`;
  };

  /** Runs for the whole drag: near an edge the page has to move while the pointer doesn't. */
  const autoscroll = (): void => {
    if (!drag) return;
    const now = performance.now();
    // Capped, so a hiccup doesn't throw the page.
    const elapsed = Math.min(now - drag.tick, 50);
    drag.tick = now;
    const { top, bottom } = frame();
    const above = top + SCROLL_ZONE - drag.pointerY;
    const below = drag.pointerY - (bottom - SCROLL_ZONE);
    const depth = above > 0 ? -above : below > 0 ? below : 0;
    if (depth !== 0) {
      const area = list.getBoundingClientRect();
      // No further than the queue itself.
      const room = depth < 0 ? top + 16 - area.top : area.bottom - bottom + 16;
      if (room > 0) {
        const speed = Math.min(Math.abs(depth) / SCROLL_ZONE, 1) * SCROLL_SPEED * elapsed;
        window.scrollBy(0, Math.sign(depth) * Math.min(speed, room));
        follow();
      }
    }
    drag.frame = requestAnimationFrame(autoscroll);
  };

  const startDrag = (down: PointerEvent, row: Row): void => {
    if (drag || down.button !== 0 || row.handle.dataset.reason) return;
    const { handle } = row;
    const startY = down.clientY;
    handle.setPointerCapture(down.pointerId);

    const onMove = (event: PointerEvent): void => {
      if (event.pointerId !== down.pointerId) return;
      if (!drag) {
        if (Math.abs(event.clientY - startY) < DRAG_THRESHOLD) return;
        const area = row.node.getBoundingClientRect();
        const from = rows.indexOf(row);
        if (from === -1) return finish(false);
        drag = {
          row,
          order: rows,
          from,
          to: from,
          height: area.height,
          grab: startY - area.top,
          pointerY: event.clientY,
          frame: 0,
          tick: performance.now(),
        };
        slot.hidden = false;
        slot.style.height = `${area.height}px`;
        slot.style.transform = `translateY(${from * area.height}px)`;
        list.prepend(slot);
        list.classList.add("dragging");
        row.node.classList.add("lifted");
        drag.frame = requestAnimationFrame(autoscroll);
      }
      drag.pointerY = event.clientY;
      follow();
    };
    const onUp = (event: PointerEvent): void => {
      if (event.pointerId === down.pointerId) finish(event.type === "pointerup");
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      finish(false);
    };
    const finish = (drop: boolean): void => {
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onUp);
      handle.removeEventListener("lostpointercapture", onUp);
      document.removeEventListener("keydown", onKey, true);
      if (drag) endDrag(drop);
    };
    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onUp);
    handle.addEventListener("lostpointercapture", onUp);
    document.addEventListener("keydown", onKey, true);
  };

  const endDrag = (drop: boolean): void => {
    const { row, order, from, to, frame: pending } = drag!;
    cancelAnimationFrame(pending);
    const droppedAt = row.node.getBoundingClientRect().top;
    drag = null;
    for (const other of order) shift(other, 0);
    list.classList.remove("dragging");
    row.node.classList.remove("lifted");
    slot.hidden = true;
    slot.remove();

    if (drop && to !== from && entryOf(row)) {
      const target = order.filter((other) => other !== row);
      // The queue may have moved on during the drag: land in front of the
      // first of the following songs that is still there.
      const before = target.slice(to).find((other) => entryOf(other));
      player.move(row.id, before?.id ?? null);
      said.textContent = `Moved to ${to + 1} of ${order.length}.`;
    }
    // Catches up with polls that came in meanwhile.
    draw(player.view);

    // Slides from under the pointer into its place.
    const settled = row.node.getBoundingClientRect().top;
    if (row.node.isConnected && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      row.node.animate([{ transform: `translateY(${droppedAt - settled}px)` }, { transform: "none" }], {
        duration: 180,
        easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
      });
    }
  };

  // ── Drawing ──

  /** Matches rows to the queue by ID and touches only what moved. */
  const place = (queue: Entry[]): void => {
    const active = document.activeElement as HTMLElement | null;
    const focusedIndex = rows.findIndex((row) => row.node.contains(active));
    const focusedRow = rows[focusedIndex];

    const byId = new Map(rows.map((row) => [row.id, row]));
    const wanted = new Set(queue.map((entry) => entry.id));
    // Our placeholders come back from the server under a real ID: keep their rows.
    const orphans = rows.filter((row) => !wanted.has(row.id) && row.id.startsWith("pending-"));
    const next = queue.map((entry) => {
      const known = byId.get(entry.id);
      if (known) return known;
      const at = orphans.findIndex((row) => row.url === entry.url);
      if (at === -1) return createRow(entry);
      const [row] = orphans.splice(at, 1);
      row.id = entry.id;
      return row;
    });

    const keep = new Set(next);
    for (const row of rows) if (!keep.has(row)) row.node.remove();
    let cursor = list.firstElementChild;
    for (const row of next) {
      if (cursor === row.node) {
        cursor = cursor.nextElementSibling;
      } else if (cursor && cursor.nextElementSibling === row.node) {
        // One row left this spot: take it out rather than shifting everything after it.
        cursor.remove();
        cursor = row.node.nextElementSibling;
      } else {
        list.insertBefore(row.node, cursor);
      }
    }
    rows = next;

    if (!focusedRow) return;
    if (keep.has(focusedRow)) {
      if (active !== document.activeElement) active!.focus({ preventScroll: true });
    } else {
      // Its song is gone: stay at the same spot in the list.
      const heir = rows[Math.min(focusedIndex, rows.length - 1)];
      (heir?.more ?? title).focus({ preventScroll: true });
    }
  };

  const draw = (view: MusicView): void => {
    node.hidden = !view.channel;
    const { queue } = view;
    const count = queue.length;
    setText(
      summary,
      count === 0
        ? ""
        : plural(count, "song") +
            (view.queueSeconds ? ` · ${span(view.queueSeconds)}` : "") +
            (view.follow ? " · waiting for Spotify" : "")
    );
    clear.hidden = count === 0;
    shuffle.hidden = count < 2;
    const reason = controlReason(view);
    gate(clear, reason);
    gate(shuffle, reason ?? (view.busy.has("shuffle") ? "Still shuffling." : null));
    empty.hidden = count > 0;
    setText(
      emptyDetail,
      view.loop !== "off" && view.current && !view.follow
        ? "What's playing now is on repeat."
        : "Add a few songs so the music keeps going."
    );
    list.hidden = count === 0;
    node.classList.toggle("readonly", !view.you.canControl);
    // A drag works on the rows as they were; endDrag() draws again.
    if (drag) return;

    const changed = queue.length !== rows.length || queue.some((entry, i) => entry.id !== rows[i].id);
    if (changed) place(queue);
    closeOrphanedMenu();

    // How long until each song; unknown past anything without a known end.
    const song = view.current;
    let wait: number | null =
      view.paused || view.follow || view.loop === "track" || !song
        ? null
        : song.duration === null
          ? null
          : song.duration - player.positionMs() / 1000;
    queue.forEach((entry, i) => {
      rows[i].draw(entry, i, count, wait === null ? "" : `in ${span(Math.max(wait, 1))}`, view.follow !== null);
      wait = wait === null || entry.duration === null ? null : wait + entry.duration;
    });
  };

  player.subscribe(draw);
  return node;
}
