import { z } from "zod";
import { first, nowIso, stmt } from "../db";
import type { Env, SessionUser } from "../env";
import { ApiError } from "../http";
import { WEBSITE_PROJECT_SLUGS } from "../inventory/fields";
import { deletePhotos } from "../media/storage";
import { requestSiteRebuild } from "../site-build";
import { slugSchema } from "../slug";
import { optionalText, requiredText } from "../validation";
import { importArticleImages } from "./images";
import { sanitizeArticleHtml } from "./sanitize";
import { ARTICLE_STATUSES, articleFolder, assertCanEdit, loadArticleRow, toArticle, type ArticleRow } from "./store";

export const articleUpdate = z
  .object({
    title: requiredText(200),
    slug: slugSchema,
    excerpt: optionalText(400),
    body_html: z.string().max(300_000, "The article is too long"),
    cover: z.object({ key: z.string().min(1).max(200), width: z.number().int().min(1).max(4000), height: z.number().int().min(1).max(4000) }).nullable(),
    cover_alt: optionalText(200),
    seo_title: optionalText(120),
    seo_description: optionalText(320),
    tags: z.array(z.string().trim().min(1).max(40)).max(10),
    project_slug: z.enum(WEBSITE_PROJECT_SLUGS).nullable(),
    featured: z.boolean(),
    author_name: optionalText(120),
    status: z.enum(ARTICLE_STATUSES),
  })
  .partial();

/** Saves changes to the article as `current` was loaded; a 409 means its status changed since. */
export async function updateArticle(env: Env, user: Pick<SessionUser, "role">, current: ArticleRow, body: z.output<typeof articleUpdate>) {
  const status = body.status ?? current.status;
  assertCanEdit(user, current, status);

  const columns: Record<string, string | number | null> = {};
  for (const key of ["title", "excerpt", "cover_alt", "seo_title", "seo_description", "project_slug", "author_name", "status"] as const) {
    if (body[key] !== undefined) columns[key] = body[key];
  }
  if (body.slug !== undefined && body.slug !== current.slug) {
    if (await first(env.DB, "SELECT id FROM articles WHERE slug = ? AND id != ?", [body.slug, current.id])) throw new ApiError(409, "Another article already uses this web address");
    columns.slug = body.slug;
  }
  if (body.body_html !== undefined) columns.body_html = await importArticleImages(env, await sanitizeArticleHtml(body.body_html), articleFolder(current.id));
  if (body.tags !== undefined) columns.tags = JSON.stringify([...new Set(body.tags)]);
  // Only a published article can be featured on the home page.
  if (body.featured !== undefined || body.status !== undefined) columns.featured = status === "published" && (body.featured ?? Boolean(current.featured)) ? 1 : 0;
  if (body.cover !== undefined) {
    if (body.cover && !body.cover.key.startsWith(articleFolder(current.id))) throw new ApiError(422, "Upload the cover image to this article first");
    columns.cover_key = body.cover?.key ?? null;
    columns.cover_width = body.cover?.width ?? null;
    columns.cover_height = body.cover?.height ?? null;
  }
  if (status === "published" && !current.published_at) columns.published_at = nowIso();

  const entries = Object.entries(columns);
  if (entries.length) {
    const sets = entries.map(([k]) => `${k} = ?`).join(", ");
    // Importing images takes seconds, so the status the permission check relied on may have changed.
    const { meta } = await stmt(env.DB, `UPDATE articles SET ${sets}, updated_at = ? WHERE id = ? AND status = ?`, [...entries.map(([, v]) => v), nowIso(), current.id, current.status]).run();
    if (!meta.changes) throw new ApiError(409, "Someone published, unpublished or deleted this article while you were saving. Reload it and try again.");
    if (current.status === "published" || status === "published") await requestSiteRebuild(env);
  }
  // A replaced cover is deleted unless the article body still shows it.
  const oldCover = current.cover_key;
  const nextBody = (columns.body_html as string | undefined) ?? current.body_html;
  const coverReplaced = oldCover && "cover_key" in columns && columns.cover_key !== oldCover;
  if (coverReplaced && !nextBody.includes(oldCover)) await deletePhotos(env, [oldCover]).catch((error) => console.error("[articles] old cover not deleted", oldCover, error));
  return toArticle(env, await loadArticleRow(env, current.id));
}
