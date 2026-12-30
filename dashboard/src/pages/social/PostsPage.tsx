import React from "react";
import { useNavigate } from "react-router-dom";
import { Plus } from "lucide-react";
import type { PostView } from "@worker/social/posts";
import { crm, unwrap } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { dataOr, QueryView, useQuery, useSearchState } from "@/lib/hooks";
import { Button } from "@/ui/button";
import { cn } from "@/ui/cn";
import { Input, Select } from "@/ui/form";
import { EmptyState, PageHeader, Pagination } from "@/ui/layout";
import { Table, Td, Th, Tr } from "@/ui/table";
import { AccountName, accountOptions, count, StatusBadge, Thumb, type Post } from "./shared";

const LIMIT = 25;
const VIEWS: { value: PostView | ""; label: string }[] = [
  { value: "", label: "All" },
  { value: "scheduled", label: "Scheduled" },
  { value: "drafts", label: "Drafts" },
  { value: "published", label: "Published" },
  { value: "attention", label: "Needs attention" },
];

export function PostsPage() {
  const navigate = useNavigate();
  const [filters, setFilters] = useSearchState<"q" | "view" | "account" | "offset">();
  const [search, setSearch] = React.useState(filters.q ?? "");
  const accounts = useQuery(() => unwrap(crm.social.accounts.$get()).then((r) => r.accounts));
  const query = useQuery(
    () => unwrap(crm.social.posts.$get({ query: { limit: String(LIMIT), offset: filters.offset ?? "0", view: (filters.view as PostView) || undefined, account_id: filters.account, search: filters.q } })),
    filters,
  );
  // A post being sent changes on its own within a minute or two.
  const sending = dataOr(query, null)?.posts.some(isSending) ?? false;
  const { retry } = query;
  React.useEffect(() => {
    if (!sending) return;
    const timer = setInterval(retry, 15_000);
    return () => clearInterval(timer);
  }, [sending, retry]);

  return (
    <>
      <PageHeader
        title="Social posts"
        lede="Everything on our Facebook and Instagram, and what is lined up next."
        actions={
          <Button onClick={() => navigate("/social/new")}>
            <Plus className="h-4 w-4" /> New post
          </Button>
        }
      />
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <div className="flex max-w-full overflow-x-auto rounded-md border border-border bg-card p-0.5" role="tablist">
          {VIEWS.map((v) => {
            const attention = v.value === "attention" ? (dataOr(query, null)?.needing_attention ?? 0) : 0;
            const active = (filters.view ?? "") === v.value;
            return (
              <button
                key={v.value}
                role="tab"
                aria-selected={active}
                onClick={() => setFilters({ view: v.value, offset: null })}
                className={cn("whitespace-nowrap rounded px-3 py-1.5 text-xs font-medium", active ? "bg-primary-muted text-foreground" : "text-muted-foreground hover:text-foreground")}
              >
                {v.label}
                {attention > 0 && <span className="ml-1.5 rounded-full bg-destructive px-1.5 text-[10px] text-white">{attention}</span>}
              </button>
            );
          })}
        </div>
        <Select className="max-w-[16rem]" aria-label="Account" value={filters.account ?? ""} placeholder="All accounts" options={accountOptions(dataOr(accounts, []))} onChange={(e) => setFilters({ account: e.target.value, offset: null })} />
        <form
          onSubmit={(e) => {
            e.preventDefault();
            setFilters({ q: search, offset: null });
          }}
        >
          <Input className="w-56" placeholder="Search text" value={search} onChange={(e) => setSearch(e.target.value)} />
        </form>
      </div>
      <QueryView query={query}>
        {({ posts, total, limit, offset }) =>
          posts.length === 0 ? (
            <EmptyState title={filters.view || filters.q || filters.account ? "No posts match" : "No posts yet"}>{!filters.view && !filters.q && !filters.account && "Connect an account under Accounts, or write a post with New post."}</EmptyState>
          ) : (
            <div className="flex flex-col gap-3">
              <Table>
                <thead>
                  <tr>
                    <Th>Post</Th>
                    <Th>Status</Th>
                    <Th>When</Th>
                    <Th className="text-right">Views</Th>
                    <Th className="text-right">Likes</Th>
                    <Th className="text-right">Comments</Th>
                    <Th className="text-right">Shares</Th>
                  </tr>
                </thead>
                <tbody>
                  {posts.map((post) => (
                    <Tr key={post.id} onClick={() => navigate(`/social/posts/${post.id}`)}>
                      <Td className="min-w-[20rem]">
                        <div className="flex gap-3">
                          <Thumb src={post.thumbnail_url} video={post.media[0]?.kind === "video"} className="h-14 w-14" />
                          <div className="min-w-0 max-w-md">
                            <div className="line-clamp-2 font-medium">{post.text || "No text"}</div>
                            <AccountName account={post.account} className="mt-1 text-xs text-muted-foreground" />
                          </div>
                        </div>
                      </Td>
                      <Td className="max-w-[16rem]">
                        <StatusBadge status={post.status} />
                        {post.error && <p className="mt-1 text-xs text-muted-foreground">{post.error}</p>}
                      </Td>
                      <Td className="whitespace-nowrap text-muted-foreground">{formatWhen(post.published_at ?? post.scheduled_at ?? post.created_at)}</Td>
                      <Td className="text-right tabular-nums">{count(post.metrics.views)}</Td>
                      <Td className="text-right tabular-nums">{count(post.metrics.likes)}</Td>
                      <Td className="text-right tabular-nums">{count(post.metrics.comments)}</Td>
                      <Td className="text-right tabular-nums">{count(post.metrics.shares)}</Td>
                    </Tr>
                  ))}
                </tbody>
              </Table>
              <Pagination total={total} limit={limit} offset={offset} noun="posts" onChange={(next) => setFilters({ offset: String(next) })} />
            </div>
          )
        }
      </QueryView>
    </>
  );
}

const isSending = (post: Post) => post.status === "publishing" || (post.status === "scheduled" && Date.parse(post.scheduled_at!) <= Date.now());
