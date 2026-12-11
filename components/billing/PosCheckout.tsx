"use client";

// The POS till (§3.4): what pays for this bill — money the patient already has, and
// money taken now, split across modes if needed — and one button that records the
// payments and issues the invoice. The server re-checks everything (lib/billing/pos.ts);
// the arithmetic here is only so the desk sees what's left before pressing it.
import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import { checkoutAction } from "@/app/(dashboard)/billing/pos/actions";
import type { BillView } from "@/lib/billing/bills";

type Mode = "cash" | "card_pos" | "upi" | "bank_transfer";
type TenderRow = { mode: Mode; amount: string; reference: string; posSuccessful: boolean };

const MODES: { value: Mode; label: string }[] = [
  { value: "cash", label: "Cash" },
  { value: "card_pos", label: "Card (POS)" },
  { value: "upi", label: "UPI" },
  { value: "bank_transfer", label: "Bank transfer" },
];

const inr = (v: string | number) => `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const newKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
const r2 = (n: number) => Math.round(n * 100) / 100;

/// Use the patient's own money first — oldest prepaid, then unused bill payments — up to the total.
function autoExisting(bill: BillView): Record<string, string> {
  let need = Number(bill.calc?.grandTotal ?? 0);
  const out: Record<string, string> = {};
  for (const o of bill.options) {
    const use = r2(Math.min(need, Number(o.available)));
    if (use <= 0) break;
    out[`${o.kind}:${o.id}`] = use.toFixed(2);
    need = r2(need - use);
  }
  return out;
}

export function PosCheckout({
  bill,
  canTakePayment,
  canIssue,
  awaiting,
}: {
  bill: BillView;
  canTakePayment: boolean;
  canIssue: boolean;
  /// Transfers recorded for this patient that Accounts hasn't verified yet.
  awaiting: { label: string; amount: string }[];
}) {
  const router = useRouter();
  const total = Number(bill.calc?.grandTotal ?? 0);
  const [opKey, setOpKey] = useState(newKey);
  const [existing, setExisting] = useState<Record<string, string>>(() => autoExisting(bill));
  const existingSum = Object.values(existing).reduce((s, v) => s + (Number(v) || 0), 0);
  const [tenders, setTenders] = useState<TenderRow[]>(() => {
    const due = r2(total - existingSum);
    return due > 0 ? [{ mode: "cash", amount: due.toFixed(2), reference: "", posSuccessful: false }] : [];
  });
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();

  const tenderSum = tenders.reduce((s, t) => s + (Number(t.amount) || 0), 0);
  const left = r2(total - existingSum - tenderSum);
  const transfer = tenders.some((t) => (t.mode === "upi" || t.mode === "bank_transfer") && Number(t.amount) > 0);
  const problems = useMemo(() => {
    const p: string[] = [];
    for (const t of tenders) {
      if (!(Number(t.amount) > 0)) continue;
      if (t.mode !== "cash" && !t.reference.trim()) p.push(t.mode === "card_pos" ? "Enter the POS transaction reference" : "Enter the UTR / transaction reference");
      if (t.mode === "card_pos" && !t.posSuccessful) p.push("Tick that the card terminal showed Successful");
    }
    return [...new Set(p)];
  }, [tenders]);
  const blocked = bill.otherBlockers.length > 0 || problems.length > 0 || left !== 0 || !canIssue || (tenderSum > 0 && !canTakePayment);

  const setTender = (i: number, patch: Partial<TenderRow>) => setTenders(tenders.map((t, j) => (j === i ? { ...t, ...patch } : t)));

  const submit = () => {
    setMsg(null);
    start(async () => {
      const r = await checkoutAction({
        previewId: bill.id,
        expectedHash: bill.calc!.hash,
        operationKey: opKey,
        existing: Object.entries(existing)
          .filter(([, v]) => Number(v) > 0)
          .map(([k, amount]) => {
            const [kind, id] = k.split(":");
            return kind === "prepaid" ? { kind: "prepaid" as const, recordId: id, amount } : { kind: "direct" as const, portionId: id, amount };
          }),
        tenders: tenders.filter((t) => Number(t.amount) > 0).map((t) => ({ mode: t.mode, amount: t.amount, reference: t.reference || null, posSuccessful: t.posSuccessful })),
      });
      if (r.ok && r.invoiceId) {
        router.push(`/billing/invoices/${r.invoiceId}`);
        return;
      }
      setMsg({ ok: r.ok, text: r.ok ? (r.info ?? "Saved") : (r.error ?? "Could not complete the sale") });
      // Money that went in is now the patient's own and is listed above on reload; start
      // the next attempt fresh so it isn't taken twice.
      if (r.awaiting || r.recorded) {
        setTenders([]);
        setOpKey(newKey());
      }
      router.refresh();
    });
  };

  return (
    <div className="cara-card space-y-5 p-5">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <div className="cara-sec-hd">Payment</div>
        <div className="text-lg font-semibold">To pay {inr(total)}</div>
      </div>

      {bill.options.length > 0 && (
        <div className="space-y-2">
          <div className="cara-label">Money {bill.patientName} already has</div>
          <table className="cara-table">
            <tbody>
              {bill.options.map((o) => {
                const k = `${o.kind}:${o.id}`;
                return (
                  <tr key={k}>
                    <td>
                      {o.label}
                      <div className="cara-note">{o.kind === "prepaid" ? "prepaid (advance)" : "payment taken earlier for a bill"} · {inr(o.available)} available</div>
                    </td>
                    <td className="w-40">
                      <input className="cara-input w-32!" inputMode="decimal" value={existing[k] ?? ""} placeholder="0" onChange={(e) => setExisting({ ...existing, [k]: e.target.value })} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {awaiting.length > 0 && (
        <div className="cara-callout cara-callout-info text-sm">
          Waiting for Accounts to verify: {awaiting.map((a) => `${a.label} ${inr(a.amount)}`).join(", ")}. It can pay this bill once verified.
        </div>
      )}

      {canTakePayment && (
        <div className="space-y-2">
          <div className="cara-label">Take payment now</div>
          {tenders.map((t, i) => (
            <div key={i} className="flex flex-wrap items-center gap-2">
              <select className="cara-select w-40!" value={t.mode} onChange={(e) => setTender(i, { mode: e.target.value as Mode })}>
                {MODES.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
              <input className="cara-input w-32!" inputMode="decimal" placeholder="Amount" value={t.amount} onChange={(e) => setTender(i, { amount: e.target.value })} />
              {t.mode !== "cash" && (
                <input
                  className="cara-input w-56!"
                  placeholder={t.mode === "card_pos" ? "POS transaction reference" : "UTR / transaction reference"}
                  value={t.reference}
                  onChange={(e) => setTender(i, { reference: e.target.value })}
                />
              )}
              {t.mode === "card_pos" && (
                <label className="flex items-center gap-1.5 text-sm">
                  <input type="checkbox" checked={t.posSuccessful} onChange={(e) => setTender(i, { posSuccessful: e.target.checked })} />
                  Terminal showed Successful
                </label>
              )}
              <button type="button" className="text-xs underline" onClick={() => setTenders(tenders.filter((_, j) => j !== i))}>
                remove
              </button>
            </div>
          ))}
          <button
            type="button"
            className="text-sm underline"
            onClick={() => setTenders([...tenders, { mode: tenders.length ? "card_pos" : "cash", amount: left > 0 ? left.toFixed(2) : "", reference: "", posSuccessful: false }])}
          >
            {tenders.length ? "+ Split — add another payment mode" : "+ Take a payment"}
          </button>
        </div>
      )}

      <div className="text-sm">
        {left > 0 ? (
          <strong className="text-danger">{inr(left)} still to pay</strong>
        ) : left < 0 ? (
          <strong className="text-danger">{inr(-left)} more than the bill — take only the bill amount</strong>
        ) : (
          <strong className="text-success">Fully covered</strong>
        )}
      </div>

      {(bill.otherBlockers.length > 0 || problems.length > 0) && (
        <ul className="list-disc space-y-1 pl-5 text-sm text-danger">
          {[...bill.otherBlockers, ...problems].map((b) => (
            <li key={b}>{b}</li>
          ))}
        </ul>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <button type="button" className="cara-btn cara-btn-primary" disabled={pending || blocked} onClick={submit}>
          {pending ? "Working…" : transfer ? "Record payment (invoice after verification)" : tenderSum > 0 ? `Take ${inr(tenderSum)} & issue invoice` : "Issue invoice"}
        </button>
        {!canIssue && <span className="cara-note">Your role can prepare the bill; someone who can issue invoices completes the sale.</span>}
        <Link href={`/billing/patients/${bill.leadId}`} className="text-sm underline">
          Patient&apos;s money page
        </Link>
      </div>
      {msg && <p className={msg.ok ? "text-sm text-success" : "text-sm text-danger"}>{msg.text}</p>}
      <p className="cara-note">
        Cash and a Successful card payment complete the sale at once. A UPI or bank transfer is recorded now and the invoice is issued once Accounts confirms
        it in the bank.
      </p>
    </div>
  );
}
