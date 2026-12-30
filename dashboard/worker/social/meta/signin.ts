import { call, DIALOG_URL, type Params, type Target } from "./graph";

const PERMISSIONS = [
  "pages_show_list",
  "pages_read_engagement",
  "pages_read_user_content",
  "pages_manage_posts",
  "pages_manage_engagement",
  "read_insights",
  "instagram_basic",
  "instagram_content_publish",
  "instagram_manage_comments",
  "instagram_manage_insights",
];

export type MetaApp = { id: string; secret: string; configId: string };

export function signInUrl(app: MetaApp, redirectUri: string, state: string): string {
  return `${DIALOG_URL}?${new URLSearchParams({ client_id: app.id, config_id: app.configId, redirect_uri: redirectUri, state, response_type: "code", auth_type: "rerequest" })}`;
}

type Page = { id: string; name: string; access_token: string; instagram_business_account?: { id: string; username: string } };

/** The Pages the person allowed and their linked Instagram accounts, plus any permission they left out. */
export async function accountsFromCode(app: MetaApp, redirectUri: string, code: string): Promise<{ accounts: Target[]; missing: string[] }> {
  const token = async (grant: Params) => (await call<{ access_token: string }>("GET", "/oauth/access_token", { client_id: app.id, client_secret: app.secret, ...grant })).access_token;
  const shortLived = await token({ redirect_uri: redirectUri, code });
  // Page tokens taken from a long-lived user token don't expire.
  const access_token = await token({ grant_type: "fb_exchange_token", fb_exchange_token: shortLived });
  const [pages, permissions] = await Promise.all([
    call<{ data: Page[] }>("GET", "/me/accounts", { access_token, fields: "id,name,access_token,instagram_business_account{id,username}", limit: "100" }),
    call<{ data: { permission: string; status: string }[] }>("GET", "/me/permissions", { access_token }),
  ]);
  const granted = new Set(permissions.data.filter((p) => p.status === "granted").map((p) => p.permission));
  return {
    accounts: pages.data.flatMap((page): Target[] => {
      const facebook: Target = { platform: "facebook", external_id: page.id, name: page.name, token: page.access_token };
      const linked = page.instagram_business_account;
      return linked ? [facebook, { platform: "instagram", external_id: linked.id, name: linked.username, token: page.access_token }] : [facebook];
    }),
    missing: PERMISSIONS.filter((p) => !granted.has(p)),
  };
}
