import React from "react";
import { useNavigate } from "react-router-dom";
import type { InferResponseType } from "hono/client";
import { PLATFORMS, type Platform } from "@worker/social/rules";
import { crm, unwrap } from "@/lib/api";
import { formatDate, formatNumber } from "@/lib/format";
import { QueryView, Spinner, useQuery } from "@/lib/hooks";
import { cn } from "@/ui/cn";
import { Card, EmptyState, PageHeader } from "@/ui/layout";
import { Table, Td, Th, Tr } from "@/ui/table";
import { DeltaTile, PeriodSelect, percentChange, usePeriod } from "../analytics-shared";
import { AccountName, count, interactions, Thumb } from "./shared";

const SocialChart = React.lazy(() => import("./SocialChart"));

type Stats = InferResponseType<typeof crm.social.stats.$get, 200>;
type Days = "7" | "28" | "90";
const PERIODS: readonly { value: Days; label: string }[] = [
  { value: "7", label: "Last 7 days" },
  { value: "28", label: "Last 28 days" },
  { value: "90", label: "Last 3 months" },
];

export function StatsPage() {
  const [days, setDays] = usePeriod(PERIODS);
  const query = useQuery(() => unwrap(crm.social.stats.$get({ query: { days } })), days);
  return (
    <>
      <PageHeader title="Social stats" lede="How our Facebook and Instagram are doing. Meta's numbers can run up to two days late." actions={<PeriodSelect periods={PERIODS} value={days} onChange={setDays} />} />
      <QueryView query={query}>{(stats) => (stats.accounts.length ? <Report stats={stats} /> : <EmptyState title="No accounts connected">Connect one under Accounts to see its stats here.</EmptyState>)}</QueryView>
    </>
  );
}

const signed = (value: number) => `${value > 0 ? "+" : ""}${formatNumber(value)}`;

function Report({ stats }: { stats: Stats }) {
  const navigate = useNavigate();
  const { totals: t, previous: p } = stats;
  return (
    <div className="flex flex-col gap-4">
      <p className="text-xs text-muted-foreground">
        {formatDate(`${stats.range.start}T12:00:00Z`)} – {formatDate(`${stats.range.end}T12:00:00Z`)} · PKT, compared with the previous {stats.daily.length} days
      </p>
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <DeltaTile label="Followers" value={formatNumber(t.followers)} delta={null} hint={t.followers_change ? `${signed(t.followers_change)} in this period` : "No change in this period"} />
        <DeltaTile label="Views" value={formatNumber(t.views)} delta={percentChange(t.views, p.views)} />
        <DeltaTile label="Interactions" value={formatNumber(t.interactions)} delta={percentChange(t.interactions, p.interactions)} hint="Likes, comments, shares and saves" />
        <DeltaTile label="Posts published" value={formatNumber(t.posts)} delta={percentChange(t.posts, p.posts)} />
      </div>

      <TrendCard stats={stats} />

      <Card title="Accounts" bodyClassName="p-0">
        <Table className="rounded-t-none border-0">
          <thead>
            <tr>
              <Th>Account</Th>
              <Th className="text-right">Followers</Th>
              <Th className="text-right">Change</Th>
              <Th className="text-right">Views</Th>
              <Th className="text-right">Posts</Th>
              <Th className="text-right">Interactions</Th>
            </tr>
          </thead>
          <tbody>
            {stats.accounts.map((a) => (
              <Tr key={a.id}>
                <Td className="font-medium">
                  <AccountName account={a} />
                </Td>
                <Td className="text-right tabular-nums">{count(a.followers)}</Td>
                <Td className="text-right tabular-nums">{a.followers_change === null ? "—" : signed(a.followers_change)}</Td>
                <Td className="text-right tabular-nums">{count(a.views)}</Td>
                <Td className="text-right tabular-nums">{formatNumber(a.posts)}</Td>
                <Td className="text-right tabular-nums">{formatNumber(a.interactions)}</Td>
              </Tr>
            ))}
          </tbody>
        </Table>
      </Card>

      <Card title="Best posts" bodyClassName="p-0">
        {stats.top_posts.length === 0 ? (
          <p className="p-4 text-sm text-muted-foreground">Nothing was published in this period.</p>
        ) : (
          <Table className="rounded-t-none border-0">
            <thead>
              <tr>
                <Th>Post</Th>
                <Th>Published</Th>
                <Th className="text-right">Views</Th>
                <Th className="text-right">Reach</Th>
                <Th className="text-right">Likes</Th>
                <Th className="text-right">Comments</Th>
                <Th className="text-right">Shares</Th>
                <Th className="text-right">Interactions</Th>
              </tr>
            </thead>
            <tbody>
              {stats.top_posts.map((post) => (
                <Tr key={post.id} onClick={() => navigate(`/social/posts/${post.id}`)}>
                  <Td className="min-w-[18rem]">
                    <div className="flex gap-3">
                      <Thumb src={post.thumbnail_url} video={post.media[0]?.kind === "video"} className="h-11 w-11" />
                      <div className="min-w-0 max-w-sm">
                        <div className="truncate font-medium">{post.text || "No text"}</div>
                        <AccountName account={post.account} className="mt-0.5 text-xs text-muted-foreground" />
                      </div>
                    </div>
                  </Td>
                  <Td className="whitespace-nowrap text-muted-foreground">{formatDate(post.published_at)}</Td>
                  <Td className="text-right tabular-nums">{count(post.metrics.views)}</Td>
                  <Td className="text-right tabular-nums">{count(post.metrics.reach)}</Td>
                  <Td className="text-right tabular-nums">{count(post.metrics.likes)}</Td>
                  <Td className="text-right tabular-nums">{count(post.metrics.comments)}</Td>
                  <Td className="text-right tabular-nums">{count(post.metrics.shares)}</Td>
                  <Td className="text-right tabular-nums">{formatNumber(interactions(post.metrics))}</Td>
                </Tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}

const TRENDS = [
  { value: "views", label: "Views" },
  { value: "followers", label: "New followers" },
] as const;

function TrendCard({ stats }: { stats: Stats }) {
  const [trend, setTrend] = React.useState<(typeof TRENDS)[number]["value"]>("views");
  // Follower totals differ too much between accounts to share an axis, so they are drawn as the change since the first day.
  const series = (platform: Platform) => {
    const values = stats.daily.map((d) => d[`${platform}_${trend}`]);
    const start = trend === "followers" ? (values.find((v) => v !== null) ?? 0) : 0;
    return values.map((v) => (v === null ? null : v - start));
  };
  const [facebook, instagram] = [series("facebook"), series("instagram")];
  const data = stats.daily.map((d, i) => ({ day: d.day, facebook: facebook[i] ?? null, instagram: instagram[i] ?? null }));
  const platforms = PLATFORMS.filter((p) => data.some((d) => d[p] !== null));
  return (
    <Card
      title={trend === "views" ? "Views per day" : "Followers gained so far"}
      actions={
        <div className="flex rounded-md border border-border p-0.5" role="tablist">
          {TRENDS.map((t) => (
            <button
              key={t.value}
              role="tab"
              aria-selected={trend === t.value}
              onClick={() => setTrend(t.value)}
              className={cn("rounded px-3 py-1.5 text-xs font-medium", trend === t.value ? "bg-primary-muted text-foreground" : "text-muted-foreground hover:text-foreground")}
            >
              {t.label}
            </button>
          ))}
        </div>
      }
    >
      {platforms.length ? (
        <React.Suspense fallback={<Spinner className="py-24" />}>
          <SocialChart data={data} platforms={platforms} />
        </React.Suspense>
      ) : (
        <p className="py-10 text-center text-sm text-muted-foreground">{trend === "views" ? "Meta has no views for this period. Facebook shares them once a Page has 100 followers." : "Follower counts build up from the day an account is connected."}</p>
      )}
    </Card>
  );
}
