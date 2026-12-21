import Link from "next/link"
import { cookies } from "next/headers"
import { notFound } from "next/navigation"
import { requireAdmin } from "@/lib/require-admin"
import { viewerOf } from "@/lib/chief"
import { SESSION_COOKIE } from "@/lib/session"
import { loadAccessAudit } from "@/lib/access-audit"
import { normalizeIP, services, validIP } from "@/lib/access-audit-core"

export const dynamic = "force-dynamic"

function utc(value: number | null) {
  return value === null ? "—" : new Date(value).toISOString().slice(0, 19).replace("T", " ")
}

type Params = Promise<{ service?: string | string[]; ip?: string | string[] }>

export default async function AccessAudit({ searchParams }: { searchParams: Params }) {
  await requireAdmin()
  const me = await viewerOf((await cookies()).get(SESSION_COOKIE)?.value ?? null)
  if (!me?.admin) notFound()

  const query = await searchParams
  const service = services.find(item => item === query.service)
  const ip = typeof query.ip === "string" ? normalizeIP(query.ip.trim()) : ""
  const invalid = Array.isArray(query.ip) || (ip !== "" && !validIP(ip))
  const { statuses, groups } = await loadAccessAudit()
  const rows = groups.filter(row => !invalid && (!service || row.service === service) &&
    (!ip || row.ip === ip))

  return (
    <main className="mx-auto min-w-0 w-full max-w-7xl space-y-6 p-4 sm:p-6">
      <header className="space-y-2">
        <h1 className="text-2xl font-semibold">Access audit</h1>
        <p className="text-sm text-muted-foreground">
          Read only · All times UTC · Latest 1,000 admin events and up to 2 MiB from each current log.
          Only complete matching records with valid IPs are shown. Web denials may reflect expired sessions or missing permissions. An empty log does not confirm that logging is enabled.
        </p>
      </header>
      <section aria-label="Source status" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {statuses.map(source => (
          <article key={source.service} className="space-y-2 rounded-lg border bg-card p-4">
            <h2 className="font-medium">{source.service}</h2>
            <p className="text-sm">
              {source.unavailable ? "Unavailable" : source.latest === null ? "No matching events" : "Available"}
              {!source.unavailable && source.truncated && " · Limit reached"}
            </p>
            <div className="text-xs tabular-nums text-muted-foreground">
              <p>Last match {utc(source.latest)}</p>
              {source.service !== "Admin" && <p>Modified {utc(source.modified)}</p>}
            </div>
          </article>
        ))}
      </section>
      <form method="get" className="flex flex-wrap items-end gap-3 text-sm">
        <label className="grid gap-1">Service
          <select name="service" defaultValue={service ?? ""} className="rounded-md border bg-card p-2">
            <option value="">All services</option>
            {services.map(item => <option key={item}>{item}</option>)}
          </select>
        </label>
        <label className="grid min-w-0 flex-1 gap-1">Exact IP address
          <input name="ip" defaultValue={invalid ? "" : ip} maxLength={45}
            className="min-w-0 rounded-md border bg-card p-2" />
        </label>
        <button className="rounded-md bg-primary px-4 py-2 text-primary-foreground">Filter</button>
        <Link prefetch={false} href="/logins/audit" className="py-2 underline">Clear</Link>
      </form>
      {invalid && <p role="alert">Enter a valid IPv4 or IPv6 address.</p>}
      <section className="space-y-2">
        <h2 className="text-lg font-medium">Failure groups · {rows.length}</h2>
        {rows.length > 250 && <p>Showing the latest 250 groups. Filter by IP or service to narrow the results.</p>}
        <p className="text-sm text-muted-foreground">
          Later success means a login from the same IP on the same service after the latest failure in that group.
          Only sampled admin and SSH logins are checked. A shared IP can represent different people.
        </p>
        <div className="overflow-x-auto rounded-lg border bg-card">
          <table className="w-full whitespace-nowrap text-left text-sm">
            <thead className="text-muted-foreground">
              <tr>{["Latest UTC", "IP", "Service", "Destination", "Reason", "Count", "Later success"].map(title =>
                <th scope="col" key={title} className="p-3 font-medium">{title}</th>)}</tr>
            </thead>
            <tbody>
              {rows.slice(0, 250).map(row => (
                <tr key={row.id} className="border-t tabular-nums">
                  <td className="p-3">{utc(row.at)}</td>
                  <td className="p-3 font-mono">{row.ip}</td>
                  <td className="p-3">{row.service}</td>
                  <td className="p-3">{row.destination}</td>
                  <td className="p-3">{row.reason}</td>
                  <td className="p-3">{row.count}</td>
                  <td className="p-3">{row.laterSuccess ? "Yes" :
                    row.service === "Admin" || row.service === "SSH" ? "None seen" : "—"}</td>
                </tr>
              ))}
              {!rows.length && <tr><td colSpan={7} className="border-t p-6 text-center text-muted-foreground">
                No matching failures
              </td></tr>}
            </tbody>
          </table>
        </div>
      </section>
    </main>
  )
}
