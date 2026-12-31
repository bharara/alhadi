import type { Env } from "../env";
import { ApiError } from "../http";
import { imageKey } from "../social/media";
import { copyPhoto, photoSize, putPhoto, type StoredPhoto } from "./storage";

const MAX_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
// Images error codes that blame the file: too large, not an image, over 100 megapixels, unsupported, malformed.
const BAD_IMAGE = new Set([9402, 9412, 9413, 9520, 9523]);

/** The key comes from the source, so importing it again finds the first copy. */
async function keyFor(folder: string, source: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  return `${folder}${[...new Uint8Array(digest, 0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}

export async function findImported(env: Env, folder: string, source: string): Promise<StoredPhoto | null> {
  const key = await keyFor(folder, source);
  const size = await photoSize(env, key);
  return size && { key, ...size };
}

/** Copies an image from a public https address, a data: URL or an upload link's key into R2; a 422 means the image itself is at fault. */
export async function importImage(env: Env, folder: string, source: string): Promise<StoredPhoto> {
  if (imageKey.safeParse(source).success) return copyUpload(env, source, await keyFor(folder, source));
  if (!/^(https:\/\/|data:image\/)/i.test(source)) throw new ApiError(422, "it isn't a public https:// address");
  return storeImage(env, await keyFor(folder, source), await download(source));
}

async function copyUpload(env: Env, from: string, key: string): Promise<StoredPhoto> {
  const size = await photoSize(env, from);
  if (!size || !(await copyPhoto(env, from, key, size))) throw new ApiError(422, "no file was sent to its upload link, or it was sent over a day ago");
  return { key, ...size };
}

/** Resizes an image into R2 as the full and thumbnail pair. */
export async function storeImage(env: Env, key: string, original: Blob): Promise<StoredPhoto> {
  try {
    if (!("width" in (await env.IMAGES.info(original.stream() as never)))) throw new ApiError(422, "SVG images aren't supported");
    const full = await resize(env, original, 1600, 82);
    const thumb = await resize(env, original, 600, 80);
    // Measured after resizing, which also applies a phone photo's rotation.
    const info = await env.IMAGES.info(new Blob([full]).stream() as never);
    if (!("width" in info)) throw new Error(`Unexpected image format ${info.format}`);
    const size = { width: info.width, height: info.height };
    await putPhoto(env, key, full, thumb, size);
    return { key, ...size };
  } catch (error) {
    if (error instanceof ApiError) throw error;
    if (BAD_IMAGE.has((error as { code?: number }).code ?? 0)) throw new ApiError(422, "it isn't an image we can read");
    console.error("[media] image import failed", error);
    throw new ApiError(503, "Images can't be processed right now. Nothing was saved; try again later.");
  }
}

async function resize(env: Env, image: Blob, maxEdge: number, quality: number): Promise<ArrayBuffer> {
  const result = await env.IMAGES.input(image.stream() as never)
    .transform({ width: maxEdge, height: maxEdge, fit: "scale-down" })
    .output({ format: "image/webp", quality, anim: false });
  return result.response().arrayBuffer();
}

async function download(source: string): Promise<Blob> {
  const response = await fetch(source, { headers: { Accept: "image/*" }, signal: AbortSignal.timeout(TIMEOUT_MS) }).catch(() => null);
  if (!response) throw new ApiError(422, "it couldn't be downloaded");
  return readImage(response);
}

/** The image a response holds, up to the size limit. */
export async function readImage(response: Response): Promise<Blob> {
  try {
    if (!response.ok || !response.body) throw new ApiError(422, `its address answered ${response.status}`);
    if (response.headers.get("Content-Type")?.startsWith("text/")) throw new ApiError(422, "its address opens a web page, not an image");
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    for (const reader = response.body.getReader(); ; ) {
      const { done, value } = await reader.read();
      if (done) return new Blob(chunks);
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        throw new ApiError(422, "it is over 10 MB");
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ApiError) throw error;
    throw new ApiError(422, "it couldn't be downloaded");
  }
}
