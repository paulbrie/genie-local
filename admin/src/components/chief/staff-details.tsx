"use client";

import { ArrowLeft, Loader2 } from "lucide-react";
import { useState, useSyncExternalStore } from "react";

import { usePolled } from "@/components/desktop/widget-parts";
import type { StoryView } from "@/lib/agent-story-core";
import type { Team } from "@/lib/agent-team";
import type { AgentDetail, AgentState, AgentSummary } from "@/lib/agent-team-core";
import { FAMILY } from "@/lib/agent-team-family";
import { formatDuration, formatTokens } from "@/lib/agent-team-format";
import type { ThreadDetail, WorkerView } from "@/lib/chief/chat-api";
import { plainLine } from "@/lib/chief/light-text";
import { DETAIL_PENDING_MS, detailPollMs, agentPath, noTranscriptWords, staffAgentId, teamPath } from "@/lib/chief/staff-detail-core";
import { memberOf } from "@/lib/chief/stands-core";
import type { TeamView } from "@/lib/chief/team-core";
import { formatBytes, formatDateTime } from "@/lib/format";

import { agoText } from "./decision-card";
import "./chief-chat.css";

/**
 * A staffer's details, in the thread's right column in place of the project panel (and as its own full-screen view on a
 * phone), with Back to return: what the Agents overlay showed of an agent, in the page's own look. What it shows is the
 * staffer's agent as the chief's session has it (GET /api/claude/team?terminal=<chief>&strict=1, then its one agent
 * with `story=1`): its title (the brief's first line) with the badges for its kind, its model and its state; what it's
 * doing (the story, its Now line); its numbers; its latest commands (folded); its brief (folded after its first lines);
 * its report once done. Asked every 5 s while it runs (15 s otherwise) while the column is open and the tab is visible. A staffer the thread
 * recorded without `--agent` (Codex, Muse, a model label alone) has no transcript: what the thread recorded of it, and
 * a line saying so. Every text from a transcript is drawn as text, never HTML; the server has redacted it.
 */

const STATE_WORD: Record<AgentState, string> = { running: "Running", quiet: "Quiet", done: "Done", failed: "Failed", stopped: "Stopped" };
const STATE_TONE: Record<AgentState, string> = { running: "work", quiet: "work", done: "done", failed: "need", stopped: "idle" };
const live = (s: AgentState) => s === "running" || s === "quiet";

/** "claude-haiku-4-5" → "Haiku" */
function modelName(id: string): string {
  const m = id.match(/(haiku|sonnet|opus|fable)/i);
  return m ? m[1][0].toUpperCase() + m[1].slice(1).toLowerCase() : id;
}

// (a hidden tab asks nothing: each story asked for can be a model call; what was read stays on screen)
const watchShown = (onChange: () => void) => {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
};
const readShown = () => document.visibilityState === "visible";

const clock = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

export type StaffDetailsProps = {
  thread: ThreadDetail;
  /** the staffer's name in the thread */
  name: string;
  team: TeamView | null | undefined;
  chiefName: string | null;
  onBack: () => void;
};

export function StaffDetails({ thread, name, team, chiefName, onBack }: StaffDetailsProps) {
  const worker = thread.workers.find((w) => w.name === name) ?? null;
  const member = memberOf(team?.members, thread.id, name);
  const agentId = staffAgentId(chiefName, worker, member);
  return (
    <div className="chf-pp chf-sd" data-testid="staff-details" aria-label={`Staffer: ${name}`} role="region">
      {agentId && chiefName ? (
        <AgentDetails key={agentId} agentId={agentId} chiefName={chiefName} name={name} worker={worker} onBack={onBack} />
      ) : (
        <Recorded name={name} worker={worker} model={member?.model ?? worker?.model ?? null} note={member?.note ?? worker?.note ?? null} hasChief={!!chiefName} onBack={onBack} />
      )}
    </div>
  );
}

function Back({ onBack }: { onBack: () => void }) {
  return (
    <button type="button" className="chf-sd-back" onClick={onBack}>
      <ArrowLeft aria-hidden /> Back
    </button>
  );
}

// ─── A staffer with no transcript ───────────────────────────────────────────

function Recorded({ name, worker, model, note, hasChief, onBack }: { name: string; worker: WorkerView | null; model: string | null; note: string | null; hasChief: boolean; onBack: () => void }) {
  return (
    <>
      <header className="chf-sd-head">
        <Back onBack={onBack} />
        <h2 className="chf-sd-title">{name}</h2>
        <div className="chf-sd-badges">
          <span className="chf-pill" data-tone="idle">
            Staff
          </span>
          {model && (
            <span className="chf-pill" data-tone="chief">
              {plainLine(model, 40)}
            </span>
          )}
          {worker && (
            <span className="chf-pill" data-tone={worker.state === "running" || worker.state === "waiting" ? "work" : worker.state === "finished" ? "done" : "need"} data-state={worker.state}>
              {worker.state[0].toUpperCase() + worker.state.slice(1)}
            </span>
          )}
        </div>
      </header>
      <div className="chf-sd-body">
        <p className="chf-pp-note" data-testid="staff-no-transcript">
          {worker ? noTranscriptWords(model, hasChief) : "This staffer isn't in the thread's record any more, so there is nothing to show."}
        </p>
        {worker && (
          <dl className="chf-sd-tiles">
            <Tile label="State" value={worker.state} />
            <Tile label="Model" value={model ? plainLine(model, 40) : "not reported"} />
            <Tile label="Started" value={new Date(worker.startedAt).toLocaleTimeString()} hint={formatDateTime(worker.startedAt)} />
            <Tile label="Last report" value={agoText(worker.updatedAt)} hint={formatDateTime(worker.updatedAt)} />
          </dl>
        )}
        {note && (
          <section className="chf-sd-sec">
            <h3 className="chf-h">The chief&apos;s note</h3>
            <p className="chf-sd-text">{plainLine(note, 1000)}</p>
          </section>
        )}
      </div>
    </>
  );
}

// ─── A staffer with its agent ───────────────────────────────────────────────

type TeamAnswer = { team: Team | null };

function AgentDetails({ agentId, chiefName, name, worker, onBack }: { agentId: string; chiefName: string; name: string; worker: WorkerView | null; onBack: () => void }) {
  // (the chief's session and its agents, the way the sidebar asks: its terminal's own session or nothing)
  const [seen, setSeen] = useState<AgentState | null>(null);
  const shown = useSyncExternalStore(watchShown, readShown, () => true);
  const team = usePolled<TeamAnswer>(shown ? teamPath(chiefName) : null, detailPollMs(seen ? live(seen) : true), (d) => {
    const a = d.team?.agents.find((x) => x.id === agentId);
    return detailPollMs(a ? live(a.state) : false);
  });
  const session = team.data?.team?.session.id ?? null;
  const summary = team.data?.team?.agents.find((a) => a.id === agentId) ?? null;
  if (summary && summary.state !== seen) setSeen(summary.state);
  const isLive = summary ? live(summary.state) : true;
  // (story=1: its story is told while its details are open, and only then; asked again soon while one is being written)
  const detail = usePolled<{ agent: AgentDetail & { story?: StoryView } }>(shown && session && summary ? agentPath(session, agentId) : null, detailPollMs(isLive), (json) =>
    json.agent?.story?.pending ? DETAIL_PENDING_MS : null,
  );
  const d = detail.data?.agent?.id === agentId ? detail.data.agent : null;
  const agent: AgentSummary | null = d ?? summary;

  if (!agent) {
    return (
      <>
        <header className="chf-sd-head">
          <Back onBack={onBack} />
          <h2 className="chf-sd-title">{name}</h2>
        </header>
        <div className="chf-sd-body">
          {team.data && !summary ? (
            <p className="chf-pp-note" data-testid="staff-agent-gone">
              {worker ? `Its agent (${agentId}) isn't among the chief's agents now: its transcript can't be shown. ` : ""}It was reported with that agent, but the chief&apos;s session doesn&apos;t have it (another session&apos;s, or gone).
            </p>
          ) : team.failed ? (
            <p className="chf-pp-note chf-pp-error">Couldn&apos;t read the chief&apos;s agents.</p>
          ) : (
            <p className="chf-pp-note">
              <Loader2 className="chf-sd-spin" aria-label="Reading" />
            </p>
          )}
        </div>
      </>
    );
  }

  const f = FAMILY[agent.family];
  const isLiveNow = live(agent.state);
  const story = d?.story ?? null;
  const advisor = agent.role === "advisor";
  const wordsTitle = agent.state === "done" ? "Report" : agent.state === "failed" ? "Its last words (the error)" : "Its latest words";
  return (
    <>
      <header className="chf-sd-head">
        <Back onBack={onBack} />
        <h2 className="chf-sd-title" title={agent.title}>
          {agent.title}
        </h2>
        <div className="chf-sd-badges">
          <span className="chf-pill" data-tone="idle">
            {advisor ? "Advisor" : "Staff"}
          </span>
          <span className="chf-pill chf-sd-model" style={{ "--fam-l": f.to, "--fam-d": f.glow } as React.CSSProperties}>
            <span className="chf-sd-dot" aria-hidden />
            {agent.model ?? f.label}
          </span>
          <span className="chf-pill" data-tone={STATE_TONE[agent.state]} data-state={agent.state}>
            {STATE_WORD[agent.state]}
          </span>
        </div>
      </header>
      <div className="chf-sd-body" data-testid="staff-agent">
        {story ? (
          <Story story={story} live={isLiveNow} />
        ) : (
          isLiveNow &&
          agent.doing && (
            <section className="chf-sd-sec">
              <h3 className="chf-h">Now</h3>
              <p className="chf-sd-text">{agent.doing}</p>
            </section>
          )
        )}

        <dl className="chf-sd-tiles">
          <Tile label="Started" value={agent.startedAt ? new Date(agent.startedAt).toLocaleTimeString() : "—"} hint={formatDateTime(agent.startedAt)} />
          <Tile label={isLiveNow ? "Running for" : "Took"} value={formatDuration(agent.durationMs)} />
          <Tile label="Tool calls" value={`${agent.toolCalls}${agent.toolErrors ? ` · ${agent.toolErrors} failed` : ""}`} />
          <Tile label="Last wrote" value={`${formatDuration(agent.quietMs)} ago`} hint={agent.lastAt ? formatDateTime(agent.lastAt) : undefined} />
          <Tile label="Context now" value={`${formatTokens(agent.tokens.context)} tokens`} hint="Its latest turn's input: what it holds in mind" />
          <Tile label="Written" value={`${formatTokens(agent.tokens.output)} tokens`} hint="Output tokens over all its turns" />
          <Tile label="Read from cache" value={formatTokens(agent.tokens.cacheRead)} hint="Input tokens read from the prompt cache, over all its turns" />
          <Tile label="Fresh input" value={formatTokens(agent.tokens.input + agent.tokens.cacheWrite)} hint={`Uncached input ${formatTokens(agent.tokens.input)}, written to the cache ${formatTokens(agent.tokens.cacheWrite)}`} />
        </dl>

        {!d ? (
          <p className="chf-pp-note">{detail.failed ? "Couldn't read this agent." : <Loader2 className="chf-sd-spin" aria-label="Reading" />}</p>
        ) : (
          <>
            {d.steps.length > 0 && (
              <details className="chf-sd-steps">
                <summary className="chf-h">Its latest commands ({d.steps.length})</summary>
                <ol>
                  {[...d.steps].reverse().map((s, i) => (
                    <li key={`${s.at}-${i}`}>
                      <span className="chf-sd-step-at">{s.at ? new Date(s.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" }) : ""}</span>
                      <span className="chf-sd-step-text" title={s.text}>
                        {s.text}
                      </span>
                    </li>
                  ))}
                </ol>
              </details>
            )}
            <section className="chf-sd-sec">
              <h3 className="chf-h">Brief</h3>
              <Folded key={`brief-${agentId}`} text={d.brief} truncated={d.briefTruncated} empty="Its brief isn't in its transcript." />
            </section>
            <section className="chf-sd-sec" data-testid="staff-report">
              <h3 className="chf-h">{wordsTitle}</h3>
              <Folded key={`words-${agentId}`} text={agent.state === "failed" ? (d.error ?? d.words) : d.words} truncated={agent.state !== "failed" && d.wordsTruncated} empty={isLiveNow ? "Nothing said yet." : "No report."} lines={agent.state === "done" ? 12 : 6} />
            </section>
            <p className="chf-sd-foot">
              {agent.id} · {formatBytes(d.size)}
              {d.cwd ? ` · ${d.cwd}` : ""}
              {d.partial ? " · too big to read whole: counted from its last 8 MB" : ""}
            </p>
          </>
        )}
      </div>
    </>
  );
}

function Tile({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="chf-sd-tile" title={hint}>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

/** A transcript's text as text, cut to its first lines with "Show more" when it is longer. */
function Folded({ text, truncated, empty, lines = 6 }: { text: string | null; truncated?: boolean; empty: string; lines?: number }) {
  const [open, setOpen] = useState(false);
  if (!text) return <p className="chf-muted">{empty}</p>;
  const long = text.split("\n").length > lines || text.length > lines * 90;
  return (
    <div>
      <div className="chf-sd-text chf-sd-fold" data-folded={long && !open ? "" : undefined} style={{ "--sd-lines": lines } as React.CSSProperties}>
        {text}
        {truncated && open && <span className="chf-muted chf-sd-cut">… (cut here: it goes on)</span>}
      </div>
      {long && (
        <button type="button" className="chf-sd-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? "Show less" : "Show more"}
        </button>
      )}
    </div>
  );
}

/** The story of its work: a few plain lines, oldest first, and what it's doing now; all text, never HTML. */
function Story({ story, live: isLive }: { story: StoryView; live: boolean }) {
  const m = story.model;
  return (
    <section className="chf-sd-sec" aria-label="The story of its work" data-testid="staff-story">
      <div className="chf-pp-sh">
        <h3 className="chf-h">{isLive ? "What it's doing" : "What it did"}</h3>
        <span
          className="chf-pp-count"
          title={m ? `Written by ${m.name} from its transcript at ${clock(m.at)}: ${formatTokens(m.tokensIn)} tokens in, ${m.tokensOut} out, ${(m.ms / 1000).toFixed(1)} s` : "Its own words between commands, and its commands' descriptions"}
        >
          {m ? `Summary by ${modelName(m.name)}` : "From its own notes"}
        </span>
        {story.pending && <Loader2 className="chf-sd-spin" aria-label="Summarising" />}
      </div>
      {story.earlier > 0 && <p className="chf-muted">… {story.earlier} earlier</p>}
      {story.lines.length > 0 ? (
        <ol className="chf-sd-story">
          {story.lines.map((l, i) => (
            <li key={i}>{l}</li>
          ))}
        </ol>
      ) : (
        <p className="chf-muted">Nothing yet.</p>
      )}
      {story.now && (
        <p className="chf-sd-now">
          <span className="chf-pill" data-tone="work">
            Now
          </span>
          {story.now}
        </p>
      )}
      {story.note ? (
        <p className="chf-sd-note" data-failed={story.note.startsWith("The summary failed") || undefined}>
          {story.note}
        </p>
      ) : (
        m && (
          <p className="chf-sd-note">
            {modelName(m.name)} at {clock(m.at)}
            {m.behind > 0 ? (isLive ? ", a few steps behind: it catches up at most once a minute" : ", before its last steps") : ""}. It can miss detail: the report and the commands below are the record.
          </p>
        )
      )}
    </section>
  );
}
