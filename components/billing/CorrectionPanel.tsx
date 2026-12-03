"use client";

// Cancelling and replacing an issued invoice (§3.4 INV11) from the invoice page. There is
// no edit and no invoice refund here — only: request a cancellation, an independent
// decision, and a replacement bill paid first from the held money.
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { requestCancellationAction, decideCancellationAction, createReplacementAction } from "@/app/(dashboard)/billing/exceptions/actions";
import type { CorrectionView } from "@/lib/billing/corrections";

type Result = { ok: boolean; error?: string; info?: string; data?: unknown };
const inr = (v: string) => `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function useRun() {
  const router = useRouter();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<Result>, after?: (r: Result) => void) => {
    setMsg(null);
    start(async () => {
      const r = await fn();
      setMsg({ ok: r.ok, text: r.ok ? (r.info ?? "Done") : (r.error ?? "Could not save") });
      if (r.ok) {
        after?.(r);
        router.refresh();
      }
    });
  };
  const note = msg && <span className={msg.ok ? "text-sm text-success" : "text-sm text-danger"}>{msg.text}</span>;
  return { run, pending, note };
}

export function CorrectionPanel({
  invoiceId,
  status,
  corrections,
  canRequest,
  canApprove,
  canBill,
  viewerId,
}: {
  invoiceId: string;
  status: string;
  corrections: CorrectionView[];
  canRequest: boolean;
  canApprove: boolean;
  canBill: boolean;
  viewerId: string | null;
}) {
  const router = useRouter();
  const { run, pending, note } = useRun();
  const [reason, setReason] = useState("");
  const [evidence, setEvidence] = useState("");
  const [decision, setDecision] = useState({ note: "", ref: "", reviewed: false });
  const open = corrections.find((c) => c.status === "requested" || c.status === "approved");

  return (
    <div className="space-y-3">
      {corrections.map((c) => (
        <div key={c.id} className="space-y-1 rounded border border-black/10 p-3 text-sm dark:border-white/10">
          <div>
            <strong>{c.status === "requested" ? "Cancellation requested" : c.status === "approved" ? "Cancelled — waiting for the replacement" : c.status === "reissued" ? "Cancelled and replaced" : "Cancellation rejected"}</strong>{" "}
            <span className="cara-note">
              — by {c.requestedBy}: {c.reason}
              {c.evidence ? ` (evidence: ${c.evidence})` : ""}
            </span>
          </div>
          {c.decidedBy && (
            <div className="cara-note">
              Decided by {c.decidedBy}: {c.decisionNote}
              {c.externalTaxRef && ` · statutory adjustment ref ${c.externalTaxRef}`}
            </div>
          )}
          {(c.status === "approved" || c.status === "reissued") && <div className="cara-note">Held for the replacement: {inr(c.held)}</div>}
          {c.replacement && (
            <div>
              Replacement invoice{" "}
              <a href={`/billing/invoices/${c.replacement.id}`} className="font-mono underline">
                {c.replacement.number}
              </a>
              {c.residual && Number(c.residual) > 0 && <span className="text-danger"> · {inr(c.residual)} left restricted for Accounts</span>}
            </div>
          )}
          {c.status === "requested" && canApprove && viewerId !== c.requestedById && (
            <div className="space-y-2 pt-2">
              <div className="flex flex-wrap gap-2">
                <input className="cara-input w-64!" placeholder="Accounts' statutory adjustment reference" value={decision.ref} onChange={(e) => setDecision({ ...decision, ref: e.target.value })} />
                <input className="cara-input w-80!" placeholder="Decision note (required)" value={decision.note} onChange={(e) => setDecision({ ...decision, note: e.target.value })} />
              </div>
              <label className="flex items-center gap-2">
                <input type="checkbox" checked={decision.reviewed} onChange={(e) => setDecision({ ...decision, reviewed: e.target.checked })} />I reviewed what was delivered on this invoice (sessions, goods), the money and the tax period.
              </label>
              <div className="flex gap-2">
                <button
                  type="button"
                  className="cara-btn cara-btn-danger"
                  disabled={pending || !decision.note.trim()}
                  onClick={() => run(() => decideCancellationAction(invoiceId, { correctionId: c.id, approve: true, note: decision.note, externalTaxRef: decision.ref, deliveryReviewed: decision.reviewed }))}
                >
                  Approve cancellation
                </button>
                <button type="button" className="cara-btn" disabled={pending || !decision.note.trim()} onClick={() => run(() => decideCancellationAction(invoiceId, { correctionId: c.id, approve: false, note: decision.note, externalTaxRef: "", deliveryReviewed: false }))}>
                  Reject
                </button>
              </div>
            </div>
          )}
          {c.status === "requested" && (!canApprove || viewerId === c.requestedById) && <div className="cara-note">Waiting for an approver other than the requester.</div>}
          {c.status === "approved" && canBill && (
            <button
              type="button"
              className="cara-btn cara-btn-primary"
              disabled={pending}
              onClick={() =>
                c.replacementBillId
                  ? router.push(`/billing/bills/${c.replacementBillId}`)
                  : run(() => createReplacementAction(invoiceId, c.id), (r) => {
                      const id = (r.data as { previewId?: string } | undefined)?.previewId;
                      if (id) router.push(`/billing/bills/${id}`);
                    })
              }
            >
              {c.replacementBillId ? "Continue the replacement bill" : "Prepare the replacement bill"}
            </button>
          )}
        </div>
      ))}
      {status === "issued" && !open && canRequest && (
        <div className="space-y-2">
          <p className="cara-note">
            An issued invoice is never edited. If it&apos;s wrong, request its cancellation: once someone else approves, the original stays on
            record as Cancelled and a corrected replacement gets a new number, paid from the same money.
          </p>
          <div className="flex flex-wrap gap-2">
            <input className="cara-input w-80!" placeholder="What is wrong (required)" value={reason} onChange={(e) => setReason(e.target.value)} />
            <input className="cara-input w-72!" placeholder="Evidence (optional)" value={evidence} onChange={(e) => setEvidence(e.target.value)} />
            <button type="button" className="cara-btn" disabled={pending || !reason.trim()} onClick={() => run(() => requestCancellationAction(invoiceId, reason, evidence), () => (setReason(""), setEvidence("")))}>
              Request cancellation
            </button>
          </div>
        </div>
      )}
      {note}
    </div>
  );
}
