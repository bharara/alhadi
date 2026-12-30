import { all, first, newId, nowIso, run, stmt, type Db } from "../db";
import type { Env } from "../env";
import { pktDay, pktDayStart } from "../time";
import { ACCOUNT_SELECT, noteSignedOut, targetOf, type AccountRow } from "./accounts";
import { markAnswered } from "./comments";
import { networks } from "./meta";
import { MetaError, type Target } from "./meta/graph";
import type { CommentList, FeedPost } from "./meta/network";

const SYNC_EVERY_MS = 30 * 60_000;
// Meta fills in the last days late, so they are read again.
const LATE_DAYS = 3;
const MAX_DAYS = 28;
const RECENT_POSTS = 10;
const POSTS_AFTER_A_GAP = 50;
// Posts past the recent ones take turns, so theirs refresh every few hours.
const OLDER_POSTS = 10;
const DAY_MS = 86_400_000;

/** Syncs the one account whose turn it is, so a cron run stays within the Worker's limits. */
export async function syncNextAccount(env: Env): Promise<void> {
  const account = await first<AccountRow>(env.DB, `${ACCOUNT_SELECT} WHERE a.status = 'connected' AND a.sync_after <= ? ORDER BY a.sync_after LIMIT 1`, [nowIso()]);
  if (account) await syncAccount(env, account);
}

/** Reads the account's posts, their stats and comments, and its followers and views, reaching back to the last sync. */
export async function syncAccount(env: Env, account: AccountRow): Promise<void> {
  // Set first, so the next cron run doesn't start the same account again.
  await run(env.DB, "UPDATE social_accounts SET sync_after = ? WHERE id = ?", [new Date(Date.now() + SYNC_EVERY_MS).toISOString(), account.id]);
  const daysMissed = account.synced_at ? Math.floor((Date.now() - Date.parse(account.synced_at)) / DAY_MS) : MAX_DAYS;
  try {
    const target = await targetOf(env, account);
    const recent = await networks[account.platform].recentPosts(target, daysMissed ? POSTS_AFTER_A_GAP : RECENT_POSTS);
    const posts = [...recent, ...(await olderPosts(env.DB, account.id, target, recent))];
    await savePosts(env.DB, account.id, posts);
    await savePostMetrics(env.DB, account.id, target, posts);
    await saveComments(env.DB, account.id, target, posts);
    await saveAccountMetrics(env.DB, account.id, target, Math.min(MAX_DAYS, daysMissed + LATE_DAYS));
    await run(env.DB, "UPDATE social_accounts SET synced_at = ?1, status_detail = NULL, updated_at = ?1 WHERE id = ?2", [nowIso(), account.id]);
  } catch (error) {
    await noteSignedOut(env, account.id, error);
    if (!(error instanceof MetaError)) throw error;
    if (error.kind !== "signed_out") await run(env.DB, "UPDATE social_accounts SET status_detail = ? WHERE id = ?", [`The last sync failed: ${error.message}`, account.id]);
  }
}

/** The posts beyond `recent` that were read longest ago. One deleted on the platform is left out. */
async function olderPosts(db: Db, accountId: string, target: Target, recent: FeedPost[]): Promise<FeedPost[]> {
  const rows = await all<{ id: string; external_id: string }>(
    db,
    `SELECT id, external_id FROM social_posts WHERE account_id = ?1 AND external_id IS NOT NULL AND external_id NOT IN (SELECT value FROM json_each(?2)) ORDER BY read_at LIMIT ${OLDER_POSTS}`,
    [accountId, JSON.stringify(recent.map((p) => p.external_id))],
  );
  if (!rows.length) return [];
  const posts = await networks[target.platform].postsById(target, rows.map((r) => r.external_id));
  await run(db, "UPDATE social_posts SET read_at = ?1 WHERE id IN (SELECT value FROM json_each(?2))", [nowIso(), JSON.stringify(rows.map((r) => r.id))]);
  return posts.filter((p) => p !== null);
}

const sameText = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim();

async function savePosts(db: Db, accountId: string, posts: FeedPost[]): Promise<void> {
  // Posts we sent without learning their id are matched by text, so they aren't imported a second time.
  const unlinked = await all<{ id: string; text: string; started_at: string }>(
    db,
    "SELECT id, text, started_at FROM social_posts WHERE account_id = ? AND external_id IS NULL AND started_at IS NOT NULL AND status IN ('publishing', 'unconfirmed', 'published') ORDER BY started_at",
    [accountId],
  );
  if (unlinked.length) {
    const known = new Set((await all<{ external_id: string }>(db, "SELECT external_id FROM social_posts WHERE account_id = ? AND external_id IS NOT NULL", [accountId])).map((r) => r.external_id));
    for (const post of [...posts].reverse()) {
      if (known.has(post.external_id)) continue;
      const index = unlinked.findIndex((p) => sameText(p.text, post.text) && Date.parse(post.published_at) >= Date.parse(p.started_at) - 60_000);
      if (index === -1) continue;
      const [match] = unlinked.splice(index, 1);
      await run(db, "UPDATE social_posts SET status = 'published', external_id = ?, published_at = ?, error = NULL, container_id = NULL, lease_until = NULL WHERE id = ? AND external_id IS NULL", [post.external_id, post.published_at, match!.id]);
    }
  }
  const now = nowIso();
  await run(
    db,
    `INSERT INTO social_posts (id, account_id, text, status, external_id, url, thumbnail_url, published_at, created_at, updated_at)
     SELECT value ->> 'id', ?1, value ->> 'text', 'published', value ->> 'external_id', value ->> 'url', value ->> 'thumbnail_url', value ->> 'published_at', ?2, ?2 FROM json_each(?3) WHERE true
     ON CONFLICT (account_id, external_id) WHERE external_id IS NOT NULL DO UPDATE SET text = excluded.text, url = COALESCE(excluded.url, url), thumbnail_url = excluded.thumbnail_url, updated_at = excluded.updated_at
     WHERE text IS NOT excluded.text OR url IS NOT COALESCE(excluded.url, url) OR thumbnail_url IS NOT excluded.thumbnail_url`,
    [accountId, now, JSON.stringify(posts.map((p) => ({ ...p, id: newId() })))],
  );
}

async function savePostMetrics(db: Db, accountId: string, target: Target, posts: FeedPost[]): Promise<void> {
  const insights = await networks[target.platform].postInsights(target, posts.map((p) => p.external_id));
  const rows = posts.map((p, i) => ({ external_id: p.external_id, likes: p.likes, comments: p.comments, views: insights[i]!.views, reach: insights[i]!.reach, shares: p.shares ?? insights[i]!.shares, saves: insights[i]!.saves }));
  const columns = ["views", "reach", "likes", "comments", "shares", "saves"];
  await run(
    db,
    `INSERT INTO social_post_metrics (post_id, day, ${columns.join(", ")})
     SELECT p.id, ?1, ${columns.map((c) => `value ->> '${c}'`).join(", ")} FROM json_each(?3) JOIN social_posts p ON p.account_id = ?2 AND p.external_id = value ->> 'external_id' WHERE true
     ON CONFLICT (post_id, day) DO UPDATE SET ${columns.map((c) => `${c} = COALESCE(excluded.${c}, ${c})`).join(", ")}
     WHERE ${columns.map((c) => `excluded.${c} IS NOT ${c}`).join(" OR ")}`,
    [pktDay(), accountId, JSON.stringify(rows)],
  );
}

async function saveComments(db: Db, accountId: string, target: Target, posts: FeedPost[]): Promise<void> {
  const read = new Map(
    (await all<{ id: string; external_id: string; comments_read: number }>(db, "SELECT id, external_id, comments_read FROM social_posts WHERE account_id = ?1 AND external_id IN (SELECT value FROM json_each(?2))", [accountId, JSON.stringify(posts.map((p) => p.external_id))])).map((r) => [r.external_id, r]),
  );
  // Only posts whose comment count moved have anything new to read.
  const changed = posts.filter((p) => read.has(p.external_id) && read.get(p.external_id)!.comments_read !== p.comments);
  if (!changed.length) return;
  const found = await networks[target.platform].commentsOn(target, changed.map((p) => p.external_id));
  for (const [i, post] of changed.entries()) {
    const reply = found[i];
    if (reply) await savePostComments(db, read.get(post.external_id)!.id, post.comments, reply);
  }
}

async function savePostComments(db: Db, postId: string, count: number, { comments, complete }: CommentList): Promise<void> {
  const list = JSON.stringify(comments.map((c) => ({ ...c, id: newId(), from_us: Number(c.from_us) })));
  await db.batch([
    stmt(
      db,
      `INSERT INTO social_comments (id, post_id, external_id, parent_external_id, author_name, from_us, text, likes, commented_at)
       SELECT value ->> 'id', ?1, value ->> 'external_id', value ->> 'parent_external_id', value ->> 'author_name', value ->> 'from_us', value ->> 'text', value ->> 'likes', value ->> 'commented_at' FROM json_each(?2) WHERE true
       ON CONFLICT (external_id) DO UPDATE SET text = excluded.text, likes = excluded.likes, author_name = excluded.author_name`,
      [postId, list],
    ),
    // Deleted on the platform. One we sent a moment ago may not be listed yet.
    ...(complete
      ? [stmt(db, "DELETE FROM social_comments WHERE post_id = ? AND (from_us = 0 OR commented_at < ?) AND external_id NOT IN (SELECT value ->> 'external_id' FROM json_each(?))", [postId, new Date(Date.now() - 10 * 60_000).toISOString(), list])]
      : []),
    markAnswered(db, postId),
    stmt(db, "UPDATE social_posts SET comments_read = ? WHERE id = ?", [count, postId]),
  ]);
}

async function saveAccountMetrics(db: Db, accountId: string, target: Target, days: number): Promise<void> {
  const today = pktDay();
  const start = pktDayStart(today).getTime();
  const range = Array.from({ length: days }, (_, i) => days - 1 - i).map((ago) => {
    const from = new Date(start - ago * DAY_MS);
    return { day: pktDay(from), start: from, end: new Date(Math.min(from.getTime() + DAY_MS, Date.now())) };
  });
  const network = networks[target.platform];
  const { name, followers } = await network.profile(target);
  const views = await network.dailyViews(target, range);
  const upsert = "INSERT INTO social_account_metrics (account_id, day, %) VALUES (?, ?, ?) ON CONFLICT (account_id, day) DO UPDATE SET % = excluded.% WHERE % IS NOT excluded.%";
  await db.batch([
    stmt(db, "UPDATE social_accounts SET name = ? WHERE id = ?", [name, accountId]),
    ...(followers === null ? [] : [stmt(db, upsert.replaceAll("%", "followers"), [accountId, today, followers])]),
    ...views.map((v) => stmt(db, upsert.replaceAll("%", "views"), [accountId, v.day, v.views])),
  ]);
}
