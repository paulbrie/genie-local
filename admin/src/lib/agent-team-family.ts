// The model families' colours: the Chief of Staff page's roll call and a staffer's details take them (`to` on light,
// `glow` on dark). Client-safe.

import type { ModelFamily } from "./agent-team-core";

export const FAMILY: Record<ModelFamily, { label: string; from: string; to: string; glow: string }> = {
  fable: { label: "Fable", from: "#e9d5ff", to: "#7c3aed", glow: "#c084fc" },
  opus: { label: "Opus", from: "#fed7aa", to: "#ea580c", glow: "#fb923c" },
  sonnet: { label: "Sonnet", from: "#bae6fd", to: "#0284c7", glow: "#38bdf8" },
  haiku: { label: "Haiku", from: "#bbf7d0", to: "#16a34a", glow: "#4ade80" },
  other: { label: "Other model", from: "#e2e8f0", to: "#475569", glow: "#94a3b8" },
};
