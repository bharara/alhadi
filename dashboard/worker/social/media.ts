import { sign, verify } from "hono/jwt";
import { z } from "zod";
import { all, first, newId, parseJson } from "../db";
import type { Env } from "../env";
import { ApiError } from "../http";
import { autoTitle, type InventoryType } from "../inventory/fields";
import { importImage, storeImage } from "../media/import";
import { photoFiles, photoSize, photoUrls, putPhoto, type PhotoSize } from "../media/storage";
import type { OutgoingMedia } from "./meta";
import { instagramRatio, MAX_MEDIA, MAX_VIDEO_BYTES, VIDEO_TYPES, type Platform, type VideoType } from "./rules";

// Files live under social/: "social/i-<id>" is an image stored as a photo pair, "social/v-<id>.mp4" a video whose own key may also have a photo pair as its cover.
const FOLDER = "social/";
const newImageKey = () => `${FOLDER}i-${newId()}`;
const newVideoKey = (type: VideoType) => `${FOLDER}v-${newId()}.${VIDEO_TYPES[type]}`;
const isVideoKey = (key: string) => key.startsWith(`${FOLDER}v-`);

export const mediaKey = z.string().regex(/^social\/[iv]-[\w.-]{1,80}$/, "Upload the file here first");

export type MediaItem = { kind: "image" | "video"; key: string; width: number; height: number; duration: number | null; has_cover: boolean };

export const readMedia = (raw: string) => parseJson<MediaItem[]>(raw, []);

export function mediaView(env: Env, item: MediaItem) {
  const { full, thumb } = photoUrls(env, item.key);
  const cover = item.kind === "image" || item.has_cover;
  return { ...item, url: item.kind === "video" ? `${env.MEDIA_URL}/${item.key}` : full, thumb: cover ? thumb : null };
}

/** Looks the files up in R2, so a post only ever holds files that are there. */
export async function resolveMedia(env: Env, keys: string[]): Promise<MediaItem[]> {
  if (keys.length > MAX_MEDIA) throw new ApiError(422, `A post takes up to ${MAX_MEDIA} files`);
  return Promise.all(
    [...new Set(keys)].map(async (key): Promise<MediaItem> => {
      const cover = await photoSize(env, key);
      if (!isVideoKey(key)) {
        if (!cover) throw new ApiError(422, "One of the photos is no longer stored. Add it again");
        return { kind: "image", key, ...cover, duration: null, has_cover: true };
      }
      const video = await env.PHOTOS.head(key);
      if (!video) throw new ApiError(422, "The video is no longer stored. Add it again");
      const { duration } = video.customMetadata ?? {};
      return { kind: "video", key, width: cover?.width ?? 0, height: cover?.height ?? 0, duration: duration ? Number(duration) : null, has_cover: Boolean(cover) };
    }),
  );
}

/** Addresses Meta can fetch. It takes JPEG, so each image gets a JPEG copy, cropped where Instagram needs it. */
export async function outgoingMedia(env: Env, items: MediaItem[], platform: Platform): Promise<OutgoingMedia[]> {
  const out: OutgoingMedia[] = [];
  for (const item of items) {
    if (item.kind === "video") {
      out.push({ kind: "video", url: `${env.MEDIA_URL}/${item.key}` });
      continue;
    }
    const original = await env.PHOTOS.get(photoFiles(item.key).full);
    if (!original) throw new Error("One of the photos is no longer stored");
    const size = platform === "instagram" ? instagramSize(item) : { width: item.width, height: item.height };
    const jpeg = await env.IMAGES.input(original.body as never)
      .transform({ ...size, fit: "cover" })
      .output({ format: "image/jpeg", quality: 88 });
    const key = `${item.key}-${platform}.jpg`;
    await env.PHOTOS.put(key, await jpeg.response().arrayBuffer(), { httpMetadata: { contentType: "image/jpeg" } });
    out.push({ kind: "image", url: `${env.MEDIA_URL}/${key}` });
  }
  return out;
}

const INSTAGRAM_MAX_WIDTH = 1440;

/** The largest size within the photo that Instagram accepts; rounding never leaves its allowed ratios. */
function instagramSize({ width, height }: PhotoSize): PhotoSize {
  const ratio = instagramRatio(width, height);
  const cropped = ratio > width / height ? { width, height: Math.floor(width / ratio) } : { width: Math.floor(height * ratio), height };
  const scale = Math.min(1, INSTAGRAM_MAX_WIDTH / cropped.width);
  return { width: Math.floor(cropped.width * scale), height: Math.ceil(cropped.height * scale) };
}

// Adding files

/** Stores an already resized image, or a video's cover when given the video's key. */
export async function addImage(env: Env, image: PhotoSize & { full: Blob; thumb: Blob }, key = newImageKey()): Promise<string> {
  await putPhoto(env, key, await image.full.arrayBuffer(), await image.thumb.arrayBuffer(), { width: image.width, height: image.height });
  return key;
}

/** Property photos (as on the website) and article covers, ready to reuse in a post. */
export async function library(env: Env) {
  type PhotoRow = { property_id: string; size: string; type: InventoryType; block: string | null; web_title: string | null; key: string; width: number; height: number };
  type CoverRow = { id: string; title: string; key: string; width: number; height: number };
  const [photos, covers] = await Promise.all([
    all<PhotoRow>(
      env.DB,
      `SELECT i.id AS property_id, i.size, i.type, i.block, i.web_title, p.storage_key AS key, p.width, p.height
       FROM property_photos p JOIN inventory_items i ON i.id = p.property_id ORDER BY i.published DESC, i.created_at DESC, i.id, p.sort_order LIMIT 1000`,
    ),
    all<CoverRow>(env.DB, "SELECT id, title, cover_key AS key, cover_width AS width, cover_height AS height FROM articles WHERE cover_key IS NOT NULL ORDER BY created_at DESC LIMIT 200"),
  ]);
  const view = ({ key, width, height }: PhotoSize & { key: string }) => ({ key, width, height, thumb: photoUrls(env, key).thumb });
  return [
    ...[...Map.groupBy(photos, (p) => p.property_id).entries()].map(([id, rows]) => ({ id, kind: "property" as const, title: rows[0]!.web_title || autoTitle(rows[0]!), photos: rows.map(view) })),
    ...covers.map((c) => ({ id: c.id, kind: "article" as const, title: c.title, photos: [view(c)] })),
  ];
}

/** Copies library photos, so a post keeps them when the property or article changes. */
export async function copyFromLibrary(env: Env, keys: string[]): Promise<string[]> {
  return Promise.all(
    keys.map(async (key) => {
      const known = await first<PhotoSize>(
        env.DB,
        `SELECT width, height FROM property_photos WHERE storage_key = ?1 UNION ALL SELECT cover_width, cover_height FROM articles WHERE cover_key = ?1 LIMIT 1`,
        [key],
      );
      const { full, thumb } = photoFiles(key);
      const [a, b] = known ? await Promise.all([env.PHOTOS.get(full), env.PHOTOS.get(thumb)]) : [];
      if (!known || !a || !b) throw new ApiError(404, "That photo is no longer in the CRM");
      return addImage(env, { ...known, full: (await a.blob()) as never, thumb: (await b.blob()) as never });
    }),
  );
}

export async function propertyPhotoKeys(env: Env, propertyId: string): Promise<string[]> {
  const rows = await all<{ storage_key: string }>(env.DB, "SELECT storage_key FROM property_photos WHERE property_id = ? ORDER BY sort_order, created_at LIMIT ?", [propertyId, MAX_MEDIA]);
  if (!rows.length) throw new ApiError(422, "That property has no photos");
  return rows.map((r) => r.storage_key);
}

const TOO_LARGE = `Videos can be up to ${MAX_VIDEO_BYTES / 1024 / 1024} MB`;
const isVideoType = (type: string | null | undefined): type is VideoType => Boolean(type && type in VIDEO_TYPES);

/** Copies an image or video from a public https address. */
export async function importMedia(env: Env, url: string): Promise<string> {
  if (!/^https:\/\//i.test(url)) throw new ApiError(422, "Files need a public https:// address");
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) }).catch(() => null);
  if (!response?.ok || !response.body) throw new ApiError(422, `${url} couldn't be downloaded`);
  const type = response.headers.get("Content-Type")?.split(";")[0];
  if (!isVideoType(type)) {
    await response.body.cancel();
    try {
      return (await importImage(env, `${FOLDER}i-`, url)).key;
    } catch (error) {
      if (error instanceof ApiError && error.status === 422) throw new ApiError(422, `${url}: ${error.message}. Videos need to be MP4 or MOV`);
      throw error;
    }
  }
  const size = Number(response.headers.get("Content-Length"));
  if (!size || size > MAX_VIDEO_BYTES) {
    await response.body.cancel();
    throw new ApiError(422, size ? TOO_LARGE : `${url} doesn't say how large it is. Upload the video instead`);
  }
  const key = newVideoKey(type);
  await env.PHOTOS.put(key, response.body as never, { httpMetadata: { contentType: type } });
  return key;
}

// The dashboard sends a video in parts, since one request to the Worker holds at most 100 MB.
export const VIDEO_PART_BYTES = 50 * 1024 * 1024;

export const videoStart = z.object({
  type: z.enum(Object.keys(VIDEO_TYPES) as [VideoType, ...VideoType[]], "Videos need to be MP4 or MOV"),
  size: z.number().int().min(1).max(MAX_VIDEO_BYTES, TOO_LARGE),
  /** Seconds; null when the browser couldn't read the video. */
  duration: z.number().min(0).max(86_400).nullable(),
});

export async function startVideo(env: Env, { type, duration }: z.output<typeof videoStart>) {
  const key = newVideoKey(type);
  const upload = await env.PHOTOS.createMultipartUpload(key, { httpMetadata: { contentType: type }, customMetadata: duration === null ? {} : { duration: String(duration) } });
  return { key, upload_id: upload.uploadId, part_bytes: VIDEO_PART_BYTES };
}

export async function addVideoPart(env: Env, key: string, uploadId: string, part: number, body: ReadableStream) {
  return env.PHOTOS.resumeMultipartUpload(key, uploadId).uploadPart(part, body as never);
}

export async function finishVideo(env: Env, key: string, uploadId: string, parts: { partNumber: number; etag: string }[]): Promise<void> {
  const video = await env.PHOTOS.resumeMultipartUpload(key, uploadId).complete(parts);
  if (video.size <= MAX_VIDEO_BYTES) return;
  await env.PHOTOS.delete(key);
  throw new ApiError(422, TOO_LARGE);
}

// Upload links let an AI app send a file with one PUT, without a dashboard session.
const LINK_TTL_S = 60 * 60;
const LINK_MAX_BYTES = 100 * 1024 * 1024;
const linkSecret = (env: Env) => `bbd-social-upload\0${env.SESSION_SECRET}`;
const linkClaims = z.object({ key: mediaKey, type: z.string() });
export const UPLOAD_TYPES = ["image/jpeg", "image/png", "image/webp", "video/mp4", "video/quicktime"] as const;

export async function createUploadLink(env: Env, type: (typeof UPLOAD_TYPES)[number]) {
  const key = isVideoType(type) ? newVideoKey(type) : newImageKey();
  const token = await sign({ key, type, exp: Math.floor(Date.now() / 1000) + LINK_TTL_S }, linkSecret(env), "HS256");
  return { key, upload_url: `${env.APP_URL.replace(/\/$/, "")}/api/social-upload/${token}`, method: "PUT", content_type: type, max_bytes: LINK_MAX_BYTES, expires_in_seconds: LINK_TTL_S };
}

export async function receiveUpload(env: Env, token: string, request: Request): Promise<{ key: string }> {
  const claims = linkClaims.safeParse(await verify(token, linkSecret(env), "HS256").catch(() => null));
  if (!claims.success) throw new ApiError(403, "This upload link has expired. Ask for a new one");
  const { key, type } = claims.data;
  const size = Number(request.headers.get("Content-Length"));
  if (!request.body || !size) throw new ApiError(411, "Send the file as the request body, with its Content-Length");
  if (isVideoType(type)) {
    if (size > LINK_MAX_BYTES) throw new ApiError(413, "Upload links take files up to 100 MB. Use the dashboard for larger videos");
    await env.PHOTOS.put(key, request.body as never, { httpMetadata: { contentType: type } });
  } else {
    if (size > 10 * 1024 * 1024) throw new ApiError(413, "Images can be up to 10 MB");
    await storeImage(env, key, await request.blob());
  }
  return { key };
}

// Cleaning up

const DAY_MS = 86_400_000;
const COPY = /(-1600\.webp|-600\.webp|-(?:facebook|instagram)\.jpg)$/;

/** Deletes files no post needs: uploads never used, and once a post is live everything but its thumbnails. */
export async function deleteUnusedMedia(env: Env): Promise<void> {
  const rows = await all<{ key: string; live: number }>(
    env.DB,
    "SELECT json_extract(m.value, '$.key') AS key, MIN(p.status = 'published') AS live FROM social_posts p, json_each(p.media) m GROUP BY 1",
  );
  const live = new Map(rows.map((r) => [r.key, Boolean(r.live)]));
  for (let cursor: string | undefined; ; ) {
    const page = await env.PHOTOS.list({ prefix: FOLDER, cursor });
    const unused = page.objects.filter((o) => {
      if (Date.now() - o.uploaded.getTime() < DAY_MS) return false;
      const isLive = live.get(o.key.replace(COPY, ""));
      return isLive === undefined || (isLive && !o.key.endsWith("-600.webp"));
    });
    if (unused.length) await env.PHOTOS.delete(unused.map((o) => o.key));
    if (!page.truncated) return;
    cursor = page.cursor;
  }
}
