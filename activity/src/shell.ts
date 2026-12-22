import type { Session } from "./auth";
import { icon, type IconName } from "./icons";
import { avatar, describe, el, renderError } from "./ui";

/**
 * One tab in the Activity. Each feature owns everything below the tab bar:
 * `mount` gets a fresh, empty element every time the tab is opened, so a
 * feature never has to clean up after itself — if the user switches away
 * mid-load, the late render lands in a detached element and is simply dropped.
 */
export interface Feature {
  id: string;
  label: string;
  icon: IconName;
  /** Shown in the menu but not openable yet. */
  comingSoon?: boolean;
  mount(view: HTMLElement, session: Session): void | Promise<void>;
}

const app = document.getElementById("app")!;

export function renderShell(session: Session, features: Feature[]): void {
  const header = el("header", "topbar");

  const brand = el("div", "brand");
  const mark = el("span", "palm");
  mark.setAttribute("aria-hidden", "true");
  brand.append(mark, el("h1", undefined, "FlamingPalm"));

  const nav = el("nav", "tabs");
  nav.setAttribute("role", "tablist");
  nav.setAttribute("aria-label", "Sections");

  const who = el("div", "who");
  who.append(
    el("span", "who-name", session.username),
    avatar({ id: session.userId, name: session.username, avatar: session.avatar })
  );

  const main = el("main");
  main.id = "view";
  main.setAttribute("role", "tabpanel");
  const tabs = new Map<string, HTMLButtonElement>();

  const open = (feature: Feature): void => {
    for (const [id, tab] of tabs) {
      const active = id === feature.id;
      tab.setAttribute("aria-selected", String(active));
      // One Tab stop for the whole bar; the arrow keys move within it.
      tab.tabIndex = active ? 0 : -1;
    }
    main.setAttribute("aria-labelledby", `tab-${feature.id}`);

    const view = el("section", "view");
    main.replaceChildren(view);
    window.scrollTo(0, 0);

    Promise.resolve()
      .then(() => feature.mount(view, session))
      .catch((err) => {
        console.error(`Feature "${feature.id}" failed to load`, err);
        renderError(describe(err), view, () => open(feature));
      });
  };

  for (const feature of features) {
    const tab = el("button", "tab");
    tab.type = "button";
    tab.id = `tab-${feature.id}`;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-controls", main.id);
    tab.append(icon(feature.icon), el("span", undefined, feature.label));

    if (feature.comingSoon) {
      tab.disabled = true;
      tab.append(el("span", "soon", "soon"));
    } else {
      tab.addEventListener("click", () => open(feature));
    }

    tabs.set(feature.id, tab);
    nav.append(tab);
  }

  nav.addEventListener("keydown", (event) => {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    const enabled = [...tabs.values()].filter((tab) => !tab.disabled);
    const current = enabled.indexOf(document.activeElement as HTMLButtonElement);
    if (current === -1) return;
    event.preventDefault();
    const next = enabled[(current + step + enabled.length) % enabled.length];
    next.focus();
    next.click();
  });

  header.append(brand, nav, who);
  app.replaceChildren(header, main);

  const first = features.find((f) => !f.comingSoon);
  if (first) open(first);
}
