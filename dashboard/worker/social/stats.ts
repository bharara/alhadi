import { all, stmt } from "../db";
import type { Env } from "../env";
import { pktDay, pktDayStart } from "../time";
import { listAccounts } from "./accounts";
import { POST_SELECT, toPost, type PostRow } from "./posts";
import type { Platform } from "./rules";

const DAY_MS = 86_400_000;
const addDays = (day: string, days: number) => new Date(Date.parse(`${day}T00:00:00.000Z`) + days * DAY_MS).toISOString().slice(0, 10);

type AccountPeriod = { account_id: string; views: number | null; posts: number; interactions: number };

/** Followers, views and post results over the last `days` Pakistan days, next to the period before. */
export async function socialStats(env: Env, days: number, topPosts: number) {
  const db = env.DB;
  const end = pktDay();
  const start = addDays(end, 1 - days);
  const previousStart = addDays(start, -days);

  // Interactions are what the posts published in the period have gathered so far.
  const period = (from: string, to: string) =>
    stmt(
      db,
      `SELECT a.id AS account_id,
              (SELECT SUM(views) FROM social_account_metrics WHERE account_id = a.id AND day BETWEEN ?1 AND ?2) AS views,
              COUNT(p.id) AS posts,
              COALESCE(SUM(COALESCE(m.likes, 0) + COALESCE(m.comments, 0) + COALESCE(m.shares, 0) + COALESCE(m.saves, 0)), 0) AS interactions
       FROM social_accounts a
       LEFT JOIN social_posts p ON p.account_id = a.id AND p.status = 'published' AND p.published_at >= ?3 AND p.published_at < ?4
       LEFT JOIN social_post_metrics m ON m.post_id = p.id AND m.day = (SELECT MAX(day) FROM social_post_metrics WHERE post_id = p.id)
       GROUP BY a.id`,
      [from, to, pktDayStart(from).toISOString(), pktDayStart(addDays(to, 1)).toISOString()],
    );
  const [accounts, [current, before, daily, baseline], posts] = await Promise.all([
    listAccounts(db),
    db.batch([
      period(start, end),
      period(previousStart, addDays(start, -1)),
      stmt(db, "SELECT m.day, a.platform, SUM(m.views) AS views, SUM(m.followers) AS followers FROM social_account_metrics m JOIN social_accounts a ON a.id = m.account_id WHERE m.day BETWEEN ? AND ? GROUP BY m.day, a.platform", [start, end]),
      // Followers when the period began, or the first day we have.
      stmt(
        db,
        `SELECT account_id, followers FROM (
           SELECT account_id, followers, ROW_NUMBER() OVER (PARTITION BY account_id ORDER BY day < ?1 DESC, CASE WHEN day < ?1 THEN day END DESC, day) AS n FROM social_account_metrics WHERE followers IS NOT NULL
         ) WHERE n = 1`,
        [start],
      ),
    ]),
    all<PostRow>(db, `${POST_SELECT} WHERE p.status = 'published' AND p.published_at >= ? ORDER BY m.views DESC NULLS LAST, COALESCE(m.likes, 0) + COALESCE(m.comments, 0) DESC LIMIT ?`, [pktDayStart(start).toISOString(), topPosts]),
  ]);

  const now = new Map((current!.results as AccountPeriod[]).map((r) => [r.account_id, r]));
  const then = new Map((before!.results as AccountPeriod[]).map((r) => [r.account_id, r]));
  const began = new Map((baseline!.results as { account_id: string; followers: number }[]).map((r) => [r.account_id, r.followers]));
  const byAccount = accounts.map((a) => {
    const { views, posts: published, interactions } = now.get(a.id)!;
    return { id: a.id, platform: a.platform, name: a.name, status: a.status, followers: a.followers, followers_change: a.followers === null ? null : a.followers - began.get(a.id)!, views, posts: published, interactions };
  });
  // What a disconnected account had stays in its own row, but it no longer counts as our audience.
  const following = byAccount.filter((a) => a.status !== "disconnected");
  const sum = (values: (number | null)[]) => values.reduce<number>((total, v) => total + (v ?? 0), 0);
  const points = new Map((daily!.results as { day: string; platform: Platform; views: number | null; followers: number | null }[]).map((d) => [`${d.day} ${d.platform}`, d]));

  return {
    range: { start, end },
    totals: {
      followers: sum(following.map((a) => a.followers)),
      followers_change: sum(following.map((a) => a.followers_change)),
      views: sum(byAccount.map((a) => a.views)),
      posts: sum(byAccount.map((a) => a.posts)),
      interactions: sum(byAccount.map((a) => a.interactions)),
    },
    previous: { views: sum([...then.values()].map((r) => r.views)), posts: sum([...then.values()].map((r) => r.posts)), interactions: sum([...then.values()].map((r) => r.interactions)) },
    accounts: byAccount,
    // A day Meta gave no number for stays empty rather than zero.
    daily: Array.from({ length: days }, (_, i) => addDays(start, i)).map((day) => {
      const [facebook, instagram] = (["facebook", "instagram"] as const).map((platform) => points.get(`${day} ${platform}`));
      return { day, facebook_views: facebook?.views ?? null, instagram_views: instagram?.views ?? null, facebook_followers: facebook?.followers ?? null, instagram_followers: instagram?.followers ?? null };
    }),
    top_posts: posts.map((row) => toPost(env, row)),
  };
}
