"use client";

// Matching a bank deposit to the card / EMI payments it settles (§3.4 PAY13), closing an
// accounting period (G07), and putting unidentified money on the list (PAY15).
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { matchSettlementAction, lockPeriodAction, unidentifiedDepositAction } from "@/app/(dashboard)/billing/reconcile/actions";

type Result = { ok: boolean; error?: string; info?: string };
type Pending = { id: string; mode: string; amount: string; reference: string | null; businessDate: string; expected: string; overdue: boolean; patient: string; leadId: string; entityId: string; entityCode: string; branch: string };

const inr = (v: number | string) => `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const newKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

function useRun() {
  const router = useRouter();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<Result>, after?: () => void) => {
    setMsg(null);
    start(async () => {
      const r = await fn();
      setMsg({ ok: r.ok, text: r.ok ? (r.info ?? "Done") : (r.error ?? "Could not save") });
      if (r.ok) {
        after?.();
        router.refresh();
      }
    });
  };
  const note = msg && <span className={msg.ok ? "text-sm text-success" : "text-sm text-danger"}>{msg.text}</span>;
  return { run, pending, note };
}

export function MatchDeposit({ rows, today }: { rows: Pending[]; today: string }) {
  const { run, pending, note } = useRun();
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [bankDate, setBankDate] = useState(today);
  const [ref, setRef] = useState("");
  const [net, setNet] = useState("");
  const [fee, setFee] = useState("0");
  const [memo, setMemo] = useState("");
  const [opKey, setOpKey] = useState(newKey);
  const chosen = rows.filter((r) => sel.has(r.id));
  const gross = chosen.reduce((a, r) => a + Number(r.amount), 0);
  const gap = Math.round((gross - (Number(fee) || 0) - (Number(net) || 0)) * 100) / 100;
  const entity = chosen[0]?.entityId;
  const mixed = new Set(chosen.map((r) => r.entityId)).size > 1;

  return (
    <div className="space-y-4">
      {rows.length === 0 ? (
        <p className="cara-note">Nothing is waiting for the bank.</p>
      ) : (
        <table className="cara-table">
          <thead>
            <tr>
              <th />
              <th>Paid</th>
              <th>Patient</th>
              <th>Mode</th>
              <th>Reference</th>
              <th className="text-right">Amount</th>
              <th>Expected in bank</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id}>
                <td>
                  <input type="checkbox" checked={sel.has(r.id)} onChange={(e) => { const n = new Set(sel); if (e.target.checked) n.add(r.id); else n.delete(r.id); setSel(n); }} />
                </td>
                <td className="whitespace-nowrap">{r.businessDate}</td>
                <td>
                  {r.patient}
                  <div className="cara-note">
                    {r.branch} · {r.entityCode}
                  </div>
                </td>
                <td>{r.mode === "emi" ? "EMI (lender)" : "Card (POS)"}</td>
                <td className="font-mono text-xs">{r.reference}</td>
                <td className="text-right">{inr(r.amount)}</td>
                <td className={r.overdue ? "text-danger" : ""}>
                  {r.expected}
                  {r.overdue && " — overdue"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {chosen.length > 0 && (
        <div className="space-y-2 rounded border border-black/10 p-3 dark:border-white/10">
          <div className="text-sm">
            {chosen.length} payment(s) · patients paid <strong>{inr(gross)}</strong>
            {mixed && <span className="text-danger"> — choose payments under one GSTIN only</span>}
          </div>
          <div className="flex flex-wrap items-end gap-2">
            <label className="space-y-1">
              <span className="cara-label">Bank value date</span>
              <input type="date" className="cara-input w-40!" max={today} value={bankDate} onChange={(e) => setBankDate(e.target.value)} />
            </label>
            <label className="space-y-1">
              <span className="cara-label">Statement reference</span>
              <input className="cara-input w-48! font-mono" value={ref} onChange={(e) => setRef(e.target.value)} />
            </label>
            <label className="space-y-1">
              <span className="cara-label">Deposited (₹)</span>
              <input className="cara-input w-32!" inputMode="decimal" value={net} onChange={(e) => setNet(e.target.value)} />
            </label>
            <label className="space-y-1">
              <span className="cara-label">Provider fee (₹)</span>
              <input className="cara-input w-28!" inputMode="decimal" value={fee} onChange={(e) => setFee(e.target.value)} />
            </label>
            <label className="min-w-[12rem] flex-1 space-y-1">
              <span className="cara-label">Note</span>
              <input className="cara-input" value={memo} onChange={(e) => setMemo(e.target.value)} />
            </label>
          </div>
          {net && (
            <p className={`text-sm ${gap === 0 ? "text-success" : "text-danger"}`}>
              {gap === 0 ? "Payments − fee = deposit. Balanced." : `${inr(Math.abs(gap))} ${gap > 0 ? "short" : "over"} — matching will send it to Accounts review (never charged to the patient).`}
            </p>
          )}
          <button
            type="button"
            className="cara-btn cara-btn-primary"
            disabled={pending || mixed || !ref.trim() || !net}
            onClick={() =>
              run(
                () => matchSettlementAction({ operationKey: opKey, entityId: entity!, sourceIds: [...sel], bankDate, bankReference: ref, net, fee, note: memo }),
                () => (setSel(new Set()), setRef(""), setNet(""), setFee("0"), setMemo(""), setOpKey(newKey())),
              )
            }
          >
            Match deposit
          </button>
        </div>
      )}
      {note}
    </div>
  );
}

export function PeriodLock({ entities }: { entities: { id: string; code: string; lockedThrough: string | null }[] }) {
  const { run, pending, note } = useRun();
  const [dates, setDates] = useState<Record<string, string>>({});
  return (
    <div className="space-y-2">
      {entities.map((e) => (
        <div key={e.id} className="flex flex-wrap items-center gap-2 text-sm">
          <span className="w-32 font-mono">{e.code}</span>
          <span className="cara-note w-56">{e.lockedThrough ? `closed through ${e.lockedThrough}` : "nothing closed yet"}</span>
          <input type="date" className="cara-input w-40!" value={dates[e.id] ?? ""} onChange={(ev) => setDates({ ...dates, [e.id]: ev.target.value })} />
          <button
            type="button"
            className="cara-btn"
            disabled={pending || !dates[e.id]}
            onClick={() => window.confirm(`Close ${e.code}'s books through ${dates[e.id]}? A closed period can't be reopened.`) && run(() => lockPeriodAction(e.id, dates[e.id]))}
          >
            Close through this date
          </button>
        </div>
      ))}
      {note}
    </div>
  );
}

export function UnidentifiedDeposit({ today }: { today: string }) {
  const { run, pending, note } = useRun();
  const [f, setF] = useState({ amount: "", bankDate: today, bankReference: "", note: "" });
  return (
    <div className="flex flex-wrap items-end gap-2">
      <input className="cara-input w-32!" placeholder="Amount ₹" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} />
      <input type="date" className="cara-input w-40!" max={today} value={f.bankDate} onChange={(e) => setF({ ...f, bankDate: e.target.value })} />
      <input className="cara-input w-48! font-mono" placeholder="Statement reference" value={f.bankReference} onChange={(e) => setF({ ...f, bankReference: e.target.value })} />
      <input className="cara-input w-64!" placeholder="What the statement says" value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} />
      <button type="button" className="cara-btn" disabled={pending || !f.amount || !f.bankReference.trim()} onClick={() => run(() => unidentifiedDepositAction(f), () => setF({ amount: "", bankDate: today, bankReference: "", note: "" }))}>
        Add to the checking list
      </button>
      {note}
    </div>
  );
}
