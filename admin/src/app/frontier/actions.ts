"use server";

import { revalidatePath } from "next/cache";

import { frontierPage } from "@/lib/peers";
import type { CertKind } from "@/lib/peers/frontier-certs";
import type { WorkerInput } from "@/lib/peers/frontier-core";

// The Frontier page's changes (src/lib/peers/frontier-admin.ts): each asks first for the session of an admin of the
// server (frontierViewer, through frontierPage(): server actions take the session cookie, never a peer's key; a member
// is refused), throws without one, and answers
// { ok, … } or { ok: false, error } in words. Nothing here returns a private key.

const done = <T extends { ok: boolean }>(r: T): T => {
  if (r.ok) revalidatePath("/frontier");
  return r;
};

export async function addWorkerAction(input: WorkerInput) {
  return done(await frontierPage().addWorker(input));
}

export async function updateWorkerAction(name: string, input: WorkerInput) {
  return done(await frontierPage().updateWorker(name, input));
}

export async function setWorkerEnabledAction(name: string, enabled: boolean) {
  return done(await frontierPage().setWorkerEnabled(name, enabled));
}

export async function removeWorkerAction(name: string) {
  return done(await frontierPage().removeWorker(name));
}

export async function checkWorkersAction(names: string[] | null) {
  return frontierPage().checkWorkers(names);
}

export async function setBridgeAction(input: { enabled?: boolean; battleMinutes?: number | string }) {
  return done(await frontierPage().setBridge(input));
}

export async function replaceCertAction(kind: CertKind, cert: string, key: string | null) {
  return done(await frontierPage().replaceCert(kind, cert, key));
}

export async function generateCertsAction(kinds: CertKind[] | null, replace: boolean) {
  return done(await frontierPage().generateCerts(kinds, replace === true));
}

export async function signWorkerAction(name: string, csr: string) {
  return frontierPage().signWorker(name, csr);
}

export async function createKeyAction(input: { name: string; note: string; expiresDays: string; allowedFrom: string[]; grant: unknown }) {
  return done(await frontierPage().createKey(input));
}

export async function keyAction(id: number, action: "pause" | "resume" | "revoke" | "grant-scope" | "remove-scope") {
  return done(await frontierPage().keyAction(id, action));
}

export async function setKeyAccessAction(id: number, input: { grant?: unknown; allowedFrom?: string[] }) {
  return done(await frontierPage().setKeyAccess(id, input));
}
