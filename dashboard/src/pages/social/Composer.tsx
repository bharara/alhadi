import React from "react";
import { useBlocker, useNavigate } from "react-router-dom";
import { toast } from "sonner";
import { cropsOnInstagram, instagramRatio, PLATFORM_LABELS, problemsWith, TEXT_LIMITS, type Platform } from "@worker/social/rules";
import type { SendMode } from "@worker/social/posts";
import { crm, unwrap } from "@/lib/api";
import { formatNumber, fromLocalInput, toLocalInput } from "@/lib/format";
import type { SocialMedia } from "@/lib/images";
import { useAction } from "@/lib/hooks";
import { useSession } from "@/session";
import { Button } from "@/ui/button";
import { Checkbox, Field, Input, Textarea } from "@/ui/form";
import { Card, ConfirmDialog } from "@/ui/layout";
import { MediaField } from "./MediaField";
import { AccountName, accountLabel, Thumb, type Account, type Post } from "./shared";

/** Writes a new post for several accounts, or edits one that hasn't gone out. */
export function Composer({ accounts, post, onSaved }: { accounts: Account[]; post?: Post; onSaved?: (post: Post) => void }) {
  const navigate = useNavigate();
  const isAdmin = useSession().user.role === "admin";
  const usable = accounts.filter((a) => a.status === "connected");
  const [chosen, setChosen] = React.useState<string[]>(() => usable.map((a) => a.id));
  const [text, setText] = React.useState(post?.text ?? "");
  const [media, setMedia] = React.useState<SocialMedia[]>(post?.media ?? []);
  const [when, setWhen] = React.useState(() => (post?.scheduled_at && Date.parse(post.scheduled_at) > Date.now() ? toLocalInput(post.scheduled_at) : ""));
  const [busy, setBusy] = React.useState(false);
  const [confirming, setConfirming] = React.useState(false);

  const targets: { id: string; platform: Platform; name: string }[] = post ? [post.account] : usable.filter((a) => chosen.includes(a.id));
  const platforms = [...new Set(targets.map((t) => t.platform))];
  const problems = [...new Set(platforms.flatMap((p) => problemsWith(p, text, media)))];
  const limit = Math.min(...platforms.map((p) => TEXT_LIMITS[p]));
  const cropped = platforms.includes("instagram") && media.some((m) => m.kind === "image" && cropsOnInstagram(m.width, m.height));

  const content = JSON.stringify([text, media.map((m) => m.key), when]);
  const [initial] = React.useState(content);
  const saved = React.useRef(false);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => !saved.current && content !== initial && currentLocation.pathname !== nextLocation.pathname);

  const save = useAction(async (mode: SendMode) => {
    const send = { mode, scheduled_at: mode === "now" ? null : fromLocalInput(when) };
    const keys = media.map((m) => m.key);
    const result = post
      ? await unwrap(crm.social.posts[":id"].$patch({ param: { id: post.id }, json: { text, media: keys, send } }))
      : (await unwrap(crm.social.posts.$post({ json: { account_ids: chosen, text, media: keys, send } }))).posts[0]!;
    saved.current = true;
    toast.success(mode === "draft" ? "Draft saved" : mode === "now" ? "Publishing. It goes live in a minute or two" : "Scheduled");
    if (post) onSaved?.(result);
    else navigate("/social");
  });
  const blocked = busy || targets.length === 0;

  return (
    <div className="grid items-start gap-4 lg:grid-cols-[3fr_2fr]">
      <Card>
        <div className="flex flex-col gap-5">
          {!post && (
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1.5 text-xs font-medium">Post to</legend>
              {usable.map((a) => (
                <Checkbox key={a.id} label={`${PLATFORM_LABELS[a.platform]} · ${accountLabel(a)}`} checked={chosen.includes(a.id)} onChange={(on) => setChosen((ids) => (on ? [...ids, a.id] : ids.filter((id) => id !== a.id)))} />
              ))}
              {usable.length === 0 && <p className="text-sm text-muted-foreground">No account is connected yet. An admin can connect one under Accounts.</p>}
            </fieldset>
          )}
          <div className="flex flex-col gap-1.5">
            <Field label="Text">
              <Textarea rows={8} value={text} onChange={(e) => setText(e.target.value)} placeholder="What do you want to say?" />
            </Field>
            {platforms.length > 0 && (
              <span className={text.length > limit ? "text-xs text-destructive" : "text-xs text-muted-foreground"}>
                {formatNumber(text.length)} of {formatNumber(limit)} characters
              </span>
            )}
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-medium">Photos or video</span>
            <MediaField value={media} onChange={setMedia} onBusy={setBusy} />
          </div>
          {cropped && <p className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800">Instagram doesn't take photos this tall or wide, so it gets them cropped as in the preview.</p>}
          {problems.length > 0 && (text || media.length > 0) && (
            <ul className="list-disc rounded-md bg-rose-50 py-2 pl-7 pr-3 text-xs text-rose-800">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
          <Field label="Publish at (Pakistan time)" className="max-w-xs">
            <Input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} />
          </Field>
          <div className="flex flex-wrap gap-2 border-t border-border pt-4">
            {isAdmin && (
              <>
                <Button disabled={blocked || problems.length > 0 || !when} pending={save.pending} onClick={() => void save.run("schedule")}>
                  Schedule
                </Button>
                <Button variant="outline" disabled={blocked || problems.length > 0 || save.pending} onClick={() => setConfirming(true)}>
                  Publish now
                </Button>
              </>
            )}
            <Button variant="outline" disabled={blocked || save.pending} onClick={() => void save.run("draft")}>
              {post && post.status !== "draft" ? "Move to drafts" : "Save draft"}
            </Button>
          </div>
          {!isAdmin && <p className="text-xs text-muted-foreground">Only admins can publish. Save a draft and ask one to review it.</p>}
        </div>
      </Card>
      <div className="flex flex-col gap-4">
        {targets.map((t) => (
          <Preview key={t.id} account={t} text={text} media={media} />
        ))}
      </div>
      <ConfirmDialog
        open={confirming}
        title="Publish now?"
        body={
          <>
            {post?.status === "unconfirmed" && <p className="mb-2 font-medium text-destructive">This post may already be live. Check the account first, or it could appear twice.</p>}
            This goes out on {targets.map(accountLabel).join(" and ")} within a minute or two.
          </>
        }
        confirmLabel="Publish"
        pending={save.pending}
        onConfirm={() => {
          setConfirming(false);
          void save.run("now");
        }}
        onClose={() => setConfirming(false)}
      />
      <ConfirmDialog open={blocker.state === "blocked"} title="Leave without saving?" body="What you changed in this post will be lost." confirmLabel="Leave" danger onConfirm={() => blocker.proceed?.()} onClose={() => blocker.reset?.()} />
    </div>
  );
}

const PREVIEW_CHARS = 280;

/** Roughly how the post looks on the account, with Instagram's crop. */
export function Preview({ account, text, media }: { account: { platform: Platform; name: string }; text: string; media: SocialMedia[] }) {
  const [first] = media;
  // Instagram shows a whole carousel in the first photo's shape.
  const shape = first?.width ? { aspectRatio: String(account.platform === "instagram" && first.kind === "image" ? instagramRatio(first.width, first.height) : first.width / first.height) } : { aspectRatio: "1" };
  const caption = text && <p className="whitespace-pre-wrap break-words px-4 py-3 text-sm">{text.length > PREVIEW_CHARS ? `${text.slice(0, PREVIEW_CHARS)}… more` : text}</p>;
  return (
    <section className="overflow-hidden rounded-lg border border-border bg-card" aria-label={`${PLATFORM_LABELS[account.platform]} preview`}>
      <div className="border-b border-border px-4 py-2.5 text-sm font-medium">
        <AccountName account={account} />
      </div>
      {account.platform === "facebook" && caption}
      {first && (
        <div className="relative mx-auto max-h-[28rem] overflow-hidden" style={shape}>
          <Thumb src={first.thumb} video={first.kind === "video"} className="h-full w-full rounded-none" />
          {media.length > 1 && <span className="absolute right-3 top-3 rounded-full bg-black/60 px-2 py-0.5 text-xs text-white">1/{media.length}</span>}
        </div>
      )}
      {account.platform === "instagram" && caption}
      {!first && !text && <p className="px-4 py-10 text-center text-sm text-muted-foreground">Nothing to preview yet</p>}
    </section>
  );
}
