import React from "react";
import { useNavigate } from "react-router-dom";
import { Plus } from "lucide-react";
import type { PostView } from "@worker/social/posts";
import { crm, unwrap } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { dataOr, QueryView, useQuery, useSearchState } from "@/lib/hooks";
import { Button } from "@/ui/button";
import { Input, Select } from "@/ui/form";
import { EmptyState, PageHeader, Pagination, Tabs } from "@/ui/layout";
import { Table, Td, Th, Tr } from "@/ui/table";
import { accountOptions, count, isSending, PostCell, StatusBadge, useReloadWhile } from "./shared";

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
  useReloadWhile(dataOr(query, null)?.posts.some(isSending) ?? false, query.retry);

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
        <Tabs tabs={VIEWS.map((v) => (v.value === "attention" ? { ...v, count: dataOr(query, null)?.needing_attention } : v))} value={(filters.view ?? "") as PostView | ""} onChange={(view) => setFilters({ view, offset: null })} />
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
                        <PostCell post={post} />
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
