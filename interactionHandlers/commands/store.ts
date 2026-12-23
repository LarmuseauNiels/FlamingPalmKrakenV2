import {
  ActionRowBuilder,
  ButtonBuilder,
  SlashCommandBuilder,
  ButtonStyle,
  CommandInteraction,
} from "discord.js";
import type { Reward } from "@prisma/client";
import { IHandler } from "../../interfaces/IHandler";
import {
  LIMITS,
  baseEmbed,
  joinCapped,
  palmPoints,
  plural,
  safeText,
  userAuthor,
  websiteLoginButton,
} from "../../utils/embedTheme";

// Keep field slots free for the overflow notice and the sold-out list.
const MAX_REWARD_FIELDS = LIMITS.fields - 2;

type StoreReward = Pick<Reward, "Title" | "Price" | "nonSalePrice" | "visible"> & { _count: { RewardItem: number } };

/** The /store message. `_count.RewardItem` counts only the copies still available. */
export function buildStoreMessage(rewards: StoreReward[], user: Parameters<typeof userAuthor>[0]) {
  const visible = rewards.filter((reward) => reward.visible);
  const inStock = visible.filter((reward) => reward._count.RewardItem > 0);
  const soldOut = visible.filter((reward) => reward._count.RewardItem === 0);
  const shown = inStock.slice(0, MAX_REWARD_FIELDS);

  const embed = baseEmbed("brand", "FlamingPalm Store")
    .setTitle("🌴 Points store")
    .setAuthor({ ...userAuthor(user), url: "https://flamingpalm.com" })
    .setDescription(
      visible.length === 0
        ? "The store is empty right now. Check back later!"
        : inStock.length === 0
          ? "Everything is sold out right now. Check back later!"
          : "Trade your points for one of these rewards. Use `/points` to see what you have to spend."
    )
    .setTimestamp();

  for (const reward of shown) {
    const onSale = reward.nonSalePrice !== null && reward.nonSalePrice > reward.Price;
    const price = `**${palmPoints(reward.Price)}**${onSale ? ` ~~${reward.nonSalePrice!.toLocaleString("en-US")}~~` : ""}`;
    embed.addFields({
      name: safeText(reward.Title, 120) || "Untitled reward",
      value: `${price}\n${reward._count.RewardItem} in stock${onSale ? " · 🏷️ Sale" : ""}`,
      inline: true,
    });
  }
  if (inStock.length > shown.length) {
    embed.addFields({
      name: `+${plural(inStock.length - shown.length, "more reward")}`,
      value: "Use the buttons below to see the full store.",
      inline: true,
    });
  }
  if (soldOut.length > 0) {
    embed.addFields({
      name: "Sold out",
      value: joinCapped(
        soldOut.map((reward) => safeText(reward.Title, 80) || "Untitled reward"),
        { max: 600, separator: " · " }
      ),
      inline: false,
    });
  }

  const row = new ActionRowBuilder<ButtonBuilder>();
  // Only offer the in-Discord storefront once Activities are switched on in
  // the developer portal — launching one otherwise just errors for the user.
  if (process.env.ACTIVITY_ENABLED === "true") {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId("openStore")
        .setLabel("Open in Discord")
        .setEmoji("🛍️")
        .setStyle(ButtonStyle.Primary)
    );
  }
  row.addComponents(websiteLoginButton("Redeem on website"));
  return { embeds: [embed], components: [row] };
}

export default class StoreHandler implements IHandler {
  name = "store";
  data = new SlashCommandBuilder()
    .setName("store")
    .setDescription(
      "shows the flamingpalm points store"
    ) as SlashCommandBuilder;

  async execute(interaction: CommandInteraction) {
    const rewards = await global.client.prisma.reward.findMany({
      include: {
        _count: { select: { RewardItem: { where: { RedeemedBy: "" } } } },
      },
      orderBy: { Price: "asc" },
    });

    await interaction.reply({
      ...buildStoreMessage(rewards, interaction.user),
      ephemeral: false,
    });
  }
}
