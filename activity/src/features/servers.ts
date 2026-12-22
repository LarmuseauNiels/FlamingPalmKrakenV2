import type { Session } from "../auth";
import { getServers, powerServer, type GameServer, type GameServerList, type PowerSignal } from "../api";
import { icon, type IconName } from "../icons";
import type { Feature } from "../shell";
import {
  bar,
  button,
  confirmButton,
  copyText,
  describe,
  el,
  emptyState,
  initial,
  isArmed,
  pageHead,
  plural,
  renderSkeleton,
  tint,
  toast,
} from "../ui";

/** Matches the API's snapshot cache; polling faster would just re-read it. */
const POLL_MS = 10000;

const STATE_LABELS: Record<string, string> = {
  running: "Online",
  starting: "Starting…",
  stopping: "Stopping…",
  offline: "Offline",
  missing: "Machine offline",
  unknown: "Status unavailable",
  suspended: "Suspended",
};

function stateOf(server: GameServer): string {
  return server.suspended ? "suspended" : server.state;
}

function formatBytes(bytes: number): string {
  const mb = bytes / (1024 * 1024);
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`;
}

function formatUptime(ms: number): string {
  const minutes = Math.floor(ms / 60000);
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes % 60}m`;
  return `${minutes}m`;
}

async function showServers(view: HTMLElement, session: Session): Promise<void> {
  renderSkeleton(view, "cards", "Checking the servers…");
  let data: GameServerList = await getServers(session.token);
  let lastJson = JSON.stringify(data);

  /** Servers with a power request in flight, so a poll can't re-enable buttons mid-request. */
  const busy = new Set<string>();

  const head = pageHead("Servers", "");
  const subtitle = head.querySelector("p")!;
  const list = el("div", "server-list");
  view.replaceChildren(head, list);

  const draw = (): void => {
    const online = data.servers.filter((s) => stateOf(s) === "running");
    const players = online.reduce((sum, s) => sum + (s.players?.online ?? 0), 0);
    subtitle.textContent =
      `${online.length} of ${data.servers.length} online` +
      (players > 0 ? ` · ${plural(players, "player")} in game` : "");

    if (data.servers.length === 0) {
      subtitle.textContent = "";
      list.replaceChildren(emptyState("server", "No game servers", "Servers show up here once they're set up."));
      return;
    }
    // Running servers first, then alphabetical.
    const sorted = [...data.servers].sort(
      (a, b) =>
        Number(stateOf(b) === "running") - Number(stateOf(a) === "running") ||
        a.name.localeCompare(b.name)
    );
    list.replaceChildren(...sorted.map(card));
  };

  const card = (server: GameServer): HTMLElement => {
    const state = stateOf(server);
    const running = state === "running";

    const article = el("article", `server state-${state}`);

    tint(article, server.name);
    const head = el("div", "server-head");
    const emblem = el("span", "emblem", initial(server.name));
    emblem.setAttribute("aria-hidden", "true");
    const heading = el("div", "server-name");
    heading.append(el("h3", undefined, server.name), el("span", "server-state", STATE_LABELS[state] ?? state));
    head.append(emblem, heading);
    if (running && server.tracksPlayers) head.append(playerCount(server));
    article.append(head);

    if (server.address) {
      const address = el("button", "server-address");
      address.type = "button";
      address.title = "Copy address";
      address.append(el("span", undefined, server.address), icon("copy"));
      address.addEventListener("click", () => void copyText(server.address!));
      article.append(address);
    }

    if (running) {
      if (server.players?.names.length) {
        article.append(el("p", "server-players", server.players.names.join(", ")));
      }
      const meters = el("div", "meters");
      meters.append(
        meter("CPU", `${server.cpuPercent.toFixed(0)}%`),
        meter("RAM", formatBytes(server.memoryBytes), server.memoryBytes, server.memoryLimitMb),
        meter("Disk", formatBytes(server.diskBytes), server.diskBytes, server.diskLimitMb)
      );
      article.append(meters);
    }

    const backup = server.lastBackup
      ? `Backup ${server.lastBackup.age} (${server.lastBackup.size})`
      : "No backups found";
    article.append(
      el("p", "muted server-meta", running ? `Up ${formatUptime(server.uptimeMs)} · ${backup}` : backup)
    );

    const actions = powerButtons(server, state);
    if (actions) article.append(actions);
    return article;
  };

  /** Only the actions that make sense right now, so a card never shows dead buttons. */
  const powerButtons = (server: GameServer, state: string): HTMLElement | null => {
    const row = el("div", "server-actions");
    const add = (node: HTMLButtonElement): void => {
      node.disabled = busy.has(server.id);
      row.append(node);
    };
    // Start is harmless; Restart/Stop kick players, so they ask for a second click.
    const confirmed = (signal: PowerSignal, label: string, className: string, iconName: IconName): void =>
      add(confirmButton(label, className, iconName, () => sendPower(server, signal)));

    if (data.canStart && state === "offline") {
      const start = button("Start", "", "play");
      start.addEventListener("click", () => sendPower(server, "start"));
      add(start);
    }
    if (data.canManage) {
      if (state === "running") confirmed("restart", "Restart", "secondary", "restart");
      if (state === "running" || state === "starting") confirmed("stop", "Stop", "secondary danger", "stop");
    }
    return row.childElementCount > 0 ? row : null;
  };

  const refresh = async (): Promise<void> => {
    const next = await getServers(session.token);
    const json = JSON.stringify(next);
    if (json === lastJson) return;
    lastJson = json;
    data = next;
    draw();
  };

  const sendPower = (server: GameServer, signal: PowerSignal): void => {
    busy.add(server.id);
    draw();
    powerServer(session.token, server.id, signal)
      .then((result) => toast(result.message))
      .catch((err) => toast(describe(err), "bad"))
      .finally(() => {
        busy.delete(server.id);
        lastJson = "";
        refresh().catch((err) => console.error("Server refresh failed", err));
      });
  };

  draw();

  // Same lifecycle as the raid board: stops once this view is replaced.
  const timer = setInterval(() => {
    if (!head.isConnected) {
      clearInterval(timer);
      return;
    }
    // A redraw would reset a Stop/Restart that's waiting for its second click.
    if (document.hidden || busy.size > 0 || isArmed(list)) return;
    refresh().catch((err) => console.error("Server refresh failed", err));
  }, POLL_MS);
}

function playerCount(server: GameServer): HTMLElement {
  const p = server.players;
  const node = el("span", "player-count");
  node.title = p ? "Players online" : "Player count unavailable";
  node.append(icon("users"), p ? (p.max > 0 ? `${p.online}/${p.max}` : String(p.online)) : "?");
  return node;
}

/** One resource reading; with a limit it also gets a bar. */
function meter(label: string, value: string, usedBytes = 0, limitMb = 0): HTMLElement {
  const node = el("div", "meter");
  node.append(el("span", "meter-label", label), el("strong", undefined, value));
  if (limitMb > 0) {
    const limit = limitMb * 1024 * 1024;
    const ratio = usedBytes / limit;
    node.append(bar(ratio, ratio > 0.9 ? "hot" : ""), el("span", "meter-limit", `of ${formatBytes(limit)}`));
  }
  return node;
}

export const servers: Feature = {
  id: "servers",
  label: "Servers",
  icon: "server",
  mount(view, session) {
    return showServers(view, session);
  },
};
