// What the CRM reads and writes on a network, whichever one it is.
import { getMany, get, type Params, type Target } from "./graph";

export type OutgoingMedia = { kind: "image" | "video"; url: string };
export type FeedPost = { external_id: string; text: string; url: string | null; thumbnail_url: string | null; published_at: string; likes: number | null; comments: number; shares: number | null };
type PostInsights = { views: number | null; reach: number | null; shares: number | null; saves: number | null };
export type FeedComment = { external_id: string; parent_external_id: string | null; author_name: string | null; from_us: boolean; text: string; likes: number; commented_at: string };
/** Only a `complete` list shows what was deleted. */
export type CommentList = { comments: FeedComment[]; complete: boolean };
/** A Pakistan day with its start and end instants. */
export type Day = { day: string; start: Date; end: Date };

export type Network = {
  recentPosts(account: Target, limit: number): Promise<FeedPost[]>;
  /** In the order asked; null where Meta no longer has the post. */
  postsById(account: Target, ids: string[]): Promise<(FeedPost | null)[]>;
  /** In the order asked, with nulls where Meta has no number. */
  postInsights(account: Target, ids: string[]): Promise<PostInsights[]>;
  /** In the order asked, newest comment first; null where Meta refused. */
  commentsOn(account: Target, ids: string[]): Promise<(CommentList | null)[]>;
  profile(account: Target): Promise<{ name: string; followers: number | null }>;
  /** Only the days Meta has a number for. */
  dailyViews(account: Target, days: Day[]): Promise<{ day: string; views: number }[]>;
  /** Comments on the post, or replies to `comment`, and answers the new comment's id. */
  sendComment(account: Target, on: { post: string; comment: string | null }, message: string): Promise<string>;
};

export const iso = (value: string) => new Date(value).toISOString();
export const unix = (date: Date) => String(Math.floor(date.getTime() / 1000));

export type Insights = { data: { name: string; values?: { value: number; end_time?: string }[]; total_value?: { value: number } }[] };

export async function readInsights(account: Target, ids: string[], metrics: Record<keyof PostInsights, string | null>): Promise<PostInsights[]> {
  const metric = Object.values(metrics).filter(Boolean).join(",");
  const replies = await getMany<Insights>(account, ids.map((id) => ({ path: `${id}/insights`, params: { metric } })));
  return replies.map((reply) => {
    const value = (name: string | null) => {
      const found = reply?.data.find((i) => i.name === name);
      return found?.values?.[0]?.value ?? found?.total_value?.value ?? null;
    };
    return { views: value(metrics.views), reach: value(metrics.reach), shares: value(metrics.shares), saves: value(metrics.saves) };
  });
}

const MAX_COMMENT_PAGES = 5;
type CommentPage<T> = { data: T[]; paging?: { next?: string; cursors?: { after?: string } } };

/** Each post's comments as Meta gives them, following pages up to a limit. */
export async function readComments<T>(account: Target, ids: string[], params: Params): Promise<({ comments: T[]; complete: boolean } | null)[]> {
  const first = await getMany<CommentPage<T>>(account, ids.map((id) => ({ path: `${id}/comments`, params })));
  const out: ({ comments: T[]; complete: boolean } | null)[] = [];
  for (const [i, page] of first.entries()) {
    if (!page) {
      out.push(null);
      continue;
    }
    const comments = [...page.data];
    let last = page;
    for (let n = 1; n < MAX_COMMENT_PAGES && last.paging?.next && last.paging.cursors?.after; n++) {
      last = await get(account, `/${ids[i]}/comments`, { ...params, after: last.paging.cursors.after });
      comments.push(...last.data);
    }
    out.push({ comments, complete: !last.paging?.next });
  }
  return out;
}
