import Link from "next/link";
import { requireCapability } from "@/lib/authz";
import { prisma } from "@/lib/prisma";
import { formatIst } from "@/lib/datetime";
import { openExceptions } from "@/lib/billing/reversals";
import { ExceptionResolve } from "@/components/billing/ExceptionResolve";
import { TakeException } from "@/components/billing/TakeException";
import { checkLedger } from "@/lib/billing/invariants";

export const dynamic = "force-dynamic";

// Accounts review (§3.4 PAY15, INV11, PAY10, PAY12): everything that needs Accounts —
// cancellations waiting for an independent decision, refunds waiting for approval or
// payout, and exceptions (a replacement's restricted residual, a reversal of money that
// was already spent, a transfer to settle between entities, an invoice that couldn't be
// sent) to resolve, transfers waiting on approval, and the ledger health check.
// Route-guarded to billing.exception.resolve.

const inr = (v: string | number) => `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const KIND: Record<string, string> = {
  replacement_residual: "Replacement residual",
  reversal_after_use: "Reversal of spent money",
  settlement_difference: "Settlement difference",
  unidentified_deposit: "Unidentified deposit",
  inter_entity_transfer: "Inter-entity transfer to settle",
  delivery_failed: "Invoice not delivered",
};

function waitedDays(iso: string): number {
  return Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 86_400_000));
}

export default async function AccountsReviewPage() {
  const user = await requireCapability("billing.exception.resolve");
  const [exceptions, cancellations, refunds, transfers, health] = await Promise.all([
    openExceptions(),
    prisma.invoiceCorrection.findMany({ where: { status: "requested" }, orderBy: { requestedAt: "asc" }, include: { invoice: { select: { id: true, number: true, grandTotal: true, lead: { select: { name: true } } } } } }),
    prisma.refundRequest.findMany({ where: { status: { in: ["requested", "approved", "processing"] } }, orderBy: { requestedAt: "asc" } }),
    prisma.transferRequest.findMany({ where: { status: { in: ["requested", "approved"] } }, orderBy: { createdAt: "asc" } }),
    checkLedger(),
  ]);
  const refundLeads = await prisma.lead.findMany({ where: { id: { in: [...refunds, ...transfers].map((r) => r.leadId) } }, select: { id: true, name: true } });
  const entityCodes = await prisma.billingEntity.findMany({ where: { id: { in: transfers.flatMap((t) => [t.fromEntityId, t.toEntityId]) } }, select: { id: true, code: true } });
  const code = (id: string) => entityCodes.find((e) => e.id === id)?.code ?? "?";
  const owners = await prisma.user.findMany({ where: { id: { in: exceptions.map((e) => e.assignedToId).filter((x): x is string => !!x) } }, select: { id: true, name: true, email: true } });
  const ownerName = (id: string | null) => owners.find((o) => o.id === id)?.name ?? owners.find((o) => o.id === id)?.email ?? null;
  const open = exceptions.filter((e) => e.status === "open");
  const resolved = exceptions.filter((e) => e.status !== "open").slice(0, 20);

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <div className="cara-eyebrow">Billing</div>
        <h1 className="cara-title">Accounts review</h1>
        <p className="cara-note">
          Corrections, refunds and money exceptions waiting for Accounts. Nothing here edits an issued invoice or creates a refund of one.
          Bank deposits are matched under{" "}
          <Link href="/billing/reconcile" className="underline">
            Bank reconciliation
          </Link>
          .
        </p>
      </div>

      <div className="cara-card space-y-3 p-5">
        <div className="cara-sec-hd">Invoice cancellations to decide ({cancellations.length})</div>
        {cancellations.length === 0 && <p className="cara-note">None.</p>}
        {cancellations.map((c) => (
          <div key={c.id} className="text-sm">
            <Link href={`/billing/invoices/${c.invoice.id}`} className="font-mono underline">
              {c.invoice.number}
            </Link>{" "}
            · {c.invoice.lead.name} · {inr(c.invoice.grandTotal.toFixed(2))} <span className="cara-note">— {c.reason} · asked {formatIst(c.requestedAt)}</span>
          </div>
        ))}
      </div>

      <div className="cara-card space-y-3 p-5">
        <div className="cara-sec-hd">Refunds in progress ({refunds.length})</div>
        {refunds.length === 0 && <p className="cara-note">None.</p>}
        {refunds.map((r) => (
          <div key={r.id} className="text-sm">
            <span className="cara-badge">{r.status}</span>{" "}
            <Link href={`/billing/patients/${r.leadId}`} className="underline">
              {refundLeads.find((l) => l.id === r.leadId)?.name ?? "Patient"}
            </Link>{" "}
            · {inr(r.amount.toFixed(2))} to {r.beneficiaryName} <span className="cara-note">— {r.reason} · asked {formatIst(r.requestedAt)}</span>
          </div>
        ))}
      </div>

      <div className="cara-card space-y-3 p-5">
        <div className="cara-sec-hd">Transfers to another GSTIN ({transfers.length})</div>
        {transfers.length === 0 && <p className="cara-note">None waiting.</p>}
        {transfers.map((t) => (
          <div key={t.id} className="text-sm">
            <span className="cara-badge">{t.status === "approved" ? "ready to carry out" : "waiting for approval"}</span>{" "}
            <Link href={`/billing/patients/${t.leadId}`} className="underline">
              {refundLeads.find((l) => l.id === t.leadId)?.name ?? "Patient"}
            </Link>{" "}
            · {t.kind === "money" ? inr(t.amount!.toFixed(2)) : `${t.units} session(s)`} · {code(t.fromEntityId)} → {code(t.toEntityId)}{" "}
            <span className="cara-note">
              — {t.reason} · asked {formatIst(t.createdAt)}
            </span>
          </div>
        ))}
      </div>

      <div className="cara-card space-y-3 p-5">
        <div className="cara-sec-hd">Open exceptions ({open.length})</div>
        {open.length === 0 && <p className="cara-note">Nothing to resolve.</p>}
        {open.map((e) => (
          <div key={e.id} className="space-y-2 border-t border-black/10 pt-2 text-sm dark:border-white/10">
            <div>
              <strong>{KIND[e.kind] ?? e.kind}</strong>
              {e.amount && <> · {inr(e.amount)}</>}
              {e.leadId && (
                <>
                  {" · "}
                  <Link href={`/billing/patients/${e.leadId}`} className="underline">
                    {e.patientName}
                  </Link>
                </>
              )}
              <span className="cara-note"> · {formatIst(e.createdAt)} · waiting {waitedDays(e.createdAt)}d</span>
              <span className="cara-note"> · {ownerName(e.assignedToId) ? `with ${ownerName(e.assignedToId)}` : "nobody on it yet"}</span>
              {e.assignedToId !== user.id && (
                <>
                  {" "}
                  <TakeException id={e.id} />
                </>
              )}
            </div>
            <div className="cara-note">{e.summary}</div>
            <ExceptionResolve id={e.id} />
          </div>
        ))}
      </div>

      <div className="cara-card space-y-2 p-5">
        <div className="cara-sec-hd">Ledger health</div>
        {health.problems.length === 0 ? (
          <p className="text-sm text-success">
            Every balance adds up — {health.checked.prepaidPortions} prepaid portions, {health.checked.billPayments} bill payments, {health.checked.invoices} invoices, {health.checked.packageItems} package items re-checked just now.
          </p>
        ) : (
          <>
            <p className="text-sm text-danger">{health.problems.length} balance(s) don&apos;t add up — tell the admin before anyone uses these records.</p>
            {health.problems.map((p, i) => (
              <div key={i} className="font-mono text-xs">
                {p.check} {p.ref}: {p.detail}
              </div>
            ))}
          </>
        )}
        {health.warnings.map((w, i) => (
          <div key={i} className="cara-note">
            {w.detail} <span className="font-mono">({w.ref})</span>
          </div>
        ))}
      </div>

      {resolved.length > 0 && (
        <div className="cara-card space-y-2 p-5">
          <div className="cara-sec-hd">Recently resolved</div>
          {resolved.map((e) => (
            <div key={e.id} className="text-sm">
              {KIND[e.kind] ?? e.kind} {e.amount && inr(e.amount)} · {e.patientName} <span className="cara-note">— {e.resolution}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
