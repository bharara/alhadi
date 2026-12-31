import { newId } from "../db";
import type { Env } from "../env";

export type PhotoSize = { width: number; height: number };
export type StoredPhoto = PhotoSize & { key: string };

// Uploads wait under social/, whose nightly cleanup deletes the ones no post uses.
export const newImageKey = () => `social/i-${newId()}`;
export const isUploadedImage = (key: string) => /^social\/i-[\w.-]{1,80}$/.test(key);

// Each photo is two R2 objects under one key: the full image and its thumbnail.
export const photoFiles = (key: string) => ({ full: `${key}-1600.webp`, thumb: `${key}-600.webp` });

const photoObjectKeys = (keys: string[]) => keys.flatMap((key) => Object.values(photoFiles(key)));

export function photoUrls(env: Env, key: string) {
  const { full, thumb } = photoFiles(key);
  return { full: `${env.MEDIA_URL}/${full}`, thumb: `${env.MEDIA_URL}/${thumb}` };
}

export async function putPhoto(env: Env, key: string, full: ArrayBuffer, thumb: ArrayBuffer, size?: PhotoSize): Promise<void> {
  const customMetadata = size && { width: String(size.width), height: String(size.height) };
  const meta = { httpMetadata: { contentType: "image/webp", cacheControl: "public, max-age=31536000, immutable" }, customMetadata };
  const names = photoFiles(key);
  await Promise.all([env.PHOTOS.put(names.full, full, meta), env.PHOTOS.put(names.thumb, thumb, meta)]);
}

/** Copies a photo to another key; false when it is no longer stored. */
export async function copyPhoto(env: Env, from: string, to: string, size: PhotoSize): Promise<boolean> {
  const names = photoFiles(from);
  const [full, thumb] = await Promise.all([env.PHOTOS.get(names.full), env.PHOTOS.get(names.thumb)]);
  if (!full || !thumb) return false;
  await putPhoto(env, to, await full.arrayBuffer(), await thumb.arrayBuffer(), size);
  return true;
}

/** The size putPhoto recorded, or null when there is no such photo. */
export async function photoSize(env: Env, key: string): Promise<PhotoSize | null> {
  const size = (await env.PHOTOS.head(photoFiles(key).full))?.customMetadata;
  return size?.width && size.height ? { width: Number(size.width), height: Number(size.height) } : null;
}

export async function deletePhotos(env: Env, keys: string[]): Promise<void> {
  if (keys.length) await env.PHOTOS.delete(photoObjectKeys(keys));
}

/** Deletes every object under a key prefix, e.g. an article's image folder. */
export async function deletePrefix(env: Env, prefix: string): Promise<void> {
  for (let cursor: string | undefined; ; ) {
    const page = await env.PHOTOS.list({ prefix, cursor });
    if (page.objects.length) await env.PHOTOS.delete(page.objects.map((o) => o.key));
    if (!page.truncated) return;
    cursor = page.cursor;
  }
}
