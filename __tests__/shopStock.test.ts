import { test } from "node:test";
import assert from "node:assert/strict";
import StoreHandler from "../interactionHandlers/commands/store";
import { getStoreString } from "../components/ai/memberTools";
import { adminEndPoints } from "../modules/ApiFunctions/AdminEndPoints";
import { shopEndPoints } from "../modules/ApiFunctions/ShopEndPoints";

const UNSOLD_COUNT = { select: { RewardItem: { where: { RedeemedBy: "" } } } };

const REWARD = {
  RewardID: 5,
  Title: "Game",
  Description: "A game",
  Price: 100,
  imageurl: "game.png",
  nonSalePrice: null,
  visible: true,
};

/** One reward with the given RedeemedBy values. Like Prisma, `_count` is only there when asked for. */
function fakePrisma(redeemedBy: string[]) {
  const items = [...redeemedBy];
  const read = (args: any) => {
    const fields = args.include ?? args.select ?? {};
    assert.equal(fields.RewardItem, undefined, "stock must be counted by the database, not by loading the items");
    if (!fields._count) return { ...REWARD };
    assert.deepEqual(fields._count, UNSOLD_COUNT);
    return { ...REWARD, _count: { RewardItem: items.filter((by) => by === "").length } };
  };
  return {
    reward: {
      findMany: async (args: any) => [read(args)],
      findUnique: async (args: any) => (args.where.RewardID === REWARD.RewardID ? read(args) : null),
      update: async (args: any) => read(args),
      create: async (args: any) => read(args),
    },
    rewardItem: {
      create: async ({ data }: any) => void items.push(data.RedeemedBy),
      createMany: async ({ data }: any) => {
        items.push(...data.map((item: any) => item.RedeemedBy));
        return { count: data.length };
      },
    },
  };
}

/** Calls a route's own handler, without the auth middleware in front of it. */
async function call(register: (app: any) => void, route: string, req: object = {}) {
  const routes = new Map<string, Function>();
  const add = (method: string) => (path: string, ...handlers: Function[]) => routes.set(`${method} ${path}`, handlers[handlers.length - 1]);
  register({ get: add("GET"), post: add("POST"), put: add("PUT"), delete: add("DELETE") });
  const reply = { status: 200, body: undefined as any };
  const res = {
    status: (code: number) => ((reply.status = code), res),
    send: (body: any) => ((reply.body = body), res),
  };
  await routes.get(route)!({ params: {}, body: {}, ...req }, res);
  try {
    reply.body = JSON.parse(reply.body);
  } catch {
    // Plain-text error message.
  }
  return reply;
}

async function withPrisma(redeemedBy: string[], run: () => Promise<void>) {
  const before = (global as any).client;
  const prisma = fakePrisma(redeemedBy);
  (global as any).client = { prisma: { ...prisma, $transaction: async (fn: (tx: unknown) => unknown) => fn(prisma) } };
  try {
    await run();
  } finally {
    (global as any).client = before;
  }
}

const dto = (stock: number) => ({
  id: 5,
  title: "Game",
  description: "A game",
  price: 100,
  image: "game.png",
  stock,
  nonSalePrice: null,
});

test("shop endpoints report the count of unsold items as stock", async () => {
  await withPrisma(["", "123", ""], async () => {
    assert.deepEqual((await call(shopEndPoints, "GET /members/shopItems")).body, [dto(2)]);
    assert.deepEqual((await call(adminEndPoints, "GET /admin/shopItems")).body, [{ ...dto(2), visible: true }]);
    const updated = await call(adminEndPoints, "PUT /admin/shopItems/:id", { params: { id: "5" }, body: { title: "Game" } });
    assert.deepEqual(updated.body, { ...dto(2), visible: true });
  });
});

test("adding stock returns the new count, and 404 for an unknown item", async () => {
  await withPrisma([""], async () => {
    const add = (id: string) =>
      call(adminEndPoints, "POST /admin/shopItems/:id/stock", { params: { id }, body: { redemptionText: "KEY" } });
    assert.deepEqual(await add("5"), { status: 201, body: { ...dto(2), visible: true } });
    assert.deepEqual(await add("6"), { status: 404, body: "Shop item not found" });
  });
});

test("creating an item returns the stock it was created with", async () => {
  const body = { title: "Game", description: "A game", price: 100, image: "game.png" };
  await withPrisma([], async () => {
    const withStock = await call(adminEndPoints, "POST /admin/shopItems", { body: { ...body, stock: 3 } });
    assert.deepEqual(withStock, { status: 201, body: { ...dto(3), visible: true } });
    const withoutStock = await call(adminEndPoints, "POST /admin/shopItems", { body });
    assert.deepEqual(withoutStock, { status: 201, body: { ...dto(0), visible: true } });
  });
});

test("/store and the AI store list use the filtered count", async () => {
  const showStore = async () => {
    let message: any;
    const user = { username: "kraken_fan", displayAvatarURL: () => "https://cdn.discordapp.com/embed/avatars/0.png" };
    await new StoreHandler().execute({ user, reply: async (m: any) => void (message = m) } as any);
    return message.embeds[0].toJSON();
  };
  await withPrisma(["", "123", ""], async () => {
    assert.match((await showStore()).fields[0].value, /2 in stock/);
    assert.match(await getStoreString(), /Game - Price: 100 palm trees/);
  });
  await withPrisma(["123"], async () => {
    assert.match((await showStore()).description, /sold out/);
    assert.match(await getStoreString(), /Game - Out of stock/);
  });
});
