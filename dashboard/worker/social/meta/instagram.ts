import { get, getMany, post, preparing, type Params, type Target } from "./graph";
import { iso, readComments, readInsights, unix, type FeedComment, type FeedPost, type Insights, type Network, type OutgoingMedia } from "./network";

/** Hands over the files, which Instagram prepares in a container before they can be published. */
export async function prepareOnInstagram(account: Target, caption: string, media: OutgoingMedia[]): Promise<string> {
  const create = async (params: Params) => (await preparing(post<{ id: string }>(account, `/${account.external_id}/media`, params))).id;
  const file = (item: OutgoingMedia): Params => (item.kind === "video" ? { media_type: "REELS", video_url: item.url } : { image_url: item.url });
  if (media.length === 1) return create({ ...file(media[0]!), caption });
  const children: string[] = [];
  for (const item of media) children.push(await create({ ...file(item), is_carousel_item: "true" }));
  return create({ media_type: "CAROUSEL", children: children.join(","), caption });
}

type ContainerCode = "IN_PROGRESS" | "FINISHED" | "PUBLISHED" | "ERROR" | "EXPIRED";

export async function containerStatus(account: Target, container: string): Promise<{ code: ContainerCode; detail: string }> {
  const data = await get<{ status_code: ContainerCode; status?: string }>(account, `/${container}`, { fields: "status_code,status" });
  return { code: data.status_code, detail: data.status ?? data.status_code };
}

/** A container publishes once, so repeating this never posts twice. */
export async function publishContainer(account: Target, container: string): Promise<string> {
  return (await post<{ id: string }>(account, `/${account.external_id}/media_publish`, { creation_id: container })).id;
}

type Media = { id: string; caption?: string; permalink?: string; media_type: string; media_url?: string; thumbnail_url?: string; timestamp: string; like_count?: number; comments_count?: number };
const POST_FIELDS = "id,caption,permalink,media_type,media_url,thumbnail_url,timestamp,like_count,comments_count";

const toFeedPost = (m: Media): FeedPost => ({
  external_id: m.id,
  text: m.caption ?? "",
  url: m.permalink ?? null,
  thumbnail_url: m.thumbnail_url ?? (m.media_type === "VIDEO" ? null : (m.media_url ?? null)),
  published_at: iso(m.timestamp),
  likes: m.like_count ?? null,
  comments: m.comments_count ?? 0,
  shares: null,
});

type Comment = { id: string; text?: string; username?: string; from?: { username?: string }; timestamp: string; like_count?: number };
type Thread = Comment & { replies?: { data: Comment[]; paging?: { next?: string } } };
const COMMENT_FIELDS = "id,text,username,from,timestamp,like_count";

function toComment(account: Target, c: Comment, parent: string | null): FeedComment {
  const username = c.username ?? c.from?.username ?? null;
  return { external_id: c.id, parent_external_id: parent, author_name: username, from_us: username === account.name, text: c.text ?? "", likes: c.like_count ?? 0, commented_at: iso(c.timestamp) };
}

export const instagram: Network = {
  async recentPosts(account, limit) {
    return (await get<{ data: Media[] }>(account, `/${account.external_id}/media`, { fields: POST_FIELDS, limit: String(limit) })).data.map(toFeedPost);
  },
  async postsById(account, ids) {
    return (await getMany<Media>(account, ids.map((id) => ({ path: id, params: { fields: POST_FIELDS } })))).map((m) => m && toFeedPost(m));
  },
  postInsights: (account, ids) => readInsights(account, ids, { views: "views", reach: "reach", shares: "shares", saves: "saved" }),
  async commentsOn(account, ids) {
    const lists = await readComments<Thread>(account, ids, { fields: `${COMMENT_FIELDS},replies.limit(50){${COMMENT_FIELDS}}`, limit: "50" });
    return lists.map(
      (list) =>
        list && {
          complete: list.complete && !list.comments.some((c) => c.replies?.paging?.next),
          comments: list.comments.flatMap((c) => [toComment(account, c, null), ...(c.replies?.data ?? []).map((r) => toComment(account, r, c.id))]),
        },
    );
  },
  async profile(account) {
    const data = await get<{ username: string; followers_count?: number }>(account, `/${account.external_id}`, { fields: "username,followers_count" });
    return { name: data.username, followers: data.followers_count ?? null };
  },
  async dailyViews(account, days) {
    const replies = await getMany<Insights>(
      account,
      days.map((d) => ({ path: `${account.external_id}/insights`, params: { metric: "views", period: "day", metric_type: "total_value", since: unix(d.start), until: unix(d.end) } })),
    );
    return replies.flatMap((reply, i) => {
      const views = reply?.data[0]?.total_value?.value;
      return views === undefined ? [] : [{ day: days[i]!.day, views }];
    });
  },
  async sendComment(account, on, message) {
    return (await post<{ id: string }>(account, on.comment ? `/${on.comment}/replies` : `/${on.post}/comments`, { message })).id;
  },
};
