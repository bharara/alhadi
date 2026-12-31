import { newId, nowIso, stmt } from "../db";
import type { Env } from "../env";
import { ApiError } from "../http";
import type { WebsiteProjectSlug } from "../inventory/fields";
import { importImage } from "../media/import";
import { deletePrefix } from "../media/storage";
import { slugify, uniqueSlug } from "../slug";
import { requestSiteRebuild } from "../site-build";
import { importArticleImages } from "./images";
import { sanitizeArticleHtml } from "./sanitize";
import { articleFolder, loadArticleRow, toArticle } from "./store";

export type NewArticle = {
  title: string;
  excerpt?: string | null;
  body_html?: string;
  cover_image_url?: string;
  cover_alt?: string | null;
  tags?: string[];
  project_slug?: WebsiteProjectSlug | null;
  seo_title?: string | null;
  seo_description?: string | null;
  author_name?: string | null;
  publish?: boolean;
};

/** Creates an article (a draft unless `publish`), with a unique web address taken from the title. */
export async function createArticle(env: Env, userId: string, input: NewArticle) {
  const id = newId();
  const now = nowIso();
  const slug = await uniqueSlug(env.DB, "articles", slugify(input.title, "article"), id);
  const folder = articleFolder(id);
  try {
    const body = input.body_html ? await importArticleImages(env, await sanitizeArticleHtml(input.body_html), folder) : "";
    const cover = input.cover_image_url ? await importCover(env, folder, input.cover_image_url) : null;
    await stmt(
      env.DB,
      `INSERT INTO articles (id, slug, title, excerpt, body_html, cover_key, cover_width, cover_height, cover_alt, tags, project_slug, seo_title, seo_description, author_name, status, published_at, created_by_user_id, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?18)`,
      [
        id,
        slug,
        input.title.trim(),
        input.excerpt?.trim() || null,
        body,
        cover?.key ?? null,
        cover?.width ?? null,
        cover?.height ?? null,
        input.cover_alt?.trim() || null,
        JSON.stringify([...new Set(input.tags ?? [])]),
        input.project_slug ?? null,
        input.seo_title?.trim() || null,
        input.seo_description?.trim() || null,
        input.author_name?.trim() || null,
        input.publish ? "published" : "draft",
        input.publish ? now : null,
        userId,
        now,
      ],
    ).run();
  } catch (error) {
    // No article owns the images already copied.
    await deletePrefix(env, folder).catch((cleanup) => console.error("[articles] orphaned images", folder, cleanup));
    throw error;
  }
  if (input.publish) await requestSiteRebuild(env);
  return toArticle(env, await loadArticleRow(env, id));
}

export async function importCover(env: Env, folder: string, url: string) {
  try {
    return await importImage(env, folder, url);
  } catch (error) {
    if (error instanceof ApiError && error.status === 422) throw new ApiError(422, `Not saved, because the cover image couldn't be added: ${error.message}`);
    throw error;
  }
}
