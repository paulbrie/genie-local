import "server-only"
import { constants } from "node:fs"
import { open } from "node:fs/promises"
import { recentLogins } from "@/lib/admin-auth-log"
import { groupFailures, loginEvent, parseLine, type AuditEvent, type Service } from "./access-audit-core"

const paths = {
  SSH: "/var/log/auth.log",
  Firewall: "/var/log/ufw.log",
  Web: "/var/log/nginx/access.log",
}
const limit = 2 * 1024 * 1024

async function readSource(service: Service) {
  const events: AuditEvent[] = []
  let modified: number | null = null
  let truncated = false
  let unavailable = false
  try {
    if (service === "Admin") {
      const rows = await recentLogins({ limit: 1000 })
      truncated = rows.length >= 1000
      for (const row of rows) {
        const event = loginEvent(row)
        if (event) events.push(event)
      }
    } else {
      const file = await open(paths[service], constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const stat = await file.stat()
        if (!stat.isFile()) throw new Error("Invalid source")
        modified = stat.mtimeMs
        const start = Math.max(0, stat.size - limit)
        truncated = start > 0
        const buffer = Buffer.alloc(stat.size - start)
        let offset = 0
        while (offset < buffer.length) {
          const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, start + offset)
          if (!bytesRead) break
          offset += bytesRead
        }
        const lines = buffer.toString("utf8", 0, offset).split("\n")
        lines.pop()
        if (truncated) lines.shift()
        for (const line of lines) {
          if (line.length > 16384) continue
          const event = parseLine(service, line)
          if (event) events.push(event)
        }
      } finally {
        await file.close()
      }
    }
  } catch {
    unavailable = true
    events.length = 0
  }
  const latest = events.reduce<number | null>((last, event) =>
    last === null || event.at > last ? event.at : last, null)
  return { events, status: { service, latest, modified, truncated, unavailable } }
}

export async function loadAccessAudit() {
  const sources = await Promise.all((["Admin", "SSH", "Firewall", "Web"] as const).map(readSource))
  return {
    statuses: sources.map(source => source.status),
    groups: groupFailures(sources.flatMap(source => source.events)),
  }
}
