import type { Element, HTMLRewriter as Rewriter } from "@cloudflare/workers-types";
import type { Env } from "../env";
import { ApiError } from "../http";
import { importImage, type ImportedImage } from "../media/import";
import { photoUrls } from "../media/storage";

// HTMLRewriter is a Workers global; the project's types come from @cloudflare/workers-types as a module.
declare const HTMLRewriter: typeof Rewriter;

/** Tags the editor produces, each with the attributes it may keep. Anything else is unwrapped (its text kept). */
export const ALLOWED: Record<string, readonly string[]> = {
  p: [],
  br: [],
  hr: [],
  h2: [],
  h3: [],
  h4: [],
  strong: [],
  em: [],
  u: [],
  s: [],
  blockquote: [],
  ul: [],
  ol: ["start"],
  li: [],
  a: ["href", "target"],
  img: ["src", "alt", "width", "height"],
};

// Removed with their content. Raw-text elements must be here: the parser never shows their content as tags, so unwrapping one would emit it as live markup.
const DROPPED = new Set([
  "script", "style", "iframe", "noscript", "textarea", "title", "xmp", "noembed", "noframes", "plaintext",
  "object", "embed", "svg", "math", "template", "form", "input", "button", "select", "head", "link", "meta", "base",
]);

const SAFE_HREF = /^(https?:\/\/|mailto:|tel:|\/(?!\/)|#)/i;

// Each image takes several subrequests, which the free plan caps per request.
const MAX_IMPORTS = 10;
const IMPORTS_AT_ONCE = 4;

// HTMLRewriter gives attributes as written, entities included.
const srcOf = (el: Element) => (el.getAttribute("src") ?? "").trim().replaceAll("&amp;", "&");

/** Copies every image the article doesn't own yet into its folder. Fails, naming the images, rather than losing any. */
async function importImages(env: Env, html: string, folder: string, ownPrefix: string): Promise<Map<string, ImportedImage>> {
  const found = new Map<string, string>();
  const collect = new HTMLRewriter().on("img", {
    element(el: Element) {
      const src = srcOf(el);
      if (src && !src.startsWith(ownPrefix)) found.set(src, el.getAttribute("alt")?.trim() || src.slice(0, 120));
    },
  });
  await collect.transform(new Response(html) as never).text();
  if (found.size > MAX_IMPORTS) throw new ApiError(422, `An article can bring in at most ${MAX_IMPORTS} images at a time; this one has ${found.size}`);

  const imported = new Map<string, ImportedImage>();
  const failures: string[] = [];
  const queue = [...found];
  const worker = async () => {
    for (let next = queue.shift(); next; next = queue.shift()) {
      const [src, name] = next;
      try {
        imported.set(src, await importImage(env, folder, src));
      } catch (error) {
        if (!(error instanceof ApiError)) throw error;
        failures.push(`"${name}": ${error.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: IMPORTS_AT_ONCE }, worker));
  if (failures.length) throw new ApiError(422, `Not saved, because some images couldn't be added. Remove them or upload them in the dashboard with Insert image. ${failures.join("; ")}`);
  return imported;
}

/** The only guard between the editor and the public site, which renders `body_html` as-is. */
export async function sanitizeArticleHtml(env: Env, html: string, folder: string): Promise<string> {
  // Article images are deleted with their article, so only images in its own folder may appear in it; others are copied there.
  const ownPrefix = `${env.MEDIA_URL}/${folder}`;
  const imported = await importImages(env, html, folder, ownPrefix);
  const rewriter = new HTMLRewriter()
    .on("*", {
      element(el: Element) {
        const tag = el.tagName.toLowerCase();
        if (DROPPED.has(tag)) return void el.remove();
        const allowed = ALLOWED[tag];
        if (!allowed) return void el.removeAndKeepContent();
        for (const [name] of [...el.attributes]) if (!allowed.includes(name!.toLowerCase())) el.removeAttribute(name!);

        if (tag === "a") {
          const href = el.getAttribute("href")?.trim() ?? "";
          if (!SAFE_HREF.test(href)) return void el.removeAndKeepContent();
          if (el.getAttribute("target") === "_blank") el.setAttribute("rel", "noopener noreferrer");
          else el.removeAttribute("target");
        }
        if (tag === "img") {
          const src = srcOf(el);
          const copy = imported.get(src);
          if (copy) {
            el.setAttribute("src", photoUrls(env, copy.key).full);
            el.setAttribute("width", String(copy.width));
            el.setAttribute("height", String(copy.height));
          } else if (!src.startsWith(ownPrefix)) return void el.remove();
          for (const dim of ["width", "height"]) if (!/^\d{1,4}$/.test(el.getAttribute(dim) ?? "")) el.removeAttribute(dim);
          el.setAttribute("loading", "lazy");
          el.setAttribute("decoding", "async");
        }
        if (tag === "ol" && !/^\d{1,4}$/.test(el.getAttribute("start") ?? "")) el.removeAttribute("start");
      },
    })
    .onDocument({
      comments(comment) {
        comment.remove();
      },
    });
  const out = await rewriter.transform(new Response(html) as never).text();
  // Empty paragraphs the editor leaves at the end aren't content.
  return out.replace(/(<p>\s*<\/p>\s*)+$/g, "").trim();
}

/** Plain text of sanitised HTML. */
export const textOf = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
