import { z } from "zod";
import { all, newId, parseJson } from "../db";
import type { Env } from "../env";
import { ApiError } from "../http";
import { photoFiles, photoSize, photoUrls, type PhotoSize } from "../media/storage";
import type { OutgoingMedia } from "./meta/network";
import { MAX_RATIO, MIN_RATIO, VIDEO_TYPES, type Platform, type VideoType } from "./rules";

// Files live under social/: "social/i-<id>" is an image stored as a photo pair, "social/v-<id>.mp4" a video whose own key may also have a photo pair as its cover.
const FOLDER = "social/";
export const newImageKey = () => `${FOLDER}i-${newId()}`;
export const newVideoKey = (type: VideoType) => `${FOLDER}v-${newId()}.${VIDEO_TYPES[type]}`;

const NOT_OURS = "Upload the file here first";
export const videoKey = z.string().regex(/^social\/v-[\w.-]{1,80}$/, NOT_OURS);
export const imageKey = z.string().regex(/^social\/i-[\w.-]{1,80}$/, NOT_OURS);
export const mediaKey = z.string().regex(/^social\/[iv]-[\w.-]{1,80}$/, NOT_OURS);

/** `duration` and `cover` are null when the browser couldn't read the video, or it didn't come from one. */
export type MediaItem = ({ kind: "image"; key: string } & PhotoSize) | { kind: "video"; key: string; duration: number | null; cover: PhotoSize | null };

export const readMedia = (raw: string) => parseJson<MediaItem[]>(raw, []);

export const mediaView = (env: Env, item: MediaItem) => ({ ...item, thumb: item.kind === "image" || item.cover ? photoUrls(env, item.key).thumb : null });

/** Looks the files up in R2, so a post only ever holds files that are there. */
export async function resolveMedia(env: Env, keys: string[]): Promise<MediaItem[]> {
  return Promise.all(
    [...new Set(keys)].map(async (key): Promise<MediaItem> => {
      const photo = await photoSize(env, key);
      if (!videoKey.safeParse(key).success) {
        if (!photo) throw new ApiError(422, "One of the photos is no longer stored. Add it again");
        return { kind: "image", key, ...photo };
      }
      const video = await env.PHOTOS.head(key);
      if (!video) throw new ApiError(422, "The video is no longer stored. Add it again");
      const { duration } = video.customMetadata ?? {};
      return { kind: "video", key, duration: duration ? Number(duration) : null, cover: photo };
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
    const { width, height } = platform === "instagram" ? instagramSize(item) : item;
    const jpeg = await env.IMAGES.input(original.body as never)
      .transform({ width, height, fit: "cover" })
      .output({ format: "image/jpeg", quality: 88 });
    const key = `${item.key}-${platform}.jpg`;
    await env.PHOTOS.put(key, await jpeg.response().arrayBuffer(), { httpMetadata: { contentType: "image/jpeg" } });
    out.push({ kind: "image", url: `${env.MEDIA_URL}/${key}` });
  }
  return out;
}

const INSTAGRAM_MAX_WIDTH = 1440;

/** The largest size within the photo that Instagram accepts. */
function instagramSize({ width, height }: PhotoSize): PhotoSize {
  const crop = { width: Math.min(width, height * MAX_RATIO), height: Math.min(height, width / MIN_RATIO) };
  const scale = Math.min(1, INSTAGRAM_MAX_WIDTH / crop.width);
  const w = Math.floor(crop.width * scale);
  // Whole pixels can tip the shape just outside the limits, so the height is held within them.
  return { width: w, height: Math.min(Math.floor(w / MIN_RATIO), Math.max(Math.ceil(w / MAX_RATIO), Math.round(crop.height * scale))) };
}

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
