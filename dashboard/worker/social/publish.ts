import type { D1PreparedStatement } from "@cloudflare/workers-types";
import { all, nowIso, run, stmt } from "../db";
import type { Env } from "../env";
import { loadAccount, needsReconnecting, noteSignedOut, targetOf } from "./accounts";
import { outgoingMedia, readMedia } from "./media";
import { publishToPage, type Sent } from "./meta/facebook";
import { MetaError, type Target } from "./meta/graph";
import { containerStatus, prepareOnInstagram, publishContainer } from "./meta/instagram";
import { POST_SELECT, type PostRow } from "./posts";

// An album takes over ten calls to Meta, and the free plan allows 50 a run.
const AT_ONCE = 3;
// A cron run ends within 15 minutes, so a lease that ran out belongs to a run that died.
const LEASE_MS = 15 * 60_000;
// How long getting a post ready may take, e.g. Instagram processing a video, before we give up on it.
const PREPARING_MS = 60 * 60_000;
// Meta needs a moment before a new post shows up with its link and picture.
const SYNC_DELAY_MS = 2 * 60_000;

const fromNow = (ms: number) => new Date(Date.now() + ms).toISOString();

/** Sends the posts that are due and answers how many there were. Each is claimed first, so overlapping runs never send one twice. */
export async function publishDuePosts(env: Env): Promise<number> {
  const now = nowIso();
  const due = await all<PostRow>(
    env.DB,
    `${POST_SELECT} WHERE (p.status = 'scheduled' AND p.scheduled_at <= ?1) OR (p.status = 'publishing' AND p.lease_until <= ?1) ORDER BY p.scheduled_at LIMIT ${AT_ONCE}`,
    [now],
  );
  for (const post of due) {
    const claimed = await run(
      env.DB,
      "UPDATE social_posts SET status = 'publishing', started_at = COALESCE(started_at, ?1), lease_until = ?2, updated_at = ?1 WHERE id = ?3 AND status = ?4 AND lease_until IS ?5",
      [now, fromNow(LEASE_MS), post.id, post.status, post.lease_until],
    );
    if (claimed) await publish(env, { ...post, started_at: post.started_at ?? now });
  }
  return due.length;
}

async function publish(env: Env, post: PostRow): Promise<void> {
  let attempted = false;
  const beforeSending = async () => {
    await run(env.DB, "UPDATE social_posts SET attempted_at = COALESCE(attempted_at, ?) WHERE id = ?", [nowIso(), post.id]);
    attempted = true;
  };
  try {
    const account = await targetOf(env, await loadAccount(env.DB, post.account_id));
    if (post.platform === "instagram") await publishInstagram(env, account, post, beforeSending);
    else await publishFacebook(env, account, post, beforeSending);
  } catch (error) {
    await noteSignedOut(env, post.account_id, error);
    if (!(error instanceof MetaError)) console.error("[social] publishing failed", post.id, error);
    const refused = error instanceof MetaError && error.kind !== "unclear";
    const reason = !(error instanceof MetaError) ? "Something went wrong" : error.kind === "signed_out" ? needsReconnecting(post.account_name) : error.message;
    // An earlier attempt may have gone through whatever this one was told.
    if (post.attempted_at || (attempted && !refused)) await settle(env, post, "unconfirmed", `${reason}. The post may be live, so check the account before trying again`);
    else await settle(env, post, "failed", refused ? reason : `${reason}. Nothing was posted`);
  }
}

const tookTooLong = (post: PostRow) => Date.now() - Date.parse(post.started_at!) > PREPARING_MS;

async function publishFacebook(env: Env, page: Target, post: PostRow, beforeSending: () => Promise<void>): Promise<void> {
  // Facebook has no way to ask whether an interrupted post went out.
  if (post.attempted_at) throw new MetaError("unclear", "Publishing was interrupted");
  if (tookTooLong(post)) throw new MetaError("refused", "Publishing kept being interrupted");
  const media = await outgoingMedia(env, readMedia(post.media), "facebook");
  await beforeSending();
  await markPublished(env, post, await publishToPage(page, post.text, media));
}

/** Two steps, often a few runs apart: Instagram prepares the files, then the container is published. */
async function publishInstagram(env: Env, account: Target, post: PostRow, beforeSending: () => Promise<void>): Promise<void> {
  const waited = tookTooLong(post);
  let container = post.container_id;
  if (!container) {
    if (waited) throw new MetaError("refused", "Publishing kept being interrupted");
    container = await prepareOnInstagram(account, post.text, await outgoingMedia(env, readMedia(post.media), "instagram"));
    await run(env.DB, "UPDATE social_posts SET container_id = ? WHERE id = ?", [container, post.id]);
  }
  try {
    const { code, detail } = await containerStatus(account, container);
    // An earlier run published it without hearing back; the next sync finds its id and link.
    if (code === "PUBLISHED") return await markPublished(env, post, { external_id: null, url: null });
    if (code === "FINISHED") {
      await beforeSending();
      return await markPublished(env, post, { external_id: await publishContainer(account, container), url: null });
    }
    if (code !== "IN_PROGRESS") throw new MetaError("refused", `Instagram couldn't process the file: ${detail}`);
    if (waited) throw new MetaError("refused", "Instagram was still processing the file after an hour");
  } catch (error) {
    // Asking again is safe: the container's status tells whether it went out.
    if (!(error instanceof MetaError) || error.kind !== "unclear" || waited) throw error;
  }
  await run(env.DB, "UPDATE social_posts SET lease_until = ? WHERE id = ?", [nowIso(), post.id]);
}

/** Marks the post live and has the account synced soon. A sync that already imported it as a new post gives way. */
async function markPublished(env: Env, post: PostRow, { external_id, url }: Sent): Promise<void> {
  const now = nowIso();
  const statements: D1PreparedStatement[] = [
    stmt(
      env.DB,
      "UPDATE social_posts SET status = 'published', external_id = COALESCE(?1, external_id), url = COALESCE(?2, url), published_at = COALESCE(published_at, ?3), error = NULL, container_id = NULL, lease_until = NULL, updated_at = ?3 WHERE id = ?4",
      [external_id, url, now, post.id],
    ),
    stmt(env.DB, "UPDATE social_accounts SET sync_after = ? WHERE id = ?", [fromNow(SYNC_DELAY_MS), post.account_id]),
  ];
  if (external_id) statements.unshift(stmt(env.DB, "DELETE FROM social_posts WHERE account_id = ? AND external_id = ? AND id <> ?", [post.account_id, external_id, post.id]));
  await env.DB.batch(statements);
}

async function settle(env: Env, post: PostRow, status: "failed" | "unconfirmed", error: string): Promise<void> {
  await run(env.DB, "UPDATE social_posts SET status = ?, error = ?, container_id = NULL, lease_until = NULL, updated_at = ? WHERE id = ? AND status = 'publishing'", [status, error, nowIso(), post.id]);
  if (status === "unconfirmed") await run(env.DB, "UPDATE social_accounts SET sync_after = ? WHERE id = ?", [fromNow(SYNC_DELAY_MS), post.account_id]);
}
