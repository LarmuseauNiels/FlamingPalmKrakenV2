import type { Session } from "../auth";
import { getPoints, getShopItems, redeemItem, type Redemption, type ShopItem } from "../api";
import { apiUrl } from "../http";
import { icon } from "../icons";
import type { Feature } from "../shell";
import {
  bar,
  button,
  copyText,
  describe,
  el,
  emptyState,
  openDialog,
  pageHead,
  pointsLabel,
  renderSkeleton,
  tint,
  toast,
} from "../ui";

/** At or below this many left, the card says so. */
const LOW_STOCK = 3;

/** Search and sort, matching the website's store page. */
interface Filters {
  query: string;
  sort: "desc" | "asc";
}

/** Title or description contains the query; sorted by price. */
function applyFilters(items: ShopItem[], filters: Filters): ShopItem[] {
  const q = filters.query.trim().toLowerCase();
  const result = q
    ? items.filter(
        (item) =>
          item.title.toLowerCase().includes(q) ||
          (item.description ?? "").toLowerCase().includes(q)
      )
    : [...items];
  result.sort((a, b) => (filters.sort === "desc" ? b.price - a.price : a.price - b.price));
  return result;
}

async function loadShop(view: HTMLElement, session: Session, filters: Filters): Promise<void> {
  const [points, items] = await Promise.all([
    getPoints(session.token),
    getShopItems(session.token),
  ]);

  renderShop(view, points, items, filters, (item) =>
    confirmRedeem(item, points, session, () => {
      // Stock and balance both moved (or the attempt failed and we want the
      // real numbers back), so re-read rather than patching state locally.
      loadShop(view, session, filters).catch((err) =>
        console.error("Failed to refresh the store", err)
      );
    })
  );
}

/** Points can't be refunded from here, so show what it costs before spending them. */
function confirmRedeem(item: ShopItem, points: number, session: Session, onSettled: () => void): void {
  const cancel = button("Cancel", "ghost");
  const confirm = button("Redeem");

  const sums = el("dl", "sums");
  const line = (label: string, amount: number, className?: string): void => {
    const row = el("div", className);
    const value = el("dd");
    value.append(pointsLabel(amount));
    row.append(el("dt", undefined, label), value);
    sums.append(row);
  };
  line("Your balance", points);
  line("Price", item.price);
  line("Left after", points - item.price, "sums-total");

  const close = openDialog(`Redeem ${item.title}?`, [sums], [cancel, confirm]);
  cancel.addEventListener("click", close);
  confirm.addEventListener("click", () => {
    confirm.disabled = true;
    confirm.querySelector("span")!.textContent = "Redeeming…";
    redeemItem(session.token, item.id)
      .then((redemption) => {
        close();
        showRedemption(item, redemption);
      })
      .catch((err) => {
        close();
        toast(describe(err), "bad");
      })
      .finally(onSettled);
  });
}

/** Stays open until dismissed: a key in a toast is gone before you can copy it. */
function showRedemption(item: ShopItem, redemption: Redemption): void {
  const done = button("Done", redemption.RedemptionText ? "ghost" : "");
  const actions: HTMLElement[] = [done];
  const body: HTMLElement[] = [];

  const text = redemption.RedemptionText;
  if (text) {
    body.push(el("output", "redeem-code", text));
    const copy = button("Copy", "", "copy");
    copy.addEventListener("click", () => {
      navigator.clipboard
        .writeText(text)
        .then(() => (copy.querySelector("span")!.textContent = "Copied"))
        // Toasts sit behind the dialog, so answer on the button itself.
        .catch(() => (copy.querySelector("span")!.textContent = "Select it by hand"));
    });
    actions.push(copy);
  }
  body.push(el("p", "muted", "You can also find it in your library on the website."));

  const close = openDialog(`${item.title} is yours`, body, actions);
  done.addEventListener("click", close);
}

function renderShop(
  view: HTMLElement,
  points: number,
  items: ShopItem[],
  filters: Filters,
  onRedeem: (item: ShopItem) => void
): void {
  const balance = el("div", "balance");
  balance.append(el("span", "muted", "Your balance"), pointsLabel(points));

  const affordable = items.filter((item) => item.stock > 0 && item.price <= points).length;
  const head = pageHead(
    "Store",
    affordable > 0 ? `You can afford ${affordable} of ${items.length}` : "Spend your community points",
    balance
  );

  if (items.length === 0) {
    view.replaceChildren(
      head,
      emptyState("gift", "The store is empty right now", "New rewards show up here when they're added.")
    );
    return;
  }

  const grid = el("div", "grid");
  // Only the grid redraws as you type or re-sort, so the search box keeps focus.
  const drawGrid = (): void => {
    const visible = applyFilters(items, filters);
    if (visible.length === 0) {
      grid.replaceChildren(
        emptyState("search", "Nothing found", `No items match "${filters.query.trim()}".`)
      );
      return;
    }
    grid.replaceChildren(...visible.map((item) => renderCard(item, points, onRedeem)));
  };

  view.replaceChildren(head, renderControls(filters, drawGrid), grid);
  drawGrid();
}

function renderControls(filters: Filters, onChange: () => void): HTMLElement {
  const controls = el("div", "controls");

  const search = el("div", "search");
  const input = el("input");
  input.type = "search";
  input.placeholder = "Search items…";
  input.setAttribute("aria-label", "Search store items");
  input.value = filters.query;

  const clear = el("button", "btn ghost search-clear");
  clear.type = "button";
  clear.append(icon("close"));
  clear.setAttribute("aria-label", "Clear search");
  clear.hidden = !filters.query;

  input.addEventListener("input", () => {
    filters.query = input.value;
    clear.hidden = !input.value;
    onChange();
  });
  clear.addEventListener("click", () => {
    input.value = "";
    filters.query = "";
    clear.hidden = true;
    input.focus();
    onChange();
  });
  search.append(icon("search"), input, clear);

  const sort = el("div", "segmented");
  sort.setAttribute("role", "group");
  sort.setAttribute("aria-label", "Sort by price");
  const choices: [Filters["sort"], string][] = [
    ["desc", "Priciest first"],
    ["asc", "Cheapest first"],
  ];
  const buttons = choices.map(([order, label]) => {
    const choice = el("button", undefined, label);
    choice.type = "button";
    choice.setAttribute("aria-pressed", String(filters.sort === order));
    choice.addEventListener("click", () => {
      filters.sort = order;
      buttons.forEach((b, i) => b.setAttribute("aria-pressed", String(choices[i][0] === order)));
      onChange();
    });
    return choice;
  });
  sort.append(...buttons);

  controls.append(search, sort);
  return controls;
}

function renderCard(item: ShopItem, points: number, onRedeem: (item: ShopItem) => void): HTMLElement {
  const outOfStock = item.stock === 0;
  const short = item.price - points;
  const onSale = item.nonSalePrice !== null && item.nonSalePrice > item.price;

  const card = el("article", outOfStock ? "card sold-out" : "card");
  tint(card, item.title);

  // The tinted gift is always there; art covers it, and a dead link uncovers it.
  const art = el("div", "card-art");
  art.append(icon("gift"));
  if (item.image) {
    const img = el("img");
    // Reward art lives on arbitrary hosts the Activity's CSP blocks, so the
    // API fetches it for us by reward ID.
    img.src = apiUrl(`/api/activity/images/reward/${item.id}`);
    img.alt = "";
    img.loading = "lazy";
    img.addEventListener("error", () => img.remove());
    art.append(img);
  }
  if (outOfStock) {
    art.append(el("span", "tag", "Out of stock"));
  } else {
    if (onSale) {
      const percent = Math.round((1 - item.price / item.nonSalePrice!) * 100);
      art.append(el("span", "tag tag-sale", percent > 0 ? `-${percent}%` : "Sale"));
    }
    if (item.stock <= LOW_STOCK) art.append(el("span", "tag tag-stock", `Only ${item.stock} left`));
  }

  const body = el("div", "card-body");
  body.append(el("h3", undefined, item.title), el("p", "description", item.description ?? ""));

  const footer = el("div", "card-footer");
  const price = el("span", "price");
  price.append(pointsLabel(item.price));
  if (onSale) price.append(el("s", undefined, item.nonSalePrice!.toLocaleString()));
  footer.append(price);

  if (!outOfStock && short > 0) {
    const saving = el("div", "saving");
    saving.append(el("span", "muted", `${short.toLocaleString()} to go`), bar(points / item.price));
    footer.append(saving);
  } else if (!outOfStock) {
    const redeem = button("Redeem");
    redeem.setAttribute("aria-label", `Redeem ${item.title}`);
    redeem.addEventListener("click", () => onRedeem(item));
    footer.append(redeem);
  }

  body.append(footer);
  card.append(art, body);
  return card;
}

export const store: Feature = {
  id: "store",
  label: "Store",
  icon: "bag",
  async mount(view, session) {
    renderSkeleton(view, "cards", "Loading the store…");
    // Lives for this visit to the tab, so a redeem (which reloads the grid)
    // keeps whatever you'd searched and sorted by.
    await loadShop(view, session, { query: "", sort: "desc" });
  },
};
