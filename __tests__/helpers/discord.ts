/** Stand-ins for the parts of discord.js the bot talks to. Import helpers/env first. */
import assert from "node:assert/strict";
import { Collection, PermissionsBitField } from "discord.js";
import { GUILD_ID } from "./env";
import { createFakePrisma, FakeDb } from "./fakePrisma";

const plain = (v: any): any => (typeof v?.toJSON === "function" ? v.toJSON() : v);

/**
 * A message as Discord would receive it. discord.js builders validate on
 * toJSON(), so a message Discord would reject fails the test here.
 */
export function render(message: any) {
  const m = typeof message === "string" ? { content: message } : message;
  const embeds = (m.embeds ?? []).map(plain);
  const components = (m.components ?? []).map(plain);
  const content: string = m.content ?? "";
  assert.ok(content.length <= 2000, `message content is ${content.length} characters`);
  assert.ok(embeds.length <= 10 && components.length <= 5, "too many embeds or rows");
  return { content, embeds, components, files: m.files ?? [], ephemeral: isEphemeral(m), allowedMentions: m.allowedMentions };
}

function isEphemeral(m: any): boolean {
  return !!m?.ephemeral || m?.flags === 64 || (Array.isArray(m?.flags) && (m.flags.includes("Ephemeral") || m.flags.includes(64)));
}

/** All the words in a message: content, embeds and component labels. */
export function textOf(message: any): string {
  const m = render(message);
  const words: string[] = [m.content];
  for (const e of m.embeds) {
    words.push(e.author?.name, e.title, e.description, ...(e.fields ?? []).flatMap((f: any) => [f.name, f.value]), e.footer?.text);
  }
  for (const c of componentsOf(message)) words.push(c.label, c.placeholder, ...(c.options ?? []).map((o: any) => o.label));
  return words.filter(Boolean).join("\n");
}

/** Every button and menu in a message. */
export function componentsOf(message: any): any[] {
  return render(message).components.flatMap((row: any) => row.components);
}

export function fakeChannel(id: string, name = id) {
  const channel = {
    id,
    name,
    guildId: GUILD_ID,
    sent: [] as any[],
    /** Set to make the next sends fail, like missing permissions. */
    failing: false,
    isTextBased: () => true,
    isSendable: () => true,
    async send(message: any) {
      if (channel.failing) throw new Error(`Missing Access to ${name}`);
      render(message);
      channel.sent.push(message);
      return { id: `${id}-${channel.sent.length}`, channelId: id, edit: async () => {}, delete: async () => {} };
    },
  };
  return channel;
}

export interface FakeUserOptions {
  name?: string;
  bot?: boolean;
  roles?: string[];
  /** Not in the server: users.fetch() finds them, the guild doesn't. */
  outside?: boolean;
}

export function createFakeClient(users: Record<string, FakeUserOptions> = {}, db: FakeDb = createFakePrisma()) {
  const dms = new Map<string, any[]>();
  const closedDms = new Set<string>();
  const userCache = new Collection<string, any>();
  const members = new Collection<string, any>();
  const logs: string[] = [];
  const scheduledEvents: any[] = [];

  const guild: any = {
    id: GUILD_ID,
    name: "FlamingPalm",
    available: true,
    shard: { status: 0 },
    members: {
      cache: members,
      async fetch(what?: any) {
        if (what === undefined) return members;
        if (typeof what === "string") {
          const one = members.get(what);
          if (!one) throw Object.assign(new Error("Unknown Member"), { code: 10007 });
          return one;
        }
        const ids: string[] = [what.user].flat();
        return members.filter((m) => ids.includes(m.id));
      },
    },
    scheduledEvents: {
      create: async (event: any) => void scheduledEvents.push(event),
      fetch: async () => new Collection<string, any>(),
    },
    roles: { fetch: async () => new Collection<string, any>(), cache: new Collection<string, any>() },
    invites: { fetch: async () => new Collection<string, any>() },
    channels: { cache: new Collection<string, any>() },
  };

  function addUser(id: string, options: FakeUserOptions = {}) {
    const name = options.name ?? `user${id}`;
    dms.set(id, []);
    const send = async (message: any) => {
      if (closedDms.has(id)) throw Object.assign(new Error("Cannot send messages to this user"), { code: 50007 });
      render(message);
      dms.get(id)!.push(message);
      return { id: `dm-${id}-${dms.get(id)!.length}` };
    };
    const user = {
      id,
      username: name,
      displayName: name,
      globalName: name,
      tag: name,
      avatar: null,
      bot: options.bot ?? false,
      send,
      displayAvatarURL: () => "https://cdn.discordapp.com/embed/avatars/0.png",
      createdAt: new Date("2020-01-01T00:00:00Z"),
      toString: () => `<@${id}>`,
    };
    userCache.set(id, user);
    if (!options.outside) {
      members.set(id, {
        id,
        user,
        guild,
        displayName: name,
        send,
        roles: { cache: new Collection((options.roles ?? []).map((r) => [r, { id: r, name: r }])) },
        voice: { channel: null, channelId: null },
        permissions: new PermissionsBitField(),
        presence: null,
      });
    }
    return user;
  }
  for (const [id, options] of Object.entries(users)) addUser(id, options);

  const lfg = fakeChannel("300000000000000001", "lfg");
  const updateChannel = fakeChannel("300000000000000002", "updates");
  const logChannel = fakeChannel("300000000000000003", "bot-log");
  const channels = new Collection<string, any>([lfg, updateChannel, logChannel].map((c) => [c.id, c]));

  const client: any = {
    prisma: db.client,
    user: { id: "100000000000000002", username: "Kraken", setActivity: () => {} },
    requireUser: () => client.user,
    users: {
      cache: userCache,
      async fetch(id: string) {
        const user = userCache.get(id);
        if (!user) throw Object.assign(new Error("Unknown User"), { code: 10013 });
        return user;
      },
    },
    guilds: {
      cache: new Collection([[GUILD_ID, guild]]),
      async fetch(id: string) {
        assert.equal(id, GUILD_ID);
        return guild;
      },
    },
    channels: { cache: channels, fetch: async (id: string) => channels.get(id) ?? null },
    lfg,
    updateChannel,
    logChannel,
    log: (text: unknown) => void logs.push(String(text)),
    idToName: (id: string) => userCache.get(id)?.username ?? null,
    events: new Collection(),
    invites: new Collection(),
    commands: new Collection(),
    buttons: new Collection(),
    selects: new Collection(),
    modals: new Collection(),
    contextMenus: new Collection(),
    achievementsModule: { GetProfile: async () => Buffer.from("png"), GiveAchievement: async () => {}, checkAchievements: async () => {} },
    ollamaAI: { rewriteDate: async () => null },
  };

  return {
    client,
    db,
    guild,
    members,
    channels,
    lfg,
    updateChannel,
    logChannel,
    logs,
    scheduledEvents,
    closedDms,
    addUser,
    /** The DMs a member received, as text. */
    dmsTo: (id: string) => (dms.get(id) ?? []).map(textOf),
    rawDmsTo: (id: string) => dms.get(id) ?? [],
    clearMessages() {
      for (const list of dms.values()) list.length = 0;
      for (const c of channels.values()) c.sent.length = 0;
      logs.length = 0;
    },
  };
}

export type FakeDiscord = ReturnType<typeof createFakeClient>;

/** Makes `discord.client` the bot's global client. */
export function install(discord: FakeDiscord): FakeDiscord {
  (globalThis as any).client = discord.client;
  (globalThis as any).bugsnag = {
    startSession() {},
    pauseSession() {},
    leaveBreadcrumb() {},
    notify() {},
    getPlugin: () => undefined,
  };
  return discord;
}

type InteractionKind = "command" | "button" | "select" | "userSelect" | "modal" | "autocomplete" | "contextMenu" | "messageMenu";

export interface FakeInteractionOptions {
  user?: any;
  member?: any;
  customId?: string;
  commandName?: string;
  /** Slash command options by name. */
  options?: Record<string, any>;
  subcommand?: string;
  /** The value being typed, for autocomplete. */
  focused?: string;
  /** Picked values, for menus. */
  values?: string[];
  /** Text inputs, for modals. */
  fields?: Record<string, string>;
  permissions?: bigint[];
  channelId?: string;
  guildId?: string | null;
  message?: any;
  extra?: Record<string, any>;
}

/**
 * An interaction that follows Discord's rules: one first response, and
 * editReply/followUp only after it. `answers` is what the member got to see, in
 * order; `shown()` is the text of the latest.
 */
export function fakeInteraction(kind: InteractionKind, o: FakeInteractionOptions = {}) {
  const client = (globalThis as any).client;
  const user = typeof o.user === "string" ? client.users.cache.get(o.user) : o.user;
  assert.ok(user, "fakeInteraction needs a known user");
  const guild = client.guilds.cache.get(GUILD_ID);
  const answers: any[] = [];
  let acknowledged: null | "reply" | "deferReply" | "deferUpdate" | "update" | "modal" | "respond" = null;
  const first = (how: NonNullable<typeof acknowledged>) => {
    assert.equal(acknowledged, null, `${how} after ${acknowledged}: Discord accepts only one first response`);
    acknowledged = how;
  };
  const option = (name: string, required?: boolean) => {
    const value = o.options?.[name];
    if (required && (value === undefined || value === null)) throw new Error(`Required option "${name}" not found.`);
    return value ?? null;
  };
  const message = () => ({
    createMessageComponentCollector: () => ({ on() {} }),
    id: "reply-1",
  });
  const interaction: any = {
    id: "1",
    customId: o.customId,
    commandName: o.commandName,
    values: o.values ?? [],
    users: new Collection((o.values ?? []).map((id) => [id, client.users.cache.get(id)])),
    user,
    member: o.member ?? guild?.members.cache.get(user.id) ?? null,
    memberPermissions: new PermissionsBitField(o.permissions ?? []),
    guild,
    guildId: o.guildId === undefined ? GUILD_ID : o.guildId,
    channelId: o.channelId ?? client.lfg?.id,
    channel: client.channels.cache.get(o.channelId ?? client.lfg?.id),
    message: o.message,
    client,
    locale: "en-GB",
    replied: false,
    deferred: false,
    ephemeral: null,
    options: {
      getString: option,
      getInteger: option,
      getNumber: option,
      getBoolean: option,
      getUser: option,
      getMember: (name: string) => guild.members.cache.get(option(name)?.id) ?? null,
      getChannel: option,
      getRole: option,
      getSubcommand: () => o.subcommand,
      getFocused: (full?: boolean) => (full ? { name: "", value: o.focused ?? "" } : o.focused ?? ""),
    },
    fields: {
      getTextInputValue(id: string) {
        const value = o.fields?.[id];
        if (value === undefined) throw new Error(`Required field "${id}" not found.`);
        return value;
      },
    },
    targetUser: o.extra?.targetUser,
    isButton: () => kind === "button",
    isStringSelectMenu: () => kind === "select",
    isUserSelectMenu: () => kind === "userSelect",
    isMessageContextMenuCommand: () => kind === "messageMenu",
    isUserContextMenuCommand: () => kind === "contextMenu",
    isContextMenuCommand: () => kind === "contextMenu" || kind === "messageMenu",
    isCommand: () => kind === "command" || kind === "contextMenu" || kind === "messageMenu",
    isChatInputCommand: () => kind === "command",
    isModalSubmit: () => kind === "modal",
    isAutocomplete: () => kind === "autocomplete",
    isMessageComponent: () => ["button", "select", "userSelect"].includes(kind),
    isFromMessage: () => o.message !== undefined,
    isRepliable: () => kind !== "autocomplete",
    inGuild: () => interaction.guildId !== null,
    async reply(m: any) {
      first("reply");
      render(m);
      interaction.replied = true;
      answers.push(m);
      return message();
    },
    async deferReply(options: any = {}) {
      first("deferReply");
      interaction.deferred = true;
      interaction.ephemeral = isEphemeral(options);
    },
    async deferUpdate() {
      first("deferUpdate");
      interaction.deferred = true;
    },
    async update(m: any) {
      first("update");
      render(m);
      interaction.replied = true;
      answers.push(m);
    },
    async editReply(m: any) {
      assert.ok(acknowledged && acknowledged !== "modal", "editReply before the interaction was answered");
      render(m);
      interaction.replied = true;
      answers.push(m);
      return message();
    },
    async followUp(m: any) {
      assert.ok(acknowledged && acknowledged !== "modal", "followUp before the interaction was answered");
      render(m);
      answers.push(m);
      return message();
    },
    async deleteReply() {},
    async fetchReply() {
      return message();
    },
    async showModal(modal: any) {
      first("modal");
      interaction.modal = plain(modal);
    },
    async respond(choices: any[]) {
      first("respond");
      assert.ok(choices.length <= 25, "at most 25 autocomplete choices");
      for (const c of choices) assert.ok(c.name.length >= 1 && c.name.length <= 100, `choice name "${c.name}"`);
      interaction.choices = choices;
    },
    ...o.extra,
  };
  return Object.assign(interaction, {
    answers,
    shown: () => (answers.length > 0 ? textOf(answers[answers.length - 1]) : ""),
    acknowledgedBy: () => acknowledged,
    /** Whether only this member can see the answer. */
    isPrivate: () => (acknowledged === "deferReply" ? interaction.ephemeral === true : isEphemeral(answers[0])),
  });
}
