import { CartesianGrid, Line, LineChart, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { PLATFORM_LABELS, type Platform } from "@worker/social/rules";
import { formatNumber } from "@/lib/format";

// Checked for colour-blind separation and contrast on white.
const COLORS: Record<Platform, string> = { facebook: "#2563c4", instagram: "#d6336c" };
const compact = new Intl.NumberFormat("en-US", { notation: "compact" });
const tick = (value: number) => (value < 10_000 ? formatNumber(value) : compact.format(value));
const shortDate = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

/** One line per platform; days without a number are left as gaps. */
export default function SocialChart({ data, platforms, name }: { data: ({ day: string } & Partial<Record<Platform, number | null>>)[]; platforms: Platform[]; name?: string }) {
  return (
    <div>
      {platforms.length > 1 && (
        <div className="mb-2 flex flex-wrap gap-4 text-xs text-muted-foreground">
          {platforms.map((p) => (
            <span key={p} className="inline-flex items-center gap-1.5">
              <i className="h-0.5 w-4 rounded" style={{ background: COLORS[p] }} /> {PLATFORM_LABELS[p]}
            </span>
          ))}
        </div>
      )}
      <div className="h-64">
        <ResponsiveContainer width="100%" height="100%">
          <LineChart data={data} margin={{ top: 8, right: 12, bottom: 0, left: -12 }}>
            <CartesianGrid stroke="hsl(220 27% 91%)" vertical={false} />
            <XAxis dataKey="day" tickFormatter={shortDate} tick={{ fontSize: 11 }} tickLine={false} axisLine={false} minTickGap={24} />
            <YAxis tickFormatter={tick} tick={{ fontSize: 11 }} tickLine={false} axisLine={false} allowDecimals={false} />
            <Tooltip labelFormatter={(label) => shortDate(String(label))} formatter={(value) => formatNumber(Number(value))} contentStyle={{ fontSize: 12, borderRadius: 8 }} itemStyle={{ color: "hsl(216 60% 10%)" }} />
            {platforms.map((p) => (
              <Line key={p} type="linear" dataKey={p} name={name ?? PLATFORM_LABELS[p]} stroke={COLORS[p]} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" dot={data.length < 3 ? { r: 4, fill: COLORS[p] } : false} activeDot={{ r: 5, stroke: "#fff", strokeWidth: 2 }} isAnimationActive={false} />
            ))}
          </LineChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
}
