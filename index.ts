import "dotenv/config";
import Bugsnag from "@bugsnag/js";
import BugsnagPluginExpress from "@bugsnag/plugin-express";
import { FpgClient } from "./components/FpgClient";
import { assertRequiredEnv } from "./utils/config";
import { createLogger } from "./utils/logger";

const log = createLogger("Main");

/** A shutdown that hangs (stuck socket, slow DB) is cut off after this long. */
const SHUTDOWN_TIMEOUT_MS = 10_000;

if (process.env.DISABLE) {
  process.exit(1);
}

// Fail at boot, with every missing name, rather than mid-request later.
assertRequiredEnv();

Bugsnag.start({
  // Optional, but Bugsnag refuses to start without a key and the web API needs
  // its Express plugin: without one it runs with a placeholder and sends nothing.
  apiKey: process.env.BUGSNAG_API_KEY || "0".repeat(32),
  ...(process.env.BUGSNAG_API_KEY ? {} : { enabledReleaseStages: [] }),
  plugins: [BugsnagPluginExpress],
  appVersion: (process.env.CAPROVER_GIT_COMMIT_SHA ?? "unknown").slice(0, 7),
  releaseStage: process.env.NODE_ENV || "development",
});

global.bugsnag = Bugsnag;
global.client = new FpgClient();
global.client.login(process.env.TOKEN).catch((err) => {
  // Without a gateway connection the bot is useless; exit so CapRover restarts it.
  log.error("Discord login failed:", err);
  process.exit(1);
});

// Shut down cleanly ourselves: destroy the Discord client and disconnect Prisma
// before exiting. (Prisma 4 also installed its own signal handler that crashed
// on Node 20+; Prisma 5 and later no longer register one.)
let shuttingDown = false;
for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, async () => {
    // A second signal (CapRover sends SIGTERM, an impatient Ctrl+C) must not
    // start a second, overlapping teardown.
    if (shuttingDown) return;
    shuttingDown = true;
    log.info(`Received ${signal}, shutting down`);
    setTimeout(() => {
      log.error(`Shutdown took longer than ${SHUTDOWN_TIMEOUT_MS} ms, forcing exit`);
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS).unref();
    try {
      await global.client.destroy();
      await global.client.prisma.$disconnect();
    } catch (err) {
      Bugsnag.notify(err as Error);
    } finally {
      process.exit(0);
    }
  });
}

declare global {
  var client: FpgClient;
  var bugsnag: typeof Bugsnag;
}
