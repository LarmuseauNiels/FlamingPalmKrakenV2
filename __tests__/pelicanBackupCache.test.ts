import { mock, test } from "node:test";
import assert from "node:assert/strict";
import axios from "axios";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const pelican = require("../modules/PelicanStatusMonitor");

const { BackupCache } = pelican;
const TTL_MS: number = pelican.BACKUP_CACHE_TTL_MS;
const backup = (bytes: number) => ({ completedAt: new Date(0), bytes });
const failure = async () => {
  throw new Error("panel down");
};

test("a backup, or having none, is cached for the TTL", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  for (const answer of [backup(1), null]) {
    const cache = new BackupCache();
    const load = mock.fn(async () => answer);
    assert.equal(await cache.get("a", load), answer);
    t.mock.timers.tick(TTL_MS - 1);
    assert.equal(await cache.get("a", load), answer);
    assert.equal(load.mock.callCount(), 1);
    t.mock.timers.tick(1);
    await cache.get("a", load);
    assert.equal(load.mock.callCount(), 2);
  }
});

test("a failure isn't cached, and keeps the last known backup", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const cache = new BackupCache();
  assert.equal(await cache.get("a", failure), null);
  assert.deepEqual(await cache.get("a", async () => backup(1)), backup(1), "asked again right away");

  t.mock.timers.tick(TTL_MS);
  assert.deepEqual(await cache.get("a", failure), backup(1));
  assert.deepEqual(await cache.get("a", async () => backup(2)), backup(2), "asked again right away");
});

test("concurrent callers share one request per server", async () => {
  const cache = new BackupCache();
  let finish = (_: unknown) => {};
  const load = mock.fn(() => new Promise((resolve) => (finish = resolve)));
  const both = [cache.get("a", load), cache.get("a", load)];
  const other = cache.get("b", async () => backup(2));
  finish(backup(1));
  assert.deepEqual(await Promise.all(both), [backup(1), backup(1)]);
  assert.deepEqual(await other, backup(2));
  assert.equal(load.mock.callCount(), 1);
});

test("removed servers are dropped, also when their request is still running", async () => {
  const cache = new BackupCache();
  await cache.get("kept", async () => backup(1));
  let finish = (_: unknown) => {};
  const running = cache.get("removed", () => new Promise((resolve) => (finish = resolve)));
  cache.retainOnly(["kept"]);
  finish(backup(2));
  await running;
  assert.equal(cache.size, 1);
});

test("the snapshot reuses the cached backup but shows its current age", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.UTC(2026, 0, 1, 12) });
  const saved = { url: process.env.PELICAN_URL, key: process.env.PELICAN_API_KEY };
  process.env.PELICAN_URL = "http://pelican.invalid/";
  process.env.PELICAN_API_KEY = "test";
  t.after(() => {
    for (const [name, value] of [["PELICAN_URL", saved.url], ["PELICAN_API_KEY", saved.key]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  let backupRequests = 0;
  t.mock.method(axios, "get", async (url: string) => {
    if (url.endsWith("/backups")) {
      backupRequests++;
      const attributes = { is_successful: true, completed_at: "2026-01-01T11:55:00Z", bytes: 5 * 1024 * 1024 };
      return { data: { data: [{ attributes }] } };
    }
    if (url.endsWith("/resources")) throw new Error("not needed here");
    const attributes = { identifier: "abc12345", name: "Valheim", limits: { memory: 0, disk: 0, cpu: 0 } };
    return { data: { data: [{ attributes }] } };
  });

  assert.deepEqual((await pelican.getServerSnapshot())[0].lastBackup, { age: "5m ago", size: "5MB" });
  t.mock.timers.tick(TTL_MS - 60_000);
  assert.deepEqual((await pelican.getServerSnapshot())[0].lastBackup, { age: "14m ago", size: "5MB" });
  assert.equal(backupRequests, 1);
});
