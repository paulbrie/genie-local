// GET: the Logs page's Server logs (#971): the disk, the journal's files and journald's limit, every file of /var/log
// grouped with its rotations, the project apps' run logs, the trim helper's state and the last trims. Read only, an
// admin session only (checked here too, not only by the proxy).
import { NextRequest, NextResponse } from "next/server";

import { helperStatus, readHistory } from "@/lib/logs-trim";
import { signedInAdmin } from "@/lib/server-logs-auth";
import { LOGS_FLOOR_DAYS, TRUNCATE_ALLOW, TRUNCATE_MIN_BYTES, vacuumPlan } from "@/lib/server-logs-core";
import { appLogsSummary, diskOf, journaldLimit, journalFiles, journalOwners, listVarLog, logsRoot, ownerNames, testRoot } from "@/lib/server-logs";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  if (!(await signedInAdmin(req))) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const root = logsRoot();
  const now = Date.now();
  const [disk, listing, files, names, limit, apps, helper, history] = await Promise.all([
    diskOf(root),
    listVarLog(root, now),
    journalFiles(root),
    ownerNames(),
    testRoot() ? Promise.resolve(null) : journaldLimit(),
    appLogsSummary(),
    helperStatus(),
    readHistory(50),
  ]);
  const journalBytes = files.reduce((s, f) => s + f.bytes, 0);
  const floor = Math.max(helper.floorDays, LOGS_FLOOR_DAYS);
  const atFloor = vacuumPlan(files, { keepDays: floor }, now, floor);
  return NextResponse.json(
    {
      now,
      root,
      test: !!testRoot(),
      floorDays: LOGS_FLOOR_DAYS,
      truncateMin: TRUNCATE_MIN_BYTES,
      truncateAllow: TRUNCATE_ALLOW,
      disk,
      journal: {
        bytes: journalBytes,
        files: files.length,
        owners: journalOwners(files, names, now),
        limit,
        // what removing every archived file written before the floor would free (the dry run says it exactly)
        atFloor: { files: atFloor.remove.length, bytes: atFloor.bytes },
      },
      varlog: listing,
      apps,
      helper,
      history,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}
