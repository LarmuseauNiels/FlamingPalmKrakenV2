import { icon, type IconName } from "../../icons";
import { el } from "../../ui";
import { gate } from "./parts";

export interface MenuItem {
  label: string;
  icon: IconName;
  danger?: boolean;
  /** Set when it can't be used right now. */
  reason?: string | null;
  run(): void;
}

const EDGE = 8;
let closeOpenMenu: ((refocus: boolean) => void) | null = null;

/** Closes the menu if the button it belongs to has left the page. */
export function closeOrphanedMenu(): void {
  if (closeOpenMenu && !document.querySelector('[aria-expanded="true"]')) closeOpenMenu(false);
}

/** Small action menu next to `anchor`; closes on Escape, on scroll and on a press elsewhere. */
export function openMenu(root: HTMLElement, anchor: HTMLElement, label: string, items: MenuItem[]): void {
  const wasOpen = anchor.getAttribute("aria-expanded") === "true";
  closeOpenMenu?.(false);
  if (wasOpen) return;

  const from = anchor.getBoundingClientRect();
  const menu = el("div", "menu");
  menu.setAttribute("role", "menu");
  menu.setAttribute("aria-label", label);

  const close = (refocus: boolean): void => {
    closeOpenMenu = null;
    menu.remove();
    anchor.setAttribute("aria-expanded", "false");
    document.removeEventListener("pointerdown", onOutside, true);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", onScroll);
    if (refocus && anchor.isConnected) anchor.focus({ preventScroll: true });
  };
  const onOutside = (event: Event): void => {
    const target = event.target as Node;
    // The anchor's own click toggles it; closing here too would open it again.
    if (!menu.contains(target) && !anchor.contains(target)) close(false);
  };
  // Only when its button moves away: the tail of an earlier scroll, or one elsewhere, is fine.
  const onScroll = (): void => {
    const now = anchor.getBoundingClientRect();
    if (Math.abs(now.top - from.top) + Math.abs(now.left - from.left) > 4) close(menu.contains(document.activeElement));
  };

  const buttons = items.map((item) => {
    const node = el("button", item.danger ? "menu-item danger" : "menu-item");
    node.type = "button";
    node.tabIndex = -1;
    node.setAttribute("role", "menuitem");
    node.append(icon(item.icon), el("span", undefined, item.label));
    gate(node, item.reason ?? null);
    node.addEventListener("click", () => {
      // Focus goes back first, so whatever the action does can move it on from there.
      close(true);
      item.run();
    });
    return node;
  });
  menu.append(...buttons);

  menu.addEventListener("keydown", (event) => {
    const at = buttons.indexOf(document.activeElement as HTMLButtonElement);
    const to = {
      ArrowDown: (at + 1) % buttons.length,
      ArrowUp: (at - 1 + buttons.length) % buttons.length,
      Home: 0,
      End: buttons.length - 1,
    }[event.key];
    if (to !== undefined) {
      event.preventDefault();
      buttons[to].focus();
    } else if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      close(true);
    }
  });

  root.append(menu);
  const size = menu.getBoundingClientRect();
  const below = from.bottom + 4;
  const fitsBelow = below + size.height + EDGE <= window.innerHeight;
  menu.style.top = `${Math.max(EDGE, fitsBelow ? below : from.top - size.height - 4)}px`;
  menu.style.left = `${Math.min(Math.max(EDGE, from.right - size.width), window.innerWidth - size.width - EDGE)}px`;

  anchor.setAttribute("aria-expanded", "true");
  closeOpenMenu = close;
  document.addEventListener("pointerdown", onOutside, true);
  window.addEventListener("scroll", onScroll, true);
  window.addEventListener("resize", onScroll);
  buttons[0].focus({ preventScroll: true });
}
