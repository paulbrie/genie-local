"use client";

import { File as FileIcon, Folder } from "lucide-react";
import Link from "next/link";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

import { BASE_PATH } from "@/lib/config";

/** Where a mentioned file is: kind and absolute path, as GET /api/files?op=mention-check says. */
export type MentionFound = { kind: "file" | "dir"; abs: string };
type Known = Record<string, MentionFound | null | undefined>;

const Checks = createContext<Known>({});

/** The explorer at a file (its folder open, the file's window on top) or at a folder. */
export function filesHref(f: MentionFound): string {
  const dir = f.kind === "dir" ? f.abs : f.abs.slice(0, Math.max(1, f.abs.lastIndexOf("/")));
  const q = new URLSearchParams({ dir });
  if (f.kind === "file") q.set("file", f.abs);
  return `/files?${q.toString().replace(/%2F/g, "/")}`;
}

// What the page has asked about: kept a little while (a file that is there stays there; one that isn't may be made).
const seen = new Map<string, { at: number; v: MentionFound | null }>();
const FOUND_MS = 120_000, MISSING_MS = 15_000;
const keyOf = (project: string | null, p: string) => `${project ?? ""}\n${p}`;
const fresh = (e: { at: number; v: MentionFound | null } | undefined) => !!e && Date.now() - e.at < (e.v ? FOUND_MS : MISSING_MS);

/** Asks the server which of `paths` are files (once for the ones it hasn't been asked about lately); the answers by path. */
export function useMentionChecks(paths: readonly string[], project: string | null): Known {
  const [, bump] = useState(0);
  const want = paths.join("\n");
  useEffect(() => {
    const ask = want ? want.split("\n").filter((p) => !fresh(seen.get(keyOf(project, p)))).slice(0, 50) : [];
    if (!ask.length) return;
    let live = true;
    const q = new URLSearchParams({ op: "mention-check", paths: ask.join("\n") });
    if (project) q.set("project", project);
    fetch(`${BASE_PATH}/api/files?${q}`, { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<{ found?: Record<string, MentionFound | null> }>) : null))
      .then((j) => {
        if (!j?.found) return;
        for (const p of ask) seen.set(keyOf(project, p), { at: Date.now(), v: j.found[p] ?? null });
        if (live) bump((n) => n + 1);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [want, project]);
  const out: Known = {};
  for (const p of paths) out[p] = seen.get(keyOf(project, p))?.v;
  return out;
}

export function MentionChecks({ value, children }: { value: Known; children: ReactNode }) {
  return <Checks.Provider value={value}>{children}</Checks.Provider>;
}

/** A mention in a message: a chip linking to the file in the Files explorer when it is there; else the text as typed. */
export function MentionText({ raw, path }: { raw: string; path: string }) {
  const f = useContext(Checks)[path];
  if (!f) return <>{raw}</>;
  return (
    <Link className="mn-chip" href={filesHref(f)} target="_blank" rel="noopener" title={f.abs} data-testid="mention-chip">
      {f.kind === "dir" ? <Folder aria-hidden /> : <FileIcon aria-hidden />}
      {raw}
    </Link>
  );
}

/** What a thread's messages are about (its project's folder name), for the chips' lookups; General has none. */
export const MentionProject = createContext<string | null>(null);
