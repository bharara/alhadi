import { Hono } from "hono";
import { z } from "zod";
import { newId, stmt } from "../db";
import type { AuthedEnv } from "../env";
import { deletePrefix, photoUrls, putPhoto } from "../media/storage";
import { readImageUpload } from "../media/upload";
import { requestSiteRebuild } from "../site-build";
import { idParam, requiredText, zJson, zParam } from "../validation";
import { createArticle } from "./create";
import { ARTICLE_STATUSES, articleFolder, assertCanEdit, loadArticleRow, searchArticles, toArticle } from "./store";
import { articleUpdate, updateArticle } from "./update";

const searchSchema = z.object({ search: z.string().max(200).optional(), status: z.enum(ARTICLE_STATUSES).optional() });

export const articleRoutes = new Hono<AuthedEnv>()
  .post("/search", zJson(searchSchema), async (c) => c.json({ articles: await searchArticles(c.env, { ...c.req.valid("json"), limit: 500 }) }))
  .post("/", zJson(z.object({ title: requiredText(200) })), async (c) => c.json(await createArticle(c.env, c.get("user").id, { title: c.req.valid("json").title }), 201))
  .get("/:id", zParam(idParam), async (c) => c.json(toArticle(c.env, await loadArticleRow(c.env, c.req.valid("param").id))))
  .patch("/:id", zParam(idParam), zJson(articleUpdate), async (c) =>
    c.json(await updateArticle(c.env, c.get("user"), await loadArticleRow(c.env, c.req.valid("param").id), c.req.valid("json"))),
  )
  .delete("/:id", zParam(idParam), async (c) => {
    const env = c.env;
    const current = await loadArticleRow(env, c.req.valid("param").id);
    assertCanEdit(c.get("user"), current);
    await stmt(env.DB, "DELETE FROM articles WHERE id = ?", [current.id]).run();
    c.executionCtx.waitUntil(deletePrefix(env, articleFolder(current.id)));
    if (current.status === "published") await requestSiteRebuild(env);
    return c.json({ ok: true });
  })
  // Cover and in-text images, resized to WebP in the browser first.
  .post("/:id/images", zParam(idParam), async (c) => {
    const env = c.env;
    const article = await loadArticleRow(env, c.req.valid("param").id);
    assertCanEdit(c.get("user"), article);
    const { full, thumb, width, height } = await readImageUpload(c.req);
    const key = `${articleFolder(article.id)}${newId()}`;
    await putPhoto(env, key, await full.arrayBuffer(), await thumb.arrayBuffer());
    return c.json({ key, ...photoUrls(env, key), width, height }, 201);
  });
