"use client";

// Moving a patient's prepaid money or package sessions to another GSTIN (§3.4 PKG12), and
// Accounts' reviewed merge of a duplicate who holds money (ENO08) — both on the patient's
// money page. A request reserves the money at once but moves nothing; the source and
// destination each approve (two different people, neither the requester) with the
// arrangement recorded, and only then can Accounts carry it out.
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { requestTransferAction, approveTransferAction, rejectTransferAction, executeTransferAction, reviewMergeAction } from "@/app/(dashboard)/billing/exceptions/actions";

type Result = { ok: boolean; error?: string; info?: string };
const inr = (v: string | number) => `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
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

export type TransferRow = {
  id: string;
  kind: string;
  from: string;
  to: string;
  amount: string | null;
  units: number | null;
  reason: string;
  status: string;
  requestedBy: string | null;
  requestedById: string | null;
  sourceApprovedBy: string | null;
  sourceApprovedById: string | null;
  destApprovedBy: string | null;
  destApprovedById: string | null;
  arrangementRef: string | null;
};

type Entity = { id: string; code: string };
type RecordOpt = { recordId: string; entityId: string; date: string; available: string };
type ItemOpt = { itemId: string; entityId: string; label: string; available: number };

function RequestForm({ leadId, entities, records, items }: { leadId: string; entities: Entity[]; records: RecordOpt[]; items: ItemOpt[] }) {
  const { run, pending, note } = useRun();
  const fromOptions = entities.filter((e) => records.some((r) => r.entityId === e.id) || items.some((i) => i.entityId === e.id));
  const [kind, setKind] = useState<"money" | "sessions">(records.length ? "money" : "sessions");
  const [from, setFrom] = useState(fromOptions[0]?.id ?? "");
  const [to, setTo] = useState("");
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [itemId, setItemId] = useState("");
  const [units, setUnits] = useState("1");
  const [reason, setReason] = useState("");
  const [opKey, setOpKey] = useState(newKey);
  if (fromOptions.length === 0) return <p className="cara-note">Nothing free to transfer — no available prepaid money or unused sessions.</p>;
  const recs = records.filter((r) => r.entityId === from);
  const its = items.filter((i) => i.entityId === from);
  const total = recs.reduce((s, r) => s + (Number(amounts[r.recordId]) || 0), 0);
  const reset = () => (setAmounts({}), setReason(""), setItemId(""), setUnits("1"), setOpKey(newKey()));

  return (
    <div className="space-y-3 rounded border border-black/10 p-3 dark:border-white/10">
      <div className="flex flex-wrap items-end gap-2">
        <label className="space-y-1">
          <span className="cara-label">Transfer</span>
          <select className="cara-input w-40!" value={kind} onChange={(e) => setKind(e.target.value as "money" | "sessions")}>
            <option value="money">Prepaid money</option>
            <option value="sessions">Package sessions</option>
          </select>
        </label>
        <label className="space-y-1">
          <span className="cara-label">From GSTIN</span>
          <select className="cara-input w-40!" value={from} onChange={(e) => (setFrom(e.target.value), setAmounts({}), setItemId(""))}>
            {fromOptions.map((e) => (
              <option key={e.id} value={e.id}>
                {e.code}
              </option>
            ))}
          </select>
        </label>
        <label className="space-y-1">
          <span className="cara-label">To GSTIN</span>
          <select className="cara-input w-40!" value={to} onChange={(e) => setTo(e.target.value)}>
            <option value="">Choose…</option>
            {entities
              .filter((e) => e.id !== from)
              .map((e) => (
                <option key={e.id} value={e.id}>
                  {e.code}
                </option>
              ))}
          </select>
        </label>
      </div>
      {kind === "money" ? (
        recs.length === 0 ? (
          <p className="cara-note">No available prepaid money under this GSTIN.</p>
        ) : (
          <div className="space-y-1">
            {recs.map((r) => (
              <div key={r.recordId} className="flex flex-wrap items-center gap-2 text-sm">
                <span className="w-56">
                  Record {r.date} · {inr(r.available)} available
                </span>
                <input className="cara-input w-32!" inputMode="decimal" placeholder="₹" value={amounts[r.recordId] ?? ""} onChange={(e) => setAmounts({ ...amounts, [r.recordId]: e.target.value })} />
              </div>
            ))}
            {total > 0 && <div className="text-sm">Total {inr(total)} — reserved as soon as you request it</div>}
          </div>
        )
      ) : its.length === 0 ? (
        <p className="cara-note">No unused package sessions under this GSTIN.</p>
      ) : (
        <div className="flex flex-wrap items-end gap-2">
          <label className="space-y-1">
            <span className="cara-label">Package item</span>
            <select className="cara-input w-72!" value={itemId} onChange={(e) => setItemId(e.target.value)}>
              <option value="">Choose…</option>
              {its.map((i) => (
                <option key={i.itemId} value={i.itemId}>
                  {i.label} — {i.available} free
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1">
            <span className="cara-label">Sessions</span>
            <input className="cara-input w-20!" inputMode="numeric" value={units} onChange={(e) => setUnits(e.target.value)} />
          </label>
        </div>
      )}
      <label className="block space-y-1">
        <span className="cara-label">Why is it needed at the other GSTIN?</span>
        <input className="cara-input" value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      <button
        type="button"
        className="cara-btn cara-btn-primary"
        disabled={pending || !to || !reason.trim() || (kind === "money" ? total <= 0 : !itemId)}
        onClick={() =>
          run(
            () =>
              requestTransferAction({
                operationKey: opKey,
                leadId,
                kind,
                fromEntityId: from,
                toEntityId: to,
                selections: kind === "money" ? recs.filter((r) => Number(amounts[r.recordId]) > 0).map((r) => ({ recordId: r.recordId, amount: amounts[r.recordId] })) : undefined,
                packageItemId: kind === "sessions" ? itemId : null,
                units: kind === "sessions" ? Number(units) : null,
                reason,
              }),
            reset,
          )
        }
      >
        Request transfer
      </button>
      {note}
    </div>
  );
}

function Decide({ leadId, t, viewerId, canApprove, canExecute }: { leadId: string; t: TransferRow; viewerId: string | null; canApprove: boolean; canExecute: boolean }) {
  const { run, pending, note } = useRun();
  const [arr, setArr] = useState(t.arrangementRef ?? "");
  const [text, setText] = useState("");
  const mine = viewerId === t.requestedById;
  const approvedOther = (side: "source" | "destination") => (side === "source" ? t.destApprovedById : t.sourceApprovedById) === viewerId;
  const sides = (["source", "destination"] as const).filter((s) => !(s === "source" ? t.sourceApprovedById : t.destApprovedById));
  const last = sides.length === 1;
  return (
    <div className="space-y-2">
      {t.status === "requested" && canApprove && !mine && (
        <div className="flex flex-wrap items-end gap-2">
          <input className="cara-input w-56!" placeholder={last ? "Arrangement ref (required)" : "Arrangement ref"} value={arr} onChange={(e) => setArr(e.target.value)} />
          <input className="cara-input w-56!" placeholder="Note" value={text} onChange={(e) => setText(e.target.value)} />
          {sides
            .filter((s) => !approvedOther(s))
            .map((s) => (
              <button key={s} type="button" className="cara-btn" disabled={pending || (last && !arr.trim())} onClick={() => run(() => approveTransferAction(leadId, { id: t.id, side: s, arrangementRef: arr, note: text }))}>
                Approve for {s === "source" ? t.from : t.to}
              </button>
            ))}
          <button type="button" className="cara-btn" disabled={pending || !text.trim()} onClick={() => run(() => rejectTransferAction(leadId, t.id, text))}>
            Reject
          </button>
        </div>
      )}
      {t.status === "requested" && mine && <p className="cara-note">You raised this — two other people approve it.</p>}
      {t.status === "approved" && canExecute && (
        <button type="button" className="cara-btn cara-btn-primary" disabled={pending} onClick={() => window.confirm(`Move this to ${t.to} now? It can't be undone from here.`) && run(() => executeTransferAction(leadId, t.id))}>
          Carry out transfer
        </button>
      )}
      {note}
    </div>
  );
}

export function TransfersPanel(props: {
  leadId: string;
  entities: Entity[];
  records: RecordOpt[];
  items: ItemOpt[];
  transfers: TransferRow[];
  canRequest: boolean;
  canApprove: boolean;
  canExecute: boolean;
  viewerId: string | null;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div className="space-y-3">
      <p className="cara-note">
        Money and sessions are used only under the GSTIN they were paid under. To use them elsewhere, request a transfer: both
        entities approve, the arrangement is recorded, then Accounts moves exactly that amount once.
      </p>
      {props.transfers.map((t) => (
        <div key={t.id} className="space-y-1 border-t border-black/10 pt-2 dark:border-white/10">
          <div className="text-sm">
            <span className="cara-badge">{t.status}</span> {t.kind === "money" ? inr(t.amount ?? 0) : `${t.units} session(s)`} · {t.from} → {t.to}
            <span className="cara-note"> · {t.reason} · asked by {t.requestedBy ?? "—"}</span>
          </div>
          <div className="cara-note">
            {t.from}: {t.sourceApprovedBy ? `approved by ${t.sourceApprovedBy}` : "waiting"} · {t.to}: {t.destApprovedBy ? `approved by ${t.destApprovedBy}` : "waiting"}
            {t.arrangementRef && ` · arrangement ${t.arrangementRef}`}
          </div>
          <Decide leadId={props.leadId} t={t} viewerId={props.viewerId} canApprove={props.canApprove} canExecute={props.canExecute} />
        </div>
      ))}
      {props.canRequest &&
        (open ? (
          <RequestForm leadId={props.leadId} entities={props.entities} records={props.records} items={props.items} />
        ) : (
          <button type="button" className="cara-btn" onClick={() => setOpen(true)}>
            Request a transfer to another GSTIN
          </button>
        ))}
    </div>
  );
}

export function MergeReview({ duplicateId, originalName }: { duplicateId: string; originalName: string }) {
  const { run, pending, note } = useRun();
  const [reason, setReason] = useState("");
  const [attested, setAttested] = useState(false);
  return (
    <div className="space-y-2">
      <p className="cara-note">
        This record is marked as a duplicate of <strong>{originalName}</strong> but holds money, so it can&apos;t be merged on a phone
        match alone. If you have confirmed they are the same person, move all its billing records onto {originalName}. Balances
        and invoices travel unchanged.
      </p>
      <input className="cara-input" placeholder="How you confirmed it (e.g. ID checked at the desk)" value={reason} onChange={(e) => setReason(e.target.value)} />
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={attested} onChange={(e) => setAttested(e.target.checked)} /> I have checked these two records are the same person
      </label>
      <button type="button" className="cara-btn cara-btn-primary" disabled={pending || !attested || reason.trim().length < 10} onClick={() => run(() => reviewMergeAction(duplicateId, reason, attested))}>
        Move money to {originalName}
      </button>
      {note}
    </div>
  );
}
