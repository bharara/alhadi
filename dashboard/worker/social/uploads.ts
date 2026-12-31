import { sign, verify } from "hono/jwt";
import { z } from "zod";
import { appUrl, type Env } from "../env";
import { ApiError } from "../http";
import { readImage, storeImage } from "../media/import";
import { newImageKey, photoFiles, putPhoto, type PhotoSize } from "../media/storage";
import { mediaKey, newVideoKey } from "./media";
import { isVideoType, MAX_VIDEO_BYTES, VIDEO_TYPES, type VideoType } from "./rules";

type ResizedImage = PhotoSize & { full: Blob; thumb: Blob };

const putImage = async (env: Env, key: string, { full, thumb, width, height }: ResizedImage) => putPhoto(env, key, await full.arrayBuffer(), await thumb.arrayBuffer(), { width, height });

export async function addImage(env: Env, image: ResizedImage): Promise<string> {
  const key = newImageKey();
  await putImage(env, key, image);
  return key;
}

const TOO_LARGE = `Videos can be up to ${MAX_VIDEO_BYTES / 1024 / 1024} MB`;

/** Copies an image or video from a public https address. */
export async function importMedia(env: Env, url: string): Promise<string> {
  if (!/^https:\/\//i.test(url)) throw new ApiError(422, "Files need a public https:// address");
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) }).catch(() => null);
  if (!response?.ok || !response.body) throw new ApiError(422, `${url} couldn't be downloaded`);
  const type = response.headers.get("Content-Type")?.split(";")[0];
  if (!isVideoType(type)) {
    const key = newImageKey();
    await explaining(`${url} can't be used`, async () => storeImage(env, key, await readImage(response)));
    return key;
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

/** Turns what is wrong with an image ("it is over 10 MB") into a full message. */
async function explaining<T>(problem: string, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof ApiError && error.status === 422) throw new ApiError(422, `${problem}: ${error.message}. Photos need to be JPEG, PNG or WebP, and videos MP4 or MOV`);
    throw error;
  }
}

// The dashboard sends a video in parts, since one request to the Worker holds at most 100 MB.
const VIDEO_PART_BYTES = 50 * 1024 * 1024;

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

/** Only while the video is being uploaded, so the cover of one already in a post can't change. */
export async function addVideoCover(env: Env, key: string, image: ResizedImage): Promise<void> {
  if (await env.PHOTOS.head(key)) throw new ApiError(409, "The video is already uploaded");
  await putImage(env, key, image);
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
const LINK_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const linkSecret = (env: Env) => `bbd-social-upload\0${env.SESSION_SECRET}`;
const linkClaims = z.object({ key: mediaKey, type: z.string() });
export const UPLOAD_TYPES = ["image/jpeg", "image/png", "image/webp", "video/mp4", "video/quicktime"] as const;

export async function createUploadLink(env: Env, type: (typeof UPLOAD_TYPES)[number]) {
  const key = isVideoType(type) ? newVideoKey(type) : newImageKey();
  const token = await sign({ key, type, exp: Math.floor(Date.now() / 1000) + LINK_TTL_S }, linkSecret(env), "HS256");
  return { key, upload_url: appUrl(env, `/api/social-upload/${token}`), method: "PUT", content_type: type, max_bytes: isVideoType(type) ? LINK_MAX_BYTES : LINK_MAX_IMAGE_BYTES, expires_in_seconds: LINK_TTL_S };
}

export async function receiveUpload(env: Env, token: string, request: Request): Promise<{ key: string }> {
  const claims = linkClaims.safeParse(await verify(token, linkSecret(env), "HS256").catch(() => null));
  if (!claims.success) throw new ApiError(403, "This upload link has expired. Ask for a new one");
  const { key, type } = claims.data;
  // What used the first file has already copied it.
  if (await env.PHOTOS.head(isVideoType(type) ? key : photoFiles(key).full)) throw new ApiError(409, "This upload link was already used. Ask for a new one");
  const size = Number(request.headers.get("Content-Length"));
  if (!request.body || !size) throw new ApiError(411, "Send the file as the request body, with its Content-Length");
  if (isVideoType(type)) {
    if (size > LINK_MAX_BYTES) throw new ApiError(413, "Upload links take files up to 100 MB. Use the dashboard for larger videos");
    await env.PHOTOS.put(key, request.body as never, { httpMetadata: { contentType: type } });
  } else {
    if (size > LINK_MAX_IMAGE_BYTES) throw new ApiError(413, "Images can be up to 10 MB");
    await explaining("The file can't be used", async () => storeImage(env, key, await request.blob()));
  }
  return { key };
}
