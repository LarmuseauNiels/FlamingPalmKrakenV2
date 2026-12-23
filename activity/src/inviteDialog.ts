import type { Session } from "./auth";
import { getInviteList, sendInvites, type InviteCandidate, type InviteList } from "./api";
import { icon } from "./icons";
import { avatar, button, describe, el, openDialog, plural, toast } from "./ui";

/** Rows drawn at once; searching narrows a longer list down. */
const MAX_ROWS = 50;

/** Pick members and send them a raid invite. */
export function openInviteDialog(session: Session, raidId: number, title: string): void {
  const search = el("div", "search");
  const input = el("input");
  input.type = "search";
  input.placeholder = "Search members";
  input.setAttribute("aria-label", "Search members");
  search.append(icon("search"), input);

  const list = el("div", "invite-list");
  list.append(el("p", "muted invite-note", "Loading members…"));
  // Inside the dialog: a toast would sit behind its backdrop.
  const status = el("p", "muted invite-status", "Each person gets a DM to join or decline.");
  status.setAttribute("role", "status");

  const cancel = button("Cancel", "ghost");
  const send = button("Send invites", "", "invite");
  send.disabled = true;
  const sendLabel = send.querySelector("span")!;
  const close = openDialog(`Invite to ${title}`, [search, list, status], [cancel, send]);
  cancel.addEventListener("click", close);

  const picked = new Set<string>();
  let data: InviteList | null = null;
  let sending = false;

  const say = (message: string, bad = false): void => {
    status.textContent = message;
    status.classList.toggle("bad", bad);
  };

  const limit = (): number => (data ? Math.min(data.maxPerSend, data.remaining) : 0);

  const update = (): void => {
    const full = picked.size >= limit();
    for (const box of list.querySelectorAll<HTMLInputElement>("input")) {
      box.disabled = sending || box.dataset.invited !== undefined || (full && !box.checked);
    }
    send.disabled = sending || picked.size === 0;
    sendLabel.textContent = sending ? "Sending…" : picked.size > 0 ? `Send ${plural(picked.size, "invite")}` : "Send invites";
  };

  const row = (member: InviteCandidate): HTMLElement => {
    const node = el("label", "invite-row");
    const box = el("input");
    box.type = "checkbox";
    box.checked = picked.has(member.id);
    if (member.invited) box.dataset.invited = "";
    box.addEventListener("change", () => {
      if (box.checked) picked.add(member.id);
      else picked.delete(member.id);
      update();
    });
    const face = avatar(member);
    if (face instanceof HTMLImageElement) face.loading = "lazy";
    const note = member.invited
      ? "Already invited"
      : member.raidsTogether > 0
        ? `${plural(member.raidsTogether, "raid")} with you`
        : "";
    node.append(box, face, el("span", "invite-name", member.name), el("span", "muted", note));
    return node;
  };

  const draw = (): void => {
    if (!data) return;
    const query = input.value.trim().toLowerCase();
    const matches = data.members.filter((m) => m.name.toLowerCase().includes(query));
    list.replaceChildren(...matches.slice(0, MAX_ROWS).map(row));
    if (matches.length === 0) {
      list.append(el("p", "muted invite-note", query ? "Nobody by that name." : "Everyone is already in this raid."));
    } else if (matches.length > MAX_ROWS) {
      list.append(el("p", "muted invite-note", `${matches.length - MAX_ROWS} more. Search to find them.`));
    }
    list.scrollTop = 0;
    update();
  };

  input.addEventListener("input", draw);

  send.addEventListener("click", () => {
    sending = true;
    update();
    sendInvites(session.token, raidId, [...picked])
      .then((result) => {
        if (result.sent.length === 0) throw new Error(result.message);
        close();
        toast(result.message);
      })
      .catch((err) => {
        sending = false;
        say(describe(err), true);
        update();
      });
  });

  getInviteList(session.token, raidId)
    .then((loaded) => {
      data = loaded;
      draw();
      if (loaded.remaining === 0) say("You've used all your invites for today. Try again tomorrow.", true);
      else say(`Pick up to ${limit()}. Each person gets a DM to join or decline.`);
    })
    .catch((err) => {
      list.replaceChildren();
      say(describe(err), true);
    });
}
