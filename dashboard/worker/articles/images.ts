import type { Element, HTMLRewriter as Rewriter } from "@cloudflare/workers-types";
import type { Env } from "../env";
import { ApiError } from "../http";
import { findImported, importImage } from "../media/import";
import { photoUrls, type StoredPhoto } from "../media/storage";

declare const HTMLRewriter: typeof Rewriter;

// Each new image takes several subrequests and up to 20 MB of memory; the Worker's limits cap both.
const MAX_NEW = 10;
const AT_ONCE = 2;

// HTMLRewriter gives attributes as written, entities included.
const srcOf = (el: Element) => (el.getAttribute("src") ?? "").trim().replace(/&(amp|#38|#x26);/gi, "&");

const rewriteImages = (html: string, element: (el: Element) => void) => new HTMLRewriter().on("img", { element }).transform(new Response(html) as never).text();

/** Copies images from elsewhere into the article's folder, since only images there are deleted with it; fails naming any it can't copy. */
export async function importArticleImages(env: Env, html: string, folder: string): Promise<string> {
  const ownPrefix = `${env.MEDIA_URL}/${folder}`;
  const outside = new Map<string, string>();
  await rewriteImages(html, (el) => {
    const src = srcOf(el);
    if (!src.startsWith(ownPrefix)) outside.set(src, el.getAttribute("alt")?.trim() || src.slice(0, 120) || "An image without an address");
  });
  if (!outside.size) return html;

  const copies = new Map<string, StoredPhoto>();
  await Promise.all(
    [...outside.keys()].map(async (src) => {
      const copy = await findImported(env, folder, src);
      if (copy) copies.set(src, copy);
    }),
  );
  const missing = [...outside].filter(([src]) => !copies.has(src));
  if (missing.length > MAX_NEW) throw new ApiError(422, `Not saved: at most ${MAX_NEW} new images can be added at a time, and this has ${missing.length}`);

  const problems: string[] = [];
  for (let i = 0; i < missing.length; i += AT_ONCE) {
    const batch = missing.slice(i, i + AT_ONCE);
    const results = await Promise.allSettled(batch.map(([src]) => importImage(env, folder, src)));
    results.forEach((result, j) => {
      const [src, name] = batch[j]!;
      if (result.status === "fulfilled") copies.set(src, result.value);
      else if (result.reason instanceof ApiError && result.reason.status === 422) problems.push(`"${name}": ${result.reason.message}`);
      else throw result.reason;
    });
  }
  if (problems.length) throw new ApiError(422, `Not saved, because some images couldn't be added. Remove them or upload them in the dashboard with Insert image. ${problems.join("; ")}`);

  return rewriteImages(html, (el) => {
    const copy = copies.get(srcOf(el));
    if (!copy) return;
    el.setAttribute("src", photoUrls(env, copy.key).full);
    el.setAttribute("width", String(copy.width));
    el.setAttribute("height", String(copy.height));
  });
}

export async function importCover(env: Env, folder: string, url: string) {
  try {
    return await importImage(env, folder, url);
  } catch (error) {
    if (error instanceof ApiError && error.status === 422) throw new ApiError(422, `Not saved, because the cover image couldn't be added: ${error.message}`);
    throw error;
  }
}
