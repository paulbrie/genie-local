// A review's findings as tickets in the project's Tasks (src/lib/code-review/tickets.ts).
//   GET ?slug=<project>&id=<review>          → { tickets: { <finding's place>: <task id> } }  (open ones)
//   POST { slug, id, finding: <place> | "all" } → { tickets, created }
import { NextResponse } from "next/server";
import { z } from "zod";

import { findingTickets, TicketError, ticketFindings } from "@/lib/code-review/tickets";
import { requireAdmin } from "@/lib/require-admin";

export const dynamic = "force-dynamic";

const noStore = { "Cache-Control": "no-store" };

async function denied() {
  try {
    await requireAdmin();
    return null;
  } catch {
    return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  }
}

const fail = (e: unknown) =>
  NextResponse.json({ error: e instanceof Error ? e.message : String(e) }, { status: e instanceof TicketError ? e.status : 500, headers: noStore });

export async function GET(req: Request) {
  const no = await denied();
  if (no) return no;
  const q = new URL(req.url).searchParams;
  const slug = q.get("slug")?.trim();
  const id = q.get("id")?.trim();
  if (!slug || !id) return NextResponse.json({ error: "slug and id required" }, { status: 400 });
  try {
    return NextResponse.json({ tickets: await findingTickets(slug, id) }, { headers: noStore });
  } catch (e) {
    return fail(e);
  }
}

const Body = z.object({
  slug: z.string().trim().min(1).max(200),
  id: z.string().trim().min(1).max(64),
  finding: z.union([z.literal("all"), z.number().int().min(0).max(1000)]),
});

export async function POST(req: Request) {
  const no = await denied();
  if (no) return no;
  const parsed = Body.safeParse(await req.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: "invalid input" }, { status: 400 });
  try {
    return NextResponse.json(await ticketFindings(parsed.data.slug, parsed.data.id, parsed.data.finding), { headers: noStore });
  } catch (e) {
    return fail(e);
  }
}
