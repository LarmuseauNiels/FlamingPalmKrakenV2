/**
 * Stroke icons drawn in the text colour. Emoji look different on every OS (and
 * can't be tinted), so the interface uses these instead.
 */
const PATHS = {
  swords: '<path d="M14.5 17.5 3 6V3h3l11.5 11.5M13 19l6-6M16 16l4 4M19 21l2-2M14.5 6.5 18 3h3v3l-3.5 3.5M5 14l4 4M7 17l-3 3M3 19l2 2"/>',
  bag: '<path d="M6 8h12l1 12H5L6 8Z"/><path d="M9 11V7a3 3 0 0 1 6 0v4"/>',
  server: '<rect x="3" y="4" width="18" height="7" rx="2"/><rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 7.5h.01M7 16.5h.01M11 7.5h6M11 16.5h6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  calendar: '<rect x="3" y="5" width="18" height="16" rx="3"/><path d="M3 10h18M8 3v4M16 3v4"/>',
  users: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M16 4.8a3.5 3.5 0 0 1 0 6.4M18 14.2a6.5 6.5 0 0 1 3.5 5.8"/>',
  invite: '<circle cx="9" cy="8" r="3.5"/><path d="M2.5 20a6.5 6.5 0 0 1 13 0M19 8v6M16 11h6"/>',
  bell: '<path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15l1.5-2ZM10 21h4"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/>',
  gift: '<rect x="4" y="11" width="16" height="9" rx="1.5"/><path d="M3 7.5h18V11H3zM12 7.5V20M12 7.5C10 2.5 5.5 4 7.5 7.5M12 7.5c2-5 6.5-3.5 4.5 0"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M15 9V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h3"/>',
  play: '<path d="M8 5.5v13l10.5-6.5L8 5.5Z"/>',
  restart: '<path d="M4 12a8 8 0 1 0 2.5-5.8L4 8.5M4 4v4.5h4.5"/>',
  stop: '<rect x="6.5" y="6.5" width="11" height="11" rx="2"/>',
  music: '<path d="M9 18V6l11-2.5v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="17.5" cy="15.5" r="2.5"/>',
  pause: '<path d="M8.5 5.5v13M15.5 5.5v13"/>',
  skip: '<path d="M6 5.5v13l9.5-6.5L6 5.5ZM18.5 5.5v13"/>',
  shuffle: '<path d="M3 7h3.5c1.5 0 2.6.7 3.4 1.9l4.2 6.2c.8 1.2 1.9 1.9 3.4 1.9H21M3 17h3.5c1.5 0 2.6-.7 3.4-1.9M14.1 8.9C14.9 7.7 16 7 17.5 7H21M18.5 4.5 21 7l-2.5 2.5M18.5 14.5 21 17l-2.5 2.5"/>',
  loop: '<path d="M4 11.5V10a3.5 3.5 0 0 1 3.5-3.5H20M17 3.5l3 3-3 3M20 12.5V14a3.5 3.5 0 0 1-3.5 3.5H4M7 20.5l-3-3 3-3"/>',
  loopOne: '<path d="M4 11.5V10a3.5 3.5 0 0 1 3.5-3.5H20M17 3.5l3 3-3 3M20 12.5V14a3.5 3.5 0 0 1-3.5 3.5H4M7 20.5l-3-3 3-3M10.8 10.8 12.3 10v4.2"/>',
  volume: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5H4ZM15.5 9a4.2 4.2 0 0 1 0 6M18 6.3a8 8 0 0 1 0 11.4"/>',
  volumeLow: '<path d="M4 9.5v5h3.5L12 18.5v-13L7.5 9.5H4ZM15.5 9a4.2 4.2 0 0 1 0 6"/>',
  more: '<path d="M12 5.5h.01M12 12h.01M12 18.5h.01"/>',
  grip: '<path d="M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/>',
  playNext: '<path d="M4 6h10M4 12h6M4 18h6M14 11.5v8l6.5-4-6.5-4Z"/>',
  toTop: '<path d="M5 4h14M12 20V8.5M7 13l5-5 5 5"/>',
  toBottom: '<path d="M5 20h14M12 4v11.5M7 11l5 5 5-5"/>',
  leave: '<path d="M10 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h4M15 8l4 4-4 4M19 12H9.5"/>',
  spotify: '<circle cx="12" cy="12" r="9"/><path d="M7.5 9.3c3.2-.9 6.5-.6 9.3.9M8 12.5c2.7-.7 5.3-.4 7.7.8M8.5 15.5c2.1-.5 4.1-.3 6 .6"/>',
  headphones: '<path d="M4 15v-2.5a8 8 0 0 1 16 0V15M4 15.5A1.5 1.5 0 0 1 5.5 14H7v6H5.5A1.5 1.5 0 0 1 4 18.5v-3ZM20 15.5a1.5 1.5 0 0 0-1.5-1.5H17v6h1.5a1.5 1.5 0 0 0 1.5-1.5v-3Z"/>',
  alert: '<path d="M12 4 2.8 20h18.4L12 4ZM12 10v4.5M12 17.3h.01"/>',
} as const;

export type IconName = keyof typeof PATHS;

export function icon(name: IconName): SVGSVGElement {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  // Only ever the constant markup above, never user text.
  svg.innerHTML = PATHS[name];
  return svg;
}
