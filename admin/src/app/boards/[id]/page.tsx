import { notFound } from "next/navigation";

import { BoardApp } from "@/components/boards/board-app";
import { BoardTabs } from "@/components/boards/board-tabs";
import { isBoardStarred } from "@/lib/board-stars";
import { getBoard, parseBoardId } from "@/lib/boards/db";
import { sessionSubject } from "@/lib/project-stars";

export const dynamic = "force-dynamic";

/** /boards/<id>: the live whiteboard under the open boards' tabs, filling the content area. */
export default async function BoardPage({ params }: { params: Promise<{ id: string }> }) {
  const id = parseBoardId((await params).id);
  const board = id === null ? null : await getBoard(id);
  if (!board || board.archivedAt) notFound();
  // (its star, in its tab: none without the board_stars table)
  const subject = await sessionSubject();
  const starred = subject ? await isBoardStarred(subject, board.id).catch(() => false) : false;
  return (
    <main className="flex h-full flex-col overflow-hidden">
      <BoardTabs current={board.id} title={board.title} starred={starred} />
      <div className="relative min-h-0 flex-1">
        <BoardApp key={board.id} boardId={board.id} initialTitle={board.title} />
      </div>
    </main>
  );
}
