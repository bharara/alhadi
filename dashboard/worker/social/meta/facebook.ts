import { get, getMany, post, preparing, type Params, type Target } from "./graph";
import { iso, readComments, readInsights, unix, type FeedPost, type Insights, type Network, type OutgoingMedia } from "./network";

export type Sent = { external_id: string | null; url: string | null };

const sentPost = (id: string): Sent => ({ external_id: id, url: `https://www.facebook.com/${id}` });

/** Posts to the Page. The id is null when Meta doesn't give the post's own; the next sync finds it. */
export async function publishToPage(page: Target, text: string, media: OutgoingMedia[]): Promise<Sent> {
  const feed = async (params: Params) => sentPost((await post<{ id: string }>(page, `/${page.external_id}/feed`, params)).id);
  const [only] = media;
  if (!only) {
    // Facebook shows a link's preview only when the link is also sent on its own.
    const link = text.match(/https?:\/\/[^\s<>"]+[^\s<>".,;:!?)]/)?.[0];
    return feed({ message: text, ...(link ? { link } : {}) });
  }
  if (only.kind === "video") {
    const video = await post<{ id: string }>(page, `/${page.external_id}/videos`, { file_url: only.url, description: text });
    const details = await get<{ post_id?: string }>(page, `/${video.id}`, { fields: "post_id" }).catch(() => null);
    return details?.post_id ? sentPost(details.post_id.includes("_") ? details.post_id : `${page.external_id}_${details.post_id}`) : { external_id: null, url: null };
  }
  if (media.length === 1) {
    const photo = await post<{ post_id?: string }>(page, `/${page.external_id}/photos`, { url: only.url, caption: text });
    return photo.post_id ? sentPost(photo.post_id) : { external_id: null, url: null };
  }
  const params: Params = { message: text };
  for (const [index, item] of media.entries()) {
    const photo = await preparing(post<{ id: string }>(page, `/${page.external_id}/photos`, { url: item.url, published: "false" }));
    params[`attached_media[${index}]`] = JSON.stringify({ media_fbid: photo.id });
  }
  return feed(params);
}

type Summary = { summary?: { total_count?: number } };
type PagePost = { id: string; message?: string; permalink_url?: string; full_picture?: string; created_time: string; shares?: { count: number }; reactions?: Summary; comments?: Summary };
const POST_FIELDS = "id,message,permalink_url,full_picture,created_time,shares,reactions.limit(0).summary(total_count),comments.filter(stream).limit(0).summary(total_count)";

const toFeedPost = (p: PagePost): FeedPost => ({
  external_id: p.id,
  text: p.message ?? "",
  url: p.permalink_url ?? null,
  thumbnail_url: p.full_picture ?? null,
  published_at: iso(p.created_time),
  likes: p.reactions?.summary?.total_count ?? null,
  comments: p.comments?.summary?.total_count ?? 0,
  shares: p.shares?.count ?? 0,
});

type PageComment = { id: string; message?: string; from?: { id: string; name: string }; created_time: string; parent?: { id: string }; like_count?: number };

export const facebook: Network = {
  async recentPosts(page, limit) {
    return (await get<{ data: PagePost[] }>(page, `/${page.external_id}/posts`, { fields: POST_FIELDS, limit: String(limit) })).data.map(toFeedPost);
  },
  async postsById(page, ids) {
    return (await getMany<PagePost>(page, ids.map((id) => ({ path: id, params: { fields: POST_FIELDS } })))).map((p) => p && toFeedPost(p));
  },
  postInsights: (page, ids) => readInsights(page, ids, { views: "post_media_view", reach: "post_total_media_view_unique", shares: null, saves: null }),
  async commentsOn(page, ids) {
    const lists = await readComments<PageComment>(page, ids, { fields: "id,message,from{id,name},created_time,parent{id},like_count", filter: "stream", order: "reverse_chronological", limit: "100" });
    return lists.map(
      (list) =>
        list && {
          complete: list.complete,
          comments: list.comments.map((c) => ({
            external_id: c.id,
            parent_external_id: c.parent?.id ?? null,
            author_name: c.from?.name ?? null,
            from_us: c.from?.id === page.external_id,
            text: c.message ?? "",
            likes: c.like_count ?? 0,
            commented_at: iso(c.created_time),
          })),
        },
    );
  },
  async profile(page) {
    const data = await get<{ name: string; followers_count?: number }>(page, `/${page.external_id}`, { fields: "name,followers_count" });
    return { name: data.name, followers: data.followers_count ?? null };
  },
  async dailyViews(page, days) {
    const until = new Date(days.at(-1)!.end.getTime() + 86_400_000);
    const [reply] = await getMany<Insights>(page, [{ path: `${page.external_id}/insights`, params: { metric: "page_media_view", period: "day", since: unix(days[0]!.start), until: unix(until) } }]);
    // Facebook's day starts at 13:00 or 12:00 in Pakistan. It stamps one with its end, and answers 0 for one that hasn't started.
    return (reply?.data[0]?.values ?? []).flatMap((v) => {
      const start = Date.parse(v.end_time ?? "") - 86_400_000;
      return start <= Date.now() ? [{ day: new Date(start).toISOString().slice(0, 10), views: v.value }] : [];
    });
  },
  async sendComment(page, on, message) {
    return (await post<{ id: string }>(page, `/${on.comment ?? on.post}/comments`, { message })).id;
  },
};
