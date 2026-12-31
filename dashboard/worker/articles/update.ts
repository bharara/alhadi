import { z } from "zod";
import { first, nowIso, stmt } from "../db";
import type { Env, SessionUser } from "../env";
import { ApiError } from "../http";
import { deletePhotos } from "../media/storage";
import { requestSiteRebuild } from "../site-build";
import { slugSchema } from "../slug";
import { articleFields } from "./fields";
import { importArticleImages, importCover } from "./images";
import { sanitizeArticleHtml } from "./sanitize";
import { ARTICLE_STATUSES, articleFolder, assertCanEdit, loadArticleRow, toArticle, updatedAt, type ArticleRow } from "./store";

export const articleUpdate = z
  .object({
    ...articleFields,
    slug: slugSchema,
    cover: z.object({ key: z.string().min(1).max(200), width: z.number().int().min(1).max(4000), height: z.number().int().min(1).max(4000) }).nullable(),
    featured: z.boolean(),
    status: z.enum(ARTICLE_STATUSES),
    /** The version the changes were made to. */
    updated_at: z.string().max(64),
  })
  .partial();
type ArticleUpdate = z.output<typeof articleUpdate>;

const changedMeanwhile = () => new ApiError(409, "Someone changed this article since you opened it. Load it again and redo your changes.");

/** Changes a draft for an AI app, which gives a cover by its address. */
export async function updateDraft(env: Env, user: SessionUser, id: string, { cover_image_url, ...changes }: Omit<ArticleUpdate, "cover" | "status"> & { cover_image_url?: string | null }) {
  const current = await loadArticleRow(env, id);
  if (current.status !== "draft") throw new ApiError(409, "This article is published, so it can only be changed in the dashboard");
  if (cover_image_url === undefined) return updateArticle(env, user, current, changes);
  const cover = cover_image_url ? await importCover(env, articleFolder(id), cover_image_url) : null;
  return updateArticle(env, user, current, { ...changes, cover, cover_alt: changes.cover_alt ?? null });
}

export async function updateArticle(env: Env, user: SessionUser, current: ArticleRow, body: ArticleUpdate) {
  if (body.updated_at !== undefined && body.updated_at !== updatedAt(current)) throw changedMeanwhile();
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
    // Checked again here because importing images takes seconds.
    const { meta } = await stmt(env.DB, `UPDATE articles SET ${sets}, updated_at = ? WHERE id = ? AND updated_at IS ?`, [...entries.map(([, v]) => v), nowIso(), current.id, current.updated_at]).run();
    if (!meta.changes) throw changedMeanwhile();
    if (current.status === "published" || status === "published") await requestSiteRebuild(env);
  }
  // A replaced cover is deleted unless the article body still shows it.
  const oldCover = current.cover_key;
  const nextBody = (columns.body_html as string | undefined) ?? current.body_html;
  const coverReplaced = oldCover && "cover_key" in columns && columns.cover_key !== oldCover;
  if (coverReplaced && !nextBody.includes(oldCover)) await deletePhotos(env, [oldCover]).catch((error) => console.error("[articles] old cover not deleted", oldCover, error));
  return toArticle(env, await loadArticleRow(env, current.id));
}
