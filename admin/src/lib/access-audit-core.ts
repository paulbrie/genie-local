import { isIP } from "node:net"

export const services = ["Admin", "SSH", "Firewall", "Web"] as const
export type Service = (typeof services)[number]
export type AuditEvent = {
  service: Service
  ip: string
  destination: string
  reason: string
  at: number
  ok: boolean
}
export type Login = {
  event: string
  ok: boolean
  ip: string | null
  at: Date
  reason: string | null
}

export function validIP(value: string) {
  return !value.includes("%") && isIP(value) !== 0
}

export function normalizeIP(value: string): string {
  const bare = value.length > 1 && value.startsWith("[") && value.endsWith("]") ? value.slice(1, -1) : value
  if (!validIP(bare)) return value
  if (isIP(bare) === 4) return value
  try {
    return new URL(`http://[${bare}]`).hostname.replace(/^\[|\]$/g, "")
  } catch {
    return bare
  }
}

function normalizedValidIP(value: string): string | null {
  const normalized = normalizeIP(value)
  return validIP(normalized) ? normalized : null
}

export function loginEvent(row: Login): AuditEvent | null {
  if (row.event !== "login" || !row.ip) return null
  const ip = normalizedValidIP(row.ip)
  if (!ip) return null
  const at = row.at.getTime()
  if (!Number.isFinite(at)) return null
  const reason = row.reason === "rate_limited" ? "Rate limited"
    : row.reason === "wrong_password" ? "Wrong password"
    : row.reason === "unknown_user" ? "Unknown user"
    : row.reason === "bad_request" ? "Malformed request"
    : row.reason === "forbidden_origin" ? "Blocked origin"
    : row.reason === "not_allowed" ? "Account denied"
    : row.reason === "genie_invalid" ? "Invalid sign-in assertion"
    : row.reason === "not_configured" ? "Login unavailable"
    : "Login failed"
  return { service: "Admin", ip, destination: "Admin login", reason, at, ok: row.ok }
}

const months = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ")

function webEvent(line: string): AuditEvent | null {
  const match = /^(\S+) \S+ \S+ \[(\d{2})\/([A-Z][a-z]{2})\/(\d{4}):(\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})\] "[A-Z]+ (\S+) HTTP\/[\d.]+" (401|403) \d+ "[^"]*" "[^"]*"$/.exec(line)
  if (!match) return null
  const [, rawIp, day, month, year, time, zone, minutes, target, status] = match
  const ip = normalizedValidIP(rawIp)
  if (!ip) return null
  const mm = String(months.indexOf(month) + 1).padStart(2, "0")
  const at = Date.parse(`${year}-${mm}-${day}T${time}${zone}:${minutes}`)
  if (!Number.isFinite(at)) return null
  const path = target.split(/[?#]/, 1)[0]
  const destination = path === "/" ? "Home"
    : /^\/api(?:\/|$)/.test(path) ? "API"
    : /^\/admin(?:\/|$)/.test(path) ? "Admin"
    : /^\/login(?:\/|$)/.test(path) ? "Login"
    : "Other path"
  return {
    service: "Web", ip, destination, at, ok: false,
    reason: status === "401" ? "401 Unauthorized" : "403 Forbidden",
  }
}

export function parseLine(service: Exclude<Service, "Admin">, line: string): AuditEvent | null {
  if (service === "Web") return webEvent(line)
  const stamp = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d))\s+/.exec(line)
  if (!stamp) return null
  const at = Date.parse(stamp[1])
  if (!Number.isFinite(at)) return null
  const body = line.slice(stamp[0].length)
  if (service === "SSH") {
    const match = /^\S+ sshd(?:-session)?(?:\[\d+\])?: (Failed|Accepted) (password|publickey|keyboard-interactive\/pam|keyboard-interactive|pam) for (?:invalid user )?.+? from (\S+) port \d+ ssh2(?:[: ].*)?$/.exec(body)
    if (!match) return null
    const ip = normalizedValidIP(match[3])
    if (!ip) return null
    return {
      service, at, ip, destination: "SSH",
      reason: match[2] === "password" ? "Password"
        : match[2] === "publickey" ? "Public key"
        : match[2] === "pam" ? "PAM"
        : "Keyboard-interactive",
      ok: match[1] === "Accepted",
    }
  }
  const block = /^\S+ kernel: (?:\[\s*[\d.]+\]\s*)?\[UFW BLOCK\] IN=\S+ OUT= (.*)$/.exec(body)
  if (!block) return null
  const rawIp = /(?:^| )SRC=(\S+)(?: |$)/.exec(block[1])?.[1]
  const port = Number(/(?:^| )DPT=(\d{1,5})(?: |$)/.exec(block[1])?.[1])
  const protocol = /(?:^| )PROTO=(TCP|UDP)(?: |$)/.exec(block[1])?.[1]
  if (!rawIp) return null
  const ip = normalizedValidIP(rawIp)
  if (!ip || !(port >= 1 && port <= 65535)) return null
  return {
    service, at, ip, destination: `${protocol ?? "Port"} ${port}`,
    reason: "Inbound block", ok: false,
  }
}

export function groupFailures(events: AuditEvent[]) {
  const successes = new Map<string, number>()
  const groups = new Map<string, AuditEvent & { count: number }>()
  for (const event of events) {
    const key = `${event.service}|${event.ip}`
    if (event.ok) {
      successes.set(key, Math.max(successes.get(key) ?? -Infinity, event.at))
      continue
    }
    const id = `${key}|${event.destination}|${event.reason}`
    const previous = groups.get(id)
    groups.set(id, {
      ...event, count: (previous?.count ?? 0) + 1,
      at: Math.max(previous?.at ?? -Infinity, event.at),
    })
  }
  return Array.from(groups, ([id, group]) => ({
    ...group, id,
    laterSuccess: (successes.get(`${group.service}|${group.ip}`) ?? -Infinity) > group.at,
  })).sort((a, b) => b.at - a.at)
}
