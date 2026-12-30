import type { ExecutionContext, ScheduledController } from "@cloudflare/workers-types";
import { recentRange, searchConsoleConfigured, syncSearchConsole } from "./analytics/sync";
import { app } from "./app";
import type { Env } from "./env";
import { deleteOldEvents } from "./site-analytics/retention";
import { processSiteRebuild } from "./site-build";
import { deleteUnusedMedia } from "./social/media";
import { publishDuePosts } from "./social/publish";
import { syncNextAccount } from "./social/sync";

/** One or the other, because the free plan gives a run too little CPU time and too few requests for both. */
async function publishOrSync(env: Env): Promise<void> {
  if (!(await publishDuePosts(env))) await syncNextAccount(env);
}

/** Runs independent jobs together: one failing doesn't stop the others. */
async function runAll(name: string, jobs: (Promise<unknown> | null)[]): Promise<void> {
  for (const result of await Promise.allSettled(jobs)) if (result.status === "rejected") console.error(`[cron] ${name} job failed`, result.reason);
}

// Keys must match "triggers.crons" in wrangler.jsonc.
const CRON_JOBS: Record<string, (env: Env) => Promise<void>> = {
  "30 2 * * *": (env) => {
    const range = recentRange(5);
    return runAll("nightly", [deleteOldEvents(env.DB), searchConsoleConfigured(env) ? syncSearchConsole(env, range.start, range.end) : null, deleteUnusedMedia(env)]);
  },
  "*/5 * * * *": processSiteRebuild,
  "* * * * *": (env) => runAll("social", [publishOrSync(env)]),
};

export default {
  fetch: app.fetch,
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const job = CRON_JOBS[controller.cron];
    if (!job) throw new Error(`No job for cron ${controller.cron}`);
    ctx.waitUntil(job(env));
  },
};
