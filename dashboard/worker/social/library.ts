// Property photos and article covers, ready to reuse in a post.
import { articleCovers } from "../articles/store";
import type { Env } from "../env";
import { ApiError } from "../http";
import { propertiesWithPhotos } from "../inventory/photos";
import { copyPhoto, photoUrls, type StoredPhoto } from "../media/storage";
import { newImageKey } from "./media";

export async function library(env: Env) {
  const [properties, covers] = await Promise.all([propertiesWithPhotos(env.DB), articleCovers(env.DB)]);
  const view = (photo: StoredPhoto) => ({ ...photo, thumb: photoUrls(env, photo.key).thumb });
  return [
    ...properties.map(({ id, title, photos }) => ({ id, kind: "property" as const, title, photos: photos.map(view) })),
    ...covers.map(({ id, title, cover }) => ({ id, kind: "article" as const, title, photos: [view(cover)] })),
  ];
}

export async function copyFromLibrary(env: Env, keys: string[]): Promise<string[]> {
  const known = new Map((await library(env)).flatMap((group) => group.photos.map((photo) => [photo.key, photo])));
  return copyPhotos(
    env,
    keys.map((key) => {
      const photo = known.get(key);
      if (!photo) throw new ApiError(404, "That photo is no longer in the CRM");
      return photo;
    }),
  );
}

/** Copies the files, so a post keeps them when the property or article changes. */
export async function copyPhotos(env: Env, photos: StoredPhoto[]): Promise<string[]> {
  return Promise.all(
    photos.map(async ({ key: from, ...size }) => {
      const key = newImageKey();
      if (!(await copyPhoto(env, from, key, size))) throw new ApiError(404, "That photo is no longer in the CRM");
      return key;
    }),
  );
}
