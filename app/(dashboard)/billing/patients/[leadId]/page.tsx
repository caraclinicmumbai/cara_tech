import Link from "next/link";
import { notFound } from "next/navigation";
import { requireCapability } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { istDateKey, formatIst } from "@/lib/datetime";
import { patientMoney, MODE_LABELS, BASIS_LABELS, type PaymentLine } from "@/lib/billing/payments";
import { RecordPaymentForm } from "@/components/billing/RecordPaymentForm";
import { VerifyTransfer, VerifyDo } from "@/components/billing/PaymentReview";
import { StartBill } from "@/components/billing/StartBill";
import { packagesForLead } from "@/lib/billing/packages";
import { refundableFor, refundsForLead } from "@/lib/billing/refunds";
import { RefundsPanel, ReversePaymentButton, ReclassifyButton } from "@/components/billing/RefundsPanel";
import { transfersForLead } from "@/lib/billing/transfers";
import { unitBalances } from "@/lib/billing/packages";
import { leadHasMoney } from "@/lib/billing/payments";
import { TransfersPanel, MergeReview } from "@/components/billing/TransfersPanel";
import { phoneFor } from "@/lib/phoneMask";

export const dynamic = "force-dynamic";

// One patient's money (§3.4 G08 patient view, PC07): confirmed payments by date, the
// daily prepaid records with what's available / held / used, bill payments waiting for
// an invoice, and anything still waiting for Accounts. No GST appears on a prepaid record
// and there is no card to print — it's an internal record (PC07, INV08).

function inr(v: string | number): string {
  return `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const STATUS_BADGE: Record<string, string> = {
  confirmed: "cara-badge cara-badge-success",
  pending: "cara-badge cara-badge-warning",
  failed: "cara-badge",
  rejected: "cara-badge cara-badge-danger",
  verified: "cara-badge cara-badge-success",
  superseded: "cara-badge",
};

function Line({ l, reverse }: { l: PaymentLine; reverse?: string | null }) {
  return (
    <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm">
      <span>
        {MODE_LABELS[l.mode] ?? l.mode} <strong>{inr(l.amount)}</strong>
        {l.reference && <span className="cara-note font-mono"> · {l.reference}</span>}
        {l.transferredFrom && <span className="cara-note"> · transferred from {l.transferredFrom}</span>}
        <span className="cara-note">
          {" "}
          · paid by {l.payerName}
          {l.payerRelation && l.payerRelation !== "self" ? ` (${l.payerRelation})` : ""} · {l.branchName}
        </span>
      </span>
      <span className="cara-note">
        {l.basis ? BASIS_LABELS[l.basis] : ""}
        {l.settlementStatus === "pending" && " · bank settlement pending"}
        {reverse && l.status === "confirmed" && !l.transferredFrom && (
          <>
            {" · "}
            <ReversePaymentButton leadId={reverse} sourceId={l.id} />
          </>
        )}
        {l.attachmentId && (
          <>
            {" · "}
            <a className="underline" href={`/api/billing/attachments/${l.attachmentId}`} target="_blank" rel="noreferrer">
              proof
            </a>
          </>
        )}
      </span>
    </div>
  );
}

export default async function PatientMoneyPage({ params }: { params: Promise<{ leadId: string }> }) {
  const user = await requireCapability("billing.prepaid.view");
  const { leadId } = await params;
  const money = await patientMoney(leadId);
  if (!money) notFound();

  const canRecord = can(user.role, "billing.payment.record");
  const canBill = can(user.role, "billing.bill");
  const canVerify = can(user.role, "billing.payment.verify");
  const canVerifyDo = can(user.role, "billing.emi.verify");
  const today = istDateKey(new Date());

  const [branches, partners, me] = await Promise.all([
    prisma.branch.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true, billingEntity: { select: { code: true, active: true } } } }),
    prisma.emiPartner.findMany({ where: { active: true }, orderBy: { name: "asc" }, select: { id: true, name: true } }),
    user.id ? prisma.user.findUnique({ where: { id: user.id }, select: { branchId: true } }) : null,
  ]);
  const pkgs = await packagesForLead(leadId);
  const refundRows = await refundsForLead(leadId);
  const entityIds = [...new Set([...money.records.map((r) => r.entityCode)])];
  const entityRows = await prisma.billingEntity.findMany({ where: { OR: [{ code: { in: entityIds } }, { payments: { some: { leadId } } }] }, select: { id: true, code: true } });
  const refundable = await Promise.all(entityRows.map(async (e) => ({ id: e.id, code: e.code, ...(await refundableFor(leadId, e.id)) })));
  const [quotes, drafts, invoices] = await Promise.all([
    prisma.quote.findMany({
      where: { leadId, status: { notIn: ["rejected", "withdrawn", "expired", "replaced", "converted", "completed"] } },
      orderBy: { createdAt: "desc" },
      select: { id: true, treatment: true, status: true, totalPayable: true },
    }),
    prisma.billingPreview.findMany({ where: { leadId, status: "draft" }, orderBy: { updatedAt: "desc" }, select: { id: true, updatedAt: true, _count: { select: { lines: true } } } }),
    prisma.billingInvoice.findMany({ where: { leadId }, orderBy: { issuedAt: "desc" }, select: { id: true, number: true, issuedAt: true, grandTotal: true, status: true } }),
  ]);
  const canSeeLead = can(user.role, "leads.view");
  const canTransfer = { request: can(user.role, "billing.transfer.request"), approve: can(user.role, "billing.transfer.approve"), execute: can(user.role, "billing.transfer.execute") };
  const [transferRows, activeEntities, pkgItems, lead] = await Promise.all([
    transfersForLead(leadId),
    prisma.billingEntity.findMany({ where: { active: true }, orderBy: { code: "asc" }, select: { id: true, code: true } }),
    prisma.patientPackageItem.findMany({ where: { package: { leadId, status: "active" } }, select: { id: true, name: true, package: { select: { name: true, entityId: true } } } }),
    prisma.lead.findUnique({ where: { id: leadId }, select: { duplicateOf: { select: { id: true, name: true } } } }),
  ]);
  const itemBalances = await unitBalances(pkgItems.map((i) => i.id));
  const entityIdByCode = new Map(activeEntities.map((e) => [e.code, e.id]));
  const transferRecords = money.records
    .filter((r) => Number(r.balance.available) > 0 && entityIdByCode.has(r.entityCode))
    .map((r) => ({ recordId: r.id, entityId: entityIdByCode.get(r.entityCode)!, date: r.businessDate, available: r.balance.available }));
  const transferItems = pkgItems
    .map((i) => ({ itemId: i.id, entityId: i.package.entityId, label: `${i.package.name} · ${i.name}`, available: itemBalances.get(i.id)!.available }))
    .filter((i) => i.available > 0);
  const showTransfers = transferRows.length > 0 || (canTransfer.request && (transferRecords.length > 0 || transferItems.length > 0) && activeEntities.length > 1);
  const showMerge = !!lead?.duplicateOf && can(user.role, "billing.merge.review") && (await leadHasMoney(leadId));
  const pendingDos = money.deliveryOrders.filter((d) => d.status === "pending");

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <Link href="/billing/payments" className="cara-note underline">
            ← Payments
          </Link>
          <div className="cara-eyebrow">Patient money</div>
          <h1 className="cara-title">{money.name}</h1>
          <p className="cara-note">
            <span className="font-mono">{money.uhid}</span>
            {" · "}
            {phoneFor(user.role, money.phone)}
            {canSeeLead && (
              <>
                {" · "}
                <Link href={`/leads/${leadId}`} className="underline">
                  Open lead
                </Link>
              </>
            )}
          </p>
          {canBill && (
            <Link href={`/billing/pos?lead=${leadId}`} className="cara-btn cara-btn-primary mt-2 inline-block">
              New sale — add services &amp; take payment
            </Link>
          )}
        </div>
        <div className="flex flex-wrap gap-3">
          {money.availableByEntity.length === 0 ? (
            <div className="cara-stat">
              <div className="cara-label">Prepaid available</div>
              <div className="cara-stat-value">{inr(0)}</div>
            </div>
          ) : (
            money.availableByEntity.map((e) => (
              <div key={e.entityCode} className="cara-stat">
                <div className="cara-label">Prepaid available · {e.entityCode}</div>
                <div className="cara-stat-value">{inr(e.available)}</div>
              </div>
            ))
          )}
        </div>
      </div>

      {canRecord && (
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Take a payment</div>
          <RecordPaymentForm
            leadId={leadId}
            patientName={money.name}
            today={today}
            defaultBranchId={me?.branchId ?? null}
            partners={partners}
            branches={branches.map((b) => ({ id: b.id, name: b.name, entityCode: b.billingEntity?.active ? b.billingEntity.code : null }))}
          />
        </div>
      )}

      <div className="cara-card space-y-3 p-5">
        <div className="cara-sec-hd">Bills & invoices</div>
        {canBill && (
          <StartBill
            leadId={leadId}
            defaultBranchId={me?.branchId ?? null}
            quotes={quotes}
            branches={branches.filter((b) => b.billingEntity?.active).map((b) => ({ id: b.id, name: b.name, entityCode: b.billingEntity!.code }))}
          />
        )}
        {drafts.map((d) => (
          <div key={d.id} className="text-sm">
            Bill in progress ·{" "}
            <Link href={`/billing/bills/${d.id}`} className="underline">
              {d._count.lines} item(s), changed {formatIst(d.updatedAt)}
            </Link>
          </div>
        ))}
        {invoices.map((i) => (
          <div key={i.id} className="text-sm">
            Invoice{" "}
            <Link href={`/billing/invoices/${i.id}`} className="font-mono underline">
              {i.number}
            </Link>{" "}
            <span className="cara-note">
              · {formatIst(i.issuedAt)} · {inr(i.grandTotal.toFixed(2))} · {i.status}
            </span>
          </div>
        ))}
        {!canBill && drafts.length === 0 && invoices.length === 0 && <p className="cara-note">No bills yet.</p>}
      </div>

      {pkgs.length > 0 && (
        <div className="cara-card space-y-2 p-5">
          <div className="cara-sec-hd">Packages</div>
          {pkgs.map((p) => (
            <div key={p.id} className="text-sm">
              <Link href={`/billing/patient-packages/${p.id}`} className="underline">
                {p.name}
              </Link>{" "}
              <span className="cara-note">
                · {p.status === "active" ? (p.expired ? "expired" : `valid until ${p.validUntil ?? "—"}`) : p.status.replace("_", " ")} ·{" "}
                {p.items.map((i) => `${i.name}: ${i.available} left, ${i.reserved} booked, ${i.consumed} used`).join(" · ")}
              </span>
            </div>
          ))}
        </div>
      )}

      {(money.pending.length > 0 || pendingDos.length > 0) && (
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Waiting for confirmation</div>
          <p className="cara-note">Nothing here is money yet — it can&apos;t be used or covered until it&apos;s confirmed.</p>
          {money.pending.map((l) => (
            <div key={l.id} className="space-y-1 border-t border-black/10 pt-2 dark:border-white/10">
              <Line l={l} />
              <div className="cara-note">
                Claimed date {l.businessDate} · recorded {formatIst(l.recordedAt)}
                {l.evidenceNote ? ` · ${l.evidenceNote}` : ""}
              </div>
              {canVerify && <VerifyTransfer paymentId={l.id} leadId={leadId} claimedDate={l.businessDate} today={today} />}
            </div>
          ))}
          {pendingDos.map((d) => (
            <div key={d.id} className="space-y-1 border-t border-black/10 pt-2 dark:border-white/10">
              <div className="text-sm">
                EMI · {d.partnerName} DO <span className="font-mono">{d.doNumber}</span>
                {d.revision > 1 && ` (rev ${d.revision})`} · <strong>{inr(d.financedAmount)}</strong>{" "}
                <span className="cara-note">
                  · DO date {d.doDate} · borrower {d.payerName} ·{" "}
                  <a className="underline" href={`/api/billing/attachments/${d.attachmentId}`} target="_blank" rel="noreferrer">
                    open DO
                  </a>
                </span>
              </div>
              {d.useRestrictions && <div className="cara-note">Restrictions: {d.useRestrictions}</div>}
              {canVerifyDo && <VerifyDo doId={d.id} leadId={leadId} />}
            </div>
          ))}
        </div>
      )}

      <div className="cara-card space-y-3 p-5">
        <div className="cara-sec-hd">Prepaid records</div>
        <p className="cara-note">
          One record per payment date and GSTIN. Same-day payments share a record whatever the mode; another day makes
          another record. Any available balance can pay for any bill for this patient under the same GSTIN.
        </p>
        {money.records.length === 0 && <p className="cara-note">No advances yet.</p>}
        {money.records.map((r) => (
          <div key={r.id} className="space-y-2 border-t border-black/10 pt-3 dark:border-white/10">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <div className="font-medium">
                {r.businessDate} <span className="cara-note font-mono">· {r.entityCode}</span>
              </div>
              <div className="text-sm">
                Received {inr(r.balance.credited)} · used {inr(r.balance.used)}
                {Number(r.balance.held) > 0 && <> · on hold {inr(r.balance.held)}</>}
                {Number(r.balance.refunded) > 0 && <> · refunded {inr(r.balance.refunded)}</>} ·{" "}
                <strong>available {inr(r.balance.available)}</strong>
              </div>
            </div>
            {r.lines.map((l) => (
              <Line key={l.id} l={l} reverse={canVerify ? leadId : null} />
            ))}
          </div>
        ))}
      </div>

      {money.directUnapplied.length > 0 && (
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Bill payments waiting for an invoice</div>
          <p className="cara-note">Confirmed money taken to pay a bill directly. It will be applied when the invoice is issued.</p>
          {money.directUnapplied.map((d) => (
            <div key={d.portionId} className="border-t border-black/10 pt-2 dark:border-white/10">
              <Line l={d.line} reverse={canVerify ? leadId : null} />
              <div className="cara-note">
                Paid {d.line.businessDate} · {inr(d.available)} not yet used
                {canVerify && (
                  <>
                    {" · "}
                    <ReclassifyButton leadId={leadId} portionId={d.portionId} available={d.available} />
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {(refundRows.length > 0 || (can(user.role, "billing.refund.request") && refundable.some((e) => e.prepaid.length || e.direct.length))) && (
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Refunds</div>
          <RefundsPanel
            leadId={leadId}
            patientName={money.name}
            branches={branches.filter((b) => b.billingEntity?.active).map((b) => ({ id: b.id, name: b.name }))}
            defaultBranchId={me?.branchId ?? null}
            entities={refundable}
            refunds={refundRows}
            canRequest={can(user.role, "billing.refund.request")}
            canApprove={can(user.role, "billing.refund.approve")}
            canExecute={can(user.role, "billing.refund.execute")}
            viewerId={user.id ?? null}
          />
        </div>
      )}

      {showTransfers && (
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Transfers to another GSTIN</div>
          <TransfersPanel
            leadId={leadId}
            entities={activeEntities}
            records={transferRecords}
            items={transferItems}
            transfers={transferRows}
            canRequest={canTransfer.request}
            canApprove={canTransfer.approve}
            canExecute={canTransfer.execute}
            viewerId={user.id ?? null}
          />
        </div>
      )}

      {showMerge && (
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Duplicate patient — reviewed merge</div>
          <MergeReview duplicateId={leadId} originalName={lead!.duplicateOf!.name} />
        </div>
      )}

      {(money.other.length > 0 || money.deliveryOrders.some((d) => d.status !== "pending")) && (
        <div className="cara-card space-y-2 p-5">
          <div className="cara-sec-hd">History</div>
          {money.deliveryOrders
            .filter((d) => d.status !== "pending")
            .map((d) => (
              <div key={d.id} className="text-sm">
                <span className={STATUS_BADGE[d.status] ?? "cara-badge"}>{d.status}</span> EMI {d.partnerName} DO{" "}
                <span className="font-mono">{d.doNumber}</span> rev {d.revision} · {inr(d.financedAmount)}
                {d.rejectedReason && <span className="cara-note"> — {d.rejectedReason}</span>}
              </div>
            ))}
          {money.other.map((l) => (
            <div key={l.id} className="text-sm">
              <span className={STATUS_BADGE[l.status] ?? "cara-badge"}>{l.status}</span> {MODE_LABELS[l.mode]} {inr(l.amount)} on {l.businessDate}
              {l.reference && <span className="cara-note font-mono"> · {l.reference}</span>}
              {l.rejectedReason && <span className="cara-note"> — {l.rejectedReason}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
