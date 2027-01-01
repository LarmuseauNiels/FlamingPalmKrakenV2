# Raid System — Member Guide

This document explains how the FlamingPalm raid system works and how to use it as a community member.

---

## What Is a Raid?

A **raid** is a community gaming event that needs a minimum number of players before it can be scheduled. Any member can create one or join an existing one. The bot handles the entire lifecycle automatically: collecting sign-ups, finding a time that works for everyone, and notifying all participants.

---

## Raid Lifecycle

A raid moves through four states:

```
Open (1) → Scheduling (2) → Scheduled (3)
                         ↘ Cancelled (4)
```

| Status | Meaning |
|--------|---------|
| **Open** | Accepting sign-ups. Join before the minimum player count is reached. |
| **Scheduling** | Enough players signed up. The bot is collecting time-slot votes via DM. |
| **Scheduled** | A time with enough votes was found. The raid is confirmed. |
| **Cancelled** | No time worked for everyone before the deadline, or the raid expired. The raid is over. |

---

## Commands

### `/raids`
Browse all currently open raids. Replies with an embed listing every open raid and a dropdown to sign up for one.

### `/create-raid`
Create a new raid and add it to the list.

**Options:**
| Option | Required | Description |
|--------|----------|-------------|
| `title` | Yes | Name of the game or event (up to 100 characters). |
| `minplayers` | Yes | Minimum number of players required to trigger scheduling. Default suggested: 4. |

**Example:** `/create-raid title:Minecraft Hardcore minplayers:5`

After creating a raid, press **Invite players** to ask people personally, or tell others to join it with `/raids`.

### `/raid-invite`
Invite someone to a raid you're signed up for. See [Inviting players](#inviting-players).

**Options:**
| Option | Required | Description |
|--------|----------|-------------|
| `raid` | Yes | One of your raids that still takes players (pick it from the list). |
| `user` | Yes | Who to invite. |

### `/raid-votes`
Check the current vote tally for a raid that is in the Scheduling phase.

**Options:**
| Option | Required | Description |
|--------|----------|-------------|
| `raid` | Yes | The numeric raid ID (shown at the bottom of the scheduling DM, e.g. "Raid #7"). |

---

## Joining a Raid

1. Type `/raids` — a private embed appears listing all open raids.
2. Use the **dropdown menu** to select the raid you want to join.
3. The bot confirms your sign-up. A message also posts in the LFG channel announcing that you joined.

If you try to join a raid you are already signed up for, the bot lets you **unsubscribe** instead via an "Unsubscribe" button in the reply.

> Raids are open to everyone while they are in **Open** status. Once scheduling has started, only people who were [invited](#inviting-players) can still join.

---

## Inviting Players

Anyone signed up for a raid can invite others while it is **Open** or **Scheduling**:

- press **Invite players** (after creating or joining a raid, or in the scheduling DM) and pick up to 10 people,
- use `/raid-invite`, or
- press **Invite** on the raid in the Activity's **⚔️ Raids** tab.

Everyone invited gets a DM with **Join** and **Can't make it**. If their DMs are closed, they are
pinged in the LFG channel instead. Someone who joins while the raid is picking a time gets the
voting menu straight away. If they can't make it, only the person who invited them is told.

Each person can be invited to a raid once, and you can send 25 invites a day.

---

## Unsubscribing from a Raid

1. Type `/raids` and select the raid you already joined.
2. The bot tells you that you're already enlisted and shows an **Unsubscribe** button.
3. Click the button to remove yourself. Any votes you cast on times are removed too.

---

## The Scheduling Phase

When the number of sign-ups reaches `minplayers`, the raid automatically moves to **Scheduling**:

1. **Everyone who signed up receives a DM** from the bot with a scheduling embed.
2. There are **no preset time slots**: the raid starts without any times. Press
   **Suggest Custom Time** in the DM (or *Suggest time* on the raid board, or ask
   Kraken) and type when you can play, e.g. `Saturday 20:00`. The time is read in
   your own timezone; the bot asks for it the first time.
3. Every suggestion is lettered (🇦, 🇧, 🇨, …), you are counted in on your own
   suggestion, and every other participant gets a message to vote on it. Press
   **Yes** if you can make that time, or **Show all times** to see every suggestion. Pick all
   the times that work for you in the DM's dropdown — more than one is fine. A raid
   can have up to 25 suggested times.
4. The DM also has a **"View votes"** button so you can see what everyone else has voted for so far.

### Reminding players to vote

Still waiting on someone? Anyone signed up can press **Remind … to vote** on the
[raid board](#the-raid-board-discord-activity). Every other player who hasn't picked an upcoming time
gets a DM with the current times to choose from and a button to suggest another. If their DMs are
closed, they are pinged in the LFG channel instead. Each player is reminded at most once a day per raid.

### Scheduling deadline

Voting stays open until the latest suggested time has passed. A raid where nobody
suggests or votes on anything expires after `RAID_EXPIRY_DAYS` (default 21) days
without activity.

---

### The raid board (Discord Activity)

Instead of the DM menu you can open the FlamingPalm Activity in a voice channel
and go to the **⚔️ Raids** tab. Pick a raid under *Picking a time* to get a live
board: every proposed time in your own timezone, grouped by day, turning greener
as more people mark it. Tap a time to mark yourself in or out, or use
*Suggest time* to add a new one (you're counted in on it automatically). Votes
from the board and from the DM menu are the same votes. Members who aren't
signed up can watch the board but not vote; open raids can be joined from the
same tab.

## When a Time Is Confirmed

The bot checks after every vote (and every 15 minutes) whether an upcoming time has votes from at least `minplayers` participants. As soon as one has:

- The slot is locked in.
- Everyone receives a **confirmation DM** with the final time and the full participant list.
- A confirmation embed is posted in the LFG channel.
- The raid is added to the server's Events tab and to the FlamingPalm Google Calendar (2 hours from the start time).
- The raid moves to **Scheduled** status.

If several times have enough votes, the bot takes the first one suggested that doesn't clash with a time another raid is already booked for.

---

## When a Raid Is Cancelled

If every suggested time has passed without one reaching enough votes, the raid is **cancelled**:

- Everyone receives a cancellation DM explaining that no suitable time was found.
- The raid moves to **Cancelled** status and disappears from the `/raids` list.
- If it was on the FlamingPalm Google Calendar, its event is removed (the same
  happens when a raid expires, is closed by an admin, or is deleted or moved out
  of Scheduled from the admin panel).
- To try again, someone needs to create a new raid with `/create-raid`.

---

## When a Raid Expires

A raid that sits untouched for **3 weeks** is closed automatically, whether it is
still collecting sign-ups or picking a time. Anything counts as activity:
someone joining or leaving, a vote from the DM menu or the raid board, or a
suggested time.

- Everyone signed up gets a DM saying the raid expired.
- The raid disappears from `/raids`, the raid board and the scheduling check.
- To try again, create a new raid with `/create-raid`.

---

## Tips

- **Vote for every slot you can make**, not just your favourite. The bot needs a slot where _everyone_ is available, so casting more votes makes scheduling more likely to succeed.
- **Keep your DMs open** to the bot. If your DMs are closed, the bot cannot send you the scheduling message and your participation will be skipped.
- If you didn't receive the scheduling DM (e.g. your DMs were closed at the time), ask an admin to resend it using `/raid-resend`.

---

## Admin Commands

These commands require Administrator permissions in the Discord server.

### `/raid-resend`
Resend the scheduling DM to a specific user for a raid that is currently in the Scheduling phase.

**Options:**
| Option | Required | Description |
|--------|----------|-------------|
| `raid` | Yes | The numeric raid ID. |
| `user` | Yes | The Discord user to resend the message to. |

The reply is `success` once the DM has arrived, or says why it couldn't be sent.

### Closing a raid from the raid board

Admins (`ADMIN_IDS`) see a red **Close raid** button on every raid in the
Activity's **⚔️ Raids** tab, both in the list and on the board itself. Click it,
then click **Confirm?** within 4 seconds. The raid is cancelled, everyone signed
up gets a DM, and it disappears from `/raids` and the board. Only raids that are
still open or picking a time can be closed.
