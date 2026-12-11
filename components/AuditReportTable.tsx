// The /audit screen's table (§compliance): each event with the lead it concerns — name
// (linked), phone, stage, owner, branch — next to what changed, who did it and from where.
// The lead page keeps the narrower AuditTable; there the lead is already on screen.
import Link from "next/link";
import { actionLabel } from "@/lib/audit";
import type { AuditReportRow } from "@/lib/auditReport";

function ist(iso: string): string {
  return new Intl.DateTimeFormat("en-IN", {
    day: "2-digit", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata",
  }).format(new Date(iso));
}

function change(e: AuditReportRow): string {
  if (e.oldValue != null && e.newValue != null) return `${e.oldValue} → ${e.newValue}`;
  return e.newValue ?? e.oldValue ?? "—";
}

/// "Chrome on Windows" from a user-agent string — the full string stays in the tooltip.
function device(ua: string | null): string {
  if (!ua) return "—";
  const browser = /Edg\//.test(ua) ? "Edge" : /Chrome\//.test(ua) ? "Chrome" : /Firefox\//.test(ua) ? "Firefox" : /Safari\//.test(ua) ? "Safari" : "Browser";
  const os = /iPhone|iPad/.test(ua) ? "iOS" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "Mac" : /Linux/.test(ua) ? "Linux" : "";
  return os ? `${browser} on ${os}` : browser;
}

const muted = "text-black/60 dark:text-white/60";

export function AuditReportTable({ rows }: { rows: AuditReportRow[] }) {
  if (rows.length === 0) {
    return <p className="text-sm text-black/45 dark:text-white/45">No matching audit records.</p>;
  }
  return (
    <div className="overflow-x-auto rounded border border-black/10 dark:border-white/15">
      <table className="min-w-full text-sm">
        <thead className="bg-black/5 text-left dark:bg-white/10">
          <tr className="whitespace-nowrap">
            <th className="px-3 py-2">When (IST)</th>
            <th className="px-3 py-2">Action</th>
            <th className="px-3 py-2">Lead</th>
            <th className="px-3 py-2">Phone</th>
            <th className="px-3 py-2">Stage</th>
            <th className="px-3 py-2">Owner</th>
            <th className="px-3 py-2">Branch</th>
            <th className="px-3 py-2">Field</th>
            <th className="px-3 py-2">Change</th>
            <th className="px-3 py-2">Reason</th>
            <th className="px-3 py-2">By</th>
            <th className="px-3 py-2">IP · device</th>
            <th className="px-3 py-2">Record</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((e) => (
            <tr key={e.id} className="border-t border-black/5 align-top dark:border-white/10">
              <td className={`whitespace-nowrap px-3 py-2 ${muted}`}>{ist(e.at)}</td>
              <td className="whitespace-nowrap px-3 py-2 font-medium">{actionLabel(e.action)}</td>
              <td className="whitespace-nowrap px-3 py-2">
                {e.lead ? (
                  <Link href={`/leads/${e.lead.id}`} className="underline">
                    {e.lead.name}
                  </Link>
                ) : (
                  "—"
                )}
              </td>
              <td className={`whitespace-nowrap px-3 py-2 ${muted}`}>{e.lead?.phone ?? "—"}</td>
              <td className={`whitespace-nowrap px-3 py-2 ${muted}`}>{e.lead?.stage ?? "—"}</td>
              <td className={`whitespace-nowrap px-3 py-2 ${muted}`}>{e.lead?.owner ?? (e.lead ? "Unassigned" : "—")}</td>
              <td className={`whitespace-nowrap px-3 py-2 ${muted}`}>{e.lead?.branch ?? "—"}</td>
              <td className={`px-3 py-2 ${muted}`}>{e.field ?? "—"}</td>
              <td className="px-3 py-2">{change(e)}</td>
              <td className={`px-3 py-2 ${muted}`}>{e.reason ?? "—"}</td>
              <td className={`whitespace-nowrap px-3 py-2 ${muted}`}>
                {e.actorName ?? e.actorEmail ?? "system"}
                {e.actorName && e.actorEmail ? <span className="block text-xs text-black/40 dark:text-white/40">{e.actorEmail}</span> : null}
              </td>
              <td className={`whitespace-nowrap px-3 py-2 text-xs ${muted}`} title={e.userAgent ?? undefined}>
                {e.ip ?? "—"}
                <span className="block text-black/40 dark:text-white/40">{device(e.userAgent)}</span>
              </td>
              <td className="whitespace-nowrap px-3 py-2 text-xs text-black/45 dark:text-white/45">
                {e.entityType}
                {e.entityId ? ` · ${e.entityId.slice(-6)}` : ""}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
