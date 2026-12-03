import { requireCapability } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { istDateKey } from "@/lib/datetime";
import { keyOfDateColumn } from "@/lib/scheduling/time";
import { pendingSettlements, recentMatches } from "@/lib/billing/reconcile";
import { MatchDeposit, PeriodLock, UnidentifiedDeposit } from "@/components/billing/ReconcileForms";

export const dynamic = "force-dynamic";

// Bank reconciliation (§3.4 PAY13, PAY16): confirmed card and EMI payments waiting for their
// money, matched to the deposit that brought it — fee recorded, never a patient debt, never
// a second payment. Also: unidentified deposits (PAY15) and closing periods (G07).

const inr = (v: string) => `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default async function ReconcilePage() {
  const user = await requireCapability("billing.reconcile");
  const today = istDateKey(new Date());
  const [pending, matches, entities] = await Promise.all([
    pendingSettlements(),
    recentMatches(),
    prisma.billingEntity.findMany({ where: { active: true }, orderBy: { code: "asc" }, select: { id: true, code: true, periodLockedThrough: true } }),
  ]);
  const overdue = pending.filter((p) => p.overdue);
  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <div className="cara-eyebrow">Billing</div>
        <h1 className="cara-title">Bank reconciliation</h1>
        <p className="cara-note">
          These payments already count as paid — a Successful POS or a verified lender DO. Match each bank deposit to them when it
          arrives: that closes the receivable, it isn&apos;t another payment.
          {overdue.length > 0 && <strong className="text-danger"> {overdue.length} overdue.</strong>}
        </p>
      </div>

      <div className="cara-card cara-scroll-x space-y-3 p-5">
        <div className="cara-sec-hd">Waiting for the bank ({pending.length})</div>
        <MatchDeposit rows={pending} today={today} />
      </div>

      <div className="cara-card space-y-3 p-5">
        <div className="cara-sec-hd">Money nobody can identify yet</div>
        <p className="cara-note">Don&apos;t guess the patient. Put it on the checking list; once the sender is verified, record their bank transfer with this reference.</p>
        <UnidentifiedDeposit today={today} />
      </div>

      {can(user.role, "billing.period") && (
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Closed periods</div>
          <p className="cara-note">
            Nothing dated in a closed period is rewritten. A payment verified later keeps its real date but is posted in the open
            period.
          </p>
          <PeriodLock entities={entities.map((e) => ({ id: e.id, code: e.code, lockedThrough: e.periodLockedThrough ? keyOfDateColumn(e.periodLockedThrough) : null }))} />
        </div>
      )}

      <div className="cara-card cara-scroll-x space-y-3 p-5">
        <div className="cara-sec-hd">Recent matches</div>
        <table className="cara-table">
          <thead>
            <tr>
              <th>Bank date</th>
              <th>Reference</th>
              <th className="text-right">Patients paid</th>
              <th className="text-right">Fee</th>
              <th className="text-right">Deposited</th>
              <th>Payments</th>
              <th>Unexplained</th>
            </tr>
          </thead>
          <tbody>
            {matches.length === 0 && (
              <tr>
                <td colSpan={7} className="cara-note">
                  None yet.
                </td>
              </tr>
            )}
            {matches.map((m) => (
              <tr key={m.id}>
                <td>{m.bankDate}</td>
                <td className="font-mono text-xs">{m.bankReference}</td>
                <td className="text-right">{inr(m.gross)}</td>
                <td className="text-right">{inr(m.fee)}</td>
                <td className="text-right">{inr(m.net)}</td>
                <td>{m.payments}</td>
                <td className={Number(m.unexplained) !== 0 ? "text-danger" : ""}>{Number(m.unexplained) === 0 ? "—" : inr(m.unexplained)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
