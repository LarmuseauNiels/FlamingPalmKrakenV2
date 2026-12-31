import type { Express } from "express";
import { jsonify, authenticateAdmin, prismaErrorCode } from "./Helpers";
import { createLogger } from "../../utils/logger";
import { lastSeenInVoice, voiceActivityThisYear } from "../VoiceActivity";

const log = createLogger("AdminEndPoints");

function toShopItemDto(reward: any) {
  return {
    id: reward.RewardID,
    title: reward.Title,
    description: reward.Description,
    price: reward.Price,
    image: reward.imageurl,
    stock: reward._count.RewardItem,
    nonSalePrice: reward.nonSalePrice,
    visible: reward.visible,
  };
}

/**
 * Marks one reward of a referral as given and pays the referrer, both or
 * neither. False when it was already given, also by a request at the same moment.
 */
async function payReferralReward(
  userid: string,
  refferer: string,
  column: "RegularRewarded" | "MemberRewarded",
  points: number,
  lastComment: string
): Promise<boolean> {
  return global.client.prisma.$transaction(async (tx) => {
    // The same lock, taken first, as in GiveAchievement: otherwise the first
    // payment and an award at the same moment both create the Points row.
    await tx.$queryRaw`SELECT ID FROM Members WHERE ID = ${refferer} FOR UPDATE`;
    const claimed = await tx.refferals.updateMany({
      where: { userid, refferer, [column]: null },
      data: { [column]: new Date() },
    });
    if (claimed.count === 0) return false;
    await tx.points.upsert({
      where: { userid: refferer },
      update: { TotalPoints: { increment: points }, lastComment },
      create: { userid: refferer, TotalPoints: points, lastComment },
    });
    return true;
  });
}

export function adminEndPoints(app: Express) {
  let apiPrefix = "/admin/";

  // Every route under /admin/ must use authenticateAdmin; __tests__/adminRoutes.test.ts checks it.
  app.get(
    apiPrefix + "yearOverview",
    authenticateAdmin,
    async function (req, res) {
      // Rollup + recent raw rows: raw VoiceConnected is pruned after STATS_RETENTION_DAYS.
      res.send(jsonify(await voiceActivityThisYear(global.client.prisma)));
    }
  );

  // GET admin/stats — dashboard summary cards
  app.get(apiPrefix + "stats", authenticateAdmin, async function (req, res) {
    try {
      const [totalMembers, pointsAggregate, activeShopItems, totalRedemptions] =
        await Promise.all([
          global.client.prisma.members.count(),
          global.client.prisma.pointHistory.aggregate({
            _sum: { points: true },
            where: { points: { gt: 0 } },
          }),
          global.client.prisma.reward.count({
            where: {
              visible: true,
              RewardItem: {
                some: { RedeemedBy: "" },
              },
            },
          }),
          global.client.prisma.rewardItem.count({
            where: { NOT: { RedeemedBy: "" } },
          }),
        ]);

      res.send(
        jsonify({
          totalMembers,
          totalPointsAwarded: pointsAggregate._sum.points ?? 0,
          activeShopItems,
          totalRedemptions,
        })
      );
    } catch (err) {
      log.error("Failed to fetch admin stats:", err);
      res.status(500).send("Failed to load stats");
    }
  });

  // GET admin/shopItems — list all shop items (admin auth)
  app.get(apiPrefix + "shopItems", authenticateAdmin, async function (req, res) {
    try {
      const shopItems = await global.client.prisma.reward.findMany({
        select: {
          RewardID: true,
          Title: true,
          Description: true,
          Price: true,
          imageurl: true,
          nonSalePrice: true,
          visible: true,
          _count: { select: { RewardItem: { where: { RedeemedBy: "" } } } },
        },
      });

      res.send(jsonify(shopItems.map(toShopItemDto)));
    } catch (err) {
      log.error("Failed to fetch admin shop items:", err);
      res.status(500).send("Failed to load shop items");
    }
  });

  // POST admin/shopItems — create a new shop item
  app.post(apiPrefix + "shopItems", authenticateAdmin, async function (req, res) {
    try {
      const { title, description, price, nonSalePrice, stock, image, visible } = req.body;

      if (!title || !description || price == null || !image) {
        return res.status(400).send("Missing required fields");
      }

      // One transaction: without its stock the item would stay behind, and
      // trying again would make a second one.
      const { reward, created } = await global.client.prisma.$transaction(async (tx) => {
        const reward = await tx.reward.create({
          data: {
            Title: title,
            Description: description,
            Price: price,
            nonSalePrice: nonSalePrice ?? null,
            imageurl: image,
            visible: visible ?? true,
          },
        });

        // Create empty RewardItem placeholders to represent stock
        const stockCount = stock ?? 0;
        if (stockCount <= 0) return { reward, created: 0 };
        const result = await tx.rewardItem.createMany({
          data: Array.from({ length: stockCount }, () => ({
            RewardID: reward.RewardID,
            RedemptionText: "",
            RedeemedBy: "",
          })),
        });
        return { reward, created: result.count };
      });

      res.status(201).send(jsonify(toShopItemDto({ ...reward, _count: { RewardItem: created } })));
    } catch (err) {
      log.error("Failed to create shop item:", err);
      res.status(500).send("Failed to create shop item");
    }
  });

  // PUT admin/shopItems/:id — update an existing shop item
  app.put(apiPrefix + "shopItems/:id", authenticateAdmin, async function (req, res) {
    try {
      const rewardId = parseInt(req.params.id, 10);
      const { title, description, price, nonSalePrice, image, visible } = req.body;

      const updateData: any = {};
      if (title !== undefined) updateData.Title = title;
      if (description !== undefined) updateData.Description = description;
      if (price !== undefined) updateData.Price = price;
      if (nonSalePrice !== undefined) updateData.nonSalePrice = nonSalePrice;
      if (image !== undefined) updateData.imageurl = image;
      if (visible !== undefined) updateData.visible = visible;

      const updated = await global.client.prisma.reward.update({
        where: { RewardID: rewardId },
        data: updateData,
        include: {
          _count: { select: { RewardItem: { where: { RedeemedBy: "" } } } },
        },
      });

      res.send(jsonify(toShopItemDto(updated)));
    } catch (err) {
      if (prismaErrorCode(err) === "P2025") return res.status(404).send("Shop item not found");
      log.error("Failed to update shop item:", err);
      res.status(500).send("Failed to update shop item");
    }
  });

  // POST admin/shopItems/:id/stock — add a single stock item to an existing shop item
  app.post(apiPrefix + "shopItems/:id/stock", authenticateAdmin, async function (req, res) {
    try {
      const rewardId = parseInt(req.params.id, 10);
      const { redemptionText } = req.body;

      if (!redemptionText) {
        return res.status(400).send("Missing required field: redemptionText");
      }

      // Verify the reward exists
      const reward = await global.client.prisma.reward.findUnique({
        where: { RewardID: rewardId },
        select: { RewardID: true },
      });

      if (!reward) {
        return res.status(404).send("Shop item not found");
      }

      await global.client.prisma.rewardItem.create({
        data: {
          RewardID: rewardId,
          RedemptionText: redemptionText,
          RedeemedBy: "",
        },
      });

      // Re-fetch updated stock count
      const updated = await global.client.prisma.reward.findUnique({
        where: { RewardID: rewardId },
        include: { _count: { select: { RewardItem: { where: { RedeemedBy: "" } } } } },
      });

      res.status(201).send(jsonify(toShopItemDto(updated)));
    } catch (err) {
      log.error("Failed to add stock item:", err);
      res.status(500).send("Failed to add stock item");
    }
  });

  // DELETE admin/shopItems/:id — delete a shop item
  app.delete(apiPrefix + "shopItems/:id", authenticateAdmin, async function (req, res) {
    try {
      const rewardId = parseInt(req.params.id, 10);
      await global.client.prisma.reward.delete({ where: { RewardID: rewardId } });
      res.status(204).send();
    } catch (err) {
      if (prismaErrorCode(err) === "P2025") return res.status(404).send("Shop item not found");
      log.error("Failed to delete shop item:", err);
      res.status(500).send("Failed to delete shop item");
    }
  });

  // GET admin/referrals — list all referrals with referrer and referred user info
  app.get(apiPrefix + "referrals", authenticateAdmin, async function (req, res) {
    try {
      const referrals = await global.client.prisma.refferals.findMany({
        include: {
          Members_MembersToRefferals_userid: {
            select: { DisplayName: true, avatar: true, XP: true },
          },
          Members_MembersToRefferals_refferer: {
            select: { DisplayName: true, avatar: true },
          },
        },
        orderBy: { CreatedTimestamp: "desc" } as any,
      });

      const result = referrals.map((r) => {
        const xp = r.Members_MembersToRefferals_userid?.XP ?? null;
        const userLevel = xp !== null ? Math.floor(0.2 * Math.sqrt(xp)) : null;
        return {
          userId: r.userid,
          userDisplayName: r.Members_MembersToRefferals_userid?.DisplayName ?? r.userid,
          userAvatar: r.Members_MembersToRefferals_userid?.avatar ?? null,
          userLevel,
          referrerId: r.refferer,
          referrerDisplayName: r.Members_MembersToRefferals_refferer?.DisplayName ?? r.refferer,
          referrerAvatar: r.Members_MembersToRefferals_refferer?.avatar ?? null,
          createdTimestamp: r.CreatedTimestamp,
          isValid: r.IsValid,
          regularRewarded: r.RegularRewarded,
          memberRewarded: r.MemberRewarded,
        };
      });

      res.send(jsonify(result));
    } catch (err) {
      log.error("Failed to fetch referrals:", err);
      res.status(500).send("Failed to load referrals");
    }
  });

  // POST admin/referrals/:userId/:referrerId/validate — mark referral as valid
  app.post(apiPrefix + "referrals/:userId/:referrerId/validate", authenticateAdmin, async function (req, res) {
    try {
      const { userId, referrerId } = req.params;
      await global.client.prisma.refferals.update({
        where: { userid_refferer: { userid: userId, refferer: referrerId } },
        data: { IsValid: new Date() },
      });
      res.status(200).send(jsonify({ success: true }));
    } catch (err) {
      if (prismaErrorCode(err) === "P2025") return res.status(404).send("Referral not found");
      log.error("Failed to validate referral:", err);
      res.status(500).send("Failed to validate referral");
    }
  });

  // POST admin/referrals/:userId/:referrerId/reward-regular — give regular reward points to referrer
  app.post(apiPrefix + "referrals/:userId/:referrerId/reward-regular", authenticateAdmin, async function (req, res) {
    try {
      const { userId, referrerId } = req.params;
      const pointsToAward = 50;

      const referral = await global.client.prisma.refferals.findUnique({
        where: { userid_refferer: { userid: userId, refferer: referrerId } },
      });
      if (!referral) return res.status(404).send("Referral not found");
      if (!referral.IsValid) return res.status(400).send("Referral has not been validated yet");
      if (referral.RegularRewarded) return res.status(400).send("Regular reward already given");

      const paid = await payReferralReward(userId, referrerId, "RegularRewarded", pointsToAward, "Referral regular reward");
      if (!paid) return res.status(400).send("Regular reward already given");

      res.status(200).send(jsonify({ success: true, pointsAwarded: pointsToAward }));
    } catch (err) {
      log.error("Failed to give regular reward:", err);
      res.status(500).send("Failed to give regular reward");
    }
  });

  // POST admin/referrals/:userId/:referrerId/reward-member — give member reward points to referrer and referred user
  app.post(apiPrefix + "referrals/:userId/:referrerId/reward-member", authenticateAdmin, async function (req, res) {
    try {
      const { userId, referrerId } = req.params;
      const pointsToAward = 100;

      const referral = await global.client.prisma.refferals.findUnique({
        where: { userid_refferer: { userid: userId, refferer: referrerId } },
      });
      if (!referral) return res.status(404).send("Referral not found");
      if (!referral.IsValid) return res.status(400).send("Referral has not been validated yet");
      if (referral.MemberRewarded) return res.status(400).send("Member reward already given");

      const paid = await payReferralReward(userId, referrerId, "MemberRewarded", pointsToAward, "Referral member reward");
      if (!paid) return res.status(400).send("Member reward already given");

      res.status(200).send(jsonify({ success: true, pointsAwarded: pointsToAward }));
    } catch (err) {
      log.error("Failed to give member reward:", err);
      res.status(500).send("Failed to give member reward");
    }
  });

  // GET admin/members — list all members with stats
  app.get(apiPrefix + "members", authenticateAdmin, async function (req, res) {
    try {
      // Raw VoiceConnected is pruned after STATS_RETENTION_DAYS; this also
      // reads the daily rollup, so members idle longer keep their last seen.
      const [lastSeen, members] = await Promise.all([
        lastSeenInVoice(global.client.prisma),
        global.client.prisma.members.findMany({
          select: {
            ID: true,
            DisplayName: true,
            avatar: true,
            Points: {
              select: { TotalPoints: true },
            },
            PointHistory: {
              orderBy: { TimeStamp: "asc" } as any,
              take: 1,
              select: { TimeStamp: true },
            },
          },
        }),
      ]);

      const result = members.map((m) => ({
        userid: m.ID,
        username: m.DisplayName ?? m.ID,
        avatar: m.avatar ?? "",
        points: m.Points?.TotalPoints ?? 0,
        lastSeen: lastSeen.get(m.ID) ?? null,
        joinDate: m.PointHistory[0]?.TimeStamp ?? null,
      }));

      res.send(jsonify(result));
    } catch (err) {
      log.error("Failed to fetch admin members:", err);
      res.status(500).send("Failed to load members");
    }
  });

}
