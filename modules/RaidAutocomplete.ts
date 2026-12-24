import { AutocompleteInteraction } from "discord.js";
import { Prisma } from "@prisma/client";
import { RaidEmbeds } from "./RaidEmbeds";

/** Discord rejects an autocomplete response with more than 25 choices. */
const MAX_AUTOCOMPLETE_CHOICES = 25;

/** Suggests the raids the caller is signed up for that still take players (/raid-invite). */
export async function respondWithJoinedRaids(interaction: AutocompleteInteraction): Promise<void> {
  await respondWithRaids(interaction, {
    Status: { in: [1, 2] },
    RaidAttendees: { some: { MemberId: interaction.user.id } },
  });
}

async function respondWithRaids(interaction: AutocompleteInteraction, where: Prisma.RaidsWhereInput): Promise<void> {
  const raids = await global.client.prisma.raids.findMany({
    where,
    select: { ID: true, Title: true },
    orderBy: { ID: "desc" },
  });
  const query = String(interaction.options.getFocused()).toLowerCase();
  const choices = raids
    .map((raid) => ({ name: RaidEmbeds.title(raid), value: raid.ID }))
    .filter((choice) => choice.name.toLowerCase().includes(query))
    .slice(0, MAX_AUTOCOMPLETE_CHOICES);
  await interaction.respond(choices);
}
