import "./helpers/env";
import { afterEach, mock, test } from "node:test";
import assert from "node:assert/strict";
import { send, withHandlers } from "./helpers/bot";
import { componentsOf } from "./helpers/discord";
import { settle, withEnv } from "./helpers/env";
import { HOUR, NOW, inHours, raidWorld } from "./helpers/raids";
import { IslanderModule } from "../islander/IslanderModule";
import { CombatModule } from "../islander/CombatModule";
import { BUILDING_LINES, UNITS, levelStats, lineByKey } from "../islander/data/balance";

afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
});

interface IslandSeed {
  /** Building levels; the Town Center is level 1 unless given. */
  buildings?: Record<string, number>;
  units?: Record<string, number>;
  Wood?: number;
  Stone?: number;
  Food?: number;
  Currency?: number;
  Population?: number;
  ShieldUntil?: Date;
  RaidCooldown?: Date;
  wallHP?: number;
}

async function game() {
  (IslanderModule as any).buildingIdByKey = null;
  const w = withHandlers(raidWorld());
  const ids = await IslanderModule.ensureDefinitions();
  const t = w.db.tables;
  // The real one keeps a timer running until the building is done.
  const announced = mock.method(IslanderModule, "scheduleBuildComplete", () => {});
  return {
    ...w,
    announced,
    settle(ID: string, { buildings = {}, units = {}, wallHP, ...rest }: IslandSeed = {}) {
      w.db.add("i_Island", { ID, Wood: 0, Stone: 0, Food: 1000, Currency: 0, Population: 0, LastTick: NOW, ...rest });
      for (const [key, level] of Object.entries({ towncenter: 1, ...buildings })) {
        const full = key === "walls" ? levelStats(lineByKey(key)!, level).attr : 0;
        w.db.add("i_Building_Island", { BuildingID: ids.get(key), IslandID: ID, level, wallHP: key === "walls" ? wallHP ?? full : 0 });
      }
      for (const [key, count] of Object.entries(units)) {
        const { name } = UNITS.find((u) => u.key === key)!;
        w.db.add("i_Unit_Island", { IslandID: ID, UnitID: t.i_Unit.find((u) => u.Name === name)!.ID, count });
      }
    },
    row: (ID: string) => t.i_Island.find((i) => i.ID === ID)!,
    building: (ID: string, key: string) => t.i_Building_Island.find((b) => b.IslandID === ID && b.BuildingID === ids.get(key)),
    count: (ID: string, key: string) => {
      const { name } = UNITS.find((u) => u.key === key)!;
      const unit = t.i_Unit.find((u) => u.Name === name)!.ID;
      return t.i_Unit_Island.find((u) => u.IslandID === ID && u.UnitID === unit)?.count ?? 0;
    },
    later: (hours: number) => mock.timers.setTime(Date.now() + hours * HOUR),
  };
}

const resources = (row: any) => [row.Wood, row.Stone, row.Food, row.Currency];
/** No luck: the ±10% on the power ratio is zero. */
const noLuck = () => void mock.method(Math, "random", () => 0.5);

// --- the island over time ------------------------------------------------------------

test("a new island starts with a campfire and the starting resources, once", async () => {
  const w = await game();
  await Promise.all([IslanderModule.prepare("m1"), IslanderModule.prepare("m1")]);
  await IslanderModule.prepare("m1");
  assert.deepEqual(resources(w.row("m1")), [300, 300, 300, 50]);
  assert.equal(w.row("m1").Population, 5);
  assert.equal(w.building("m1", "towncenter")!.level, 1);
  assert.equal(w.db.tables.i_Building_Island.length, 1);
});

test("buildings produce while you are away, up to the storage cap; coins have no cap", async () => {
  const w = await game();
  w.settle("m1", { buildings: { towncenter: 8, wood: 1, stone: 2, food: 1, trade: 1 }, Food: 0 });
  w.later(10);
  await IslanderModule.prepare("m1");
  const stone = levelStats(lineByKey("stone")!, 2).attr * 10;
  assert.deepEqual(resources(w.row("m1")), [550, stone, 600, 200]);

  w.later(1000);
  const { cap } = await IslanderModule.getIslandView("m1");
  assert.equal(cap, 500 + 8 * 500);
  assert.deepEqual(resources(w.row("m1")), [cap, cap, cap, 200 + 20 * 1000]);
});

test("a warehouse raises the cap", async () => {
  const w = await game();
  w.settle("m1", { buildings: { warehouse: 1 } });
  assert.equal((await IslanderModule.getIslandView("m1")).cap, 1000 + 1500);
});

test("a fed population grows to the housing cap; upkeep eats food", async () => {
  const w = await game();
  w.settle("m1", { buildings: { housing: 1 }, Population: 10, Food: 1000 });
  w.later(10);
  await IslanderModule.prepare("m1");
  assert.equal(w.row("m1").Food, 950);
  assert.equal(w.row("m1").Population, 13);
  w.later(100);
  await IslanderModule.prepare("m1");
  assert.equal(w.row("m1").Population, 15);
});

test("starvation shrinks the population gradually, and the army that no longer fits", async () => {
  const w = await game();
  w.settle("m1", { buildings: { towncenter: 5, housing: 5, army: 3 }, units: { raider: 10, soldier: 20 }, Population: 30, Food: 0 });
  w.later(10);
  const island = await IslanderModule.prepare("m1");
  assert.equal(w.row("m1").Food, 0);
  assert.equal(w.row("m1").Population, Math.floor(30 * 0.95 ** 10));
  assert.deepEqual([w.count("m1", "raider"), w.count("m1", "soldier")], [0, 17], "the weakest go first");
  assert.equal(island.starvedUnits, 13);
});

test("looking at the island often doesn't change what it makes", { todo: "applyTick rounds per visit: production under half a unit is lost, population always gains one" }, async () => {
  const w = await game();
  for (const id of ["m1", "m2"]) w.settle(id, { buildings: { wood: 1, housing: 1 }, Population: 5 });
  for (let i = 0; i < 180; i++) {
    w.later(20 / 3600);
    await IslanderModule.prepare("m1");
  }
  await IslanderModule.prepare("m2");
  assert.ok(Math.abs(w.row("m1").Wood - w.row("m2").Wood) <= 2, `${w.row("m1").Wood} instead of ${w.row("m2").Wood} wood`);
  assert.ok(Math.abs(w.row("m1").Population - w.row("m2").Population) <= 1);
});

// --- building --------------------------------------------------------------------------

test("a building costs resources, takes time, then starts working", async () => {
  const w = await game();
  w.settle("m1", { Wood: 100, Stone: 100 });
  const res = await IslanderModule.startBuild("m1", "wood");
  assert.ok(res.ok, res.message);
  assert.deepEqual(resources(w.row("m1")).slice(0, 2), [60, 80]);
  assert.deepEqual(w.building("m1", "wood")!.upgradeReady, new Date(NOW.getTime() + 30_000));
  assert.equal((await IslanderModule.getIslandView("m1")).production.Wood, 0);
  w.later(1 / 60);
  assert.equal((await IslanderModule.getIslandView("m1")).production.Wood, 55);
});

test("what can't be built is refused and costs nothing", async () => {
  const w = await game();
  w.settle("m1", { buildings: { towncenter: 2, food: 1 }, Wood: 100, Stone: 25 });
  const refused = async (key: string, why: RegExp) => assert.match((await IslanderModule.startBuild("m1", key)).message, why);
  await refused("towncenter", /can't be built/);
  await refused("castle in the sky", /can't be built/);
  await refused("food", /already have/);
  await refused("housing", /Requires Town Center level 3/);
  await refused("warehouse", /need 15 🪨 more/);
  await IslanderModule.startBuild("m1", "wood");
  await refused("stone", /already building/);
  assert.deepEqual(resources(w.row("m1")).slice(0, 2), [60, 5]);
  assert.equal(w.building("m1", "stone"), undefined);
});

test("an upgrade needs the Town Center to be as high, keeps working meanwhile, then counts", async () => {
  const w = await game();
  w.settle("m1", { buildings: { towncenter: 2, wood: 1, stone: 2 }, Wood: 1000, Stone: 1000 });
  assert.match((await IslanderModule.startUpgrade("m1", "stone")).message, /Requires Town Center level 3/);
  assert.match((await IslanderModule.startUpgrade("m1", "trade")).message, /haven't built/);
  assert.ok((await IslanderModule.startUpgrade("m1", "wood")).ok);
  assert.match((await IslanderModule.startUpgrade("m1", "towncenter")).message, /already building/);
  assert.equal((await IslanderModule.getIslandView("m1")).production.Wood, 55);
  w.later(1);
  assert.equal((await IslanderModule.getIslandView("m1")).production.Wood, 74);
  assert.deepEqual([w.building("m1", "wood")!.level, w.building("m1", "wood")!.upgrading], [2, null]);
});

test("nothing goes past its maximum level", async () => {
  const w = await game();
  w.settle("m1", { buildings: { towncenter: 30, keep: 15 }, Wood: 9000, Stone: 9000 });
  for (const key of ["towncenter", "keep"]) assert.match((await IslanderModule.startUpgrade("m1", key)).message, /max level/);
});

test("the Academy shortens building, by half at most", async () => {
  const w = await game();
  w.settle("m1", { buildings: { towncenter: 10, knowledge: 10 }, Wood: 1000, Stone: 1000 });
  await IslanderModule.startBuild("m1", "warehouse");
  assert.deepEqual(w.building("m1", "warehouse")!.upgradeReady, new Date(NOW.getTime() + 54_000));
});

test("rushing charges by the time left and finishes the build", async () => {
  const w = await game();
  w.settle("m1", { Wood: 1000, Stone: 1000, Food: 1000, Currency: 20 });
  assert.match((await IslanderModule.rush("m1")).message, /Nothing is being built/);
  await IslanderModule.startUpgrade("m1", "towncenter"); // 180 s, so 30 coins
  assert.match((await IslanderModule.rush("m1")).message, /costs 30/);
  w.later(100 / 3600);
  assert.match((await IslanderModule.rush("m1")).message, /Rushed for 14/);
  assert.equal(w.row("m1").Currency, 6);
  assert.equal(w.building("m1", "towncenter")!.level, 2);
});

test("two clicks at once can't spend the same resources twice", async () => {
  const w = await game();
  w.settle("m1", { buildings: { towncenter: 3 }, Wood: 60, Stone: 60 });
  await Promise.all([IslanderModule.startBuild("m1", "wood"), IslanderModule.startBuild("m1", "food")]);
  const { Wood, Stone } = w.row("m1");
  assert.ok(Wood >= 0 && Stone >= 0);
  assert.equal(["wood", "food"].filter((k) => w.building("m1", k)).length, 1);
});

test("members who want it get a DM when the building is done", async () => {
  const w = await game();
  w.announced.mock.restore();
  mock.timers.reset();
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  for (const [id, level] of [["m1", 2], ["m2", 0]] as const) {
    w.db.tables.Members.find((m) => m.ID === id)!.NotifyLevel = level;
    w.settle(id, { Wood: 100, Stone: 100 });
    await IslanderModule.startBuild(id, "wood");
  }
  mock.timers.tick(30_000);
  await settle();
  assert.match(w.dmsTo("m1")[0], /Woodcutter\*\* has finished/);
  assert.deepEqual(w.dmsTo("m2"), []);
});

// --- the army ------------------------------------------------------------------------------

test("training is bounded by buildings, camp size, population and resources", async () => {
  const w = await game();
  w.settle("m1", { buildings: { towncenter: 3, housing: 3, army: 1 }, units: { raider: 5 }, Wood: 300, Food: 1000, Population: 23 });
  const refused = async (key: string, n: number, why: RegExp) => assert.match((await IslanderModule.trainUnit("m1", key, n)).message, why);
  await refused("soldier", 1, /requires Army Camp \(Lv 3\)/);
  await refused("longboat", 1, /requires Dock/);
  await refused("raider", 26, /train 25 more/);
  await refused("raider", 19, /Need 19 free population — you have 18/);
  await refused("raider", 0, /1 or more/);
  await refused("dragon", 1, /Unknown/);
  w.row("m1").Wood = 100;
  await refused("raider", 10, /need 50 🪵 more/);
  assert.equal(w.count("m1", "raider"), 5);
  assert.ok((await IslanderModule.trainUnit("m1", "raider", 6)).ok);
  assert.equal(w.count("m1", "raider"), 11);
  assert.deepEqual([w.row("m1").Wood, w.row("m1").Food], [10, 880]);
});

test("broken walls are repaired for stone", async () => {
  const w = await game();
  w.settle("m1", { buildings: { towncenter: 3, walls: 1 }, wallHP: 100, Stone: 99 });
  assert.match((await IslanderModule.repairWalls("m1")).message, /costs 100/);
  w.row("m1").Stone = 150;
  assert.ok((await IslanderModule.repairWalls("m1")).ok);
  assert.deepEqual([w.building("m1", "walls")!.wallHP, w.row("m1").Stone], [500, 50]);
  assert.match((await IslanderModule.repairWalls("m1")).message, /full strength/);
});

// --- raiding -------------------------------------------------------------------------------

const RAIDER: IslandSeed = { buildings: { towncenter: 6, housing: 10, naval: 1, army: 1, warehouse: 5 }, units: { raider: 20, longboat: 2 }, Population: 100 };
const VICTIM: IslandSeed = { buildings: { towncenter: 6, warehouse: 1 }, Wood: 1000, Stone: 500, Food: 100, Currency: 200 };
const raid = (from: string, to: string) => CombatModule.resolveRaid(from, to, `Name ${from}`, `Name ${to}`);

test("a won raid moves a fifth of the loot, shields the victim and rests the raiders", async () => {
  const w = await game();
  noLuck();
  w.settle("m1", RAIDER);
  w.settle("m2", VICTIM);
  w.db.tables.Members.find((m) => m.ID === "m2")!.NotifyLevel = 2;
  const { ok, report } = await raid("m1", "m2");
  await settle();
  assert.ok(ok && report!.win);
  assert.deepEqual(report!.loot, { Wood: 200, Stone: 100, Food: 20, Currency: 40 });
  assert.deepEqual(resources(w.row("m2")), [800, 400, 80, 160]);
  assert.deepEqual(resources(w.row("m1")), [200, 100, 1020, 40]);
  assert.deepEqual(w.row("m2").ShieldUntil, inHours(8));
  assert.deepEqual(w.row("m1").RaidCooldown, inHours(4 * 0.98));
  // An undefended island still costs the attacker the minimum of 15%.
  assert.deepEqual([w.count("m1", "raider"), w.count("m1", "longboat")], [17, 2]);
  assert.match(w.dmsTo("m2")[0], /raided\*\* by \*\*Name m1/);
  assert.equal(w.db.tables.i_Raid.length, 1);
});

test("a lost raid takes nothing and leaves the defender unshielded", async () => {
  const w = await game();
  noLuck();
  w.settle("m1", RAIDER);
  w.settle("m2", { ...VICTIM, buildings: { ...VICTIM.buildings, army: 5, walls: 6, towers: 5 }, units: { soldier: 100 }, Population: 100 });
  const { report } = await raid("m1", "m2");
  assert.equal(report!.win, false);
  assert.deepEqual(resources(w.row("m2")), [1000, 500, 100, 200]);
  assert.equal(w.row("m2").ShieldUntil ?? null, null);
  assert.ok(w.count("m1", "raider") < 10, "the loser bleeds more");
  assert.ok(w.count("m2", "soldier") > 75);
  assert.ok(w.building("m2", "walls")!.wallHP < 3000);
});

test("the vault protects a share, and at least a fixed amount", async () => {
  const w = await game();
  noLuck();
  w.settle("m1", { ...RAIDER, buildings: { ...RAIDER.buildings, towncenter: 15 } });
  w.settle("m2", { buildings: { towncenter: 15, keep: 1, warehouse: 10 }, Wood: 3000, Stone: 1900, Food: 0 });
  const { report } = await raid("m1", "m2");
  assert.deepEqual(report!.loot, { Wood: 200, Stone: 0, Food: 0, Currency: 0 });
});

test("survivors only carry off what they can", async () => {
  const w = await game();
  noLuck();
  w.settle("m1", { ...RAIDER, units: { longboat: 1 } });
  w.settle("m2", { ...VICTIM, Currency: 1000, Wood: 1000 });
  const { report } = await raid("m1", "m2");
  assert.deepEqual(report!.loot, { Wood: 100, Stone: 0, Food: 0, Currency: 200 });
});

test("raids that aren't allowed change nothing", async () => {
  const cases: [string, IslandSeed, IslandSeed, RegExp][] = [
    ["resting", { ...RAIDER, RaidCooldown: inHours(1) }, VICTIM, /still resting/],
    ["no dock", { ...RAIDER, buildings: { towncenter: 6, army: 1 } }, VICTIM, /need a Dock/],
    ["no army", { ...RAIDER, units: {} }, VICTIM, /no units/],
    ["no ship", { ...RAIDER, units: { raider: 5 } }, VICTIM, /at least one ship/],
    ["new player", RAIDER, { ...VICTIM, buildings: { towncenter: 4 } }, /new-player protection/],
    ["shielded", RAIDER, { ...VICTIM, ShieldUntil: inHours(1) }, /is shielded/],
    ["too strong", RAIDER, { ...VICTIM, buildings: { towncenter: 12 } }, /out of range/],
  ];
  for (const [name, attacker, defender, why] of cases) {
    const w = await game();
    w.settle("m1", attacker);
    w.settle("m2", defender);
    const { ok, message } = await raid("m1", "m2");
    assert.ok(!ok, name);
    assert.match(message, why);
    assert.deepEqual(resources(w.row("m2")), [1000, 500, 100, 200], name);
    assert.deepEqual(w.db.tables.i_Raid, []);
    mock.restoreAll();
  }
  await game();
  assert.match((await raid("m1", "m1")).message, /your own island/);
});

test("the same island can be raided again a day after a win, six hours after a loss", async () => {
  const w = await game();
  noLuck();
  w.settle("m1", { ...RAIDER, Food: 4000 });
  for (const id of ["m2", "m3"]) w.settle(id, VICTIM);
  w.db.add("i_Raid",
    { AttackerID: "m1", DefenderID: "m2", AttackerWon: true, Report: "{}", TimeStamp: NOW },
    { AttackerID: "m1", DefenderID: "m3", AttackerWon: false, Report: "{}", TimeStamp: NOW });
  const found = async () => (await IslanderModule.findRaidTarget("m1"))?.id ?? null;
  assert.match((await raid("m1", "m2")).message, /recently/);
  assert.match((await raid("m1", "m3")).message, /recently/);
  assert.equal(await found(), null);
  w.later(7);
  assert.match((await raid("m1", "m2")).message, /recently/);
  assert.equal(await found(), "m3");
  w.later(18);
  assert.ok((await raid("m1", "m2")).ok);
});

test("Find target only offers islands that can be raided", async () => {
  const w = await game();
  w.settle("m1", RAIDER);
  w.settle("m2", { ...VICTIM, buildings: { towncenter: 4 } });
  w.settle("m3", { ...VICTIM, ShieldUntil: inHours(1) });
  w.settle("m4", { ...VICTIM, buildings: { towncenter: 12 } });
  assert.equal(await IslanderModule.findRaidTarget("m1"), null);
  w.settle("m5", { ...VICTIM, ShieldUntil: inHours(-1) });
  assert.deepEqual(await IslanderModule.findRaidTarget("m1"), { id: "m5" });
});

test("scouting costs coins and reports roughly what is there", async () => {
  const w = await game();
  noLuck();
  w.settle("m1", { Currency: 60 });
  w.settle("m2", { ...VICTIM, buildings: { towncenter: 6, walls: 1, towers: 2 }, units: { soldier: 10 }, Population: 10 });
  const scout = () => CombatModule.scout("m1", "m2", "A", "B");
  const { intel } = await scout();
  assert.deepEqual(intel, { name: "B", tcLevel: 6, estArmy: 10, estAttack: 120, wallHP: 500, towerLevel: 2 });
  assert.equal(w.row("m1").Currency, 10);
  assert.match((await scout()).message, /costs 50/);
  assert.match((await CombatModule.scout("m1", "m1", "A", "A")).message, /your own/);
});

// --- leaderboard and points ------------------------------------------------------------------

test("the leaderboard ranks by strength and shows where you are", async () => {
  const w = await game();
  w.settle("m1", {});
  w.settle("m2", { buildings: { towncenter: 5 } });
  w.settle("m3", { buildings: { towncenter: 5 }, units: { soldier: 10 }, Population: 10 });
  const { top, viewer } = await IslanderModule.leaderboard(2, "m1");
  assert.deepEqual(top.map((e) => e.id), ["m3", "m2"]);
  assert.deepEqual([viewer!.rank, viewer!.total], [3, 3]);
  const i = await send("button", { user: "m1", customId: "islander_leaderboard_m2" });
  assert.match(i.shown(), /Player3[\s\S]*Player2/);
});

test("points can only be exchanged when enabled, up to 100 a day", async () => {
  const w = await game();
  w.settle("m1", {});
  w.db.add("Points", { userid: "m1", TotalPoints: 130 });
  const points = () => w.db.tables.Points[0].TotalPoints;
  assert.match((await IslanderModule.exchangePoints("m1", 10)).message, /disabled/);
  assert.equal(points(), 130);
  await withEnv({ ISLANDER_POINTS_EXCHANGE: "true" }, async () => {
    assert.match((await IslanderModule.exchangePoints("m1", 131)).message, /only have 130/);
    assert.match((await IslanderModule.exchangePoints("m1", 101)).message, /cap is 100/);
    assert.ok((await IslanderModule.exchangePoints("m1", 60)).ok);
    assert.deepEqual([points(), w.row("m1").Currency], [70, 600]);
    assert.match((await IslanderModule.exchangePoints("m1", 41)).message, /40 more today/);
    assert.equal(w.db.tables.PointHistory[0].points, -60);
    w.later(48);
    assert.ok((await IslanderModule.exchangePoints("m1", 70)).ok, "a new day");
    assert.equal(points(), 0);
  });
});

test("milestones pay points once, and only when enabled", async () => {
  const w = await game();
  w.settle("m1", { buildings: { towncenter: 10 } });
  await IslanderModule.getIslandView("m1");
  assert.equal(w.db.tables.Points.length, 0);
  await withEnv({ ISLANDER_AWARD_POINTS: "true" }, async () => {
    await IslanderModule.getIslandView("m1");
    await IslanderModule.getIslandView("m1");
  });
  assert.equal(w.db.tables.Points[0].TotalPoints, 25 + 75);
});

// --- through Discord -----------------------------------------------------------------------------

test("/island draws your island, and only you get the buttons that change it", async () => {
  const w = await game();
  w.settle("m1", { buildings: { towncenter: 6, naval: 1 } });
  const show = (user: string) =>
    send("command", { user, commandName: "island", options: { member: w.client.users.cache.get("m1") } });
  const ids = (i: any) => componentsOf(i.answers[0]).filter((c) => !c.disabled).map((c) => c.custom_id);
  const own = ids(await show("m1"));
  assert.ok(own.includes("islander_build_m1") && own.includes("islander_upgrade_m1"));
  const other = ids(await show("m2"));
  assert.ok(!other.some((id) => /build|upgrade|train|rush/.test(id)), other.join());
  assert.ok(other.includes("islander_raid_m1"));
});

test("other people's buttons, menus and forms are refused", async () => {
  const w = await game();
  w.settle("m1", { Wood: 1000, Stone: 1000, buildings: { towncenter: 3, army: 1 }, Population: 5 });
  const attempts = [
    ...["build", "upgrade", "train", "rush", "repair", "find", "exchange"].map((a) => send("button", { user: "m2", customId: `islander_${a}_m1` })),
    send("select", { user: "m2", customId: "islander_buildpick_m1", values: ["wood"] }),
    send("modal", { user: "m2", customId: "islander_trainqty_m1_raider", fields: { qty: "1" } }),
  ];
  for (const i of await Promise.all(attempts)) assert.equal(i.shown(), "That's not your island.");
  assert.equal(w.row("m1").Wood, 1000);
});

test("building and training from the menus", async () => {
  const w = await game();
  w.settle("m1", { Wood: 1000, Stone: 1000, buildings: { towncenter: 3, army: 1 }, Population: 5 });
  const menu = await send("button", { user: "m1", customId: "islander_build_m1" });
  const values = componentsOf(menu.answers[0])[0].options.map((o: any) => o.value);
  assert.deepEqual(values.sort(), BUILDING_LINES.filter((l) => l.unlockTC >= 1 && l.unlockTC <= 3 && l.key !== "army").map((l) => l.key).sort());
  assert.match((await send("select", { user: "m1", customId: "islander_buildpick_m1", values: ["wood"] })).shown(), /Building \*\*Woodcutter/);

  const form = await send("select", { user: "m1", customId: "islander_trainpick_m1", values: ["raider"] });
  assert.equal(form.modal.custom_id, "islander_trainqty_m1_raider");
  const train = (qty: string) => send("modal", { user: "m1", customId: form.modal.custom_id, fields: { qty } });
  assert.match((await train("lots")).shown(), /whole number/);
  assert.match((await train("2")).shown(), /Trained \*\*2× Raider/);
  assert.equal(w.count("m1", "raider"), 2);
});
