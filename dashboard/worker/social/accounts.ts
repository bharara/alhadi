import { all, first, newId, nowIso, run, stmt, type Db } from "../db";
import type { Env } from "../env";
import { ApiError } from "../http";
import { MetaError, type Target } from "./meta/graph";
import { accountsFromCode, signInUrl, type MetaApp } from "./meta/signin";
import type { Platform } from "./rules";

export type AccountStatus = "connected" | "needs_reauth" | "disconnected";
export type AccountRow = { id: string; platform: Platform; external_id: string; name: string; status: AccountStatus; status_detail: string | null; missing_permissions: string | null; synced_at: string | null };
export const ACCOUNT_SELECT = "SELECT a.id, a.platform, a.external_id, a.name, a.status, a.status_detail, a.missing_permissions, a.synced_at FROM social_accounts a";

export const callbackUrl = (env: Env) => `${env.APP_URL.replace(/\/$/, "")}/api/crm/social/connect/callback`;

export function metaApp(env: Env): MetaApp | null {
  const { META_APP_ID: id, META_APP_SECRET: secret, META_LOGIN_CONFIG_ID: configId } = env;
  return id && secret && configId ? { id, secret, configId } : null;
}

function requireApp(env: Env): MetaApp {
  const app = metaApp(env);
  if (!app) throw new ApiError(409, "The Meta app isn't set up yet");
  return app;
}

export const startUrl = (env: Env, state: string) => signInUrl(requireApp(env), callbackUrl(env), state);

/** Saves every Page and Instagram account the person allowed, and answers how many. */
export async function connect(env: Env, code: string): Promise<number> {
  const { accounts, missing } = await accountsFromCode(requireApp(env), callbackUrl(env), code);
  if (!accounts.length) throw new ApiError(422, "Facebook shared no Pages. Connect again and choose your Page");
  const now = nowIso();
  for (const account of accounts) {
    const sealed = await seal(env, account.token);
    await env.DB.batch([
      stmt(
        env.DB,
        `INSERT INTO social_accounts (id, platform, external_id, name, status, missing_permissions, sync_after, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, 'connected', ?5, ?6, ?6, ?6)
         ON CONFLICT (platform, external_id) DO UPDATE SET name = excluded.name, status = 'connected', status_detail = NULL, missing_permissions = excluded.missing_permissions, sync_after = excluded.sync_after, updated_at = excluded.updated_at`,
        [newId(), account.platform, account.external_id, account.name, missing.join(", ") || null, now],
      ),
      stmt(
        env.DB,
        `INSERT INTO social_credentials (account_id, sealed) SELECT id, ?1 FROM social_accounts WHERE platform = ?2 AND external_id = ?3
         ON CONFLICT (account_id) DO UPDATE SET sealed = excluded.sealed`,
        [sealed, account.platform, account.external_id],
      ),
    ]);
  }
  return accounts.length;
}

/** Forgets the account's access. Its history stays, and what was scheduled goes back to drafts. */
export async function disconnect(env: Env, id: string): Promise<void> {
  await loadAccount(env.DB, id);
  await env.DB.batch([
    stmt(env.DB, "DELETE FROM social_credentials WHERE account_id = ?", [id]),
    stmt(env.DB, "UPDATE social_posts SET status = 'draft', updated_at = ? WHERE account_id = ? AND status = 'scheduled'", [nowIso(), id]),
    stmt(env.DB, "UPDATE social_accounts SET status = 'disconnected', status_detail = NULL, updated_at = ? WHERE id = ?", [nowIso(), id]),
  ]);
}

export const listAccounts = (db: Db) =>
  all<AccountRow & { followers: number | null }>(
    db,
    `SELECT a.*, (SELECT followers FROM social_account_metrics m WHERE m.account_id = a.id AND followers IS NOT NULL ORDER BY day DESC LIMIT 1) AS followers
     FROM (${ACCOUNT_SELECT}) a ORDER BY a.status = 'disconnected', a.platform, a.name`,
  );

export async function loadAccount(db: Db, id: string): Promise<AccountRow> {
  const row = await first<AccountRow>(db, `${ACCOUNT_SELECT} WHERE a.id = ?`, [id]);
  if (!row) throw new ApiError(404, "Account not found");
  return row;
}

export const needsReconnecting = (name: string) => `${name} needs connecting again under Social → Accounts`;

/** The account with its access token, ready to call Meta as. */
export async function targetOf(env: Env, account: AccountRow): Promise<Target> {
  const row = account.status === "connected" ? await first<{ sealed: string }>(env.DB, "SELECT sealed FROM social_credentials WHERE account_id = ?", [account.id]) : null;
  const token = row && (await unseal(env, row.sealed));
  if (!token) throw new MetaError("signed_out", needsReconnecting(account.name));
  return { platform: account.platform, external_id: account.external_id, name: account.name, token };
}

/** Marks the account for reconnecting when `error` is Meta rejecting its access. */
export async function noteSignedOut(env: Env, accountId: string, error: unknown): Promise<void> {
  if (!(error instanceof MetaError) || error.kind !== "signed_out") return;
  await run(env.DB, "UPDATE social_accounts SET status = 'needs_reauth', status_detail = ?, updated_at = ? WHERE id = ? AND status = 'connected'", [error.message, nowIso(), accountId]);
}

// Tokens are encrypted with a key derived from SESSION_SECRET, so a copy of the database can't post. Rotating it means reconnecting.
async function sealingKey(env: Env): Promise<CryptoKey> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`bbd-social\0${env.SESSION_SECRET}`));
  return crypto.subtle.importKey("raw", bytes, "AES-GCM", false, ["encrypt", "decrypt"]);
}

const IV_BYTES = 12;

async function seal(env: Env, text: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await sealingKey(env), new TextEncoder().encode(text)));
  return btoa(String.fromCharCode(...iv, ...sealed));
}

async function unseal(env: Env, sealed: string): Promise<string | null> {
  const bytes = Uint8Array.from(atob(sealed), (c) => c.charCodeAt(0));
  try {
    return new TextDecoder().decode(await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, IV_BYTES) }, await sealingKey(env), bytes.subarray(IV_BYTES)));
  } catch {
    return null;
  }
}
