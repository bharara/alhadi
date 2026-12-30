import { Link } from "react-router-dom";
import { crm, unwrap } from "@/lib/api";
import { truncate } from "@/lib/format";
import { dataOr, QueryView, useQuery, useSearchState } from "@/lib/hooks";
import { Select } from "@/ui/form";
import { EmptyState, PageHeader, Pagination } from "@/ui/layout";
import { CommentItem } from "./CommentThread";
import { AccountName, accountOptions, Thumb } from "./shared";

const LIMIT = 25;

export function CommentsPage() {
  const [filters, setFilters] = useSearchState<"show" | "account" | "offset">();
  const all = filters.show === "all";
  const accounts = useQuery(() => unwrap(crm.social.accounts.$get()).then((r) => r.accounts));
  const query = useQuery(() => unwrap(crm.social.comments.$get({ query: { limit: String(LIMIT), offset: filters.offset ?? "0", needs_reply: all ? "false" : "true", account_id: filters.account } })), filters);

  return (
    <>
      <PageHeader title="Comments" lede="What people write under our posts. Replying here publishes the reply as the Page or Instagram account." />
      <div className="mb-4 flex flex-wrap gap-2">
        <Select
          className="max-w-[12rem]"
          aria-label="Show"
          value={all ? "all" : ""}
          options={[
            { value: "", label: "Needs a reply" },
            { value: "all", label: "All comments" },
          ]}
          onChange={(e) => setFilters({ show: e.target.value, offset: null })}
        />
        <Select className="max-w-[16rem]" aria-label="Account" value={filters.account ?? ""} placeholder="All accounts" options={accountOptions(dataOr(accounts, []))} onChange={(e) => setFilters({ account: e.target.value, offset: null })} />
      </div>
      <QueryView query={query}>
        {({ comments, total, limit, offset }) =>
          comments.length === 0 ? (
            <EmptyState title={all ? "No comments yet" : "Nothing needs a reply"}>{!all && "New comments appear here within 30 minutes, or a few hours for older posts."}</EmptyState>
          ) : (
            <div className="flex flex-col gap-3">
              <ul className="divide-y divide-border rounded-lg border border-border bg-card">
                {comments.map((comment) => (
                  <li key={comment.id} className="grid gap-4 p-4 md:grid-cols-[1fr_18rem]">
                    <CommentItem comment={comment} onChange={query.retry} />
                    <Link to={`/social/posts/${comment.post.id}`} className="flex h-fit gap-3 rounded-md bg-muted/60 p-2.5 hover:bg-muted">
                      <Thumb src={comment.post.thumbnail_url} className="h-11 w-11" />
                      <span className="min-w-0 text-xs">
                        <AccountName account={{ platform: comment.platform, name: comment.account_name }} className="max-w-full font-medium" />
                        <span className="mt-0.5 line-clamp-2 text-muted-foreground">{truncate(comment.post.text, 120) || "No text"}</span>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
              <Pagination total={total} limit={limit} offset={offset} noun="comments" onChange={(next) => setFilters({ offset: String(next) })} />
            </div>
          )
        }
      </QueryView>
    </>
  );
}
