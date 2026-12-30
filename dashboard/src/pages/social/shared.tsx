import React from "react";
import { Facebook, Image as ImageIcon, Instagram, Play } from "lucide-react";
import type { InferResponseType } from "hono/client";
import { PLATFORM_LABELS, type Platform, type PostStatus } from "@worker/social/rules";
import { crm } from "@/lib/api";
import { formatNumber } from "@/lib/format";
import { cn } from "@/ui/cn";
import { Badge, type Tone } from "@/ui/layout";

export type Account = InferResponseType<typeof crm.social.accounts.$get, 200>["accounts"][number];
export type Post = InferResponseType<typeof crm.social.posts.$get, 200>["posts"][number];
export type Comment = InferResponseType<typeof crm.social.comments.$get, 200>["comments"][number];

const ICONS = { facebook: Facebook, instagram: Instagram };
const ICON_COLORS: Record<Platform, string> = { facebook: "text-[#0866ff]", instagram: "text-[#d62976]" };

export function AccountName({ account, className }: { account: { platform: Platform; name: string }; className?: string }) {
  const Icon = ICONS[account.platform];
  return (
    <span className={cn("inline-flex min-w-0 items-center gap-1.5", className)}>
      <Icon className={cn("h-4 w-4 shrink-0", ICON_COLORS[account.platform])} aria-label={PLATFORM_LABELS[account.platform]} />
      <span className="truncate">{accountLabel(account)}</span>
    </span>
  );
}

export const accountLabel = ({ platform, name }: { platform: Platform; name: string }) => (platform === "instagram" ? `@${name}` : name);
export const accountOptions = (accounts: Account[]) => accounts.map((a) => ({ value: a.id, label: `${PLATFORM_LABELS[a.platform]} · ${accountLabel(a)}` }));

const STATUS: Record<PostStatus, { label: string; tone: Tone }> = {
  draft: { label: "Draft", tone: "neutral" },
  scheduled: { label: "Scheduled", tone: "info" },
  publishing: { label: "Publishing", tone: "gold" },
  published: { label: "Published", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  unconfirmed: { label: "Check the account", tone: "warning" },
};
export const StatusBadge = ({ status }: { status: PostStatus }) => <Badge tone={STATUS[status].tone}>{STATUS[status].label}</Badge>;

/** Meta's own pictures expire, so one that no longer loads falls back to an icon. */
export function Thumb({ src, video, className }: { src: string | null; video?: boolean; className?: string }) {
  const [broken, setBroken] = React.useState<string | null>(null);
  return (
    <div className={cn("relative flex shrink-0 items-center justify-center overflow-hidden rounded bg-muted text-muted-foreground", className)}>
      {src && src !== broken ? <img src={src} alt="" loading="lazy" className="h-full w-full object-cover" onError={() => setBroken(src)} /> : <ImageIcon className="h-4 w-4" />}
      {video && <Play className="absolute h-5 w-5 fill-white text-white drop-shadow" />}
    </div>
  );
}

/** A post's picture, first words and account, for a table cell. */
export function PostCell({ post }: { post: Post }) {
  return (
    <div className="flex gap-3">
      <Thumb src={post.thumbnail_url} video={post.media[0]?.kind === "video"} className="h-14 w-14" />
      <div className="min-w-0 max-w-md">
        <div className="line-clamp-2 font-medium">{post.text || "No text"}</div>
        <AccountName account={post.account} className="mt-1 text-xs text-muted-foreground" />
      </div>
    </div>
  );
}

/** Being sent, or due and about to be picked up. */
export const isSending = ({ status, scheduled_at }: Post) => status === "publishing" || (status === "scheduled" && scheduled_at !== null && Date.parse(scheduled_at) <= Date.now());

/** Reloads while a post is being sent, which changes on its own within a minute or two. */
export function useReloadWhile(sending: boolean, reload: () => void): void {
  React.useEffect(() => {
    if (!sending) return;
    const timer = setInterval(reload, 15_000);
    return () => clearInterval(timer);
  }, [sending, reload]);
}

export const count = (value: number | null) => (value === null ? "—" : formatNumber(value));

export const interactions = ({ likes, comments, shares, saves }: Post["metrics"]) => (likes ?? 0) + (comments ?? 0) + (shares ?? 0) + (saves ?? 0);
