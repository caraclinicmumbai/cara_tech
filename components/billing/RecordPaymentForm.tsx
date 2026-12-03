"use client";

// Take money at the desk (§3.4 PAY01–PAY03, PAY08). Each form instance carries a fresh
// idempotency key, so a double-click or a retried submit records ONE payment.
import { useState, useTransition, useRef } from "react";
import { useRouter } from "next/navigation";
import { recordPaymentAction, recordDeliveryOrderAction } from "@/app/(dashboard)/billing/actions";

type Branch = { id: string; name: string; entityCode: string | null };
type Partner = { id: string; name: string };

const newKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

export function RecordPaymentForm({
  leadId,
  patientName,
  branches,
  defaultBranchId,
  partners,
  today,
}: {
  leadId: string;
  patientName: string;
  branches: Branch[];
  defaultBranchId: string | null;
  partners: Partner[];
  today: string;
}) {
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);
  const [kind, setKind] = useState<"payment" | "emi">("payment");
  const [mode, setMode] = useState("cash");
  const [key, setKey] = useState(newKey);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const usable = branches.filter((b) => b.entityCode);

  function submit(fd: FormData) {
    setMsg(null);
    start(async () => {
      const r = kind === "payment" ? await recordPaymentAction(fd) : await recordDeliveryOrderAction(fd);
      setMsg({ ok: r.ok, text: r.ok ? (r.info ?? "Recorded") : (r.error ?? "Could not record") });
      if (r.ok) {
        formRef.current?.reset();
        setMode("cash");
        setKey(newKey()); // the next submission is a new payment
        router.refresh();
      }
    });
  }

  if (usable.length === 0) {
    return (
      <div className="cara-callout cara-callout-warning">
        No branch has a billing entity (GSTIN) yet, so no money can be recorded. An admin sets it under Billing entities.
      </div>
    );
  }

  return (
    <form ref={formRef} action={submit} className="space-y-4">
      <input type="hidden" name="leadId" value={leadId} />
      <input type="hidden" name="idempotencyKey" value={key} />
      <div className="flex gap-2">
        <button type="button" className={`cara-pill${kind === "payment" ? " on" : ""}`} onClick={() => setKind("payment")}>
          Payment
        </button>
        <button type="button" className={`cara-pill${kind === "emi" ? " on" : ""}`} onClick={() => setKind("emi")}>
          EMI (lender DO)
        </button>
      </div>

      <div className="grid gap-3 sm:grid-cols-3">
        <label className="space-y-1">
          <span className="cara-label">Collected at</span>
          <select name="branchId" className="cara-select" defaultValue={usable.find((b) => b.id === defaultBranchId)?.id ?? usable[0].id}>
            {usable.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name} ({b.entityCode})
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1">
          <span className="cara-label">What it&apos;s for</span>
          <select name="purpose" className="cara-select" defaultValue="advance">
            <option value="advance">Advance — goes to today&apos;s prepaid record</option>
            <option value="direct">Paying a bill directly</option>
          </select>
        </label>

        {kind === "payment" ? (
          <>
            <label className="space-y-1">
              <span className="cara-label">Mode</span>
              <select name="mode" className="cara-select" value={mode} onChange={(e) => setMode(e.target.value)}>
                <option value="cash">Cash</option>
                <option value="card_pos">Card (POS)</option>
                <option value="upi">UPI</option>
                <option value="bank_transfer">Bank transfer / net banking</option>
              </select>
            </label>
            <label className="space-y-1">
              <span className="cara-label">Amount (₹)</span>
              <input name="amount" className="cara-input" inputMode="decimal" required />
            </label>
            <label className="space-y-1">
              <span className="cara-label">{mode === "cash" || mode === "card_pos" ? "Payment date" : "Date the patient says they paid"}</span>
              <input name="businessDate" type="date" className="cara-input" defaultValue={today} max={today} />
            </label>
            {mode !== "cash" && (
              <label className="space-y-1">
                <span className="cara-label">{mode === "card_pos" ? "POS transaction reference" : "UTR / transaction reference"}</span>
                <input name="reference" className="cara-input font-mono" required />
              </label>
            )}
            {mode === "card_pos" && (
              <fieldset className="space-y-1">
                <span className="cara-label">The terminal showed</span>
                <div className="flex gap-4 pt-1 text-sm">
                  <label className="flex items-center gap-1.5">
                    <input type="radio" name="posResult" value="successful" required /> Successful
                  </label>
                  <label className="flex items-center gap-1.5">
                    <input type="radio" name="posResult" value="failed" /> Failed
                  </label>
                </div>
              </fieldset>
            )}
          </>
        ) : (
          <>
            <label className="space-y-1">
              <span className="cara-label">EMI partner</span>
              <select name="partnerId" className="cara-select" required>
                {partners.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="space-y-1">
              <span className="cara-label">DO number</span>
              <input name="doNumber" className="cara-input font-mono" required />
            </label>
            <label className="space-y-1">
              <span className="cara-label">DO date</span>
              <input name="doDate" type="date" className="cara-input" defaultValue={today} max={today} required />
            </label>
            <label className="space-y-1">
              <span className="cara-label">Financed amount (₹)</span>
              <input name="financedAmount" className="cara-input" inputMode="decimal" required />
            </label>
            <label className="space-y-1 sm:col-span-2">
              <span className="cara-label">Restrictions stated on the DO (if any)</span>
              <input name="useRestrictions" className="cara-input" />
            </label>
          </>
        )}

        <label className="space-y-1">
          <span className="cara-label">{kind === "emi" ? "Borrower" : "Paid by"}</span>
          <input name="payerName" className="cara-input" defaultValue={patientName} required />
        </label>
        {kind === "payment" && (
          <label className="space-y-1">
            <span className="cara-label">Relation to patient</span>
            <select name="payerRelation" className="cara-select" defaultValue="self">
              <option value="self">Self</option>
              <option value="parent">Parent</option>
              <option value="spouse">Spouse</option>
              <option value="child">Child</option>
              <option value="sibling">Sibling</option>
              <option value="other">Other</option>
            </select>
          </label>
        )}
        <label className="space-y-1">
          <span className="cara-label">{kind === "emi" ? "Delivery Order (PDF/image, required)" : "Slip / screenshot (optional)"}</span>
          <input name="attachment" type="file" accept="application/pdf,image/jpeg,image/png,image/webp" className="text-sm" required={kind === "emi"} />
        </label>
        {kind === "payment" && mode !== "cash" && mode !== "card_pos" && (
          <label className="space-y-1 sm:col-span-2">
            <span className="cara-label">Note for Accounts</span>
            <input name="evidenceNote" className="cara-input" placeholder="e.g. patient showed a screenshot" />
          </label>
        )}
        {kind === "emi" && (
          <label className="flex items-center gap-2 pt-6 text-sm">
            <input type="checkbox" name="revise" /> This replaces a pending DO (lender revision)
          </label>
        )}
      </div>

      {kind === "payment" && (mode === "upi" || mode === "bank_transfer") && (
        <p className="cara-note">
          Transfers are recorded as <strong>pending</strong>. They add nothing until Accounts finds the money in the clinic&apos;s
          bank account — a screenshot alone never counts.
        </p>
      )}
      {kind === "emi" && (
        <p className="cara-note">The DO covers nothing until someone with EMI verification checks it against the patient and amount.</p>
      )}

      <div className="flex items-center gap-3">
        <button type="submit" className="cara-btn cara-btn-primary" disabled={pending}>
          {pending ? "Recording…" : kind === "payment" ? "Record payment" : "Attach DO"}
        </button>
        {msg && <span className={msg.ok ? "text-sm text-success" : "text-sm text-danger"}>{msg.text}</span>}
      </div>
    </form>
  );
}
