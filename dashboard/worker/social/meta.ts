// Meta's Graph API for Facebook Pages and the Instagram accounts linked to them. No database here.
import { chunk } from "../db";
import type { Platform } from "./rules";

const VERSION = "v27.0";
const GRAPH_URL = `https://graph.facebook.com/${VERSION}`;
const DIALOG_URL = `https://www.facebook.com/${VERSION}/dialog/oauth`;
const TIMEOUT_MS = 120_000;
const TOKEN_REJECTED = 190;
// "Unknown error" and "service unavailable": the call may still have gone through.
const UNCLEAR_CODES = new Set([1, 2]);

const PERMISSIONS = [
  "pages_show_list",
  "pages_read_engagement",
  "pages_read_user_content",
  "pages_manage_posts",
  "pages_manage_engagement",
  "read_insights",
  "instagram_basic",
  "instagram_content_publish",
  "instagram_manage_comments",
  "instagram_manage_insights",
];

/** `unclear` means Meta gave no usable answer, so the call may have gone through. */
export class MetaError extends Error {
  constructor(
    readonly kind: "signed_out" | "refused" | "unclear",
    message: string,
  ) {
    super(message);
  }
}

type Params = Record<string, string>;
type GraphError = { message?: string; error_user_msg?: string; code?: number };
export type MetaApp = { id: string; secret: string; configId: string };
/** An account to call as. */
export type Target = { platform: Platform; external_id: string; name: string; token: string };

function errorFrom(error: GraphError): MetaError {
  const message = error.error_user_msg || error.message || "Meta refused the request";
  if (error.code === TOKEN_REJECTED) return new MetaError("signed_out", message);
  return new MetaError(UNCLEAR_CODES.has(error.code ?? 0) ? "unclear" : "refused", message);
}

async function call<T>(method: "GET" | "POST", path: string, params: Params): Promise<T> {
  const query = new URLSearchParams(params);
  let data: T & { error?: GraphError };
  try {
    const response = await fetch(method === "GET" ? `${GRAPH_URL}${path}?${query}` : `${GRAPH_URL}${path}`, {
      method,
      body: method === "POST" ? query : undefined,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    data = (await response.json()) as T & { error?: GraphError };
  } catch {
    throw new MetaError("unclear", "Meta didn't answer");
  }
  if (data?.error) throw errorFrom(data.error);
  return data;
}

const get = <T>(target: Target, path: string, params: Params = {}) => call<T>("GET", path, { ...params, access_token: target.token });
const post = <T>(target: Target, path: string, params: Params) => call<T>("POST", path, { ...params, access_token: target.token });

/** Many reads in one request, answered in order; one that Meta refuses comes back null. */
async function getMany<T>(target: Target, paths: string[]): Promise<(T | null)[]> {
  const out: (T | null)[] = [];
  for (const part of chunk(paths, 50)) {
    const replies = await post<({ code: number; body: string } | null)[]>(target, "/", {
      batch: JSON.stringify(part.map((relative_url) => ({ method: "GET", relative_url }))),
      include_headers: "false",
    });
    for (const reply of replies) {
      const data = reply ? (JSON.parse(reply.body) as T & { error?: GraphError }) : null;
      if (data?.error?.code === TOKEN_REJECTED) throw errorFrom(data.error);
      if (data?.error) console.warn("[social] Meta refused a read", data.error.message);
      out.push(data && !data.error ? data : null);
    }
  }
  return out;
}

const query = (path: string, params: Params) => `${path}?${new URLSearchParams(params)}`;

// Signing in

export function signInUrl(app: MetaApp, redirectUri: string, state: string): string {
  return `${DIALOG_URL}?${new URLSearchParams({ client_id: app.id, config_id: app.configId, redirect_uri: redirectUri, state, response_type: "code", auth_type: "rerequest" })}`;
}

/** The Pages the person allowed and their linked Instagram accounts, plus any permission they left out. */
export async function accountsFromCode(app: MetaApp, redirectUri: string, code: string): Promise<{ accounts: Target[]; missing: string[] }> {
  const token = async (grant: Params) => (await call<{ access_token: string }>("GET", "/oauth/access_token", { client_id: app.id, client_secret: app.secret, ...grant })).access_token;
  const shortLived = await token({ redirect_uri: redirectUri, code });
  // Page tokens taken from a long-lived user token don't expire.
  const access_token = await token({ grant_type: "fb_exchange_token", fb_exchange_token: shortLived });
  type Page = { id: string; name: string; access_token: string; instagram_business_account?: { id: string; username: string } };
  const [pages, permissions] = await Promise.all([
    call<{ data: Page[] }>("GET", "/me/accounts", { access_token, fields: "id,name,access_token,instagram_business_account{id,username}", limit: "100" }),
    call<{ data: { permission: string; status: string }[] }>("GET", "/me/permissions", { access_token }),
  ]);
  const granted = new Set(permissions.data.filter((p) => p.status === "granted").map((p) => p.permission));
  return {
    accounts: pages.data.flatMap((page): Target[] => {
      const facebook: Target = { platform: "facebook", external_id: page.id, name: page.name, token: page.access_token };
      const linked = page.instagram_business_account;
      return linked ? [facebook, { platform: "instagram", external_id: linked.id, name: linked.username, token: page.access_token }] : [facebook];
    }),
    missing: PERMISSIONS.filter((p) => !granted.has(p)),
  };
}

// Publishing

export type OutgoingMedia = { kind: "image" | "video"; url: string };
export type Sent = { external_id: string | null; url: string | null };

/** Steps before the one that publishes: if one gets no answer, nothing has gone out. */
async function preparing<T>(step: Promise<T>): Promise<T> {
  try {
    return await step;
  } catch (error) {
    if (error instanceof MetaError && error.kind === "unclear") throw new MetaError("refused", `${error.message}. Nothing was posted`);
    throw error;
  }
}

/** Posts to a Facebook Page. The id is null when Meta doesn't give the post's own; the next sync finds it. */
export async function publishToPage(page: Target, text: string, media: OutgoingMedia[]): Promise<Sent> {
  const feed = async (params: Params): Promise<Sent> => sentPost((await post<{ id: string }>(page, `/${page.external_id}/feed`, params)).id);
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

const sentPost = (id: string): Sent => ({ external_id: id, url: `https://www.facebook.com/${id}` });

/** Hands the files to Instagram, which prepares them before they can be published. */
export async function prepareOnInstagram(account: Target, caption: string, media: OutgoingMedia[]): Promise<string> {
  const create = async (params: Params) => (await preparing(post<{ id: string }>(account, `/${account.external_id}/media`, params))).id;
  const file = (item: OutgoingMedia): Params => (item.kind === "video" ? { media_type: "REELS", video_url: item.url } : { image_url: item.url });
  if (media.length === 1) return create({ ...file(media[0]!), caption });
  const children: string[] = [];
  for (const item of media) children.push(await create({ ...file(item), is_carousel_item: "true" }));
  return create({ media_type: "CAROUSEL", children: children.join(","), caption });
}

export async function containerStatus(account: Target, container: string): Promise<{ code: "IN_PROGRESS" | "FINISHED" | "PUBLISHED" | "ERROR" | "EXPIRED"; detail: string }> {
  const data = await get<{ status_code: "IN_PROGRESS" | "FINISHED" | "PUBLISHED" | "ERROR" | "EXPIRED"; status?: string }>(account, `/${container}`, { fields: "status_code,status" });
  return { code: data.status_code, detail: data.status ?? data.status_code };
}

/** A container publishes once, so repeating this never posts twice. */
export async function publishContainer(account: Target, container: string): Promise<string> {
  return (await post<{ id: string }>(account, `/${account.external_id}/media_publish`, { creation_id: container })).id;
}

export async function sendComment(account: Target, on: { post: string; comment: string | null }, message: string): Promise<string> {
  const path = !on.comment ? `/${on.post}/comments` : account.platform === "instagram" ? `/${on.comment}/replies` : `/${on.comment}/comments`;
  return (await post<{ id: string }>(account, path, { message })).id;
}

// Reading

export type FeedPost = { external_id: string; text: string; url: string | null; thumbnail_url: string | null; published_at: string; likes: number | null; comments: number; shares: number | null };

const iso = (value: string) => new Date(value).toISOString();

export async function recentPosts(account: Target, limit: number): Promise<FeedPost[]> {
  if (account.platform === "instagram") {
    type Media = { id: string; caption?: string; permalink?: string; media_type: string; media_url?: string; thumbnail_url?: string; timestamp: string; like_count?: number; comments_count?: number };
    const { data } = await get<{ data: Media[] }>(account, `/${account.external_id}/media`, {
      fields: "id,caption,permalink,media_type,media_url,thumbnail_url,timestamp,like_count,comments_count",
      limit: String(limit),
    });
    return data.map((m) => ({
      external_id: m.id,
      text: m.caption ?? "",
      url: m.permalink ?? null,
      thumbnail_url: m.thumbnail_url ?? (m.media_type === "VIDEO" ? null : (m.media_url ?? null)),
      published_at: iso(m.timestamp),
      likes: m.like_count ?? null,
      comments: m.comments_count ?? 0,
      shares: null,
    }));
  }
  type Summary = { summary?: { total_count?: number } };
  type PagePost = { id: string; message?: string; permalink_url?: string; full_picture?: string; created_time: string; shares?: { count: number }; reactions?: Summary; comments?: Summary };
  const { data } = await get<{ data: PagePost[] }>(account, `/${account.external_id}/posts`, {
    fields: "id,message,permalink_url,full_picture,created_time,shares,reactions.limit(0).summary(total_count),comments.filter(stream).limit(0).summary(total_count)",
    limit: String(limit),
  });
  return data.map((p) => ({
    external_id: p.id,
    text: p.message ?? "",
    url: p.permalink_url ?? null,
    thumbnail_url: p.full_picture ?? null,
    published_at: iso(p.created_time),
    likes: p.reactions?.summary?.total_count ?? null,
    comments: p.comments?.summary?.total_count ?? 0,
    shares: p.shares?.count ?? 0,
  }));
}

type Insight = { name: string; values?: { value: number; end_time?: string }[]; total_value?: { value: number } };
type Insights = { data: Insight[] };
export type PostInsights = { views: number | null; reach: number | null; shares: number | null; saves: number | null };

/** Views, reach, shares and saves per post, in the order asked; empty where Meta has none. */
export async function postInsights(account: Target, posts: string[]): Promise<PostInsights[]> {
  const metric = account.platform === "instagram" ? "views,reach,shares,saved" : "post_media_view,post_total_media_view_unique";
  const replies = await getMany<Insights>(
    account,
    posts.map((id) => query(`${id}/insights`, { metric })),
  );
  return replies.map((reply) => {
    const value = (name: string) => {
      const found = reply?.data.find((i) => i.name === name);
      return found?.values?.[0]?.value ?? found?.total_value?.value ?? null;
    };
    return {
      views: value("views") ?? value("post_media_view"),
      reach: value("reach") ?? value("post_total_media_view_unique"),
      shares: value("shares"),
      saves: value("saved"),
    };
  });
}

export async function profile(account: Target): Promise<{ name: string; followers: number | null }> {
  const name = account.platform === "instagram" ? "username" : "name";
  const data = await get<{ name?: string; username?: string; followers_count?: number }>(account, `/${account.external_id}`, { fields: `${name},followers_count` });
  return { name: data[name] ?? account.name, followers: data.followers_count ?? null };
}

/** Views on each of the given days (start and end instants), where Meta has them. */
export async function dailyViews(account: Target, days: { day: string; start: Date; end: Date }[]): Promise<{ day: string; views: number }[]> {
  const unix = (date: Date) => String(Math.floor(date.getTime() / 1000));
  if (account.platform === "facebook") {
    const last = days.at(-1)!;
    const [reply] = await getMany<Insights>(account, [
      query(`${account.external_id}/insights`, { metric: "page_media_view", period: "day", since: unix(days[0]!.start), until: unix(new Date(last.end.getTime() + 86_400_000)) }),
    ]);
    // Facebook stamps a day with the moment it ended.
    return (reply?.data[0]?.values ?? []).flatMap((v) => (v.end_time ? [{ day: new Date(Date.parse(iso(v.end_time)) - 86_400_000).toISOString().slice(0, 10), views: v.value }] : []));
  }
  const replies = await getMany<Insights>(
    account,
    days.map((d) => query(`${account.external_id}/insights`, { metric: "views", period: "day", metric_type: "total_value", since: unix(d.start), until: unix(d.end) })),
  );
  return replies.flatMap((reply, i) => {
    const views = reply?.data[0]?.total_value?.value;
    return views === undefined ? [] : [{ day: days[i]!.day, views }];
  });
}

export type FeedComment = { external_id: string; parent_external_id: string | null; author_name: string | null; from_us: boolean; text: string; likes: number; commented_at: string };

type PageComment = { id: string; message?: string; from?: { id: string; name: string }; created_time: string; parent?: { id: string }; like_count?: number };
type InstagramComment = { id: string; text?: string; username?: string; from?: { username?: string }; timestamp: string; like_count?: number; replies?: { data: InstagramComment[] } };
type CommentPage<T> = { data: T[]; paging?: { next?: string; cursors?: { after?: string } } };

const MAX_COMMENT_PAGES = 5;

/** Comments and replies on each post, newest first and in the order asked; null where Meta refused. Only a `complete` list shows what was deleted. */
export async function commentsOn(account: Target, posts: string[]): Promise<({ comments: FeedComment[]; complete: boolean } | null)[]> {
  const params: Params =
    account.platform === "instagram"
      ? { fields: "id,text,username,from,timestamp,like_count,replies{id,text,username,from,timestamp,like_count}", limit: "50" }
      : { fields: "id,message,from{id,name},created_time,parent{id},like_count", filter: "stream", order: "reverse_chronological", limit: "100" };
  const first = await getMany<CommentPage<PageComment & InstagramComment>>(
    account,
    posts.map((id) => query(`${id}/comments`, params)),
  );
  const out: ({ comments: FeedComment[]; complete: boolean } | null)[] = [];
  for (const [i, page] of first.entries()) {
    if (!page) {
      out.push(null);
      continue;
    }
    const all = [...page.data];
    let last = page;
    for (let n = 1; n < MAX_COMMENT_PAGES && last.paging?.next && last.paging.cursors?.after; n++) {
      last = await get(account, `/${posts[i]}/comments`, { ...params, after: last.paging.cursors.after });
      all.push(...last.data);
    }
    const comments = account.platform === "instagram" ? all.flatMap((c) => [fromInstagram(account, c, null), ...(c.replies?.data ?? []).map((r) => fromInstagram(account, r, c.id))]) : all.map((c) => fromPage(account, c));
    out.push({ comments, complete: !last.paging?.next });
  }
  return out;
}

const fromPage = (page: Target, c: PageComment): FeedComment => ({
  external_id: c.id,
  parent_external_id: c.parent?.id ?? null,
  author_name: c.from?.name ?? null,
  from_us: c.from?.id === page.external_id,
  text: c.message ?? "",
  likes: c.like_count ?? 0,
  commented_at: iso(c.created_time),
});

function fromInstagram(account: Target, c: InstagramComment, parent: string | null): FeedComment {
  const username = c.username ?? c.from?.username ?? null;
  return { external_id: c.id, parent_external_id: parent, author_name: username, from_us: username === account.name, text: c.text ?? "", likes: c.like_count ?? 0, commented_at: iso(c.timestamp) };
}
