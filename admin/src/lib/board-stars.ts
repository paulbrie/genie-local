import "server-only";

import { and, eq } from "drizzle-orm";

import { db } from "@/db";
import { boards, boardStars } from "@/db/schema";

// Starred boards, per person (`board_stars`, keyed by the session's subject as project_stars is: "user:<email>" for Sign
// in with Genie, "admin" for the shared login; `sessionSubject` in project-stars.ts says whose). The Boards page lists
// them first and the sidebar always, before the boards opened lately (board-stars-core.ts). A star stays while its
// board is archived (restored, it's starred again) and goes with it when it's deleted. The portal's outside users have
// none of this, and an agent with the boards' API key has no subject, so no stars.

/** The ids of the boards this subject starred. */
export async function starredBoardIds(subject: string): Promise<Set<number>> {
  const rows = await db.select({ id: boardStars.boardId }).from(boardStars).where(eq(boardStars.subject, subject));
  return new Set(rows.map((r) => r.id));
}

/** Whether this subject starred the board. */
export async function isBoardStarred(subject: string, boardId: number): Promise<boolean> {
  const rows = await db
    .select({ id: boardStars.boardId })
    .from(boardStars)
    .where(and(eq(boardStars.subject, subject), eq(boardStars.boardId, boardId)))
    .limit(1);
  return rows.length > 0;
}

/**
 * Stars or unstars a board for this subject: "missing" when there's no such board, "archived" for a star on an archived
 * one (unstarring it is fine).
 */
export async function setBoardStar(subject: string, boardId: number, on: boolean): Promise<"ok" | "missing" | "archived"> {
  const [board] = await db
    .select({ id: boards.id, archivedAt: boards.archivedAt })
    .from(boards)
    .where(eq(boards.id, boardId))
    .limit(1);
  if (!board) return "missing";
  if (on && board.archivedAt) return "archived";
  if (on) await db.insert(boardStars).values({ subject, boardId }).onConflictDoNothing();
  else await db.delete(boardStars).where(and(eq(boardStars.subject, subject), eq(boardStars.boardId, boardId)));
  return "ok";
}

/** Postgres's "relation does not exist" (42P01), on the error or the one drizzle wrapped: a build live before its migration. */
export function missingTable(e: unknown): boolean {
  for (let x: unknown = e, i = 0; x && i < 3; x = (x as { cause?: unknown }).cause, i++)
    if ((x as { code?: unknown }).code === "42P01") return true;
  return false;
}
