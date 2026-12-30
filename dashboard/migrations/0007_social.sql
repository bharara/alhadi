-- Facebook Pages and Instagram accounts the CRM posts to. `platform` has no CHECK, so another network needs no table rebuild.
CREATE TABLE social_accounts (
  id TEXT PRIMARY KEY,
  platform TEXT NOT NULL,
  -- The Page id or Instagram account id at Meta.
  external_id TEXT NOT NULL,
  -- The Page's name, or the Instagram username without its @.
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('connected', 'needs_reauth', 'disconnected')),
  -- Why it needs connecting again, or why the last sync failed.
  status_detail TEXT,
  -- Permissions left out when it was connected; empty when all were allowed.
  missing_permissions TEXT,
  synced_at TEXT,
  -- When the cron reads the account's posts, stats and comments next.
  sync_after TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (platform, external_id)
);

-- Access tokens, encrypted (worker/social/accounts.ts). Apart from social_accounts so the MCP's SQL tool can block it.
CREATE TABLE social_credentials (
  account_id TEXT PRIMARY KEY REFERENCES social_accounts (id) ON DELETE CASCADE,
  sealed TEXT NOT NULL
);

-- One row per post per account: written here, or imported from the account.
CREATE TABLE social_posts (
  id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL REFERENCES social_accounts (id) ON DELETE CASCADE,
  text TEXT NOT NULL DEFAULT '',
  -- JSON list of files in R2 under social/ (worker/social/media.ts).
  media TEXT NOT NULL DEFAULT '[]',
  -- unconfirmed: Meta never answered, so the post may or may not be live.
  status TEXT NOT NULL CHECK (status IN ('draft', 'scheduled', 'publishing', 'published', 'failed', 'unconfirmed')),
  scheduled_at TEXT,
  published_at TEXT,
  error TEXT,
  -- Instagram prepares a post in a container, then publishes it.
  container_id TEXT,
  started_at TEXT,
  -- Set before the call that publishes. From then on, only a clear answer from Meta tells whether the post is live.
  attempted_at TEXT,
  -- While set in the future, one cron run is publishing the post.
  lease_until TEXT,
  external_id TEXT,
  url TEXT,
  -- Meta's own preview image; its address expires, so each sync renews it.
  thumbnail_url TEXT,
  -- How many comments the post had when they were last read.
  comments_read INTEGER NOT NULL DEFAULT 0,
  -- When it was last read after dropping out of the account's recent posts.
  read_at TEXT,
  created_by_user_id TEXT REFERENCES users (id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (status <> 'scheduled' OR scheduled_at IS NOT NULL)
);
CREATE UNIQUE INDEX ix_social_posts_external ON social_posts (account_id, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX ix_social_posts_due ON social_posts (status, scheduled_at);
CREATE INDEX ix_social_posts_published ON social_posts (published_at);

-- Each post's totals so far, one row per Pakistan day.
CREATE TABLE social_post_metrics (
  post_id TEXT NOT NULL REFERENCES social_posts (id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  views INTEGER,
  reach INTEGER,
  likes INTEGER,
  comments INTEGER,
  shares INTEGER,
  saves INTEGER,
  PRIMARY KEY (post_id, day)
) WITHOUT ROWID;

-- Followers are the total on that day; views are that day's alone.
CREATE TABLE social_account_metrics (
  account_id TEXT NOT NULL REFERENCES social_accounts (id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  followers INTEGER,
  views INTEGER,
  PRIMARY KEY (account_id, day)
) WITHOUT ROWID;

CREATE TABLE social_comments (
  id TEXT PRIMARY KEY,
  post_id TEXT NOT NULL REFERENCES social_posts (id) ON DELETE CASCADE,
  external_id TEXT NOT NULL UNIQUE,
  -- The comment this replies to; empty for a comment on the post itself.
  parent_external_id TEXT,
  -- Empty when Meta withholds the name.
  author_name TEXT,
  from_us INTEGER NOT NULL DEFAULT 0,
  text TEXT NOT NULL,
  likes INTEGER NOT NULL DEFAULT 0,
  commented_at TEXT NOT NULL,
  -- Replied to or marked done; a comment from someone else without it needs a reply.
  handled_at TEXT
);
CREATE INDEX ix_social_comments_post ON social_comments (post_id, commented_at);
CREATE INDEX ix_social_comments_open ON social_comments (commented_at) WHERE handled_at IS NULL AND from_us = 0;
