import type { MusicTrack } from "../../api";
import type { Session } from "../../auth";
import { apiUrl } from "../../http";
import { icon, type IconName } from "../../icons";
import { copyText, el, tint } from "../../ui";
import type { Entry } from "./player";

/** 3:45, or 1:02:03 from an hour up. */
export function clock(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Rough length of time: "48 min", "2 h 5 min". */
export function span(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes} min`;
  const rest = minutes % 60;
  return `${Math.floor(minutes / 60)} h${rest ? ` ${rest} min` : ""}`;
}

export function lengthOf(track: MusicTrack): string {
  if (track.isLive) return "Live";
  return track.duration === null ? "" : clock(track.duration);
}

export function artUrl(track: MusicTrack | Entry): string {
  return apiUrl(`/api/activity/images/track/${encodeURIComponent(("artId" in track && track.artId) || track.id)}`);
}

/**
 * Cover art over a tinted note, which is what's left when there is no art or
 * it won't load.
 */
export function artwork(track: MusicTrack | Entry, className = "", lazy = true): HTMLElement {
  const box = el("span", `art ${className}`.trim());
  box.setAttribute("aria-hidden", "true");
  tint(box, track.title);
  box.append(icon("music"));
  if (track.hasArt) {
    const img = el("img");
    if (lazy) img.loading = "lazy";
    img.decoding = "async";
    img.alt = "";
    img.draggable = false;
    img.addEventListener("load", () => {
      const ratio = img.naturalWidth / img.naturalHeight;
      // YouTube's 4:3 thumbnails are widescreen pictures with black bars baked in.
      if (Math.abs(ratio - 4 / 3) < 0.02) img.classList.add("letterboxed");
      box.dataset.shape = ratio < 1.15 ? "square" : "wide";
      img.classList.add("loaded");
    });
    img.addEventListener("error", () => img.remove());
    img.src = artUrl(track);
    box.append(img);
  }
  return box;
}

/** Square button with only an icon; the label is for screen readers and the tooltip. */
export function iconButton(label: string, iconName: IconName, className = ""): HTMLButtonElement {
  const node = el("button", `icon-btn ${className}`.trim());
  node.type = "button";
  node.append(icon(iconName));
  node.setAttribute("aria-label", label);
  node.title = label;
  return node;
}

/** Writes only when it changed, so a poll doesn't touch what's already right. */
export function setText(node: HTMLElement, text: string): void {
  if (node.textContent !== text) node.textContent = text;
}

/**
 * Makes a control unavailable without silencing it: it stays focusable, and
 * using it says why (see `explainGated`). null makes it available again.
 */
export function gate(node: HTMLElement, reason: string | null): void {
  if (reason === null) {
    if (node.dataset.reason === undefined) return;
    node.removeAttribute("aria-disabled");
    delete node.dataset.reason;
  } else if (node.dataset.reason !== reason) {
    node.setAttribute("aria-disabled", "true");
    node.dataset.reason = reason;
  }
}

/** Catches clicks on gated controls anywhere under `root` before they act. */
export function explainGated(root: HTMLElement, tell: (reason: string, control: HTMLElement) => void): void {
  root.addEventListener(
    "click",
    (event) => {
      const gated = (event.target as Element).closest<HTMLElement>("[data-reason]");
      if (!gated) return;
      event.stopImmediatePropagation();
      event.preventDefault();
      tell(gated.dataset.reason!, gated);
    },
    true
  );
}

/** The Activity runs in a sandboxed frame, so Discord has to open links for us. */
export function openSource(session: Session, url: string): void {
  session.sdk.commands.openExternalLink({ url }).catch((err: unknown) => {
    console.error("Couldn't open the link", err);
    void copyText(url);
  });
}
