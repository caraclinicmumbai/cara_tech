import Link from "next/link";
import { notFound } from "next/navigation";
import { requireCapability } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { formatIst } from "@/lib/datetime";
import { packageView } from "@/lib/billing/packages";
import { ItemActions, ReverseButton, ChangeRequests } from "@/components/billing/PatientPackageActions";

export const dynamic = "force-dynamic";

// One patient's package (§3.4 PKG05–PKG15): what was bought, what's booked, used, retired
// and left, the value delivered and still deferred, and every event. Route-guarded to
// billing.package.view — the clinical team sees sessions here, never payments.

const inr = (v: string | number) => `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const KIND: Record<string, string> = { grant: "Bought", reserve: "Booked", release: "Released", consume: "Delivered", reverse: "Reversed", retire: "Retired" };

export default async function PatientPackagePage({ params }: { params: Promise<{ id: string }> }) {
  const user = await requireCapability("billing.package.view");
  const { id } = await params;
  const pkg = await packageView(id);
  if (!pkg) notFound();
  const branches = await prisma.branch.findMany({
    where: { active: true },
    orderBy: { name: "asc" },
    select: { id: true, name: true, billingEntityId: true },
  });
  const pp = await prisma.patientPackage.findUniqueOrThrow({ where: { id }, select: { entityId: true, sellingBranchId: true } });
  const sameEntity = branches.filter((b) => b.billingEntityId === pp.entityId);
  const me = user.id ? await prisma.user.findUnique({ where: { id: user.id }, select: { branchId: true } }) : null;
  const canManage = can(user.role, "billing.package.manage");
  const canSignOff = can(user.role, "billing.package.signoff");
  const canApprove = can(user.role, "billing.package.approve");
  const canMoney = can(user.role, "billing.prepaid.view");
  const statusLabel = pkg.status === "stopped" ? "Stopped" : pkg.status === "stop_requested" ? "Stop under review — frozen" : pkg.expired ? "Expired" : "Active";

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        {canMoney ? (
          <Link href={`/billing/patients/${pkg.lead.id}`} className="cara-note underline">
            ← {pkg.lead.name}
          </Link>
        ) : (
          <Link href="/billing/patient-packages" className="cara-note underline">
            ← Patient packages
          </Link>
        )}
        <div className="cara-eyebrow">Package · {statusLabel}</div>
        <h1 className="cara-title">
          {pkg.name} — {pkg.lead.name}
        </h1>
        <p className="cara-note">
          From {pkg.validFrom}
          {pkg.validUntil && <> · valid until {pkg.validUntil}</>}
          {pkg.originalValidUntil && pkg.originalValidUntil !== pkg.validUntil && <> (originally {pkg.originalValidUntil})</>}
          {canMoney && pkg.invoice && (
            <>
              {" · "}
              <Link href={`/billing/invoices/${pkg.invoice.id}`} className="font-mono underline">
                {pkg.invoice.number}
              </Link>
            </>
          )}
        </p>
        {pkg.cancellationTerms && <p className="cara-note">Terms: {pkg.cancellationTerms}</p>}
      </div>

      {pkg.status === "stopped" && (
        <div className="cara-callout cara-callout-info">
          This package was stopped. Completed sessions stay recorded; unused sessions were retired. No refund or prepaid money was
          created — any financial question is for Accounts.
        </div>
      )}

      {pkg.items.map((it) => (
        <div key={it.id} className="cara-card space-y-3 p-5">
          <div className="flex flex-wrap items-baseline justify-between gap-3">
            <div className="cara-sec-hd">
              {it.name} <span className="cara-note">· {it.kind === "product" ? "included product" : it.unit}</span>
            </div>
            <div className="flex flex-wrap gap-4 text-sm">
              <span>Bought {it.balance.granted}</span>
              <span>Booked {it.balance.reserved}</span>
              <span>Used {it.balance.consumed}</span>
              {it.balance.retired > 0 && <span>Retired {it.balance.retired}</span>}
              <strong>Left {it.balance.available}</strong>
            </div>
          </div>
          {canMoney && (
            <p className="cara-note">
              Value {inr(it.totalValue)} before GST · delivered {inr(it.balance.delivered)} · still to deliver {inr(it.balance.deferred)}
            </p>
          )}
          <ItemActions pkg={pkg} item={it} canManage={canManage} canSignOff={canSignOff} branches={sameEntity} defaultBranchId={me?.branchId ?? pp.sellingBranchId} />
          <details className="text-sm">
            <summary className="cursor-pointer cara-note">History ({it.events.length})</summary>
            <ul className="mt-2 space-y-1">
              {it.events.map((e) => (
                <li key={e.id}>
                  {formatIst(e.at)} · <strong>{KIND[e.kind] ?? e.kind}</strong> {e.units}
                  {e.appointment && <> · appointment {formatIst(e.appointment.startAt)} at {e.appointment.branch}</>} · {e.by}
                  {e.reason && <span className="cara-note"> — {e.reason}</span>}
                  {canMoney && e.value && Number(e.value) !== 0 && <span className="cara-note"> · {inr(e.value)}</span>}
                  {e.kind === "consume" && !e.reversed && canSignOff && (
                    <>
                      {" "}
                      <ReverseButton packageId={pkg.id} eventId={e.id} />
                    </>
                  )}
                  {e.reversed && <span className="cara-note"> (reversed)</span>}
                </li>
              ))}
            </ul>
          </details>
        </div>
      ))}

      <div className="cara-card space-y-3 p-5">
        <div className="cara-sec-hd">Extensions & stopping</div>
        <ChangeRequests pkg={pkg} canManage={canManage} canApprove={canApprove} viewerId={user.id ?? null} />
        {pkg.changes.filter((c) => c.status !== "requested").map((c) => (
          <div key={c.id} className="text-sm">
            {c.kind === "stop" ? "Stop" : `Extend to ${c.newValidUntil}`} — {c.status} by {c.decidedBy}: {c.decisionNote}{" "}
            <span className="cara-note">(asked by {c.requestedBy}: {c.reason})</span>
          </div>
        ))}
      </div>
    </div>
  );
}
