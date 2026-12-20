"use client";

import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";

import { ChartContainer, ChartTooltip, type ChartConfig } from "@/components/ui/chart";
import { compactTokens, exactTokens, type Chart } from "@/lib/usage/core";

/** The rows' colours, light and dark (usage.css says the same for the tables' swatches). */
const COLOUR: Record<Chart["series"][number]["colour"], { light: string; dark: string }> = {
  sonnet: { light: "#257de0", dark: "#338ced" },
  opus: { light: "#f47230", dark: "#e76624" },
  codex: { light: "#00b894", dark: "#00a888" },
  box: { light: "#f2a600", dark: "#d28e05" },
  muse: { light: "#ee7fac", dark: "#e24d8b" },
  haiku: { light: "#008a17", dark: "#0aac23" },
  fable: { light: "#6a4ce2", dark: "#9887ef" },
  other: { light: "#ec4647", dark: "#eb6263" },
};

const dayLabel = (day: string) => new Date(`${day}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });

type TipItem = { dataKey?: unknown; value?: unknown };

/**
 * Tokens per UTC day of the last 14, a bar a day stacked by row (Claude's families, Codex, codex-box, Muse), each row
 * in its fixed colour and place (core.ts' STACK_ORDER, the series come so), a gap of the page's colour between
 * segments; the tooltip names each row the day has, the top of the stack first, with its exact count. The tables say
 * the same in words. Loaded with next/dynamic({ ssr: false }) by usage-view.tsx, so recharts never prerenders.
 */
export default function UsageChart({ chart }: { chart: Chart }) {
  const series = chart.series;
  const config: ChartConfig = Object.fromEntries(series.map((s, i) => [`s${i}`, { label: s.name, theme: COLOUR[s.colour] }]));
  const data = chart.days.map((day, d) => ({ day: dayLabel(day), ...Object.fromEntries(series.map((s, i) => [`s${i}`, s.values[d]])) }));
  return (
    <ChartContainer config={config} className="chf-us-chart aspect-auto">
      <BarChart data={data} margin={{ top: 4, right: 4, bottom: 0, left: 0 }} barCategoryGap="22%">
        <CartesianGrid vertical={false} strokeOpacity={0.5} />
        <XAxis dataKey="day" tickLine={false} axisLine={false} tickMargin={6} minTickGap={8} />
        <YAxis tickLine={false} axisLine={false} width={44} tickFormatter={(v: number) => compactTokens(v)} />
        <ChartTooltip
          cursor={{ fillOpacity: 0.25 }}
          content={({ active, payload, label }) => {
            const items = [...((payload ?? []) as readonly TipItem[])].filter((p) => Number(p.value) > 0).reverse();
            if (!active || !items.length) return null;
            return (
              <div className="chf-us-tip">
                <b>{String(label)}</b>
                {items.map((p) => {
                  const k = String(p.dataKey);
                  return (
                    <span key={k} className="chf-us-tip-row">
                      <span className="chf-us-tip-name">
                        <i style={{ background: `var(--color-${k})` }} aria-hidden />
                        {String(config[k]?.label ?? k)}
                      </span>
                      <span className="chf-us-tip-n">{exactTokens(Number(p.value))}</span>
                    </span>
                  );
                })}
                {items.length > 1 && (
                  <span className="chf-us-tip-row chf-us-tip-total">
                    <span>All</span>
                    <span className="chf-us-tip-n">{exactTokens(items.reduce((a, p) => a + Number(p.value), 0))}</span>
                  </span>
                )}
              </div>
            );
          }}
        />
        {series.map((s, i) => (
          <Bar key={s.key} dataKey={`s${i}`} name={`s${i}`} stackId="tokens" fill={`var(--color-s${i})`} stroke="var(--background)" strokeWidth={2} isAnimationActive={false} />
        ))}
      </BarChart>
    </ChartContainer>
  );
}
