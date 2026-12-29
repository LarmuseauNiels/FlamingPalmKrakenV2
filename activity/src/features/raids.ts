import type { Session } from "../auth";
import {
  closeRaid,
  createRaid,
  declineInvite,
  getRaidBoard,
  getRaids,
  joinRaid,
  remindVoters,
  RaidStatus,
  setAvailability,
  suggestTime,
  type RaidAttendee,
  type RaidBoard,
  type RaidOption,
  type RaidSummary,
} from "../api";
import { icon } from "../icons";
import type { Feature } from "../shell";
import { openInviteDialog } from "../inviteDialog";
import {
  avatar,
  bar,
  button,
  confirmButton,
  describe,
  el,
  emptyState,
  initial,
  pageHead,
  plural,
  renderError,
  renderSkeleton,
  tint,
  toast,
} from "../ui";

/** How often an open board re-reads votes, so everyone sees each other live. */
const POLL_MS = 4000;
/** Faces shown on a time slot before the rest becomes "+N". */
const MAX_FACES = 6;

// ─── Raid list ───────────────────────────────────────────────────────────────

/** Navigation inside the tab: a failed load offers a retry of the same page. */
function goToList(view: HTMLElement, session: Session): void {
  showList(view, session).catch((err) =>
    renderError(describe(err), view, () => goToList(view, session))
  );
}

function goToBoard(view: HTMLElement, session: Session, raidId: number): void {
  showBoard(view, session, raidId).catch((err) =>
    renderError(describe(err), view, () => goToBoard(view, session, raidId))
  );
}

async function showList(view: HTMLElement, session: Session): Promise<void> {
  renderSkeleton(view, "rows", "Loading raids…");
  const raids = await getRaids(session.token);
  const invites = raids.filter((r) => r.invitedBy !== null && !r.attending);
  const others = raids.filter((r) => !invites.includes(r));
  const scheduling = others.filter((r) => r.status === RaidStatus.Scheduling);
  const open = others.filter((r) => r.status === RaidStatus.Open);
  const reload = (): void => goToList(view, session);

  const form = createForm(session, reload);
  form.hidden = true;
  const newRaid = button("New raid", "", "plus");
  const toggleForm = (show: boolean): void => {
    form.hidden = !show;
    newRaid.hidden = show;
    if (show) form.querySelector("input")?.focus();
    else newRaid.focus();
  };
  newRaid.addEventListener("click", () => toggleForm(true));
  form.addEventListener("reset", () => toggleForm(false));

  const subtitle =
    raids.length === 0
      ? "Get a group together and find a time that works."
      : [
          invites.length > 0 && plural(invites.length, "invite"),
          scheduling.length > 0 && `${scheduling.length} picking a time`,
          open.length > 0 && `${open.length} open for sign-ups`,
        ]
          .filter(Boolean)
          .join(" · ");
  const page: HTMLElement[] = [pageHead("Raids", subtitle, newRaid), form];

  if (raids.length === 0) {
    const start = button("Start a raid", "", "plus");
    start.addEventListener("click", () => toggleForm(true));
    page.push(
      emptyState("swords", "No raids yet", "Pick a game and a group size, and others can sign up.", start)
    );
  }

  if (invites.length > 0) {
    page.push(
      listSection("Invites for you", invites, session, reload, (raid) =>
        inviteAnswers(session, raid, (joined) =>
          // They missed the first call for times, so take them straight to the board.
          joined && raid.status === RaidStatus.Scheduling ? goToBoard(view, session, raid.id) : reload()
        )
      )
    );
  }

  if (scheduling.length > 0) {
    page.push(
      listSection("Picking a time", scheduling, session, reload, (raid) => {
        // Voting is only for people who signed up; everyone else can watch.
        const go = raid.attending
          ? button("Pick times", "", "calendar")
          : button("View board", "secondary", "calendar");
        go.addEventListener("click", () => goToBoard(view, session, raid.id));
        return raid.attending ? [inviteButton(session, raid), go] : [go];
      })
    );
  }

  if (open.length > 0) {
    page.push(
      listSection("Open for sign-ups", open, session, reload, (raid) => {
        if (raid.attending) return [inviteButton(session, raid)];
        const join = button("Join", "", "plus");
        join.addEventListener("click", () => {
          join.disabled = true;
          joinRaid(session.token, raid.id)
            .then(() => toast(`You joined ${raid.title}.`))
            .catch((err) => toast(describe(err), "bad"))
            // Joining can push a raid into scheduling, so re-read the list.
            .finally(reload);
        });
        return [join];
      })
    );
  }

  view.replaceChildren(...page);
}

function inviteButton(session: Session, raid: { id: number; title: string }): HTMLButtonElement {
  const node = button("Invite", "secondary", "invite");
  node.title = "Invite people to this raid";
  node.addEventListener("click", () => openInviteDialog(session, raid.id, raid.title));
  return node;
}

/** "Can't make it" and "Join" for an invite the viewer hasn't answered. */
function inviteAnswers(
  session: Session,
  raid: { id: number; title: string },
  onAnswered: (joined: boolean) => void
): HTMLButtonElement[] {
  const decline = button("Can't make it", "ghost");
  const join = button("Join", "", "plus");
  const answer = (request: Promise<void>, joined: boolean, done: string): void => {
    decline.disabled = join.disabled = true;
    request
      .then(() => {
        toast(done);
        onAnswered(joined);
      })
      .catch((err) => {
        toast(describe(err), "bad");
        // Closed or answered elsewhere: re-read instead of leaving dead buttons.
        onAnswered(false);
      });
  };
  decline.addEventListener("click", () =>
    answer(declineInvite(session.token, raid.id), false, `Declined ${raid.title}.`)
  );
  join.addEventListener("click", () => answer(joinRaid(session.token, raid.id), true, `You joined ${raid.title}.`));
  return [decline, join];
}

/** The same two fields as /create-raid. */
function createForm(session: Session, onCreated: () => void): HTMLFormElement {
  const form = el("form", "panel create-raid");

  const titleLabel = el("label", undefined, "Game or raid");
  const title = el("input");
  title.required = true;
  title.maxLength = 100;
  title.placeholder = "e.g. Minecraft Hardcore";
  titleLabel.append(title);

  const playersLabel = el("label", "narrow", "Min. players");
  const players = el("input");
  players.type = "number";
  players.required = true;
  players.min = "1";
  players.max = "50";
  players.value = "4";
  playersLabel.append(players);

  const submit = button("Create raid");
  submit.type = "submit";
  const cancel = button("Cancel", "ghost");
  cancel.type = "reset";

  const hint = el(
    "p",
    "muted",
    "You'll be signed up as the first player. Once enough people join, the board opens to pick a time."
  );

  form.append(titleLabel, playersLabel, submit, cancel, hint);

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    submit.disabled = true;
    createRaid(session.token, title.value.trim(), Number(players.value))
      .then(() => {
        toast(`Created ${title.value.trim()} — you're in.`);
        onCreated();
      })
      .catch((err) => {
        toast(describe(err), "bad");
        submit.disabled = false;
      });
  });
  return form;
}

function listSection(
  heading: string,
  raids: RaidSummary[],
  session: Session,
  onClosed: () => void,
  /** The row's buttons, the main one last. */
  actionsFor: (raid: RaidSummary) => HTMLElement[]
): HTMLElement {
  const section = el("section", "raid-section");
  section.append(el("h3", "section-label", heading));

  for (const raid of raids) {
    const row = el("article", "raid-row");
    tint(row, raid.title);
    const emblem = el("span", "emblem", initial(raid.title));
    emblem.setAttribute("aria-hidden", "true");

    const text = el("div", "raid-text");
    const head = el("div", "raid-head");
    head.append(el("h4", "raid-title", raid.title));
    if (raid.attending) {
      const pill = el("span", "pill");
      pill.append(icon("check"), "You're in");
      head.append(pill);
    }
    text.append(head);
    if (raid.invitedBy && !raid.attending) {
      text.append(el("span", "invited-by", `${raid.invitedBy} invited you`));
    }

    if (raid.status === RaidStatus.Open) {
      const missing = raid.minPlayers - raid.attendeeCount;
      const meta = el("div", "raid-progress");
      meta.append(
        bar(raid.attendeeCount / raid.minPlayers),
        el(
          "span",
          "muted",
          `${raid.attendeeCount}/${raid.minPlayers} signed up` + (missing > 0 ? ` · ${missing} to go` : "")
        )
      );
      text.append(meta);
    } else {
      text.append(
        el("span", "muted", `${raid.attendeeCount} signed up · needs ${raid.minPlayers} on one time`)
      );
    }

    row.append(emblem, text);
    const actions = el("div", "raid-actions");
    if (raid.canClose) actions.append(closeButton(session, raid.id, raid.title, onClosed));
    actions.append(...actionsFor(raid));
    if (actions.childElementCount > 0) row.append(actions);
    section.append(row);
  }
  return section;
}

// ─── Scheduling board ────────────────────────────────────────────────────────

const dayFormat = new Intl.DateTimeFormat(undefined, {
  weekday: "short",
  day: "numeric",
  month: "short",
});
const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const fullFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "full", timeStyle: "short" });

async function showBoard(view: HTMLElement, session: Session, raidId: number): Promise<void> {
  renderSkeleton(view, "cards", "Loading the board…");
  let board: RaidBoard = await getRaidBoard(session.token, raidId);
  let lastJson = JSON.stringify(board);

  /** Votes this viewer just clicked, shown before the server confirms them. */
  const pending = new Map<number, boolean>();

  const back = button("All raids", "ghost back", "back");
  back.addEventListener("click", () => goToList(view, session));

  const hero = el("section", "panel hero");
  tint(hero, board.title);
  const emblem = el("span", "emblem", initial(board.title));
  emblem.setAttribute("aria-hidden", "true");
  const heroText = el("div", "hero-text");
  const status = el("span", "hero-status");
  const title = el("h2");
  const summary = el("p", "muted");
  heroText.append(status, title, summary);
  const close = closeButton(session, raidId, board.title, () => goToList(view, session));
  const invite = inviteButton(session, board);
  const answers = el("div", "hero-answers");
  answers.append(
    ...inviteAnswers(session, board, (joined) => (joined ? goToBoard(view, session, raidId) : goToList(view, session)))
  );
  hero.append(emblem, heroText, answers, close);

  const peopleLabel = el("h3", "section-label");
  const peopleHead = el("div", "people-head");
  const remind = button("Remind to vote", "secondary", "bell");
  const remindLabel = remind.querySelector("span")!;
  let reminding = false;
  const peopleActions = el("div", "people-actions");
  peopleActions.append(remind, invite);
  peopleHead.append(peopleLabel, peopleActions);
  const people = el("div", "people");
  const grid = el("div", "board-grid");

  // Built once and only shown/hidden by draw(), so a poll never wipes a time
  // the viewer is halfway through typing.
  const form = el("form", "panel suggest");
  const input = el("input");
  input.type = "datetime-local";
  input.required = true;
  input.id = "suggest-time";
  const label = el("label", undefined, "Can't make any of these? Suggest another time.");
  label.htmlFor = input.id;
  const submit = button("Suggest time", "secondary", "plus");
  submit.type = "submit";
  form.append(label, input, submit);

  view.replaceChildren(back, hero, peopleHead, people, grid, form);

  const isIn = (option: RaidOption): boolean =>
    pending.get(option.id) ?? option.voters.includes(session.userId);

  const votersOf = (option: RaidOption): string[] => {
    const others = option.voters.filter((id) => id !== session.userId);
    return isIn(option) ? [...others, session.userId] : others;
  };

  const draw = (): void => {
    const canVote = board.attending && board.status === RaidStatus.Scheduling;
    const names = new Map(board.attendees.map((a) => [a.id, a]));

    title.textContent = board.title;
    close.hidden = !board.canClose;
    const takesPlayers = board.status === RaidStatus.Open || board.status === RaidStatus.Scheduling;
    invite.hidden = !(board.attending && takesPlayers);
    answers.hidden = !(board.invitedBy !== null && !board.attending && takesPlayers);
    summary.textContent = describeBoard(board);
    hero.dataset.status = String(board.status);
    status.textContent = STATUS_LABELS[board.status] ?? "";

    // Who's signed up — dimmed until they've marked at least one time, so it's
    // obvious whose answer the raid is still waiting on.
    // Votes on times that have passed no longer count.
    const upcoming = board.options.filter((o) => new Date(o.time).getTime() > Date.now());
    const voted = new Set(upcoming.flatMap(votersOf));
    const waitingFor = board.attendees.filter((a) => a.id !== session.userId && !voted.has(a.id));
    const remindable = waitingFor.filter((a) => a.canRemind);
    remind.hidden = !canVote || waitingFor.length === 0;
    remind.disabled = reminding || remindable.length === 0;
    remindLabel.textContent =
      remindable.length > 0 ? `Remind ${plural(remindable.length, "player")} to vote` : "Reminded to vote";
    remind.title =
      remindable.length > 0
        ? `Sends a DM to ${remindable.map((a) => a.name).join(", ")}`
        : "Everyone who still has to vote was reminded in the last 24 hours";
    peopleLabel.textContent =
      board.status === RaidStatus.Scheduling
        ? `${voted.size} of ${plural(board.attendees.length, "player")} voted`
        : plural(board.attendees.length, "player");
    people.replaceChildren(
      ...board.attendees.map((a) => {
        const waiting = board.status === RaidStatus.Scheduling && !voted.has(a.id);
        const chip = el("span", waiting ? "person waiting" : "person");
        chip.title = waiting ? `${a.name} hasn't picked any times yet` : a.name;
        chip.append(avatar(a), el("span", undefined, a.id === session.userId ? "You" : a.name));
        return chip;
      })
    );

    // One column per day, in the viewer's own timezone.
    const days = new Map<string, RaidOption[]>();
    for (const option of board.options) {
      const key = dayFormat.format(new Date(option.time));
      days.set(key, [...(days.get(key) ?? []), option]);
    }

    // Redrawing replaces the slot you just pressed, so hand keyboard focus on.
    const focused = grid.contains(document.activeElement)
      ? (document.activeElement as HTMLElement).dataset.option
      : undefined;

    if (days.size === 0) {
      grid.replaceChildren(
        emptyState(
          "calendar",
          "No times yet",
          canVote ? "Suggest one below and everyone gets to vote on it." : "Times show up here once someone suggests one."
        )
      );
    } else {
      const now = Date.now();
      grid.replaceChildren(
        ...[...days].map(([day, options]) => {
          const column = el("div", "day");
          column.append(el("h3", "section-label", day));
          for (const option of options) {
            column.append(slot(option, now, canVote, names));
          }
          return column;
        })
      );
    }

    if (focused) grid.querySelector<HTMLElement>(`[data-option="${focused}"]`)?.focus();

    form.hidden = !canVote;
    const full = board.options.length >= board.maxOptions;
    submit.disabled = full;
    submit.title = full ? `This raid already has ${board.maxOptions} times` : "";
    input.min = toLocalInputValue(new Date());
  };

  const slot = (
    option: RaidOption,
    now: number,
    canVote: boolean,
    names: Map<string, RaidAttendee>
  ): HTMLElement => {
    const voters = votersOf(option);
    const mine = isIn(option);
    const past = new Date(option.time).getTime() <= now;

    const needed = board.minPlayers - voters.length;
    const node = el("button", "slot");
    node.type = "button";
    node.dataset.option = String(option.id);
    node.classList.toggle("mine", mine);
    node.classList.toggle("locked", option.selected);
    node.classList.toggle("past", past && !option.selected);
    // aria-disabled while a vote is saving: a disabled button would drop focus.
    node.disabled = !canVote || past;
    node.setAttribute("aria-disabled", String(node.disabled || pending.has(option.id)));
    node.setAttribute("aria-pressed", String(mine));
    node.style.setProperty("--heat", String(Math.min(voters.length / board.minPlayers, 1)));
    node.title = voters.length
      ? voters.map((id) => names.get(id)?.name ?? "Unknown").join(", ")
      : "Nobody yet";

    const head = el("span", "slot-head");
    head.append(el("span", "slot-time", timeFormat.format(new Date(option.time))));
    if (canVote && !past) {
      const mark = el("span", "slot-mark");
      if (mine) mark.append(icon("check"));
      head.append(mark);
    }

    const faces = el("span", "faces");
    for (const id of voters.slice(0, MAX_FACES)) {
      const who = names.get(id);
      if (who) faces.append(avatar(who));
    }
    if (voters.length > MAX_FACES) faces.append(el("span", "more", `+${voters.length - MAX_FACES}`));

    const foot = el("span", "slot-foot");
    foot.append(
      faces,
      el(
        "span",
        "slot-count",
        option.selected
          ? "Locked in"
          : needed === 1 && canVote && !past
            ? "1 more needed"
            : `${voters.length}/${board.minPlayers}`
      )
    );

    node.append(head, foot, bar(voters.length / board.minPlayers));
    node.addEventListener("click", () => {
      if (!pending.has(option.id)) toggle(option);
    });
    return node;
  };

  const refresh = async (): Promise<void> => {
    const next = await getRaidBoard(session.token, raidId);
    const json = JSON.stringify(next);
    if (json === lastJson) return;
    lastJson = json;
    board = next;
    draw();
  };

  remind.addEventListener("click", () => {
    reminding = true;
    remind.disabled = true;
    remindVoters(session.token, raidId)
      .then((result) => toast(result.message))
      .catch((err) => toast(describe(err), "bad"))
      .finally(() => {
        reminding = false;
        lastJson = "";
        refresh().catch((err) => console.error("Board refresh failed", err));
      });
  });

  const toggle = (option: RaidOption): void => {
    const want = !isIn(option);
    pending.set(option.id, want);
    draw();
    setAvailability(session.token, raidId, option.id, want)
      .catch((err) => toast(describe(err), "bad"))
      .finally(() => {
        pending.delete(option.id);
        lastJson = "";
        refresh().catch((err) => console.error("Board refresh failed", err));
      });
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    // datetime-local has no zone: new Date() reads it as the viewer's local time.
    const time = new Date(input.value);
    if (isNaN(time.getTime()) || time.getTime() <= Date.now()) {
      toast("Pick a time in the future.", "bad");
      return;
    }
    submit.disabled = true;
    suggestTime(session.token, raidId, time)
      .then(() => {
        toast(`Added ${fullFormat.format(time)} — you're counted in.`);
        input.value = "";
      })
      .catch((err) => toast(describe(err), "bad"))
      .finally(() => {
        submit.disabled = false;
        lastJson = "";
        refresh().catch((err) => console.error("Board refresh failed", err));
      });
  });

  draw();

  // Live updates: poll while this board is on screen. The shell swaps in a new
  // element on tab change and showList() replaces our children, so once the
  // hero is detached this board is gone and the timer stops itself.
  const timer = setInterval(() => {
    if (!hero.isConnected) {
      clearInterval(timer);
      return;
    }
    if (document.hidden || pending.size > 0) return;
    refresh().catch((err) => console.error("Board refresh failed", err));
  }, POLL_MS);
}

/**
 * Admin-only "Close raid" button. Closing cancels the raid for everyone, so it
 * needs a second click, like Stop on the Servers tab.
 */
function closeButton(session: Session, raidId: number, title: string, onClosed: () => void): HTMLButtonElement {
  const node = confirmButton("Close raid", "ghost danger", "close", () => {
    node.disabled = true;
    closeRaid(session.token, raidId)
      .then(() => {
        toast(`Closed ${title}.`);
        onClosed();
      })
      .catch((err) => {
        toast(describe(err), "bad");
        node.disabled = false;
      });
  });
  node.title = "Cancel this raid and DM everyone signed up";
  return node;
}

const STATUS_LABELS: Record<number, string> = {
  [RaidStatus.Open]: "Open for sign-ups",
  [RaidStatus.Scheduling]: "Picking a time",
  [RaidStatus.Scheduled]: "Locked in",
  [RaidStatus.Cancelled]: "Cancelled",
};

function describeBoard(board: RaidBoard): string {
  switch (board.status) {
    case RaidStatus.Open:
      return `Still collecting sign-ups (${board.attendees.length}/${board.minPlayers}). The board opens once enough people join.`;
    case RaidStatus.Scheduled: {
      const locked = board.options.find((o) => o.selected);
      return locked
        ? `${fullFormat.format(new Date(locked.time))}. See you there!`
        : "This raid has been scheduled.";
    }
    case RaidStatus.Cancelled:
      return "No time worked for enough people, so this raid was cancelled.";
    default:
      return board.attending
        ? `Tap every time you can make. The first time ${board.minPlayers} people are in on gets locked in automatically.`
        : board.invitedBy !== null
          ? `${board.invitedBy} invited you. Join to vote on a time; it locks in once ${board.minPlayers} people agree on one.`
          : `You're not signed up for this raid, so you can watch but not vote. It locks in once ${board.minPlayers} people agree on a time.`;
  }
}

/** "YYYY-MM-DDTHH:mm" in local time, the format datetime-local expects. */
function toLocalInputValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/**
 * A raid board link from a scheduling DM (discord.com/activities/<app>?custom_id=raid-<id>)
 * opens straight onto that raid's board — once. Coming back to the tab later
 * shows the normal list.
 */
let deepLinkHandled = false;

function deepLinkedRaidId(session: Session): number | null {
  if (deepLinkHandled) return null;
  deepLinkHandled = true;
  const match = /^raid-(\d+)$/.exec(session.sdk.customId ?? "");
  return match ? Number(match[1]) : null;
}

export const raids: Feature = {
  id: "raids",
  label: "Raids",
  icon: "swords",
  mount(view, session) {
    const raidId = deepLinkedRaidId(session);
    if (raidId === null) return showList(view, session);
    // A stale link (raid deleted, or not visible to this member) falls back to the list.
    return showBoard(view, session, raidId).catch((err) => {
      console.warn(`Deep-linked raid ${raidId} failed to open`, err);
      return showList(view, session);
    });
  },
};
