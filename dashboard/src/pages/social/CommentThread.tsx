import React from "react";
import { Check, CornerDownRight, Heart } from "lucide-react";
import { crm, unwrap } from "@/lib/api";
import { formatWhen } from "@/lib/format";
import { useAction } from "@/lib/hooks";
import { useSession } from "@/session";
import { Button } from "@/ui/button";
import { cn } from "@/ui/cn";
import { Textarea } from "@/ui/form";
import { Badge } from "@/ui/layout";
import type { Comment } from "./shared";

export function CommentForm({ postId, replyTo, placeholder, autoFocus, onSent, onCancel }: { postId: string; replyTo?: string; placeholder: string; autoFocus?: boolean; onSent: (comment: Comment) => void; onCancel?: () => void }) {
  const [text, setText] = React.useState("");
  const send = useAction((value: string) => unwrap(crm.social.comments.$post({ json: { post_id: postId, reply_to: replyTo, text: value } })));
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    const comment = await send.run(text);
    if (!comment) return;
    setText("");
    onSent(comment);
  }
  return (
    <form onSubmit={submit} className="flex flex-col gap-2">
      <Textarea rows={2} value={text} placeholder={placeholder} autoFocus={autoFocus} onChange={(e) => setText(e.target.value)} />
      <div className="flex gap-2">
        <Button type="submit" size="sm" disabled={!text.trim()} pending={send.pending}>
          {replyTo ? "Reply" : "Comment"}
        </Button>
        {onCancel && (
          <Button variant="ghost" size="sm" onClick={onCancel}>
            Cancel
          </Button>
        )}
      </div>
    </form>
  );
}

/** One comment with its reply and done actions. `onChange` runs after either, so the list can reload. */
export function CommentItem({ comment, nested, onChange }: { comment: Comment; nested?: boolean; onChange: () => void }) {
  const isAdmin = useSession().user.role === "admin";
  const [replying, setReplying] = React.useState(false);
  const mark = useAction(async (handled: boolean) => {
    await unwrap(crm.social.comments[":id"].$patch({ param: { id: comment.id }, json: { handled } }));
    onChange();
  });
  return (
    <div className={cn("flex flex-col gap-1.5", nested && "ml-6 border-l-2 border-border pl-4")}>
      <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        {nested && <CornerDownRight className="h-3.5 w-3.5" />}
        <span className="text-sm font-medium text-foreground">{comment.author_name ?? "Name hidden by Meta"}</span>
        {comment.from_us && <Badge tone="gold">Us</Badge>}
        {comment.needs_reply && <Badge tone="warning">Needs reply</Badge>}
        <span>{formatWhen(comment.commented_at)}</span>
        {comment.likes > 0 && (
          <span className="inline-flex items-center gap-1">
            <Heart className="h-3 w-3" /> {comment.likes}
          </span>
        )}
      </div>
      <p className="whitespace-pre-wrap break-words text-sm">{comment.text || <span className="text-muted-foreground">No text (a photo, sticker or GIF)</span>}</p>
      {!comment.from_us && !replying && (
        <div className="-ml-3 flex">
          {isAdmin && (
            <Button variant="ghost" size="sm" onClick={() => setReplying(true)}>
              Reply
            </Button>
          )}
          {comment.needs_reply && (
            <Button variant="ghost" size="sm" pending={mark.pending} onClick={() => void mark.run(true)}>
              <Check className="h-3.5 w-3.5" /> Mark done
            </Button>
          )}
        </div>
      )}
      {replying && (
        <CommentForm
          postId={comment.post.id}
          replyTo={comment.id}
          placeholder={`Reply to ${comment.author_name ?? "this comment"}`}
          autoFocus
          onCancel={() => setReplying(false)}
          onSent={() => {
            setReplying(false);
            onChange();
          }}
        />
      )}
    </div>
  );
}
