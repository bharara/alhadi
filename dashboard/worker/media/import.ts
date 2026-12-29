import type { Env } from "../env";
import { ApiError } from "../http";
import { putPhoto } from "./storage";

const MAX_BYTES = 10 * 1024 * 1024;
const TIMEOUT_MS = 15_000;

export type ImportedImage = { key: string; width: number; height: number };

/**
 * Copies an image from a public https address (or a data: URL) into R2 as the same two WebP files an upload makes.
 * The key comes from the source, so saving the same article again reuses the copy.
 */
export async function importImage(env: Env, folder: string, source: string): Promise<ImportedImage> {
  if (!/^(https:\/\/|data:image\/)/i.test(source)) throw new ApiError(422, "it isn't a public https:// address");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(source));
  const key = `${folder}${[...new Uint8Array(digest, 0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
  const stored = (await env.PHOTOS.head(`${key}-1600.webp`))?.customMetadata;
  if (stored?.width && stored.height) return { key, width: Number(stored.width), height: Number(stored.height) };

  const original = await download(source);
  let full: ArrayBuffer, thumb: ArrayBuffer, width: number, height: number;
  try {
    [full, thumb] = await Promise.all([resize(env, original, 1600, 82), resize(env, original, 600, 80)]);
    // Measured after resizing, which also applies a phone photo's rotation.
    const info = await env.IMAGES.info(streamOf(full));
    if (!("width" in info)) throw new Error(`unexpected format ${info.format}`);
    ({ width, height } = info);
  } catch (error) {
    console.warn("[media] image conversion failed", error);
    throw new ApiError(422, "it couldn't be converted (is it a JPEG, PNG or WebP image?)");
  }
  await putPhoto(env, key, full, thumb, { width: String(width), height: String(height) });
  return { key, width, height };
}

const streamOf = (bytes: ArrayBuffer) => new Blob([bytes]).stream() as never;

async function resize(env: Env, image: ArrayBuffer, maxEdge: number, quality: number): Promise<ArrayBuffer> {
  const result = await env.IMAGES.input(streamOf(image))
    .transform({ width: maxEdge, height: maxEdge, fit: "scale-down" })
    .output({ format: "image/webp", quality, anim: false });
  return result.response().arrayBuffer();
}

async function download(source: string): Promise<ArrayBuffer> {
  let response: Response;
  try {
    response = await fetch(source, { headers: { Accept: "image/*" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!response.ok || !response.body) throw new ApiError(422, `its address answered ${response.status}`);
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let size = 0;
    for (const reader = response.body.getReader(); ; ) {
      const { done, value } = await reader.read();
      if (done) return await new Blob(chunks).arrayBuffer();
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
