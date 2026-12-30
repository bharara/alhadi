import React from "react";
import { Link } from "react-router-dom";
import { Plug, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { crm, unwrap } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { QueryView, useAction, useQuery, useSearchState } from "@/lib/hooks";
import { useSession } from "@/session";
import { Button } from "@/ui/button";
import { Badge, Card, ConfirmDialog, EmptyState, PageHeader } from "@/ui/layout";
import { Table, Td, Th, Tr } from "@/ui/table";
import { AccountName, accountLabel, count, type Account } from "./shared";

export function AccountsPage() {
  const isAdmin = useSession().user.role === "admin";
  const query = useQuery(() => unwrap(crm.social.accounts.$get()));
  const [removing, setRemoving] = React.useState<Account | null>(null);
  const connect = useAction(async () => {
    window.location.href = (await unwrap(crm.social.connect.$post())).url;
  });
  const update = (accounts: Account[]) => query.setData((data) => ({ ...data, accounts }));
  const sync = useAction(async (id: string) => update((await unwrap(crm.social.accounts[":id"].sync.$post({ param: { id } }))).accounts));
  const disconnect = useAction(async (id: string) => {
    update((await unwrap(crm.social.accounts[":id"].$delete({ param: { id } }))).accounts);
    setRemoving(null);
  });
  useConnectResult();

  return (
    <>
      <PageHeader
        title="Social accounts"
        lede="The Facebook Pages and Instagram accounts the CRM posts to and reads stats and comments from."
        actions={
          isAdmin &&
          query.status === "ready" &&
          query.data.configured && (
            <Button onClick={() => void connect.run()} pending={connect.pending}>
              <Plug className="h-4 w-4" /> Connect Facebook and Instagram
            </Button>
          )
        }
      />
      <QueryView query={query}>
        {({ configured, callback_url, accounts }) => (
          <div className="flex flex-col gap-4">
            {!configured && (
              <Card title="Set up the Meta app first">
                <p className="text-sm text-muted-foreground">
                  Connecting needs our own app at developers.facebook.com. Its Facebook Login for Business settings must allow this redirect address, and its keys go into the Worker as described in the README.
                </p>
                <code className="mt-3 block overflow-x-auto rounded bg-muted px-3 py-2 text-xs">{callback_url}</code>
              </Card>
            )}
            {accounts.length === 0 ? (
              <EmptyState title="No accounts connected">{isAdmin ? "Connect the Facebook account that manages the Page. Its linked Instagram account comes with it." : "An admin can connect them here."}</EmptyState>
            ) : (
              <Table>
                <thead>
                  <tr>
                    <Th>Account</Th>
                    <Th>Status</Th>
                    <Th className="text-right">Followers</Th>
                    <Th>Last synced</Th>
                    <Th />
                  </tr>
                </thead>
                <tbody>
                  {accounts.map((a) => (
                    <Tr key={a.id}>
                      <Td className="font-medium">
                        <AccountName account={a} />
                      </Td>
                      <Td className="max-w-sm">
                        {a.status === "connected" ? <Badge tone="success">Connected</Badge> : a.status === "needs_reauth" ? <Badge tone="danger">Connect again</Badge> : <Badge>Disconnected</Badge>}
                        {a.status_detail && <p className="mt-1 text-xs text-muted-foreground">{a.status_detail}</p>}
                        {a.missing_permissions && <p className="mt-1 text-xs text-destructive">Not everything was allowed, so some features won't work. Connect again and allow: {a.missing_permissions}</p>}
                      </Td>
                      <Td className="text-right tabular-nums">{count(a.followers)}</Td>
                      <Td className="whitespace-nowrap text-muted-foreground">{a.synced_at ? formatWhen(a.synced_at) : "Not yet"}</Td>
                      <Td>
                        <div className="flex justify-end gap-2">
                          {a.status === "connected" && (
                            <Button variant="outline" size="sm" disabled={sync.pending} onClick={() => void sync.run(a.id)}>
                              <RefreshCw className="h-3.5 w-3.5" /> Sync now
                            </Button>
                          )}
                          {isAdmin && a.status !== "disconnected" && (
                            <Button variant="danger-outline" size="sm" onClick={() => setRemoving(a)}>
                              Disconnect
                            </Button>
                          )}
                        </div>
                      </Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
            )}
            <p className="text-xs text-muted-foreground">
              Posts, stats and comments refresh every 30 minutes, and older posts at least once a day. To let Claude post too, add the CRM as a connector; the <Link to="/social" className="underline">posts</Link> it writes appear here.
            </p>
          </div>
        )}
      </QueryView>
      <ConfirmDialog
        open={removing !== null}
        title={`Disconnect ${removing ? accountLabel(removing) : ""}?`}
        body="The CRM forgets its access. Posts and stats collected so far stay, and scheduled posts go back to drafts."
        confirmLabel="Disconnect"
        danger
        pending={disconnect.pending}
        onConfirm={() => removing && void disconnect.run(removing.id)}
        onClose={() => setRemoving(null)}
      />
    </>
  );
}

/** Facebook's sign-in returns here with ?connected= or ?error=; shown once, then dropped from the address. */
function useConnectResult() {
  const [{ connected, error }, setParams] = useSearchState<"connected" | "error">();
  React.useEffect(() => {
    if (!connected && !error) return;
    if (error) toast.error(error, { id: "social-connect", duration: 15_000 });
    else toast.success(`Connected ${connected} ${connected === "1" ? "account" : "accounts"}. Posts and stats arrive in a minute or two`, { id: "social-connect" });
    setParams({ connected: null, error: null });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [connected, error]);
}
