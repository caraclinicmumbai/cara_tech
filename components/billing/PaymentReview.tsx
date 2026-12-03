"use client";

// Accounts' actions on one item (§3.4 PAY02, PAY08): verify a transfer against the bank
// (entering the date the bank shows it arrived), verify a Delivery Order against the
// document, or reject either with a reason.
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  verifyBankPaymentAction,
  rejectPaymentAction,
  verifyDeliveryOrderAction,
  rejectDeliveryOrderAction,
} from "@/app/(dashboard)/billing/actions";

function useRun() {
  const router = useRouter();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<{ ok: boolean; error?: string; info?: string }>) => {
    setMsg(null);
    start(async () => {
      const r = await fn();
      setMsg({ ok: r.ok, text: r.ok ? (r.info ?? "Done") : (r.error ?? "Could not save") });
      if (r.ok) router.refresh();
    });
  };
  const note = msg && <span className={msg.ok ? "text-xs text-success" : "text-xs text-danger"}>{msg.text}</span>;
  return { run, pending, note };
}

export function VerifyTransfer({ paymentId, leadId, claimedDate, today }: { paymentId: string; leadId: string; claimedDate: string; today: string }) {
  const { run, pending, note } = useRun();
  const [date, setDate] = useState(claimedDate);
  return (
    <div className="flex flex-wrap items-center gap-2">
      <label className="flex items-center gap-1 text-xs">
        In bank on
        <input type="date" className="cara-input w-36! py-1!" value={date} max={today} onChange={(e) => setDate(e.target.value)} />
      </label>
      <button type="button" className="cara-btn cara-btn-primary" disabled={pending} onClick={() => run(() => verifyBankPaymentAction({ paymentId, leadId, receivedDate: date }))}>
        Verified in bank
      </button>
      <button
        type="button"
        className="cara-btn"
        disabled={pending}
        onClick={() => {
          const reason = window.prompt("Why is this payment rejected? (e.g. not found in the bank)");
          if (reason?.trim()) run(() => rejectPaymentAction({ paymentId, leadId, reason }));
        }}
      >
        Reject
      </button>
      {note}
    </div>
  );
}

export function VerifyDo({ doId, leadId }: { doId: string; leadId: string }) {
  const { run, pending, note } = useRun();
  const [c, setC] = useState({ readable: false, patientMatches: false, amountMatches: false });
  const box = (k: keyof typeof c, label: string) => (
    <label className="flex items-center gap-1 text-xs">
      <input type="checkbox" checked={c[k]} onChange={(e) => setC({ ...c, [k]: e.target.checked })} /> {label}
    </label>
  );
  return (
    <div className="flex flex-wrap items-center gap-3">
      {box("readable", "Readable lender DO")}
      {box("patientMatches", "Patient matches")}
      {box("amountMatches", "Amount matches")}
      <button
        type="button"
        className="cara-btn cara-btn-primary"
        disabled={pending || !c.readable || !c.patientMatches || !c.amountMatches}
        onClick={() => run(() => verifyDeliveryOrderAction({ doId, leadId, checks: c }))}
      >
        Verify DO
      </button>
      <button
        type="button"
        className="cara-btn"
        disabled={pending}
        onClick={() => {
          const reason = window.prompt("Why is the DO rejected? (unreadable, patient or amount mismatch, cancelled …)");
          if (reason?.trim()) run(() => rejectDeliveryOrderAction({ doId, leadId, reason }));
        }}
      >
        Reject
      </button>
      {note}
    </div>
  );
}
