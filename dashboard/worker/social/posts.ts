import { z } from "zod";
import { all, first, likeContains, newId, nowIso, placeholders, run, stmt, type Db } from "../db";
import type { Env, SessionUser } from "../env";
import { ApiError } from "../http";
import { ACCOUNT_SELECT, type AccountRow, type AccountStatus } from "./accounts";
import { mediaView, readMedia, resolveMedia, type MediaItem } from "./media";
import { isUnsent, problemsWith, type Platform, type PostStatus } from "./rules";

export type PostRow = {
  id: string;
  account_id: string;
  text: string;
  media: string;
  status: PostStatus;
  scheduled_at: string | null;
  published_at: string | null;
  error: string | null;
  container_id: string | null;
  started_at: string | null;
  attempted_at: string | null;
  lease_until: string | null;
  external_id: string | null;
  url: string | null;
  thumbnail_url: string | null;
  created_at: string;
  updated_at: string;
  platform: Platform;
  account_name: string;
  account_status: AccountStatus;
  created_by_username: string | null;
  views: number | null;
  reach: number | null;
  likes: number | null;
  comments: number | null;
  shares: number | null;
  saves: number | null;
};

/** Posts with their account and latest totals. */
export const POST_SELECT = `SELECT p.*, a.platform, a.name AS account_name, a.status AS account_status, u.username AS created_by_username, m.views, m.reach, m.likes, m.comments, m.shares, m.saves
  FROM social_posts p JOIN social_accounts a ON a.id = p.account_id LEFT JOIN users u ON u.id = p.created_by_user_id
  LEFT JOIN social_post_metrics m ON m.post_id = p.id AND m.day = (SELECT MAX(day) FROM social_post_metrics WHERE post_id = p.id)`;

export function toPost(env: Env, row: PostRow) {
  const media = readMedia(row.media).map((item) => mediaView(env, item));
  return {
    id: row.id,
    account: { id: row.account_id, platform: row.platform, name: row.account_name, status: row.account_status },
    text: row.text,
    media,
    // A stored thumbnail outlives Meta's, whose address expires.
    thumbnail_url: media[0]?.thumb ?? row.thumbnail_url,
    status: row.status,
    scheduled_at: row.scheduled_at,
    published_at: row.published_at,
    error: row.error,
    url: row.url,
    created_at: row.created_at,
    updated_at: row.updated_at,
    created_by_username: row.created_by_username,
    metrics: { views: row.views, reach: row.reach, likes: row.likes, comments: row.comments, shares: row.shares, saves: row.saves },
  };
}

export async function loadPostRow(db: Db, id: string): Promise<PostRow> {
  const row = await first<PostRow>(db, `${POST_SELECT} WHERE p.id = ?`, [id]);
  if (!row) throw new ApiError(404, "Post not found");
  return row;
}

export async function loadPost(env: Env, id: string) {
  const post = toPost(env, await loadPostRow(env.DB, id));
  const history = await all<{ day: string; views: number | null; likes: number | null; comments: number | null }>(env.DB, "SELECT day, views, likes, comments FROM social_post_metrics WHERE post_id = ? ORDER BY day DESC LIMIT 90", [id]);
  return { ...post, history: history.reverse() };
}

/** The list's tabs; "attention" is what failed or was never confirmed. */
export const POST_VIEWS = { drafts: ["draft"], scheduled: ["scheduled", "publishing"], published: ["published"], attention: ["failed", "unconfirmed"] } as const satisfies Record<string, readonly PostStatus[]>;
export type PostView = keyof typeof POST_VIEWS;
export const postView = z.enum(Object.keys(POST_VIEWS) as [PostView, ...PostView[]]);
type PostFilters = { view?: PostView; account_id?: string; search?: string; limit: number; offset: number };

export async function listPosts(env: Env, { view, account_id, search, limit, offset }: PostFilters) {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (view) {
    clauses.push(`p.status IN (${placeholders(POST_VIEWS[view].length)})`);
    params.push(...POST_VIEWS[view]);
  }
  if (account_id) {
    clauses.push("p.account_id = ?");
    params.push(account_id);
  }
  if (search?.trim()) {
    clauses.push("p.text LIKE ? ESCAPE '\\'");
    params.push(likeContains(search.trim()));
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const [rows, count, attention] = await Promise.all([
    all<PostRow>(env.DB, `${POST_SELECT} ${where} ORDER BY COALESCE(p.published_at, p.scheduled_at, p.created_at) DESC, p.id LIMIT ? OFFSET ?`, [...params, limit, offset]),
    first<{ n: number }>(env.DB, `SELECT COUNT(*) AS n FROM social_posts p ${where}`, params),
    first<{ n: number }>(env.DB, "SELECT COUNT(*) AS n FROM social_posts WHERE status IN ('failed', 'unconfirmed')"),
  ]);
  return { posts: rows.map((row) => toPost(env, row)), total: count?.n ?? 0, needing_attention: attention?.n ?? 0, limit, offset };
}

// Writing

export const SEND_MODES = ["draft", "schedule", "now"] as const;
export type SendMode = (typeof SEND_MODES)[number];
export type Send = { mode: SendMode; scheduled_at?: string | null };

/** Anyone can write drafts; what reaches a public page is an admin's call. */
function assertMayWrite(user: SessionUser, { draft }: { draft: boolean }): void {
  if (!draft && user.role !== "admin") throw new ApiError(403, "Only admins can publish or schedule posts");
}

/** The status and time a post gets; "now" is due at once, and the cron picks it up within a minute. */
function timing({ mode, scheduled_at }: Send): { status: PostStatus; scheduled_at: string | null } {
  if (mode === "draft") return { status: "draft", scheduled_at: scheduled_at ?? null };
  if (mode === "now") return { status: "scheduled", scheduled_at: nowIso() };
  if (!scheduled_at) throw new ApiError(422, "Choose when to publish the post");
  if (Date.parse(scheduled_at) < Date.now() - 60_000) throw new ApiError(422, "That time has passed. Choose a later one, or publish now");
  return { status: "scheduled", scheduled_at };
}

function assertSendable(account: { platform: Platform; name: string; status: AccountStatus }, text: string, media: MediaItem[]): void {
  if (account.status !== "connected") throw new ApiError(422, `${account.name} needs connecting again before it can post`);
  const problems = problemsWith(account.platform, text, media);
  if (problems.length) throw new ApiError(422, problems.join(". "));
}

type NewPost = { account_ids: string[]; text: string; media: string[]; send: Send };

/** One post per account, all or none. */
export async function createPosts(env: Env, user: SessionUser, { account_ids, text, media: keys, send }: NewPost) {
  assertMayWrite(user, { draft: send.mode === "draft" });
  const ids = [...new Set(account_ids)];
  const accounts = await all<AccountRow>(env.DB, `${ACCOUNT_SELECT} WHERE a.id IN (${placeholders(ids.length)})`, ids);
  if (accounts.length !== ids.length) throw new ApiError(404, "One of the accounts was not found");
  const media = await resolveMedia(env, keys);
  const { status, scheduled_at } = timing(send);
  if (send.mode !== "draft") for (const account of accounts) assertSendable(account, text, media);
  const now = nowIso();
  const posts = accounts.map((account) => ({ id: newId(), account }));
  await env.DB.batch(
    posts.map(({ id, account }) =>
      stmt(env.DB, "INSERT INTO social_posts (id, account_id, text, media, status, scheduled_at, created_by_user_id, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)", [
        id,
        account.id,
        text.trim(),
        JSON.stringify(media),
        status,
        scheduled_at,
        user.id,
        now,
      ]),
    ),
  );
  return Promise.all(posts.map(({ id }) => loadPost(env, id)));
}

/** `updated_at` is the version the person edited, so they don't overwrite someone else's changes. */
type PostChanges = { text?: string; media?: string[]; send: Send; updated_at?: string };

/** Edits a post that hasn't gone out. "draft" takes it off the schedule; "now" also retries a failed one. */
export async function updatePost(env: Env, user: SessionUser, id: string, changes: PostChanges) {
  const current = await loadPostRow(env.DB, id);
  assertUnsent(current);
  assertMayWrite(user, { draft: current.status === "draft" && changes.send.mode === "draft" });
  if (changes.updated_at && changes.updated_at !== current.updated_at) throw changedMeanwhile();
  const text = changes.text?.trim() ?? current.text;
  const media = changes.media ? await resolveMedia(env, changes.media) : readMedia(current.media);
  const { status, scheduled_at } = timing(changes.send);
  if (status !== "draft") assertSendable({ platform: current.platform, name: current.account_name, status: current.account_status }, text, media);
  await writeUnsent(env, current, "text = ?, media = ?, status = ?, scheduled_at = ?, error = NULL, container_id = NULL, started_at = NULL, attempted_at = NULL, lease_until = NULL", [text, JSON.stringify(media), status, scheduled_at]);
  return loadPost(env, id);
}

/** For a post Meta never confirmed: the person looked, and it is on the page. The next sync links it. */
export async function confirmPosted(env: Env, id: string) {
  const current = await loadPostRow(env.DB, id);
  if (current.status !== "unconfirmed") throw new ApiError(409, "Only an unconfirmed post can be marked as posted");
  await writeUnsent(env, current, "status = 'published', published_at = started_at, error = NULL", []);
  await run(env.DB, "UPDATE social_accounts SET sync_after = ? WHERE id = ?", [nowIso(), current.account_id]);
  return loadPost(env, id);
}

export async function deletePost(env: Env, user: SessionUser, id: string): Promise<void> {
  const current = await loadPostRow(env.DB, id);
  assertUnsent(current);
  assertMayWrite(user, { draft: current.status === "draft" });
  if (!(await run(env.DB, "DELETE FROM social_posts WHERE id = ? AND updated_at = ?", [id, current.updated_at]))) throw changedMeanwhile();
}

function assertUnsent(post: PostRow): void {
  if (post.status === "publishing") throw new ApiError(409, "The post is being published now");
  if (!isUnsent(post.status)) throw new ApiError(409, "The post is already live. Change or delete it on Facebook or Instagram");
}

const changedMeanwhile = () => new ApiError(409, "The post changed or started publishing while you were editing. Reload it and try again");

/** Applies only while the unsent post is as it was read, so an edit can't race the cron that publishes it or another edit. */
async function writeUnsent(env: Env, post: PostRow, sets: string, params: (string | null)[]): Promise<void> {
  const changed = await run(env.DB, `UPDATE social_posts SET ${sets}, updated_at = ? WHERE id = ? AND status = ? AND updated_at = ?`, [...params, nowIso(), post.id, post.status, post.updated_at]);
  if (!changed) throw changedMeanwhile();
}
