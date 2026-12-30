import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { z } from "zod";
import { requireAdmin } from "../auth/middleware";
import { newId } from "../db";
import type { AuthedEnv, WorkerEnv } from "../env";
import { ApiError } from "../http";
import { readImageUpload } from "../media/upload";
import { idParam, isoInstant, requiredText, zJson, zParam, zQuery } from "../validation";
import { callbackUrl, connect, disconnect, listAccounts, loadAccount, metaApp, startUrl } from "./accounts";
import { addComment, listComments, setHandled } from "./comments";
import { addImage, addVideoPart, copyFromLibrary, finishVideo, library, mediaKey, mediaView, receiveUpload, resolveMedia, startVideo, videoStart } from "./media";
import { MetaError } from "./meta";
import { confirmPosted, createPosts, deletePost, listPosts, loadPost, POST_VIEWS, SEND_MODES, updatePost, type PostView } from "./posts";
import { MAX_MEDIA } from "./rules";
import { socialStats } from "./stats";
import { syncAccount } from "./sync";

const STATE_COOKIE = "bbd_social_state";
const CONNECT_PATH = "/api/crm/social/connect";

export const send = z.object({ mode: z.enum(SEND_MODES), scheduled_at: isoInstant.nullish() });
const text = z.string().max(65_000);
const media = z.array(mediaKey).max(MAX_MEDIA);
const page = { limit: z.coerce.number().int().min(1).max(100).default(25), offset: z.coerce.number().int().min(0).default(0) };
const views = Object.keys(POST_VIEWS) as [PostView, ...PostView[]];
const videoUpload = z.object({ key: mediaKey, upload_id: z.string().min(1).max(2000) });

export const socialRoutes = new Hono<AuthedEnv>()
  // Accounts
  .get("/accounts", async (c) => c.json({ configured: Boolean(metaApp(c.env)), callback_url: callbackUrl(c.env), accounts: await listAccounts(c.env.DB) }))
  .post("/connect", requireAdmin, async (c) => {
    const state = newId();
    const url = startUrl(c.env, state);
    setCookie(c, STATE_COOKIE, state, { httpOnly: true, secure: true, sameSite: "Lax", path: CONNECT_PATH, maxAge: 15 * 60 });
    return c.json({ url });
  })
  // Facebook sends the person back here, so every outcome is a page rather than JSON.
  .get("/connect/callback", requireAdmin, async (c) => {
    const state = getCookie(c, STATE_COOKIE);
    deleteCookie(c, STATE_COOKIE, { path: CONNECT_PATH, secure: true });
    const back = (result: Record<string, string>) => c.redirect(`/social/accounts?${new URLSearchParams(result)}`);
    const { code, state: returned } = c.req.query();
    if (!code) return back({ error: "Facebook sign-in was cancelled" });
    if (!state || state !== returned) return back({ error: "That sign-in had expired. Connect again" });
    try {
      return back({ connected: String(await connect(c.env, code)) });
    } catch (error) {
      if (error instanceof ApiError || error instanceof MetaError) return back({ error: error.message });
      throw error;
    }
  })
  .post("/accounts/:id/sync", zParam(idParam), async (c) => {
    const account = await loadAccount(c.env.DB, c.req.valid("param").id);
    if (account.status !== "connected") throw new ApiError(409, "Connect the account again first");
    await syncAccount(c.env, account);
    return c.json({ accounts: await listAccounts(c.env.DB) });
  })
  .delete("/accounts/:id", requireAdmin, zParam(idParam), async (c) => {
    await disconnect(c.env, c.req.valid("param").id);
    return c.json({ accounts: await listAccounts(c.env.DB) });
  })
  // Posts
  .get("/posts", zQuery(z.object({ ...page, view: z.enum(views).optional(), account_id: z.string().max(64).optional(), search: z.string().max(200).optional() })), async (c) => c.json(await listPosts(c.env, c.req.valid("query"))))
  .post("/posts", zJson(z.object({ account_ids: z.array(z.string().max(64)).min(1, "Choose an account").max(20), text, media, send })), async (c) =>
    c.json({ posts: await createPosts(c.env, c.get("user"), c.req.valid("json")) }, 201),
  )
  .get("/posts/:id", zParam(idParam), async (c) => c.json(await loadPost(c.env, c.req.valid("param").id)))
  .patch("/posts/:id", zParam(idParam), zJson(z.object({ text: text.optional(), media: media.optional(), send })), async (c) => c.json(await updatePost(c.env, c.get("user"), c.req.valid("param").id, c.req.valid("json"))))
  .post("/posts/:id/confirm", zParam(idParam), async (c) => c.json(await confirmPosted(c.env, c.get("user"), c.req.valid("param").id)))
  .delete("/posts/:id", zParam(idParam), async (c) => {
    await deletePost(c.env, c.get("user"), c.req.valid("param").id);
    return c.json({ ok: true });
  })
  // Files. Images arrive resized by the browser; videos in parts.
  .get("/library", async (c) => c.json({ groups: await library(c.env) }))
  .post("/media/library", zJson(z.object({ keys: z.array(z.string().min(1).max(200)).min(1).max(MAX_MEDIA) })), async (c) => {
    const items = await resolveMedia(c.env, await copyFromLibrary(c.env, c.req.valid("json").keys));
    return c.json({ media: items.map((item) => mediaView(c.env, item)) }, 201);
  })
  .post("/media/images", async (c) => {
    const [item] = await resolveMedia(c.env, [await addImage(c.env, await readImageUpload(c.req))]);
    return c.json({ media: mediaView(c.env, item!) }, 201);
  })
  .post("/media/videos", zJson(videoStart), async (c) => c.json(await startVideo(c.env, c.req.valid("json")), 201))
  .put("/media/videos/part", zQuery(videoUpload.extend({ part: z.coerce.number().int().min(1).max(100) })), async (c) => {
    const { key, upload_id, part } = c.req.valid("query");
    if (!c.req.raw.body) throw new ApiError(422, "The part is empty");
    return c.json(await addVideoPart(c.env, key, upload_id, part, c.req.raw.body));
  })
  .post("/media/videos/cover", zQuery(z.object({ key: mediaKey })), async (c) => {
    await addImage(c.env, await readImageUpload(c.req), c.req.valid("query").key);
    return c.json({ ok: true }, 201);
  })
  .post("/media/videos/finish", zJson(videoUpload.extend({ parts: z.array(z.object({ partNumber: z.number().int(), etag: z.string() })).min(1).max(100) })), async (c) => {
    const { key, upload_id, parts } = c.req.valid("json");
    await finishVideo(c.env, key, upload_id, parts);
    const [item] = await resolveMedia(c.env, [key]);
    return c.json({ media: mediaView(c.env, item!) }, 201);
  })
  // Comments
  .get("/comments", zQuery(z.object({ ...page, needs_reply: z.enum(["true", "false"]).optional(), account_id: z.string().max(64).optional(), post_id: z.string().max(64).optional() })), async (c) => {
    const { needs_reply, ...filters } = c.req.valid("query");
    return c.json(await listComments(c.env, { ...filters, needs_reply: needs_reply === "true" }));
  })
  .post("/comments", requireAdmin, zJson(z.object({ post_id: z.string().max(64), reply_to: z.string().max(64).nullish(), text: requiredText(8_000) })), async (c) => c.json(await addComment(c.env, c.req.valid("json")), 201))
  .patch("/comments/:id", zParam(idParam), zJson(z.object({ handled: z.boolean() })), async (c) => c.json(await setHandled(c.env, c.req.valid("param").id, c.req.valid("json").handled)))
  // Stats
  .get("/stats", zQuery(z.object({ days: z.enum(["7", "28", "90"]).default("28") })), async (c) => c.json(await socialStats(c.env, Number(c.req.valid("query").days), 25)));

/** Files sent to an upload link the MCP server handed out; the link's token is the permission. */
export const socialUploadRoutes = new Hono<WorkerEnv>().put("/:token", async (c) => c.json(await receiveUpload(c.env, c.req.param("token"), c.req.raw), 201));
