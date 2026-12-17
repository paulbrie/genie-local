// The styles the screen is drawn with, made from the palette for a frame: every one carries its background, since a
// text style replaces the background under it. `retone` gives the Markdown layout's plain, bold and italic spans the
// page's colours (tui's Markdown leaves them in the terminal's own).

import { defaultTheme, type Styles, type StyleInput, type Theme } from "tui";

import type { AgentState, ModelFamily } from "./model.ts";
import { agentColor, mix, type Palette } from "./theme.ts";

export function createInk(styles: Styles, p: Palette) {
  const s = (input: StyleInput) => styles.style(input);
  const on = (bg: string, fg: string, extra: Omit<StyleInput, "fg" | "bg"> = {}) => s({ fg: fg as `#${string}`, bg: bg as `#${string}`, ...extra });
  const ink = {
    p,
    on,
    bg: on(p.bg, p.text),
    text: on(p.bg, p.text),
    strong: on(p.bg, p.strong, { bold: true }),
    dim: on(p.bg, p.dim),
    faint: on(p.bg, p.faint),
    hair: on(p.bg, p.hair),
    /** the team's tree lines: quieter than text, louder than a hairline */
    tree: on(p.bg, mix(p.hair, p.faint, 0.45)),
    accent: on(p.bg, p.accent),
    accentBold: on(p.bg, p.accent, { bold: true }),
    ok: on(p.bg, p.ok),
    warn: on(p.bg, p.warn),
    warnBold: on(p.bg, p.warn, { bold: true }),
    bad: on(p.bg, p.bad),
    badBold: on(p.bg, p.bad, { bold: true }),
    raised: on(p.raised, p.text),
    raisedStrong: on(p.raised, p.strong),
    raisedFaint: on(p.raised, p.faint),
    raisedDim: on(p.raised, p.dim),
    raisedAccent: on(p.raised, p.accent, { bold: true }),
    overlay: on(p.overlay, p.text),
    overlayStrong: on(p.overlay, p.strong, { bold: true }),
    overlayFaint: on(p.overlay, p.faint),
    overlayDim: on(p.overlay, p.dim),
    overlayAccent: on(p.overlay, p.accent, { bold: true }),
    overlayPick: on(mix(p.overlay, p.accent, p.dark ? 0.22 : 0.14), p.strong),
    overlayPickAccent: on(mix(p.overlay, p.accent, p.dark ? 0.22 : 0.14), p.accent, { bold: true }),
    code: on(p.code, p.text),
    warnBand: on(p.warnBg, p.text),
    warnBandStrong: on(p.warnBg, p.strong, { bold: true }),
    warnBandLabel: on(p.warnBg, p.warn, { bold: true }),
    warnBandFaint: on(p.warnBg, mix(p.warn, p.warnBg, 0.35)),
    warnBandPick: on(mix(p.warnBg, p.warn, p.dark ? 0.2 : 0.22), p.strong),
    badBand: on(p.badBg, p.text),
    badBandLabel: on(p.badBg, p.bad, { bold: true }),
    badBandFaint: on(p.badBg, mix(p.bad, p.badBg, 0.4)),
    match: on(p.matchBg, p.matchFg),
    matchNow: on(p.warn, p.dark ? "#000000" : "#ffffff", { bold: true }),
    pick: on(mix(p.bg, p.accent, p.dark ? 0.16 : 0.1), p.strong),
    pickFaint: on(mix(p.bg, p.accent, p.dark ? 0.16 : 0.1), p.dim),
    pickHair: on(mix(p.bg, p.accent, p.dark ? 0.16 : 0.1), p.hair),
    family: (f: ModelFamily, state: AgentState = "running", bg = p.bg) => on(bg, agentColor(p, f, state)),
    tone: (fg: string, bg = p.bg, extra: Omit<StyleInput, "fg" | "bg"> = {}) => on(bg, fg, extra),
  };
  return ink;
}

export type Ink = ReturnType<typeof createInk>;

/** The theme tui's components and Markdown draw with, in the palette's colours, each role on the page's background. */
export function themeOf(p: Palette): Theme {
  const page = (fg: string, extra: Omit<StyleInput, "fg" | "bg"> = {}): StyleInput => ({ fg: fg as `#${string}`, bg: p.bg, ...extra });
  return {
    ...defaultTheme,
    primary: page(p.strong, { bold: true }),
    success: page(p.ok),
    destructive: page(p.bad),
    muted: page(p.faint),
    highlight: { fg: p.strong, bg: mix(p.bg, p.accent, p.dark ? 0.22 : 0.14) },
    selected: page(p.accent, { bold: true }),
    code: { fg: p.dark ? "#e8d5a8" : "#7a3e00", bg: p.code },
    link: page(p.accent, { underline: true }),
    heading: page(p.strong, { bold: true }),
    border: page(p.hair),
    match: { fg: p.matchFg, bg: p.matchBg },
    disabled: page(p.faint),
    hover: { fg: p.strong, bg: p.raised },
    active: page(p.strong, { bold: true }),
    warning: page(p.warn, { bold: true }),
    info: page(p.accent),
    selection: { fg: p.strong, bg: p.raised },
    focusBorder: page(p.accent, { bold: true }),
    surface: { fg: p.text, bg: p.raised },
  };
}

// tui's attribute bits (cells/style.d.ts), which the package doesn't export from its entry point
const BOLD = 1;
const DIM = 2;
const ITALIC = 4;
const UNDERLINE = 8;
const STRIKETHROUGH = 32;

const hex = (v: number) => `#${(v & 0xffffff).toString(16).padStart(6, "0")}` as `#${string}`;

/**
 * A Markdown span's style on the page: its own colours where it has them, else the page's (plain text in the body
 * colour, bold in the strong one), its attributes kept. Cached per palette.
 */
export function createRetone(styles: Styles, p: Palette, bg: string = p.bg) {
  const cache = new Map<number, number>();
  const plain = styles.style({ fg: p.text, bg: bg as `#${string}` });
  return (id: number): number => {
    if (id === 0) return plain;
    const hit = cache.get(id);
    if (hit !== undefined) return hit;
    const fgv = styles.foregrounds[id] ?? -1;
    const bgv = styles.backgrounds[id] ?? -1;
    const attrs = styles.attributes[id] ?? 0;
    const bold = (attrs & BOLD) !== 0;
    const color = (v: number, fallback: string) => (v === -1 ? (fallback as `#${string}`) : v >= 0x1000000 ? hex(v) : v);
    const out = styles.style({
      fg: color(fgv, bold ? p.strong : p.text),
      bg: color(bgv, bg),
      bold,
      dim: (attrs & DIM) !== 0,
      italic: (attrs & ITALIC) !== 0,
      underline: (attrs & UNDERLINE) !== 0,
      strikethrough: (attrs & STRIKETHROUGH) !== 0,
      link: styles.links[id] || undefined,
    });
    cache.set(id, out);
    return out;
  };
}
