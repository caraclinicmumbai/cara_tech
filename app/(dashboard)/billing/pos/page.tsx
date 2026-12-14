import Link from "next/link";
import { redirect } from "next/navigation";
import { requireCapability } from "@/lib/authz";
import { can } from "@/lib/rbac";
import { prisma } from "@/lib/prisma";
import { formatIst } from "@/lib/datetime";
import { keyOfDateColumn } from "@/lib/scheduling/time";
import { loadBill } from "@/lib/billing/bills";
import { itemsOnSale } from "@/lib/billing/items";
import { packagesOnSale } from "@/lib/billing/packageMaster";
import { MODE_LABELS } from "@/lib/billing/payments";
import { BillEditor } from "@/components/billing/BillEditor";
import { PosCheckout } from "@/components/billing/PosCheckout";
import { StartBill } from "@/components/billing/StartBill";
import { phoneFor } from "@/lib/phoneMask";

export const dynamic = "force-dynamic";

// New sale — the POS (§3.4). One screen for the desk: find the patient, add services and
// packages from the price list, take the payment (split across modes if needed) and issue
// the invoice. Underneath it is an ordinary bill (BillingPreview) and the ordinary
// payment and issuing rules; nothing about the money differs from doing it step by step.
// Three states, by URL: ?q= searching, ?lead= patient picked, ?bill= sale in progress.
export default async function PosPage({ searchParams }: { searchParams: Promise<{ [k: string]: string | string[] | undefined }> }) {
  const user = await requireCapability("billing.bill");
  const sp = await searchParams;
  const str = (k: string) => (typeof sp[k] === "string" ? (sp[k] as string).trim() : "");
  const q = str("q");
  const leadId = str("lead");
  const billId = str("bill");

  // ── A sale in progress ──
  if (billId) {
    const bill = await loadBill(billId);
    if (!bill) redirect("/billing/pos");
    if (bill.invoiceId) redirect(`/billing/invoices/${bill.invoiceId}`);
    if (bill.status !== "draft") redirect(`/billing/pos?lead=${bill.leadId}`);
    if (bill.correction) redirect(`/billing/bills/${bill.id}`);
    const [options, packages, awaiting] = await Promise.all([
      itemsOnSale(bill.branchId),
      packagesOnSale(bill.branchId),
      prisma.paymentSource.findMany({
        where: { leadId: bill.leadId, status: "pending", entity: { code: bill.entity.code } },
        select: { mode: true, amount: true, businessDate: true },
      }),
    ]);
    const warning = str("warning").slice(0, 300);
    return (
      <div className="space-y-6">
        <div className="space-y-1">
          <Link href="/billing/pos" className="cara-note underline">
            ← New sale
          </Link>
          <div className="cara-eyebrow">New sale</div>
          <h1 className="cara-title">{bill.patientName}</h1>
          <p className="cara-note">
            {bill.branchName} · {bill.entity.legalName} · GSTIN <span className="font-mono">{bill.entity.gstin}</span>
          </p>
        </div>
        {warning && <div className="cara-callout cara-callout-warning">{warning}</div>}
        {options.length === 0 && packages.length === 0 && (
          <div className="cara-callout cara-callout-warning text-sm">
            Nothing is on sale at {bill.branchName} yet. An admin adds services in Administration → Price &amp; tax master (and packages under Packages), publishes them,
            and makes sure they&apos;re sold at this branch.
          </div>
        )}
        <BillEditor
          bill={bill}
          options={options}
          packages={packages}
          canEdit
          canIssue={can(user.role, "billing.invoice.issue")}
          canApprove={can(user.role, "billing.discount.approve")}
          viewerId={user.id ?? null}
          checkout={
            bill.calc ? (
              <PosCheckout
                key={`${bill.calc.hash}|${bill.options.map((o) => o.id + o.available).join(",")}`}
                bill={bill}
                canTakePayment={can(user.role, "billing.payment.record")}
                canIssue={can(user.role, "billing.invoice.issue")}
                awaiting={awaiting.map((a) => ({ label: `${MODE_LABELS[a.mode]} ${keyOfDateColumn(a.businessDate)}`, amount: a.amount.toFixed(2) }))}
              />
            ) : (
              <div className="cara-card cara-note p-5">Add a service or package above — the payment opens once there&apos;s a total.</div>
            )
          }
        />
      </div>
    );
  }

  // ── Patient picked: choose the branch, or carry on with a sale already started ──
  if (leadId) {
    const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { id: true, name: true, phone: true, deletedAt: true } });
    if (!lead || lead.deletedAt) redirect("/billing/pos");
    const [branches, me, quotes, drafts] = await Promise.all([
      prisma.branch.findMany({ where: { active: true, billingEntity: { active: true } }, orderBy: { name: "asc" }, select: { id: true, name: true, billingEntity: { select: { code: true } } } }),
      user.id ? prisma.user.findUnique({ where: { id: user.id }, select: { branchId: true } }) : null,
      prisma.quote.findMany({
        where: { leadId, status: { notIn: ["rejected", "withdrawn", "expired", "replaced", "converted", "completed"] } },
        orderBy: { createdAt: "desc" },
        select: { id: true, treatment: true, status: true, totalPayable: true },
      }),
      prisma.billingPreview.findMany({
        where: { leadId, status: "draft", correctionId: null },
        orderBy: { updatedAt: "desc" },
        select: { id: true, updatedAt: true, _count: { select: { lines: true } } },
      }),
    ]);
    return (
      <div className="space-y-6">
        <div className="space-y-1">
          <Link href="/billing/pos" className="cara-note underline">
            ← Another patient
          </Link>
          <div className="cara-eyebrow">New sale</div>
          <h1 className="cara-title">{lead.name}</h1>
          <p className="cara-note">{phoneFor(user.role, lead.phone)}</p>
        </div>
        {drafts.length > 0 && (
          <div className="cara-card space-y-2 p-5">
            <div className="cara-sec-hd">Carry on with a sale already started</div>
            {drafts.map((d) => (
              <div key={d.id} className="text-sm">
                <Link href={`/billing/pos?bill=${d.id}`} className="underline">
                  {d._count.lines} item(s), last changed {formatIst(d.updatedAt)}
                </Link>
              </div>
            ))}
          </div>
        )}
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Start a new sale</div>
          {branches.length === 0 ? (
            <p className="cara-note">
              No branch has a billing entity (GSTIN) yet, so nothing can be sold. An admin sets it up under Administration → Billing entities and links the branch.
            </p>
          ) : (
            <StartBill pos leadId={lead.id} defaultBranchId={me?.branchId ?? null} quotes={quotes} branches={branches.map((b) => ({ id: b.id, name: b.name, entityCode: b.billingEntity!.code }))} />
          )}
        </div>
      </div>
    );
  }

  // ── Find the patient ──
  const digits = q.replace(/\D/g, "");
  const found =
    q.length >= 2
      ? await prisma.lead.findMany({
          where: {
            deletedAt: null,
            OR: [{ name: { contains: q, mode: "insensitive" } }, ...(digits.length >= 4 ? [{ phone: { contains: digits.slice(-10) } }] : [])],
          },
          orderBy: { updatedAt: "desc" },
          take: 20,
          select: { id: true, name: true, phone: true, email: true },
        })
      : [];
  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <div className="cara-eyebrow">Billing</div>
        <h1 className="cara-title">New sale</h1>
        <p className="cara-note">Find the patient, add the services or package, take the payment and issue the invoice — all on one screen.</p>
      </div>
      <div className="cara-card space-y-3 p-5">
        <form action="/billing/pos" className="flex gap-2">
          <input name="q" defaultValue={q} placeholder="Patient name or phone" className="cara-input w-80!" autoFocus />
          <button type="submit" className="cara-btn cara-btn-primary">
            Find patient
          </button>
        </form>
        {q.length >= 2 && found.length === 0 && <p className="cara-note">No patient matches “{q}”. Register them as a walk-in first.</p>}
        {found.length > 0 && (
          <ul className="divide-y divide-black/5 text-sm dark:divide-white/10">
            {found.map((l) => (
              <li key={l.id} className="py-2">
                <Link href={`/billing/pos?lead=${l.id}`} className="underline">
                  {l.name}
                </Link>{" "}
                <span className="cara-note">
                  {phoneFor(user.role, l.phone)}
                  {l.email ? ` · ${l.email}` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
