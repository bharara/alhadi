import { all, first, newId, nowIso, run, stmt, type Db } from "../db";
import type { Env } from "../env";
import { ApiError } from "../http";
import { loadAccount, noteSignedOut, targetOf } from "./accounts";
import { networks } from "./meta";
import { MetaError } from "./meta/graph";
import { COMMENT_LIMITS, PLATFORM_LABELS, type Platform } from "./rules";
import { mediaView, readMedia } from "./media";
import { loadPostRow } from "./posts";

type CommentRow = {
  id: string;
  post_id: string;
  external_id: string;
  parent_external_id: string | null;
  author_name: string | null;
  from_us: number;
  text: string;
  likes: number;
  commented_at: string;
  handled_at: string | null;
  platform: Platform;
  account_name: string;
  post_text: string;
  post_url: string | null;
  media: string;
  thumbnail_url: string | null;
};

const COMMENT_SELECT = `SELECT c.*, a.platform, a.name AS account_name, p.text AS post_text, p.url AS post_url, p.media, p.thumbnail_url
  FROM social_comments c JOIN social_posts p ON p.id = c.post_id JOIN social_accounts a ON a.id = p.account_id`;
const NEEDS_REPLY = "c.from_us = 0 AND c.handled_at IS NULL";

function toComment(env: Env, row: CommentRow) {
  const cover = readMedia(row.media)[0];
  return {
    id: row.id,
    external_id: row.external_id,
    parent_external_id: row.parent_external_id,
    author_name: row.author_name,
    from_us: Boolean(row.from_us),
    text: row.text,
    likes: row.likes,
    commented_at: row.commented_at,
    needs_reply: !row.from_us && !row.handled_at,
    platform: row.platform,
    account_name: row.account_name,
    post: { id: row.post_id, text: row.post_text, url: row.post_url, thumbnail_url: (cover && mediaView(env, cover).thumb) ?? row.thumbnail_url },
  };
}

type CommentFilters = { needs_reply?: boolean; account_id?: string; post_id?: string; limit: number; offset: number };

/** Newest first, or in thread order (oldest first) for one post. */
export async function listComments(env: Env, { needs_reply, account_id, post_id, limit, offset }: CommentFilters) {
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (needs_reply) clauses.push(NEEDS_REPLY);
  if (account_id) {
    clauses.push("p.account_id = ?");
    params.push(account_id);
  }
  if (post_id) {
    clauses.push("c.post_id = ?");
    params.push(post_id);
  }
  const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
  const [rows, count] = await Promise.all([
    all<CommentRow>(env.DB, `${COMMENT_SELECT} ${where} ORDER BY c.commented_at ${post_id ? "ASC" : "DESC"}, c.id LIMIT ? OFFSET ?`, [...params, limit, offset]),
    first<{ n: number }>(env.DB, `SELECT COUNT(*) AS n FROM social_comments c JOIN social_posts p ON p.id = c.post_id ${where}`, params),
  ]);
  return { comments: rows.map((row) => toComment(env, row)), total: count?.n ?? 0, limit, offset };
}

async function loadComment(env: Env, id: string) {
  const row = await first<CommentRow>(env.DB, `${COMMENT_SELECT} WHERE c.id = ?`, [id]);
  if (!row) throw new ApiError(404, "Comment not found");
  return row;
}

/** Comments on a live post as the account, or replies to one of its comments. */
export async function addComment(env: Env, input: { post_id: string; reply_to?: string | null; text: string }) {
  const post = await loadPostRow(env.DB, input.post_id);
  if (post.status !== "published" || !post.external_id) throw new ApiError(409, "The post isn't linked to its live version yet. Try again in a few minutes");
  const text = input.text.trim();
  const limit = COMMENT_LIMITS[post.platform];
  if (text.length > limit) throw new ApiError(422, `A ${PLATFORM_LABELS[post.platform]} comment is at most ${limit} characters`);
  const answered = input.reply_to ? await loadComment(env, input.reply_to) : null;
  if (answered && answered.post_id !== post.id) throw new ApiError(422, "That comment is on another post");
  // Both networks keep one level of replies, under the comment that started the thread.
  const thread = answered && (answered.parent_external_id ?? answered.external_id);

  let externalId: string;
  try {
    externalId = await networks[post.platform].sendComment(await targetOf(env, await loadAccount(env.DB, post.account_id)), { post: post.external_id, comment: thread }, text);
  } catch (error) {
    await noteSignedOut(env, post.account_id, error);
    if (!(error instanceof MetaError)) throw error;
    throw new ApiError(502, error.kind === "unclear" ? `${error.message}. The comment may be live, so check the post before sending it again` : error.message);
  }
  const id = newId();
  await env.DB.batch([
    stmt(env.DB, "INSERT INTO social_comments (id, post_id, external_id, parent_external_id, author_name, from_us, text, commented_at) VALUES (?, ?, ?, ?, ?, 1, ?, ?) ON CONFLICT (external_id) DO NOTHING", [
      id,
      post.id,
      externalId,
      thread,
      post.account_name,
      text,
      nowIso(),
    ]),
    markAnswered(env.DB, post.id),
  ]);
  return toComment(env, (await first<CommentRow>(env.DB, `${COMMENT_SELECT} WHERE c.external_id = ?`, [externalId]))!);
}

/** Takes a comment off the needs-reply list without replying. */
export async function markDone(env: Env, id: string) {
  await run(env.DB, "UPDATE social_comments SET handled_at = ? WHERE id = ?", [nowIso(), id]);
  return toComment(env, await loadComment(env, id));
}

/** A comment is handled once we reply later in its thread, wherever the reply was written. */
export const markAnswered = (db: Db, postId: string) =>
  stmt(
    db,
    `UPDATE social_comments SET handled_at = ?1 WHERE post_id = ?2 AND from_us = 0 AND handled_at IS NULL AND EXISTS (
       SELECT 1 FROM social_comments r WHERE r.post_id = ?2 AND r.from_us = 1 AND r.commented_at >= social_comments.commented_at
         AND r.parent_external_id = COALESCE(social_comments.parent_external_id, social_comments.external_id))`,
    [nowIso(), postId],
  );
