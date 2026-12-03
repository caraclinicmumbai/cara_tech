import Link from "next/link";
import { requireCapability } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { formatIst } from "@/lib/datetime";
import { shiftFigures } from "@/lib/billing/cash";
import { OpenShift, RunningShift, ReviewShift } from "@/components/billing/CashDrawer";

export const dynamic = "force-dynamic";

// The branch cash drawer (§3.4 PAY14). Route-guarded to billing.cash.
const inr = (v: string | number) => `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export default async function CashPage({ searchParams }: { searchParams: Promise<{ [k: string]: string | string[] | undefined }> }) {
  const user = await requireCapability("billing.cash");
  const sp = await searchParams;
  const [branches, me] = await Promise.all([
    prisma.branch.findMany({ where: { active: true, billingEntityId: { not: null } }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    user.id ? prisma.user.findUnique({ where: { id: user.id }, select: { branchId: true } }) : null,
  ]);
  const branchId = (typeof sp.branch === "string" && branches.some((b) => b.id === sp.branch) ? sp.branch : null) ?? branches.find((b) => b.id === me?.branchId)?.id ?? branches[0]?.id;
  if (!branchId) {
    return <div className="cara-callout cara-callout-warning">No branch has a billing entity yet, so there&apos;s no cash drawer to run.</div>;
  }
  const [open, recent] = await Promise.all([
    prisma.cashShift.findFirst({ where: { branchId, status: "open" } }),
    prisma.cashShift.findMany({ where: { branchId, status: { not: "open" } }, orderBy: { closedAt: "desc" }, take: 15 }),
  ]);
  const figures = open ? await shiftFigures(open.id) : null;
  const users = await prisma.user.findMany({ where: { id: { in: recent.flatMap((s) => [s.closedById, s.reviewedById]).filter((x): x is string => !!x) } }, select: { id: true, name: true, email: true } });
  const who = (id: string | null) => users.find((u) => u.id === id)?.name ?? users.find((u) => u.id === id)?.email ?? "—";
  const canReview = can(user.role, "billing.cash.review");

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <div className="cara-eyebrow">Billing</div>
        <h1 className="cara-title">Cash drawer</h1>
        <div className="flex flex-wrap gap-2">
          {branches.map((b) => (
            <Link key={b.id} href={`/billing/cash?branch=${b.id}`} className={`cara-pill${b.id === branchId ? " on" : ""}`}>
              {b.name}
            </Link>
          ))}
        </div>
      </div>
      <div className="cara-card space-y-3 p-5">
        <div className="cara-sec-hd">{open ? `Open since ${formatIst(open.openedAt)}` : "No drawer open"}</div>
        {open && figures ? <RunningShift shiftId={open.id} figures={figures} /> : <OpenShift branchId={branchId} />}
      </div>
      <div className="cara-card cara-scroll-x space-y-3 p-5">
        <div className="cara-sec-hd">Recent closes</div>
        <table className="cara-table">
          <thead>
            <tr>
              <th>Closed</th>
              <th className="text-right">Expected</th>
              <th className="text-right">Counted</th>
              <th className="text-right">Variance</th>
              <th>Closed by</th>
              <th>Review</th>
            </tr>
          </thead>
          <tbody>
            {recent.length === 0 && (
              <tr>
                <td colSpan={6} className="cara-note">
                  None yet.
                </td>
              </tr>
            )}
            {recent.map((s) => (
              <tr key={s.id}>
                <td className="whitespace-nowrap text-xs">{s.closedAt ? formatIst(s.closedAt) : "—"}</td>
                <td className="text-right">{inr(s.expectedCash?.toFixed(2) ?? 0)}</td>
                <td className="text-right">{inr(s.countedCash?.toFixed(2) ?? 0)}</td>
                <td className={`text-right ${s.variance && !s.variance.isZero() ? "text-danger" : ""}`}>{s.variance ? inr(s.variance.toFixed(2)) : "—"}</td>
                <td>
                  {who(s.closedById)}
                  {s.closeNote && <div className="cara-note">{s.closeNote}</div>}
                </td>
                <td>
                  {s.status === "reviewed" ? (
                    <span className="text-xs">
                      {who(s.reviewedById)}: {s.reviewNote}
                    </span>
                  ) : canReview && user.id !== s.closedById ? (
                    <ReviewShift shiftId={s.id} />
                  ) : (
                    <span className="cara-note">waiting for review</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
