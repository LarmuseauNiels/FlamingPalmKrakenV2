import cron from "node-cron";

/**
 * Loads a module that schedules jobs and returns them instead of starting a
 * clock: `run()` is one tick. cron.schedule is only replaced during the load.
 */
export async function captureJobs(load: () => unknown): Promise<{ expression: string; timezone?: string; run: () => Promise<void> }[]> {
  const jobs: { expression: string; timezone?: string; run: () => Promise<void> }[] = [];
  const original = cron.schedule;
  (cron as any).schedule = (expression: string, tick: () => unknown, options?: { timezone?: string }) => {
    jobs.push({
      expression,
      timezone: options?.timezone,
      // scheduleJob's tick doesn't return its promise; the macrotask rounds let it finish.
      async run() {
        tick();
        for (let i = 0; i < 60; i++) await new Promise((resolve) => setImmediate(resolve));
      },
    });
    return { stop() {}, start() {} };
  };
  try {
    await load();
  } finally {
    (cron as any).schedule = original;
  }
  return jobs;
}
