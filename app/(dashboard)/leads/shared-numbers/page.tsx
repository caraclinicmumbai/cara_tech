import Link from "next/link";
import { redirect } from "next/navigation";
import { requireCapability } from "@/lib/authz";
import { leadScope } from "@/lib/rbac";
import { phoneFor } from "@/lib/phoneMask";
import { formatIst } from "@/lib/datetime";
import { stageLabel } from "@/lib/leadStages";
import { REVIEW_VERDICTS, sharedPhoneGroups, type GroupState } from "@/lib/sharedPhones";
import { SharedNumberReview } from "@/components/SharedNumberReview";

export const dynamic = "force-dynamic";

// Phone numbers shared by more than one lead, for a person to say whether each is the same
// patient entered twice or different people. Recording a verdict changes no lead.

const STATE_LABELS: Record<GroupState, string> = {
  to_review: "To review",
  changed: "Changed since review",
  ...REVIEW_VERDICTS,
};

const STATE_BADGE: Record<GroupState, string> = {
  to_review: "cara-badge cara-badge-warning",
  changed: "cara-badge cara-badge-warning",
  same_person: "cara-badge cara-badge-info",
  different_people: "cara-badge",
};

export default async function SharedNumbersPage({
  searchParams,
}: {
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
}) {
  const user = await requireCapability("leads.merge");
  if (leadScope(user.role) !== "all") redirect("/leads");
  const sp = await searchParams;
  const state = typeof sp.state === "string" && sp.state in STATE_LABELS ? (sp.state as GroupState) : null;

  const all = await sharedPhoneGroups();
  const counts = all.reduce<Record<string, number>>((a, g) => ((a[g.state] = (a[g.state] ?? 0) + 1), a), {});
  const groups = state ? all.filter((g) => g.state === state) : all;

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <Link href="/leads" className="cara-note underline">
          ← Leads
        </Link>
        <h1 className="cara-title">Shared phone numbers</h1>
        <p className="cara-note">
          {all.length} phone number{all.length === 1 ? " is" : "s are"} on more than one lead. For each, say whether it is
          the same patient entered twice or different people — family members often share a phone. This only records your
          decision: no lead is changed or merged here.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Link href="/leads/shared-numbers" className={`cara-pill${!state ? " on" : ""}`}>
          All ({all.length})
        </Link>
        {(Object.keys(STATE_LABELS) as GroupState[]).map((s) => (
          <Link
            key={s}
            href={state === s ? "/leads/shared-numbers" : `/leads/shared-numbers?state=${s}`}
            className={`cara-pill${state === s ? " on" : ""}`}
          >
            {STATE_LABELS[s]} ({counts[s] ?? 0})
          </Link>
        ))}
      </div>

      {groups.length === 0 && <p className="cara-note">Nothing here.</p>}

      {groups.map((g) => (
        <div key={g.leads[0].id} className="cara-card space-y-3 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span className="font-mono text-sm">{phoneFor(user.role, g.leads[0]?.phone)}</span>
              <span className="cara-note">{g.leads.length} leads</span>
              <span className={STATE_BADGE[g.state]}>{STATE_LABELS[g.state]}</span>
            </div>
            {g.review && (
              <span className="cara-note">
                {REVIEW_VERDICTS[g.review.verdict]} — {g.review.reviewedBy ?? "someone"}, {formatIst(g.review.reviewedAt)}
                {g.review.note ? ` · ${g.review.note}` : ""}
              </span>
            )}
          </div>
          <div className="cara-scroll-x">
            <table className="cara-table">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>Added</th>
                  <th>Source</th>
                  <th>Stage</th>
                  <th>Owner</th>
                  <th>Quotes</th>
                  <th>Appointments</th>
                  <th>Money</th>
                </tr>
              </thead>
              <tbody>
                {g.leads.map((l) => (
                  <tr key={l.id}>
                    <td>
                      <Link href={`/leads/${l.id}`} className="underline">
                        {l.name}
                      </Link>
                      {l.markedDuplicate && <div className="cara-note">flagged duplicate at intake</div>}
                    </td>
                    <td className="whitespace-nowrap">{formatIst(l.createdAt)}</td>
                    <td>{l.source ?? "—"}</td>
                    <td>{stageLabel(l.stage)}</td>
                    <td>{l.owner ?? "—"}</td>
                    <td>{l.quotes}</td>
                    <td>{l.appointments}</td>
                    <td>{l.hasMoney ? "Yes" : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <SharedNumberReview leadId={g.leads[0].id} current={g.state === "changed" ? null : (g.review?.verdict ?? null)} />
        </div>
      ))}
    </div>
  );
}
