# Best Builders dashboard

The CRM (ported from propCRM), website listings and Search Console analytics for bestbuilderdeveloper.com.
It runs as one Cloudflare Worker with D1, serving a React SPA. Everything lives in the **Alhadi** Cloudflare account (`account_id` is pinned in `wrangler.jsonc`).

| Path | What |
|---|---|
| `worker/` | Hono API. One folder per feature (`prospects/`, `inventory/`, `website/`, `analytics/`, `social/`, `users/`, `auth/`, `report/`) |
| `src/` | React 19 + Vite + Tailwind SPA. It talks to the Worker through the typed Hono client (`src/lib/api.ts`) |
| `migrations/` | D1 schema (plain SQL, applied with `wrangler d1 migrations apply`) |

## Properties and the website

Every property is one row in `inventory_items`, opened in the dashboard as one page with two tabs.
- **Details** is internal: owner contact, asking price, notes, who entered it. Only signed-in staff see it.
- **Website** is what the public sees: project page, web address, title, card text, description, price text (shown as written; empty shows "Call for price"), features, photos (`property_photos`), published, featured on home, and display order.

The public feed (`worker/website/public.ts`) selects only the website columns, so owner details never leave the Worker. A sold property drops off the site, or stays marked Sold if the "show sold" setting is on.

**Photos:**
- They are resized in the browser to WebP: 1600px for the full image, 600px for the thumbnail.
- They are stored in R2 bucket `bbd-media`, served from `https://media.bestbuilderdeveloper.com`.
- The first photo is the cover and the share image.

**How the site shows listings:** everything is static. The landing build reads `GET /api/public/listings/full` and renders:
- the home "Available now" section and each project page's listings
- `/properties/` and `/properties/<slug>/`

A change to a published property (or to a field it shows, or the website settings) marks the site for rebuild. A 5-minute cron starts one Pages build once edits have settled for 2 minutes, so changes appear within a few minutes. Admins can also click "Rebuild site now" on the Website page. The build uses `PAGES_API_TOKEN` and builds `LANDING_BRANCH`.

## Articles

Dashboard → Articles writes the posts at `/articles/<slug>/` (table `articles`). Members write drafts; only admins publish or change published articles. Images go to R2 under `articles/<id>/` and are deleted with the article. Images pasted from elsewhere are copied there on save (`worker/articles/images.ts`, resized by the Images binding); if one can't be copied, the save fails and names it.

`worker/articles/sanitize.ts` is the only guard between the editor and the public site: the landing build renders `body_html` as-is.

## Social media

Dashboard → Social posts to our Facebook Page and Instagram account, now or at a set time, and shows their stats and comments (`worker/social/`, tables `social_*`). Members write drafts; only admins publish, reply to comments and connect accounts.

**How it works:**
- A cron runs every minute. It sends the posts that are due (`publish.ts`) or, when none are, syncs one account whose turn it is (`sync.ts`), to keep each run short. An account syncs every 30 minutes: its newest posts each time, older ones in turns. Posts made outside the CRM are imported too.
- A post Meta never confirmed is marked "Check the account" and is not sent again by itself. If the next sync finds it live, it is linked and marked published.
- Photos and videos sit in R2 under `social/`. Meta gets a JPEG copy, cropped for Instagram where needed. A nightly job deletes unused uploads, and everything but the thumbnails once a post is live.
- To delete someone's comment for them (the privacy page promises it), delete it on Facebook or Instagram. The next time the post is read, our copy goes too.
- Access tokens are encrypted with a key derived from `SESSION_SECRET`, so rotating it means connecting the accounts again.

**Setting up the Meta app** (once, at developers.facebook.com). Our own Page and Instagram need no App Review, as long as whoever connects them has a role on the app.
1. Create a Business app and add **Facebook Login for Business** and the Instagram Graph API.
2. Under Facebook Login for Business → Settings, allow the redirect address `https://crm.bestbuilderdeveloper.com/api/crm/social/connect/callback`.
3. Create a configuration with a **User access token** and the permissions in `PERMISSIONS` (`worker/social/meta/signin.ts`), plus `business_management` if the Page belongs to a business portfolio.
4. In App settings → Basic, set the privacy policy to `https://bestbuilderdeveloper.com/privacy/`, the terms to `/terms/` and the data deletion instructions to `/privacy/#delete`.
5. Switch the app to **Live**. Until then, only people with a role on the app can see what it posts.
6. Set the three `META_*` secrets, then click Connect in Dashboard → Social → Accounts, signed in as someone with full control of the Page. The Instagram account must be a Business or Creator account linked to that Page.

The Graph API version is pinned in `worker/social/meta/graph.ts`. Meta retires each version about two years after its release.

## MCP server (AI connectors)

Admins can connect an AI app such as Claude to the CRM: in claude.ai, add a custom connector with the URL `https://crm.bestbuilderdeveloper.com/mcp`, then sign in with your dashboard username and password.

**Tools** (`worker/mcp/tools.ts`):
- Read: `describe_data`, `query_sql` (one read-only SELECT, at most 200 rows), `search_prospects`, `get_prospect`, `list_articles`, `get_article`.
- Add: `add_prospect` (never changes an existing lead with the same phone) and `create_article` (a draft unless `publish` is true; the body is sanitised like the editor's, and body and cover images are copied from public addresses or upload links).
- Change: `update_article`, drafts only, and only if nobody changed the draft since the AI read it.
- Files: `create_upload_link` gives an address, good for one file within an hour, that the AI sends an image or video to, for an article or a social post. Claude's workspace can only reach it once `crm.bestbuilderdeveloper.com` is an allowed domain in Claude's Capabilities settings.
- Social (`worker/mcp/social-tools.ts`): `list_social_accounts`, `list_social_posts`, `get_social_post`, `get_social_stats`, `create_social_post`, `update_social_post`, `list_social_comments`, `add_social_comment`. The AI must say whether a post is a draft, scheduled or sent now, and is told to publish only when asked.
- Only draft articles and posts that haven't gone out can be changed. There are no other update tools and no delete tools, on purpose.

**Access:**
- Only active admins can connect. Tokens act as that admin and every call is re-checked against their account, so deactivating them, removing admin, or changing their password disconnects their apps on the next call.
- The OAuth server (`worker/mcp/oauth.ts`) is stateless: client IDs, codes and tokens are JWTs signed with a key derived from `SESSION_SECRET`. Rotating it disconnects every app (and signs everyone out). Access tokens last an hour and refresh tokens 30 days.
- Being stateless, an authorization code works more than once within its 5 minutes and refresh tokens don't rotate; PKCE and the per-call account check are what bound that.
- Sign-ins share the dashboard's lockout (10 failures in 15 minutes).
- `query_sql` can't read credential tables (`users`, invites, password links, login failures, `social_credentials`). The `team_members` view gives usernames and roles instead.
- Every tool call is logged as an `[mcp:audit]` line with the admin, the app and the input. Query them with `cf o11y telemetry query`.

## Site analytics

The landing site sends an event for each pageview and each enquiry (WhatsApp tap, phone tap, lead form) to `bestbuilderdeveloper.com/a/e`. That path is routed to this Worker so it stays first-party.

**Each event records:**
- Pakistan day, path and property
- channel (direct, organic search, paid, social, WhatsApp, AI assistants, email, other websites), source and UTM campaign, all taken from how the visit started
- country, device and browser

**Privacy:** no cookies and no IP addresses. Visitors are a hash that rotates daily, and a visit is a `sessionStorage` id. Bots and requests from other sites are dropped.

**Storage:** events live in `web_events`, and anything older than 400 days is deleted nightly. Dashboard → Site analytics shows totals against the previous period, a daily chart, sources, top pages, properties, countries and devices.

## Local development

```sh
pnpm install
cp .dev.vars.example .dev.vars        # then put long random values in it
pnpm db:migrate:local
pnpm dev                              # builds the SPA, then wrangler dev on :8787 (local D1)
```

Create a local user by inserting a row into `users` with `wrangler d1 execute DB --local`.
The hash format is in `worker/auth/password.ts` and must be computed with the same `PASSWORD_PEPPER` as `.dev.vars`.

For SPA hot reload, run `pnpm dev:vite` (port 5173) alongside `wrangler dev`; it proxies `/api` to the Worker.
To point the landing site at the local Worker, run `PUBLIC_LISTINGS_API=http://localhost:8787 pnpm dev` in `landing/`.
For a local build that converts images served from your machine, also set `LOCAL_MEDIA_HOST=localhost`.

`pnpm check` runs the typecheck and the production build.

## Deployment

Both apps build from GitHub (`bharara/alhadi`) in the Alhadi Cloudflare account. Pushing deploys them.

| App | Cloudflare project | Root | Deploys from |
|---|---|---|---|
| Dashboard | Worker `bbd-dashboard`, Workers Builds | `dashboard/` | `main` |
| Landing | Pages `best-builders-developers` | `landing/` | `main`; other branches get preview URLs |

The dashboard's deploy command is `pnpm run deploy`, which applies D1 migrations and then runs `wrangler deploy`.

**Resources:**
- D1 database `bbd`.
- R2 bucket `bbd-media`, public at `media.bestbuilderdeveloper.com`. Lifecycle rules live in `r2-lifecycle.json`; apply them with `wrangler r2 bucket lifecycle set bbd-media --file r2-lifecycle.json`.
  - Incomplete multipart uploads are aborted after 1 day.
  - Anything under `tmp/` expires after 1 day.
  - Photos under `listings/` and files under `social/` never expire. Listing photos are deleted with their photo, listing or property, social files by the nightly job. Standard storage is kept because every page view reads them.
- Custom domain `crm.bestbuilderdeveloper.com`.
- Crons: `30 2 * * *` syncs the last 5 days of Search Console data and deletes old analytics events and unused social files; `*/5 * * * *` starts a pending landing rebuild; `* * * * *` sends due social posts and syncs social accounts.

**Worker secrets:**

| Secret | What it is |
|---|---|
| `SESSION_SECRET` | Signs session cookies and encrypts social access tokens |
| `PASSWORD_PEPPER` | Mixed into every password hash. Changing it invalidates all passwords |
| `PAGES_API_TOKEN` | Cloudflare token with Pages edit access. Starts landing builds when listings change |
| `GSC_SERVICE_ACCOUNT_JSON` | Google service-account key. The account must be a user on `sc-domain:bestbuilderdeveloper.com` |
| `META_APP_ID`, `META_APP_SECRET`, `META_LOGIN_CONFIG_ID` | The Meta app and its Facebook Login for Business configuration (see Social media) |

## Free plan notes

- **Workers Free:** 100k requests/day, shared with Pages Functions; static assets don't count. Each request gets 10 ms of CPU. Password hashing is PBKDF2-SHA256 at 10k iterations over an HMAC with the secret pepper, which keeps a login inside that budget. A copy of D1 alone can't be cracked without the pepper.
- **D1 Free:** 5M rows read/day, 100k rows written/day, 5 GB storage.
  - Prospect lists read the latest touch from the prospect row (`last_touched_at` and friends), not by scanning touches.
  - A filtered search over all prospects still reads every prospect row, because SQLite `LIKE` can't use an index. With tens of thousands of prospects and heavy daily searching, the $5 Workers Paid plan (25B reads/month) removes that concern.
- **Cron triggers:** the free plan allows 5 per account; this Worker uses three.

## Data from propCRM

propCRM's production data was imported on 16 Nov 2026: 7 users, 4,548 prospects, 1,532 touches and 56 properties. Ids were kept, timestamps converted to ISO UTC, and each prospect's latest touch was filled in.
- The 2 users who were inactive in propCRM came over deactivated, so their history keeps their names.
- Imported users have no usable password. They sign in through a set-password link. An admin can issue a new one from User management → Password link, valid 7 days and usable once.

## Signing in

Users sign in with their email and password. To give someone access:
- **New person:** User management → Invite user.
- **Existing user who needs a password:** User management → Password link.

Either way, share the link on WhatsApp or copy it; no email is sent.
