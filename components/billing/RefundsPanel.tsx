"use client";

// Refunds of unused money, bank reversals and moving an overpayment into prepaid (§3.4
// PAY09–PAY12), on a patient's money page. Only unused money is ever offered for a refund —
// money that paid an invoice simply isn't in the list.
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  requestRefundAction,
  decideRefundAction,
  refundOutcomeAction,
  cancelRefundAction,
  reversePaymentAction,
  reclassifyAction,
} from "@/app/(dashboard)/billing/exceptions/actions";

type Result = { ok: boolean; error?: string; info?: string };
const inr = (v: string | number) => `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const newKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
const METHOD: Record<string, string> = { cash: "Cash", bank_transfer: "Bank transfer", upi: "UPI", card_reversal: "Card reversal" };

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

export type RefundRow = {
  id: string;
  amount: string;
  method: string;
  beneficiaryName: string;
  beneficiaryDetail: string | null;
  reason: string;
  status: string;
  requestedBy: string | null;
  requestedById: string | null;
  decidedBy: string | null;
  decisionNote: string | null;
  providerRef: string | null;
  outcomeNote: string | null;
};

export function RefundsPanel(props: {
  leadId: string;
  entities: { id: string; code: string; prepaid: { recordId: string; date: string; available: string }[]; direct: { portionId: string; label: string; available: string }[] }[];
  refunds: RefundRow[];
  patientName: string;
  branches: { id: string; name: string }[];
  defaultBranchId: string | null;
  canRequest: boolean;
  canApprove: boolean;
  canExecute: boolean;
  viewerId: string | null;
}) {
  const { run, pending, note } = useRun();
  const [entityId, setEntityId] = useState(props.entities[0]?.id ?? "");
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [method, setMethod] = useState("cash");
  const [benef, setBenef] = useState(props.patientName);
  const [detail, setDetail] = useState("");
  const [reason, setReason] = useState("");
  const [branchId, setBranchId] = useState(props.defaultBranchId ?? props.branches[0]?.id ?? "");
  const [opKey, setOpKey] = useState(newKey);
  const ent = props.entities.find((e) => e.id === entityId);
  const total = Object.values(amounts).reduce((s, v) => s + (Number(v) || 0), 0);

  return (
    <div className="space-y-4">
      {props.refunds.map((r) => (
        <RefundItem key={r.id} r={r} leadId={props.leadId} canApprove={props.canApprove} canExecute={props.canExecute} canRequest={props.canRequest} viewerId={props.viewerId} />
      ))}
      {props.canRequest && ent && (ent.prepaid.length > 0 || ent.direct.length > 0) && (
        <div className="space-y-2 rounded border border-black/10 p-3 dark:border-white/10">
          <div className="text-sm font-medium">Request a refund of unused money</div>
          {props.entities.length > 1 && (
            <select className="cara-select w-56!" value={entityId} onChange={(e) => (setEntityId(e.target.value), setAmounts({}))}>
              {props.entities.map((e) => (
                <option key={e.id} value={e.id}>
                  {e.code}
                </option>
              ))}
            </select>
          )}
          <table className="cara-table">
            <tbody>
              {ent.prepaid.map((p) => (
                <tr key={p.recordId}>
                  <td>Prepaid record {p.date}</td>
                  <td className="text-right">{inr(p.available)} unused</td>
                  <td>
                    <input className="cara-input w-32!" value={amounts[`p:${p.recordId}`] ?? ""} onChange={(e) => setAmounts({ ...amounts, [`p:${p.recordId}`]: e.target.value })} />
                  </td>
                </tr>
              ))}
              {ent.direct.map((d) => (
                <tr key={d.portionId}>
                  <td>Bill payment {d.label}</td>
                  <td className="text-right">{inr(d.available)} never used</td>
                  <td>
                    <input className="cara-input w-32!" value={amounts[`d:${d.portionId}`] ?? ""} onChange={(e) => setAmounts({ ...amounts, [`d:${d.portionId}`]: e.target.value })} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="flex flex-wrap gap-2">
            <select className="cara-select w-44!" value={method} onChange={(e) => setMethod(e.target.value)}>
              {Object.entries(METHOD).map(([k, v]) => (
                <option key={k} value={k}>
                  {v}
                </option>
              ))}
            </select>
            <input className="cara-input w-56!" placeholder="Paid to (name)" value={benef} onChange={(e) => setBenef(e.target.value)} />
            {method !== "cash" && <input className="cara-input w-64!" placeholder="Account / UPI / card (verified)" value={detail} onChange={(e) => setDetail(e.target.value)} />}
            {method === "cash" && (
              <select className="cara-select w-52!" value={branchId} onChange={(e) => setBranchId(e.target.value)} title="Whose cash drawer pays it">
                {props.branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    Paid from {b.name}
                  </option>
                ))}
              </select>
            )}
            <input className="cara-input w-72!" placeholder="Reason (required)" value={reason} onChange={(e) => setReason(e.target.value)} />
          </div>
          <button
            type="button"
            className="cara-btn"
            disabled={pending || total <= 0 || !reason.trim()}
            onClick={() =>
              run(
                () =>
                  requestRefundAction(props.leadId, {
                    operationKey: opKey,
                    entityId,
                    method,
                    beneficiaryName: benef,
                    beneficiaryDetail: detail,
                    reason,
                    branchId: method === "cash" ? branchId : null,
                    choices: Object.entries(amounts)
                      .filter(([, v]) => Number(v) > 0)
                      .map(([k, amount]) => (k.startsWith("p:") ? { kind: "prepaid" as const, recordId: k.slice(2), amount } : { kind: "direct" as const, portionId: k.slice(2), amount })),
                  }),
                () => (setAmounts({}), setReason(""), setOpKey(newKey())),
              )
            }
          >
            Request refund of {inr(total)}
          </button>
          <p className="cara-note">Money that paid an invoice can&apos;t be refunded here — a wrong invoice is cancelled and replaced instead.</p>
        </div>
      )}
      {note}
    </div>
  );
}

function RefundItem({ r, leadId, canApprove, canExecute, canRequest, viewerId }: { r: RefundRow; leadId: string; canApprove: boolean; canExecute: boolean; canRequest: boolean; viewerId: string | null }) {
  const { run, pending, note } = useRun();
  const [ref, setRef] = useState(r.providerRef ?? "");
  const ask = (q: string) => window.prompt(q)?.trim();
  return (
    <div className="space-y-1 text-sm">
      <div>
        <span className="cara-badge">{r.status}</span> Refund <strong>{inr(r.amount)}</strong> by {METHOD[r.method]} to {r.beneficiaryName}
        {r.beneficiaryDetail ? ` (${r.beneficiaryDetail})` : ""} <span className="cara-note">— {r.reason}; asked by {r.requestedBy}</span>
        {r.decidedBy && <span className="cara-note"> · decided by {r.decidedBy}: {r.decisionNote}</span>}
        {r.providerRef && <span className="cara-note"> · ref {r.providerRef}</span>}
        {r.outcomeNote && <span className="cara-note"> · {r.outcomeNote}</span>}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {r.status === "requested" && canApprove && viewerId !== r.requestedById && (
          <>
            <button type="button" className="cara-btn" disabled={pending} onClick={() => { const n = ask("Approval note"); if (n) run(() => decideRefundAction(leadId, r.id, true, n)); }}>
              Approve
            </button>
            <button type="button" className="cara-btn" disabled={pending} onClick={() => { const n = ask("Why is it rejected?"); if (n) run(() => decideRefundAction(leadId, r.id, false, n)); }}>
              Reject
            </button>
          </>
        )}
        {(r.status === "approved" || r.status === "processing") && canExecute && (
          <>
            <input className="cara-input w-48!" placeholder="Bank / UPI / provider ref" value={ref} onChange={(e) => setRef(e.target.value)} />
            {r.status === "approved" && (
              <button type="button" className="cara-btn" disabled={pending} onClick={() => run(() => refundOutcomeAction(leadId, r.id, "processing", ref, "sent"))}>
                Sent — awaiting outcome
              </button>
            )}
            <button type="button" className="cara-btn cara-btn-primary" disabled={pending} onClick={() => run(() => refundOutcomeAction(leadId, r.id, "succeeded", ref, ""))}>
              Paid out
            </button>
            <button type="button" className="cara-btn" disabled={pending} onClick={() => { const n = ask("What failed?"); if (n) run(() => refundOutcomeAction(leadId, r.id, "failed", ref, n)); }}>
              Failed
            </button>
          </>
        )}
        {(r.status === "requested" || r.status === "approved") && canRequest && (
          <button type="button" className="text-xs underline" disabled={pending} onClick={() => { const n = ask("Why withdraw it?"); if (n) run(() => cancelRefundAction(leadId, r.id, n)); }}>
            withdraw
          </button>
        )}
        {note}
      </div>
    </div>
  );
}

/// Accounts: the bank/provider took this payment back (PAY12).
export function ReversePaymentButton({ leadId, sourceId }: { leadId: string; sourceId: string }) {
  const { run, pending, note } = useRun();
  return (
    <span>
      <button
        type="button"
        className="text-xs underline"
        disabled={pending}
        onClick={() => {
          const reason = window.prompt("What happened? (chargeback, transfer recalled, DO repudiated …)")?.trim();
          if (!reason) return;
          const amount = window.prompt("Amount reversed (blank = the whole payment)")?.trim() ?? "";
          run(() => reversePaymentAction(leadId, sourceId, amount, reason));
        }}
      >
        bank reversed
      </button>{" "}
      {note}
    </span>
  );
}

/// Accounts: move the unused part of a bill payment into prepaid (PAY09).
export function ReclassifyButton({ leadId, portionId, available }: { leadId: string; portionId: string; available: string }) {
  const { run, pending, note } = useRun();
  return (
    <span>
      <button
        type="button"
        className="text-xs underline"
        disabled={pending}
        onClick={() => {
          const reason = window.prompt(`Move ${inr(available)} into prepaid — why? (e.g. paid more than the bill)`)?.trim();
          if (reason) run(() => reclassifyAction(leadId, portionId, available, reason));
        }}
      >
        move to prepaid
      </button>{" "}
      {note}
    </span>
  );
}
