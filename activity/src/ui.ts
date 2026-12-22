import { ApiError, apiUrl } from "./http";
import { icon, type IconName } from "./icons";

const app = document.getElementById("app")!;

const TOAST_MS = 6000;
/** How long a "Confirm?" button stays armed after the first click. */
const CONFIRM_MS = 4000;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Button with an optional leading icon. */
export function button(label: string, className = "", iconName?: IconName): HTMLButtonElement {
  const node = el("button", `btn ${className}`.trim());
  node.type = "button";
  if (iconName) node.append(icon(iconName));
  node.append(el("span", undefined, label));
  return node;
}

/**
 * Button for something you can't take back: the first click arms it, a second
 * within CONFIRM_MS runs it. Views that redraw on a timer should hold off while
 * `isArmed()` is true, or the redraw would quietly disarm it.
 */
export function confirmButton(
  label: string,
  className: string,
  iconName: IconName,
  onConfirm: (button: HTMLButtonElement) => void
): HTMLButtonElement {
  const node = button(label, className, iconName);
  const text = node.querySelector("span")!;
  const disarm = (): void => {
    delete node.dataset.armed;
    text.textContent = label;
  };
  let timer = 0;
  node.addEventListener("click", () => {
    if (node.dataset.armed) {
      clearTimeout(timer);
      disarm();
      onConfirm(node);
      return;
    }
    node.dataset.armed = "1";
    text.textContent = "Confirm?";
    timer = window.setTimeout(disarm, CONFIRM_MS);
  });
  return node;
}

export function isArmed(root: HTMLElement): boolean {
  return root.querySelector("[data-armed]") !== null;
}

export function plural(count: number, one: string, many = `${one}s`): string {
  return `${count.toLocaleString()} ${count === 1 ? one : many}`;
}

/** An amount of community points with the palm mark. */
export function pointsLabel(amount: number, className = "points"): HTMLElement {
  const node = el("span", className);
  const palm = el("span", "palm");
  palm.setAttribute("aria-hidden", "true");
  node.append(palm, el("span", undefined, amount.toLocaleString()), el("span", "sr-only", " points"));
  return node;
}

/** Sets a stable colour per name, so a raid or item without art is still recognisable. */
export function tint(node: HTMLElement, name: string): void {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.codePointAt(0)!) >>> 0;
  // 137° (the golden angle) spreads neighbouring hashes across the wheel.
  node.style.setProperty("--hue", String((hash * 137) % 360));
}

export function initial(name: string): string {
  return ([...name.trim()][0] ?? "?").toUpperCase();
}

export function avatar(person: { id: string; name: string; avatar: string | null }): HTMLElement {
  const fallback = el("span", "avatar", initial(person.name));
  tint(fallback, person.id);
  if (!person.avatar) return fallback;

  const img = el("img", "avatar");
  // Through our API: the Activity's CSP blocks Discord's CDN directly.
  img.src = apiUrl(`/api/activity/images/avatar/${person.id}/${person.avatar}`);
  img.alt = "";
  // Deleted or changed avatars 404; fall back to the initial.
  img.addEventListener("error", () => img.replaceWith(fallback));
  return img;
}

/** Thin progress bar; `ratio` is clamped to 0–1. */
export function bar(ratio: number, className = ""): HTMLElement {
  const track = el("div", `bar ${className}`.trim());
  const fill = el("div", "bar-fill");
  fill.style.width = `${(Math.min(Math.max(ratio, 0), 1) * 100).toFixed(1)}%`;
  track.append(fill);
  return track;
}

/** Page heading with an optional line under it and controls on the right. */
export function pageHead(title: string, subtitle: string, ...actions: HTMLElement[]): HTMLElement {
  const head = el("div", "page-head");
  const text = el("div", "page-title");
  text.append(el("h2", undefined, title), el("p", "muted", subtitle));
  head.append(text, ...actions);
  return head;
}

export function emptyState(iconName: IconName, title: string, detail: string, action?: HTMLElement): HTMLElement {
  const box = el("div", "empty");
  const badge = el("span", "empty-icon");
  badge.append(icon(iconName));
  box.append(badge, el("h3", undefined, title), el("p", "muted", detail));
  if (action) box.append(action);
  return box;
}

/** Placeholder blocks shaped like the content that's loading. */
export function renderSkeleton(target: HTMLElement, layout: "rows" | "cards", label: string): void {
  const status = el("p", "sr-only", label);
  status.setAttribute("role", "status");
  const blocks = el("div", `skeleton skeleton-${layout}`);
  blocks.setAttribute("aria-hidden", "true");
  for (let i = 0; i < (layout === "rows" ? 4 : 6); i++) blocks.append(el("div", "skeleton-block"));
  target.replaceChildren(status, el("div", "skeleton-title"), blocks);
}

/** Full-frame splash while connecting. */
export function renderSplash(message: string): void {
  const box = el("div", "splash");
  const mark = el("span", "splash-mark");
  mark.append(el("span", "palm"));
  const text = el("p", "muted", message);
  text.setAttribute("role", "status");
  box.append(mark, text);
  app.replaceChildren(box);
}

export function renderError(message: string, target: HTMLElement = app, retry?: () => void): void {
  let action: HTMLButtonElement | undefined;
  if (retry) {
    action = button("Try again", "secondary", "restart");
    action.addEventListener("click", retry);
  }
  const box = emptyState("alert", "Something went wrong", message, action);
  box.classList.add("empty-error");
  box.setAttribute("role", "alert");
  target.replaceChildren(box);
}

export function describe(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) return err.message;
  return "Unexpected error";
}

/** Transient message pinned to the bottom of the frame. */
export function toast(message: string, kind: "ok" | "bad" = "ok"): void {
  document.querySelector(".toast")?.remove();

  const node = el("div", `toast toast-${kind}`);
  node.setAttribute("role", kind === "bad" ? "alert" : "status");
  node.append(icon(kind === "bad" ? "alert" : "check"), el("span", undefined, message));
  document.body.append(node);

  setTimeout(() => node.remove(), TOAST_MS);
}

/** Copies text; the clipboard API can be blocked inside Discord's iframe, so say when it is. */
export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast("Copied to clipboard.");
  } catch {
    toast(`Couldn't copy automatically. Select it by hand: ${text}`, "bad");
  }
}

/** Modal dialog. Closes on Escape, or by calling the returned function. */
export function openDialog(title: string, body: HTMLElement[], actions: HTMLElement[]): () => void {
  const dialog = el("dialog", "dialog");
  const heading = el("h2", undefined, title);
  heading.id = "dialog-title";
  dialog.setAttribute("aria-labelledby", heading.id);
  const footer = el("div", "dialog-actions");
  footer.append(...actions);
  dialog.append(heading, ...body, footer);
  dialog.addEventListener("close", () => dialog.remove());
  document.body.append(dialog);
  dialog.showModal();
  return () => dialog.close();
}
