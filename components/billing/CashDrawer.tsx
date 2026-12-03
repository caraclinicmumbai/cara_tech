"use client";

// A branch cash drawer (§3.4 PAY14): open with a float, record cash leaving or added, close
// with the count. The variance is recorded as it is and reviewed by someone else.
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { openShiftAction, cashMovementAction, closeShiftAction, reviewShiftAction } from "@/app/(dashboard)/billing/reconcile/actions";
import type { ShiftFigures } from "@/lib/billing/cash";

type Result = { ok: boolean; error?: string; info?: string };
const inr = (v: string | number) => `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const KINDS: [string, string][] = [
  ["safe_drop", "Moved to the safe"],
  ["bank_deposit", "Deposited in the bank"],
  ["handover", "Handed over"],
  ["float_add", "Float added"],
];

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

export function OpenShift({ branchId }: { branchId: string }) {
  const { run, pending, note } = useRun();
  const [float, setFloat] = useState("");
  return (
    <div className="flex flex-wrap items-end gap-2">
      <label className="space-y-1">
        <span className="cara-label">Opening float (₹)</span>
        <input className="cara-input w-36!" inputMode="decimal" value={float} onChange={(e) => setFloat(e.target.value)} />
      </label>
      <button type="button" className="cara-btn cara-btn-primary" disabled={pending || float === ""} onClick={() => run(() => openShiftAction(branchId, float))}>
        Open the drawer
      </button>
      {note}
    </div>
  );
}

export function RunningShift({ shiftId, figures }: { shiftId: string; figures: ShiftFigures }) {
  const { run, pending, note } = useRun();
  const [kind, setKind] = useState("safe_drop");
  const [amount, setAmount] = useState("");
  const [memo, setMemo] = useState("");
  const [counted, setCounted] = useState("");
  const [closeNote, setCloseNote] = useState("");
  const variance = counted === "" ? null : Math.round((Number(counted) - Number(figures.expected)) * 100) / 100;
  const row = (label: string, v: string, sign: "+" | "−" | "") => (
    <div className="flex justify-between">
      <span>{label}</span>
      <span>
        {sign} {inr(v)}
      </span>
    </div>
  );
  return (
    <div className="space-y-4">
      <div className="max-w-md space-y-1 text-sm">
        {row("Opening float", figures.openingFloat, "")}
        {Number(figures.floatAdded) > 0 && row("Float added", figures.floatAdded, "+")}
        {row(`Cash collected (${figures.collections} payment${figures.collections === 1 ? "" : "s"})`, figures.cashIn, "+")}
        {Number(figures.cashRefunds) > 0 && row("Cash refunds paid", figures.cashRefunds, "−")}
        {Number(figures.drops) > 0 && row("Moved to the safe", figures.drops, "−")}
        {Number(figures.deposits) > 0 && row("Deposited in the bank", figures.deposits, "−")}
        {Number(figures.handovers) > 0 && row("Handed over", figures.handovers, "−")}
        <div className="flex justify-between border-t border-black/10 pt-1 font-semibold dark:border-white/10">
          <span>Should be in the drawer</span>
          <span>{inr(figures.expected)}</span>
        </div>
        <p className="cara-note">Bills paid from prepaid money move no cash and aren&apos;t counted here.</p>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <select className="cara-select w-52!" value={kind} onChange={(e) => setKind(e.target.value)}>
          {KINDS.map(([k, l]) => (
            <option key={k} value={k}>
              {l}
            </option>
          ))}
        </select>
        <input className="cara-input w-32!" placeholder="₹" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
        <input className="cara-input w-56!" placeholder="Note" value={memo} onChange={(e) => setMemo(e.target.value)} />
        <button type="button" className="cara-btn" disabled={pending || !amount} onClick={() => run(() => cashMovementAction(shiftId, kind, amount, memo), () => (setAmount(""), setMemo("")))}>
          Record
        </button>
      </div>
      <div className="space-y-2 rounded border border-black/10 p-3 dark:border-white/10">
        <div className="text-sm font-medium">Close the drawer</div>
        <div className="flex flex-wrap items-end gap-2">
          <label className="space-y-1">
            <span className="cara-label">Counted cash (₹)</span>
            <input className="cara-input w-36!" inputMode="decimal" value={counted} onChange={(e) => setCounted(e.target.value)} />
          </label>
          <input className="cara-input w-72!" placeholder={variance ? "Why it doesn't balance (required)" : "Note (optional)"} value={closeNote} onChange={(e) => setCloseNote(e.target.value)} />
          <button type="button" className="cara-btn cara-btn-primary" disabled={pending || counted === ""} onClick={() => run(() => closeShiftAction(shiftId, counted, closeNote))}>
            Close
          </button>
        </div>
        {variance !== null && (
          <p className={`text-sm ${variance === 0 ? "text-success" : "text-danger"}`}>
            {variance === 0 ? "Balances." : `${inr(Math.abs(variance))} ${variance < 0 ? "short" : "over"} — record it honestly; payments are never changed to make it balance.`}
          </p>
        )}
      </div>
      {note}
    </div>
  );
}

export function ReviewShift({ shiftId }: { shiftId: string }) {
  const { run, pending, note } = useRun();
  const [memo, setMemo] = useState("");
  return (
    <span className="flex flex-wrap items-center gap-2">
      <input className="cara-input w-64!" placeholder="Review note" value={memo} onChange={(e) => setMemo(e.target.value)} />
      <button type="button" className="cara-btn" disabled={pending || !memo.trim()} onClick={() => run(() => reviewShiftAction(shiftId, memo))}>
        Mark reviewed
      </button>
      {note}
    </span>
  );
}
