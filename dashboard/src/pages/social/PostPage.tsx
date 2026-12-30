import React from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ExternalLink, Trash2 } from "lucide-react";
import { toast } from "sonner";
import type { InferResponseType } from "hono/client";
import { isUnsent } from "@worker/social/rules";
import { crm, unwrap } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { QueryView, Spinner, useAction, useQuery } from "@/lib/hooks";
import { useSession } from "@/session";
import { Button } from "@/ui/button";
import { Card, ConfirmDialog, PageHeader, Stat } from "@/ui/layout";
import { CommentForm, CommentItem } from "./CommentThread";
import { Composer, Preview } from "./Composer";
import { AccountName, count, isSending, StatusBadge, Thumb, useReloadWhile, type Comment } from "./shared";

const SocialChart = React.lazy(() => import("./SocialChart"));

type PostDetail = InferResponseType<(typeof crm.social.posts)[":id"]["$get"], 200>;

const crumbs = (
  <Link to="/social" className="hover:underline">
    Social posts
  </Link>
);

export function NewPostPage() {
  const accounts = useQuery(() => unwrap(crm.social.accounts.$get()).then((r) => r.accounts));
  return (
    <>
      <PageHeader crumbs={crumbs} title="New post" lede="Each account gets its own copy, which you can still change on its own before it goes out." />
      <QueryView query={accounts}>{(list) => <Composer accounts={list} />}</QueryView>
    </>
  );
}

export function PostPage() {
  const { postId = "" } = useParams();
  const query = useQuery(() => unwrap(crm.social.posts[":id"].$get({ param: { id: postId } })), postId);
  return <QueryView query={query}>{(post) => (isUnsent(post.status) && !isSending(post) ? <Unsent key={`${post.id} ${post.status}`} post={post} reload={query.retry} /> : <Live post={post} reload={query.retry} />)}</QueryView>;
}

function Unsent({ post, reload }: { post: PostDetail; reload: () => void }) {
  const navigate = useNavigate();
  const isAdmin = useSession().user.role === "admin";
  const [deleting, setDeleting] = React.useState(false);
  const remove = useAction(async () => {
    await unwrap(crm.social.posts[":id"].$delete({ param: { id: post.id } }));
    toast.success("Post deleted");
    navigate("/social");
  });
  const confirm = useAction(async () => {
    await unwrap(crm.social.posts[":id"].confirm.$post({ param: { id: post.id } }));
    reload();
  });
  // Members only touch drafts.
  const locked = !isAdmin && post.status !== "draft";
  return (
    <>
      <PageHeader
        crumbs={crumbs}
        title={
          <span className="inline-flex items-center gap-3">
            <AccountName account={post.account} /> <StatusBadge status={post.status} />
          </span>
        }
        lede={`${post.status === "scheduled" ? `Goes out ${formatWhen(post.scheduled_at)}` : `Written ${formatWhen(post.created_at)}`}${post.created_by_username ? ` · by ${post.created_by_username}` : ""}`}
        actions={
          !locked && (
            <Button variant="danger-outline" onClick={() => setDeleting(true)}>
              <Trash2 className="h-4 w-4" /> Delete
            </Button>
          )
        }
      />
      {post.error && (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-destructive/30 bg-destructive/5 px-4 py-3 text-sm">
          <p>{post.error}</p>
          {post.status === "unconfirmed" && isAdmin && (
            <Button variant="outline" size="sm" pending={confirm.pending} onClick={() => void confirm.run()}>
              It's live, mark as published
            </Button>
          )}
        </div>
      )}
      {locked ? (
        <div className="max-w-md">
          <Preview account={post.account} text={post.text} media={post.media} />
        </div>
      ) : (
        <Composer post={post} onSaved={reload} />
      )}
      <ConfirmDialog open={deleting} title="Delete this post?" body={post.status === "unconfirmed" ? "This deletes only our copy. If the post did go out, it stays on the account and is imported again." : "It hasn't gone out, so nothing changes on the account."} confirmLabel="Delete" danger pending={remove.pending} onConfirm={() => void remove.run()} onClose={() => setDeleting(false)} />
    </>
  );
}

function Live({ post, reload }: { post: PostDetail; reload: () => void }) {
  const sending = isSending(post);
  useReloadWhile(sending, reload);
  const { metrics: m } = post;
  const history = post.history.filter((d) => d.views !== null).map((d) => ({ day: d.day, [post.account.platform]: d.views }));
  return (
    <>
      <PageHeader
        crumbs={crumbs}
        title={
          <span className="inline-flex items-center gap-3">
            <AccountName account={post.account} /> <StatusBadge status={post.status} />
          </span>
        }
        lede={sending ? "Being sent now. A video can take Instagram a few minutes." : `Published ${formatWhen(post.published_at)}${post.created_by_username ? ` · written by ${post.created_by_username}` : ""}`}
        actions={
          post.url && (
            <a href={post.url} target="_blank" rel="noopener" className="inline-flex h-10 items-center gap-2 rounded-md border border-border bg-card px-4 text-sm hover:bg-muted">
              <ExternalLink className="h-4 w-4" /> Open the post
            </a>
          )
        }
      />
      <div className="grid items-start gap-4 lg:grid-cols-[2fr_3fr]">
        <Card bodyClassName="p-0">
          {post.thumbnail_url && <Thumb src={post.thumbnail_url} video={post.media[0]?.kind === "video"} className="max-h-[28rem] w-full rounded-b-none" />}
          <p className="whitespace-pre-wrap break-words p-4 text-sm">{post.text || <span className="text-muted-foreground">No text</span>}</p>
        </Card>
        <div className="flex min-w-0 flex-col gap-4">
          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            <Stat label="Views" value={count(m.views)} />
            <Stat label="Reach" value={count(m.reach)} />
            <Stat label="Likes" value={count(m.likes)} />
            <Stat label="Comments" value={count(m.comments)} />
            <Stat label="Shares" value={count(m.shares)} />
            {post.account.platform === "instagram" && <Stat label="Saves" value={count(m.saves)} />}
          </div>
          {history.length > 1 && (
            <Card title="Total views, day by day">
              <React.Suspense fallback={<Spinner className="py-24" />}>
                <SocialChart data={history} platforms={[post.account.platform]} name="Views" />
              </React.Suspense>
            </Card>
          )}
          {!sending && <Comments postId={post.id} />}
        </div>
      </div>
    </>
  );
}

function Comments({ postId }: { postId: string }) {
  const isAdmin = useSession().user.role === "admin";
  const query = useQuery(() => unwrap(crm.social.comments.$get({ query: { post_id: postId, limit: "100" } })), postId);
  return (
    <Card title="Comments">
      <QueryView query={query}>
        {({ comments, total }) => (
          <div className="flex flex-col gap-5">
            {isAdmin && <CommentForm postId={postId} placeholder="Add a comment as this account" onSent={query.retry} />}
            {comments.length === 0 && <p className="text-sm text-muted-foreground">No comments yet.</p>}
            {threads(comments).map(({ top, replies }) => (
              <div key={top.id} className="flex flex-col gap-3">
                <CommentItem comment={top} onChange={query.retry} />
                {replies.map((reply) => (
                  <CommentItem key={reply.id} comment={reply} nested onChange={query.retry} />
                ))}
              </div>
            ))}
            {total > comments.length && <p className="text-xs text-muted-foreground">Showing the first {comments.length} of {total}. The rest are on the post itself.</p>}
          </div>
        )}
      </QueryView>
    </Card>
  );
}

/** Newest thread first, with each thread's replies in order. A reply whose comment is missing stands on its own. */
function threads(comments: Comment[]) {
  const tops = new Set(comments.filter((c) => !c.parent_external_id).map((c) => c.external_id));
  const isReply = (c: Comment) => c.parent_external_id !== null && tops.has(c.parent_external_id);
  return comments
    .filter((c) => !isReply(c))
    .reverse()
    .map((top) => ({ top, replies: comments.filter((c) => isReply(c) && c.parent_external_id === top.external_id) }));
}
