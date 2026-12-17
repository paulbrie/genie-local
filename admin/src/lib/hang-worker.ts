// The hang watch's worker (hang-watch-core.ts says why): its own thread, so it still runs while the page's is stuck,
// and its own fetch to the admin's log. The page sends { url } once, then a beat a second.
import { initialWatch, type HangContext, type HangReport, watchStep, type WatchState } from "./hang-watch-core";

let state: WatchState = initialWatch(Date.now());
let url = "";

function send(report: HangReport) {
  if (!url) return;
  void fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(report),
    keepalive: true,
  }).catch(() => {
    /* the log is best effort */
  });
}

self.onmessage = (e: MessageEvent<{ url?: string; hidden?: boolean; ctx?: HangContext }>) => {
  if (e.data.url) url = e.data.url;
  const r = watchStep(state, { kind: "beat", at: Date.now(), hidden: !!e.data.hidden, ctx: e.data.ctx });
  state = r.state;
  if (r.report) send(r.report);
};

setInterval(() => {
  const r = watchStep(state, { kind: "tick", at: Date.now() });
  state = r.state;
  if (r.report) send(r.report);
}, 1000);
