// A voice call's drivers (src/lib/voice/call-core.ts CallDriver): what carries the call's sound and its agent.
//
// - StandInDriver: no sound, no outside service. The owner's sentences are typed (the panel's stand-in field, on a test
//   instance only) and a scripted agent (stand-in-core.ts) turns each into the same client tools a real agent calls,
//   says their `spoken` answers, and holds a write for the yes as a real agent must. For tests and a developer's hands.
// - ElevenLabsDriver (voice-call-elevenlabs.ts): their browser SDK, loaded when a call starts, over the session the
//   server minted for the call; the same client tools, each run by the page with its own session.
//
// See AGENTS.md "The voice call in the admin".

import type { CallDriver, CallLang, CallSession, DriverEvents } from "@/lib/voice/call-core";
import { greeting, standInTurn, type HeldWrite } from "@/lib/voice/stand-in-core";

import { ElevenLabsDriver } from "./voice-call-elevenlabs";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** The scripted agent: a sentence typed is "heard", turned into a tool call or a line, and answered aloud (in words). */
export class StandInDriver implements CallDriver {
  readonly kind = "stand-in" as const;
  private on: DriverEvents | null = null;
  private lang: CallLang = "fr";
  private muted = false;
  private held: HeldWrite | null = null;
  private live = false;
  private queue: Promise<void> = Promise.resolve();
  private seq = 0;

  async start(_session: CallSession, opts: { lang: CallLang }, on: DriverEvents): Promise<void> {
    this.on = on;
    this.lang = opts.lang;
    this.live = true;
    on.status("connecting");
    await wait(400);
    if (!this.live) return;
    await this.say(greeting(this.lang));
  }

  setMuted(muted: boolean): void {
    this.muted = muted;
  }

  setLanguage(lang: CallLang): void {
    this.lang = lang;
  }

  tell(text: string): void {
    // (a write posted or cancelled from the panel: nothing is held any more, and the agent says what came of it)
    this.held = null;
    this.queue = this.queue.then(() => this.say(text));
  }

  async end(): Promise<void> {
    this.live = false;
    this.on = null;
  }

  /** What "you say": heard (unless muted), then the agent's turn. One sentence at a time, in order. */
  simulate(text: string): void {
    if (!this.live || this.muted) return;
    this.queue = this.queue.then(() => this.turn(text));
  }

  private async turn(text: string): Promise<void> {
    const on = this.on;
    if (!on || !this.live) return;
    on.transcript({ role: "you", text, final: false });
    await wait(150);
    on.transcript({ role: "you", text, final: true });
    on.status("thinking");
    const t = standInTurn(text, { held: this.held, lang: this.lang });
    if (t.kind === "say") return this.say(t.text);
    const reply = await on.tool({ id: `si-${Date.now().toString(36)}-${++this.seq}`, tool: t.tool, params: t.params });
    if (!this.live) return;
    let r: { spoken?: string; needs_confirm?: boolean; confirm?: string } = {};
    try {
      r = JSON.parse(reply) as typeof r;
    } catch {
      /* said below */
    }
    // a write read back: held for the yes (its arguments as they were, without a confirmation of before)
    if (r.needs_confirm && r.confirm) {
      const params = { ...t.params };
      delete params.confirm;
      this.held = { tool: t.tool, params, confirm: r.confirm };
    } else if (t.tool === "cancel_write" || "confirm" in t.params) this.held = null;
    await this.say(r.spoken || (this.lang === "en" ? "Something went wrong." : "Quelque chose n'a pas marché."));
  }

  private async say(text: string): Promise<void> {
    const on = this.on;
    if (!on || !this.live) return;
    on.status("speaking");
    on.transcript({ role: "agent", text, final: true });
    await wait(Math.min(1600, 300 + text.length * 8));
    if (this.on === on && this.live) on.status("listening");
  }
}

/** The driver for a session the server minted. */
export const driverFor = (s: CallSession): CallDriver => (s.kind === "stand-in" ? new StandInDriver() : new ElevenLabsDriver());
