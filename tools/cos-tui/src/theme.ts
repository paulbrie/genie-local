// The look: two palettes (dark and light), each one background with two raised tones, text in three strengths, one
// accent for what is yours (your messages, the composer, the focus), amber only for what waits for you, and the agents'
// model colours as the admin's Agents overlay has them (Fable violet, Opus orange, Sonnet blue, Haiku green). When
// the terminal says what its background is, that is the page's background, so the app sits in the terminal rather
// than on it, and the raised tones are steps from it.

import type { Color, StyleInput } from "tui";

import type { AgentState, ModelFamily } from "./model.ts";

export type Hex = `#${string}`;

export type Palette = {
  dark: boolean;
  bg: Hex;
  /** owner's messages, the composer, chips */
  raised: Hex;
  /** dialogs, the command palette */
  overlay: Hex;
  /** code blocks */
  code: Hex;
  /** rules and connectors */
  hair: Hex;
  text: Hex;
  strong: Hex;
  dim: Hex;
  faint: Hex;
  accent: Hex;
  ok: Hex;
  warn: Hex;
  warnBg: Hex;
  bad: Hex;
  badBg: Hex;
  matchFg: Hex;
  matchBg: Hex;
  family: Record<ModelFamily, Hex>;
};

export const DARK: Palette = {
  dark: true,
  bg: "#0b0b0e",
  raised: "#17171d",
  overlay: "#1d1d25",
  code: "#121217",
  hair: "#2a2a33",
  text: "#d9d9e0",
  strong: "#f5f5f7",
  dim: "#a3a3ae",
  faint: "#6c6c78",
  accent: "#7aa2f7",
  ok: "#6fcf97",
  warn: "#f2b84b",
  warnBg: "#2b2210",
  bad: "#f07178",
  badBg: "#2c1416",
  matchFg: "#1a1405",
  matchBg: "#e9c46a",
  family: { fable: "#c39bff", opus: "#f59e5b", sonnet: "#5cc8f5", haiku: "#6ee7a0", other: "#94a3b8" },
};

export const LIGHT: Palette = {
  dark: false,
  bg: "#faf9f6",
  raised: "#eeece6",
  overlay: "#ffffff",
  code: "#f1efea",
  hair: "#dcd8cf",
  text: "#2b2824",
  strong: "#0f0d0b",
  dim: "#5d5850",
  faint: "#8c867d",
  accent: "#2f52c8",
  ok: "#1a7f45",
  warn: "#9a5a00",
  warnBg: "#fbefd4",
  bad: "#b8322a",
  badBg: "#fbe3e0",
  matchFg: "#1f1800",
  matchBg: "#f5d76e",
  family: { fable: "#7c3aed", opus: "#c2410c", sonnet: "#0b75b0", haiku: "#15803d", other: "#64748b" },
};

function channels(hex: string): [number, number, number] {
  const n = Number.parseInt(hex.slice(1, 7), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const toHex = (r: number, g: number, b: number): Hex =>
  `#${[r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0")).join("")}`;

/** A colour `t` of the way from `a` to `b`. */
export function mix(a: string, b: string, t: number): Hex {
  const [r1, g1, b1] = channels(a);
  const [r2, g2, b2] = channels(b);
  const k = Math.max(0, Math.min(1, t));
  return toHex(r1 + (r2 - r1) * k, g1 + (g2 - g1) * k, b1 + (b2 - b1) * k);
}

/** 0 (black) to 1 (white), as the eye sees it. */
export function luminance(hex: string): number {
  const [r, g, b] = channels(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export function contrast(a: string, b: string): number {
  const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
  return (x + 0.05) / (y + 0.05);
}

export type ThemeChoice = "auto" | "dark" | "light";

/**
 * The palette to draw with: the one asked for, or in "auto" the one the terminal's background calls for (dark until
 * it says). When the terminal's background is known and suits the palette, it becomes the page and the raised tones
 * are steps from it.
 */
export function paletteFor(choice: ThemeChoice, terminalBg: string | null): Palette {
  const known = terminalBg && /^#[0-9a-f]{6}$/i.test(terminalBg) ? (terminalBg.toLowerCase() as Hex) : null;
  const dark = choice === "dark" ? true : choice === "light" ? false : known ? luminance(known) < 0.4 : true;
  const base = dark ? DARK : LIGHT;
  if (!known) return base;
  const lum = luminance(known);
  // (a terminal background far from the palette's, a mid grey or a dark one under "light", keeps the palette's own)
  if (dark ? lum > 0.04 : lum < 0.75) return base;
  const toward = dark ? "#ffffff" : "#000000";
  return {
    ...base,
    bg: known,
    raised: mix(known, toward, dark ? 0.065 : 0.055),
    overlay: dark ? mix(known, toward, 0.09) : "#ffffff",
    code: mix(known, toward, dark ? 0.035 : 0.03),
    hair: mix(known, toward, dark ? 0.14 : 0.13),
  };
}

/** A style: a colour on a background, and its attributes. */
export function st(fg: Color, bg: Color, extra: Omit<StyleInput, "fg" | "bg"> = {}): StyleInput {
  return { fg, bg, ...extra };
}

/** The colour of an agent's mark: its model's while it runs or did, faded once it has stopped or failed. */
export function agentColor(p: Palette, family: ModelFamily, state: AgentState): Hex {
  const c = p.family[family];
  return state === "running" || state === "quiet" ? c : state === "done" ? mix(c, p.bg, 0.25) : mix(c, p.bg, 0.5);
}
