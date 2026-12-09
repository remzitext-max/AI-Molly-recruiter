// Durable background worker. Safe to run several instances and to restart at
// any time: jobs live in Postgres and abandoned locks are reclaimed.
import os from "node:os";
import { claimJobs, enqueue, runJob } from "../src/lib/jobs/queue";
import { handlers } from "../src/lib/jobs/handlers";
import { db } from "../src/lib/db";
import { config } from "../src/lib/config";
import { log } from "../src/lib/redact";
import { SHEET_FAST_POLL_MS, scheduleSheetPoll } from "../src/lib/sheets-sync";
import { scheduleInboundSmsPoll } from "../src/lib/messaging";
import { scheduleReengageScan } from "../src/lib/reengage";
import { scheduleReviveScan } from "../src/lib/revive";
import { requeueLimitFailures } from "../src/lib/calls";
import { scheduleMetaSync } from "../src/lib/meta";
import { scheduleHiringSync } from "../src/lib/hiring";
import { scheduleLearningReports } from "../src/lib/learning";
import { scheduleStuckReports } from "../src/lib/stuck-report";
import { pollTelegramUpdates } from "../src/lib/driver-check";
import { scheduleArrivalsReport, scheduleMonthlyArrivals, scheduleWeeklyArrivals } from "../src/lib/arrivals-report";

const workerId = `${os.hostname()}:${process.pid}`;
let stopping = false;

async function scheduleMaintenance() {
  const day = new Date().toISOString().slice(0, 10);
  await enqueue("maintenance.retention", {}, { idempotencyKey: `retention:${day}` });
}

async function main() {
  log.info(`worker ${workerId} starting in ${config.mode.toUpperCase()} mode`);
  await scheduleMaintenance();
  // Once: the applied date of the leads that came before the site kept it (applied-backfill.ts).
  await enqueue("maintenance.backfill-applied", {}, { idempotencyKey: "backfill-applied:1", maxAttempts: 3 });
  // The lead sheets are read right away, so the dashboards' "New leads" (counted from the sheets' rows) is there after a deploy.
  if (config.mode === "live" && config.googleSheets.spreadsheetId) await enqueue("source.google-sheets.hiring", {}, { idempotencyKey: `gsheets-hiring:start:${Date.now()}`, maxAttempts: 1 });
  // Drivers whose call the Telnyx daily limit refused get their attempt back and are called again.
  if (config.mode === "live") await requeueLimitFailures().then((r) => r.fixed && log.info("requeued calls refused by the Telnyx limit", r)).catch((e) => log.error("requeue failed", { error: (e as Error).message }));
  let lastMaint = Date.now();
  let lastSheetCheck = 0;
  let lastFastSheetCheck = 0;
  let lastTelegramPoll = 0;
  while (!stopping) {
    try {
      const jobs = await claimJobs(workerId, 5);
      for (const j of jobs) await runJob(j, handlers);
      if (Date.now() - lastMaint > 60 * 60 * 1000) { await scheduleMaintenance(); lastMaint = Date.now(); }
      if (Date.now() - lastFastSheetCheck > SHEET_FAST_POLL_MS) { await scheduleSheetPoll(); lastFastSheetCheck = Date.now(); }
      if (Date.now() - lastSheetCheck > 60 * 1000) { await scheduleInboundSmsPoll(); await scheduleReengageScan(); await scheduleReviveScan(); await scheduleMetaSync(); await scheduleHiringSync(); await scheduleLearningReports(); await scheduleStuckReports(); await scheduleArrivalsReport(); await scheduleMonthlyArrivals(); await scheduleWeeklyArrivals(); lastSheetCheck = Date.now(); }
      // Driver cards posted in the Settings groups (driver check bot).
      if (config.mode === "live" && Date.now() - lastTelegramPoll > 10_000) { lastTelegramPoll = Date.now(); await pollTelegramUpdates().catch((e) => log.error("telegram poll failed", { error: (e as Error).message })); }
      if (!jobs.length) await new Promise((r) => setTimeout(r, 1000));
    } catch (e) {
      log.error("worker loop error", { error: (e as Error).message });
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
  await db.$disconnect();
}

for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => { stopping = true; log.info("worker stopping after current job"); });
main();
