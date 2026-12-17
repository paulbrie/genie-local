import { MailPanel, type MailPanelData } from "@/components/mail-requests/mail-panel";
import { mailOverview } from "@/lib/mail-requests";
import { replyWords, zoneWords } from "@/lib/mail-requests/act-core";
import { describeRow, fileWords, parseLogFilter, projectAddress, type DecisionNote } from "@/lib/mail-requests/core";

export const dynamic = "force-dynamic";

type Details = {
  files?: number;
  html_only?: boolean;
  quoted?: number;
  forwarded?: string | null;
  truncated?: boolean;
  attachments?: { filename: string; type: string; size: number; stored: boolean; inline: boolean }[];
  note?: DecisionNote | null;
};

/** /settings/email: requests to this server by email (src/lib/mail-requests): the address, the switch, who may, the log. */
export default async function EmailSettingsPage({ searchParams }: { searchParams: Promise<{ show?: string }> }) {
  const filter = parseLogFilter((await searchParams).show);
  const o = await mailOverview(filter);
  if (!o.ready) {
    return (
      <>
        <header>
          <h1 className="text-2xl font-semibold tracking-tight">Email</h1>
        </header>
        <p role="status" className="rounded-md border px-3 py-2 text-sm text-muted-foreground">
          Not ready: this build&apos;s database change (migration 0040) hasn&apos;t run on this server yet. <code>admin-ctl deploy</code> runs it;
          until then email requests are off and nothing reads the mailbox.
        </p>
      </>
    );
  }
  const now = new Date();
  const s = o.settings;
  const today = now.toISOString().slice(0, 10);
  const zone = o.mode.zone ?? o.serverZone;
  const data: MailPanelData = {
    enabled: s.enabled,
    address: s.address,
    enabledAt: s.enabledAt?.toISOString() ?? null,
    polledAt: s.polledAt?.toISOString() ?? null,
    lastError: s.lastError,
    errorAt: s.errorAt?.toISOString() ?? null,
    strangersDropped: s.strangersDay === today ? s.strangersDropped : 0,
    stale: !!s.polledAt && now.getTime() - s.polledAt.getTime() > 5 * 60_000,
    readHere: o.here,
    envOff: process.env.MAIL_REQUESTS === "off",
    mode: { ready: o.mode.ready, act: o.mode.act, actFrom: o.mode.actFrom?.toISOString() ?? null },
    zone: { name: zone, words: zoneWords(zone), kept: o.mode.zone !== null },
    today: o.today,
    rights: o.rights.map((r) => ({
      ...r,
      address: r.project && s.address ? projectAddress(s.address, r.project) : null,
    })),
    log: o.log.map((r) => {
      const verdict = (r.verdict ?? null) as { reason?: string; verified?: boolean } | null;
      const details = (r.details ?? {}) as Details;
      const work = o.acts.work.get(r.id);
      const replies = o.acts.replies.get(r.id) ?? [];
      return {
        id: r.id,
        at: r.receivedAt.toISOString(),
        kind: r.kind,
        state: r.state,
        who: r.portalName ?? r.adminName ?? null,
        from: r.fromAddress,
        project: r.project,
        taskId: r.taskId,
        words: describeRow({
          kind: r.kind,
          state: r.state,
          reason: r.reason,
          trial: r.trial,
          fromAddress: r.fromAddress,
          who: r.portalName ?? r.adminName ?? null,
          project: r.project,
          taskId: r.taskId,
          verdictReason: verdict?.reason ?? null,
          verdictVerified: verdict?.verified === true,
          note: details.note ?? null,
          receivedAt: r.receivedAt,
          now,
        }),
        subject: r.subject,
        text: r.text,
        quoted: details.quoted ?? 0,
        forwarded: details.forwarded ?? null,
        htmlOnly: details.html_only === true,
        truncated: details.truncated === true,
        files: (details.attachments ?? []).map((a) => ({ words: fileWords(a), lost: !a.stored })),
        fileCount: details.files ?? 0,
        verdict: verdict?.reason ?? null,
        replies: replies.map((x) => ({ id: x.id, words: replyWords(x), state: x.state, text: x.text, at: x.updatedAt.toISOString() })),
        retry:
          work && work.step !== "done"
            ? !o.mode.act
              ? { error: "Waiting: it goes on once “Create requests and answer” is chosen again (within 48 hours of its last step).", at: null }
              : work.error && work.tries > 0
                ? { error: work.error, at: work.nextAt > o.at ? work.nextAt.toISOString() : null }
                : null
            : null,
        // only while acting: choosing files the request and sends the reply
        choices: o.mode.act ? (o.choices.get(r.id) ?? null) : null,
      };
    }),
    audit: o.audit.map((a) => ({ id: a.id, at: a.at.toISOString(), by: a.by, action: a.action, detail: a.detail })),
  };
  return <MailPanel data={data} filter={filter} />;
}
