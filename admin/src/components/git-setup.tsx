"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { Download, FolderGit2, GitBranchPlus } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { BASE_PATH } from "@/lib/config";
import type { FolderState, ImportJob } from "@/lib/git-import-core";

import "./git-setup.css";

const IMPORT = `${BASE_PATH}/api/git/import`;
const INIT = `${BASE_PATH}/api/git/init`;

// (identifiers, not prose: no correction, no capitals, no spelling marks)
const PLAIN = { autoCorrect: "off", autoCapitalize: "none", spellCheck: false } as const;

type Refusal = { message: string; entries?: string[]; more?: number };

const seconds = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
};

/** What's in the folder, a chip a name. */
function Entries({ entries, more }: { entries: string[]; more: number }) {
  return (
    <ul className="gitsetup-entries" aria-label="What the folder holds">
      {entries.map((e) => (
        <li key={e}>{e}</li>
      ))}
      {more > 0 && <li>and {more} more</li>}
    </ul>
  );
}

/**
 * A project's Git tab when it has no repository of its own: import one from a git URL (https or ssh, a branch, a
 * token for a private one), cloned in the background into the project's empty folder and followed here, or start a
 * new one (git init on main, an optional origin). Once there is one, the page shows its history (router.refresh: the
 * tab's page, the project's tabs and its apps come back from the server).
 */
export function GitSetup({ slug, folder: initialFolder, job: initialJob }: { slug: string; folder: FolderState; job: ImportJob | null }) {
  const router = useRouter();
  const ids = useId();
  const [folder, setFolder] = useState(initialFolder);
  const [job, setJob] = useState<ImportJob | null>(initialJob);
  const [now, setNow] = useState(() => Date.now());

  const [url, setUrl] = useState(initialJob?.url ?? "");
  const [branch, setBranch] = useState(initialJob?.branch ?? "");
  const [token, setToken] = useState("");
  const [starting, setStarting] = useState(false);
  const [refusal, setRefusal] = useState<Refusal | null>(null);

  const [remoteUrl, setRemoteUrl] = useState("");
  const [initToken, setInitToken] = useState("");
  const [initing, setIniting] = useState(false);
  const [initError, setInitError] = useState<string | null>(null);

  const running = job?.state === "running";
  const query = `${IMPORT}?${new URLSearchParams({ project: slug })}`;

  // The import under way, read each second (its progress, then how it ended).
  useEffect(() => {
    if (!running) return;
    let live = true;
    const t = setInterval(async () => {
      setNow(Date.now());
      try {
        const r = await fetch(query, { cache: "no-store" });
        if (!r.ok || !live) return;
        const j = (await r.json()) as { folder: FolderState; job: ImportJob | null };
        if (!live) return;
        setFolder(j.folder);
        setJob(j.job);
      } catch {
        /* the next tick */
      }
    }, 1000);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [running, query]);

  // How it ended, said once (not for one that had ended before the page opened).
  const told = useRef(initialJob && initialJob.state !== "running" ? `${initialJob.id}:${initialJob.state}` : "");
  useEffect(() => {
    if (!job || job.state === "running") return;
    const key = `${job.id}:${job.state}`;
    if (told.current === key) return;
    told.current = key;
    if (job.state === "done") {
      toast.success(`Imported ${job.url}${job.apps ? `: ${job.apps} app${job.apps === 1 ? "" : "s"} found` : ""}`);
      router.refresh();
    } else if (job.state === "cancelled") {
      toast("Import cancelled: the folder is as it was");
    } else {
      toast.error("Import failed: the folder is as it was");
    }
  }, [job, router]);

  const reloadFolder = async () => {
    try {
      const r = await fetch(query, { cache: "no-store" });
      if (r.ok) setFolder(((await r.json()) as { folder: FolderState }).folder);
    } catch {
      /* stays as shown */
    }
  };

  const startImport = async () => {
    setStarting(true);
    setRefusal(null);
    // (the last import's failure gives way to this one's answer)
    if (job && job.state !== "running") setJob(null);
    try {
      const r = await fetch(IMPORT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: slug, url, branch: branch.trim() || null, token: token.trim() || null }),
      });
      const j = (await r.json()) as { job?: ImportJob; error?: string; entries?: string[]; more?: number };
      if (!r.ok || !j.job) {
        setRefusal({ message: j.error ?? `HTTP ${r.status}`, entries: j.entries, more: j.more });
        if (j.entries) void reloadFolder();
        return;
      }
      setToken("");
      setNow(Date.now());
      setJob(j.job);
    } catch (e) {
      setRefusal({ message: e instanceof Error ? e.message : String(e) });
    } finally {
      setStarting(false);
    }
  };

  const cancel = async () => {
    try {
      const r = await fetch(IMPORT, { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ project: slug }) });
      const j = (await r.json()) as { job?: ImportJob | null; error?: string };
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      if (j.job) setJob(j.job);
    } catch (e) {
      toast.error(`Not cancelled: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const startRepo = async () => {
    setIniting(true);
    setInitError(null);
    try {
      const r = await fetch(INIT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ project: slug, remoteUrl: remoteUrl.trim() || null, token: initToken.trim() || null }),
      });
      const j = (await r.json()) as { branch?: string; origin?: string | null; check?: { ok: boolean; message: string } | null; error?: string };
      if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
      setInitToken("");
      const what = `Started a repository on ${j.branch}${j.origin ? `, origin ${j.origin}` : ""}`;
      if (j.check && !j.check.ok) toast.warning(`${what}, but the remote didn't answer: ${j.check.message}`, { duration: 15_000 });
      else toast.success(j.check ? `${what} (${j.check.message})` : what);
      router.refresh();
    } catch (e) {
      setInitError(e instanceof Error ? e.message : String(e));
    } finally {
      setIniting(false);
    }
  };

  const p = job?.progress ?? null;
  const filesHref = `/projects/${encodeURIComponent(slug)}/files`;

  return (
    <div className="gitsetup" data-testid="git-setup">
      <div className="gitsetup-head">
        <FolderGit2 className="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 space-y-1">
          <h2 className="gitsetup-title">No git repository yet</h2>
          {folder.exists ? (
            <p className="gitsetup-hint">
              <span className="gitsetup-path">{folder.path}</span> has no repository of its own
              {folder.empty ? " and is empty" : ""}. Import one from a git URL, or start a new one here.
            </p>
          ) : (
            <p className="gitsetup-hint">
              The project&apos;s folder, <span className="gitsetup-path">{folder.path}</span>, isn&apos;t there.
            </p>
          )}
          {folder.brokenGit && (
            <p className="gitsetup-note">
              There&apos;s a <span className="font-mono">.git</span> in it that git can&apos;t use (empty or broken), so
              this tab shows no history from it, and neither way below touches it. Look at it in{" "}
              <Link href={filesHref} className="underline">
                Files
              </Link>
              .
            </p>
          )}
        </div>
      </div>

      <div className="gitsetup-grid">
        <section className="gitsetup-panel" aria-labelledby={`${ids}-import`}>
          <h3 id={`${ids}-import`}>
            <Download className="size-4" aria-hidden />
            Import from a git URL
          </h3>
          <p className="gitsetup-hint">Cloned into the project&apos;s folder, which must be empty: nothing in it is ever overwritten.</p>

          {running && job ? (
            <div className="gitsetup-job">
              <p className="min-w-0 break-all" role="status">
                Cloning <span className="font-mono text-xs">{job.url}</span>
                {job.branch && (
                  <>
                    {" "}
                    (branch <span className="font-mono text-xs">{job.branch}</span>)
                  </>
                )}
              </p>
              <progress
                className="gitsetup-progress"
                max={100}
                {...(p ? { value: p.overall } : {})}
                aria-label={`Import of ${job.url}`}
              />
              <p className="gitsetup-hint">
                {p ? `${p.phase}${p.percent !== null ? ` ${p.percent}%` : ""}${p.detail ? ` · ${p.detail}` : ""}` : "Connecting…"} ·{" "}
                {seconds(now - job.startedAt)}
              </p>
              <div className="gitsetup-actions">
                <Button type="button" size="sm" variant="outline" onClick={() => void cancel()}>
                  Cancel
                </Button>
                <span className="gitsetup-hint">Cancelling leaves the folder as it was.</span>
              </div>
            </div>
          ) : (
            <form
              className="space-y-3"
              aria-labelledby={`${ids}-import`}
              onSubmit={(e) => {
                e.preventDefault();
                void startImport();
              }}
            >
              {job?.state === "failed" && (
                <div className="gitsetup-error" role="alert">
                  <p>Import failed: {job.error}</p>
                  <p className="text-xs">The project&apos;s folder is as it was.</p>
                </div>
              )}
              {refusal && (
                <div className="gitsetup-error" role="alert">
                  <p>{refusal.entries ? "Not imported: the project's folder isn't empty, and an import never writes over files." : refusal.message}</p>
                  {refusal.entries && <Entries entries={refusal.entries} more={refusal.more ?? 0} />}
                </div>
              )}
              {!refusal && folder.exists && !folder.empty && (
                <div className="gitsetup-note">
                  <p>The folder isn&apos;t empty, so it can&apos;t take an import. Move these out first (Files), or start a new repository instead:</p>
                  <Entries entries={folder.entries} more={folder.more} />
                </div>
              )}
              <div className="gitsetup-field">
                <Label htmlFor={`${ids}-url`}>Repository URL</Label>
                <Input
                  id={`${ids}-url`}
                  name="url"
                  value={url}
                  onChange={(e) => setUrl(e.target.value)}
                  placeholder="https://github.com/owner/repo.git"
                  className="font-mono text-xs md:text-xs"
                  inputMode="url"
                  enterKeyHint="go"
                  autoComplete="off"
                  required
                  aria-describedby={`${ids}-url-hint`}
                  {...PLAIN}
                />
                <p id={`${ids}-url-hint`} className="gitsetup-hint">
                  https (<span className="font-mono">https://host/owner/repo</span>) or ssh (
                  <span className="font-mono">git@host:owner/repo.git</span>); <span className="font-mono">owner/repo</span> for GitHub.
                </p>
              </div>
              <div className="gitsetup-field">
                <Label htmlFor={`${ids}-branch`}>Branch (optional)</Label>
                <Input
                  id={`${ids}-branch`}
                  name="branch"
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                  placeholder="the repository's default"
                  className="font-mono text-xs md:text-xs"
                  autoComplete="off"
                  enterKeyHint="go"
                  {...PLAIN}
                />
              </div>
              <div className="gitsetup-field">
                <Label htmlFor={`${ids}-token`}>Access token (optional)</Label>
                <Input
                  id={`${ids}-token`}
                  name="token"
                  type="password"
                  value={token}
                  onChange={(e) => setToken(e.target.value)}
                  placeholder="ghp_…, github_pat_… or glpat-…"
                  className="font-mono text-xs md:text-xs"
                  autoComplete="off"
                  enterKeyHint="go"
                  aria-describedby={`${ids}-token-hint`}
                  {...PLAIN}
                />
                <p id={`${ids}-token-hint`} className="gitsetup-hint">
                  For a private repository over https (GitHub: Contents read; GitLab: read_repository). Sent to that host
                  only, never put in the URL or .git/config, and kept encrypted for Push and Refresh (the Git tab&apos;s
                  Remote). Without one, this server&apos;s own git login and ssh key are used.
                </p>
              </div>
              <div className="gitsetup-actions">
                <Button type="submit" size="sm" disabled={starting}>
                  <Download className="size-3.5" aria-hidden />
                  {starting ? "Starting…" : "Import"}
                </Button>
              </div>
            </form>
          )}
        </section>

        <section className="gitsetup-panel" aria-labelledby={`${ids}-init`}>
          <h3 id={`${ids}-init`}>
            <GitBranchPlus className="size-4" aria-hidden />
            Start a new repository
          </h3>
          <p className="gitsetup-hint">
            git init here, on a branch named <span className="font-mono">main</span>. Files already in the folder stay as
            they are, not committed.
          </p>
          {folder.subApps.length > 0 && (
            <div className="gitsetup-note">
              <p>
                Its apps are in subfolders ({folder.subApps.join(", ")}): one repository at the top would make the whole
                folder one app. Start one in each app&apos;s folder from a terminal instead.
              </p>
            </div>
          )}
          <form
            className="space-y-3"
            aria-labelledby={`${ids}-init`}
            onSubmit={(e) => {
              e.preventDefault();
              void startRepo();
            }}
          >
            {initError && (
              <div className="gitsetup-error" role="alert">
                <p>{initError}</p>
              </div>
            )}
            <div className="gitsetup-field">
              <Label htmlFor={`${ids}-remote`}>Remote URL (optional)</Label>
              <Input
                id={`${ids}-remote`}
                name="remoteUrl"
                value={remoteUrl}
                onChange={(e) => setRemoteUrl(e.target.value)}
                placeholder="https://github.com/owner/repo.git"
                className="font-mono text-xs md:text-xs"
                inputMode="url"
                autoComplete="off"
                enterKeyHint="go"
                aria-describedby={`${ids}-remote-hint`}
                {...PLAIN}
              />
              <p id={`${ids}-remote-hint`} className="gitsetup-hint">
                Becomes its <span className="font-mono">origin</span>, for Push. It can be an empty repository.
              </p>
            </div>
            {remoteUrl.trim() && (
              <div className="gitsetup-field">
                <Label htmlFor={`${ids}-init-token`}>Access token (optional)</Label>
                <Input
                  id={`${ids}-init-token`}
                  name="token"
                  type="password"
                  value={initToken}
                  onChange={(e) => setInitToken(e.target.value)}
                  placeholder="ghp_…, github_pat_… or glpat-…"
                  className="font-mono text-xs md:text-xs"
                  autoComplete="off"
                  enterKeyHint="go"
                  {...PLAIN}
                />
                <p className="gitsetup-hint">For a private remote over https, kept encrypted as in Remote.</p>
              </div>
            )}
            <div className="gitsetup-actions">
              <Button type="submit" size="sm" variant="outline" disabled={initing || running}>
                <GitBranchPlus className="size-3.5" aria-hidden />
                {initing ? "Starting…" : "Start repository"}
              </Button>
            </div>
          </form>
        </section>
      </div>
    </div>
  );
}
