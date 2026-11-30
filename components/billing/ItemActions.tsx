"use client";

// The deliberate steps on an item (§3.4 BIL02): open a new draft, publish it from a date
// with a reason, discard it, retire the item, set a branch's own price. Each asks for the
// reason the audit trail needs; nothing here edits a published version.
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  openDraftAction,
  publishAction,
  discardDraftAction,
  retireAction,
  setBranchPriceAction,
} from "@/app/(dashboard)/billing/items/actions";

type Result = { ok: boolean; error?: string; info?: string };

function useAction() {
  const router = useRouter();
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<Result>, after?: () => void) => {
    setMsg(null);
    start(async () => {
      const r = await fn();
      if (r.ok) {
        setMsg(r.info ? { kind: "ok", text: r.info } : null);
        after?.();
        router.refresh();
      } else setMsg({ kind: "err", text: r.error ?? "Could not save" });
    });
  };
  const note = msg && <span className={msg.kind === "ok" ? "text-sm text-success" : "text-sm text-danger"}>{msg.text}</span>;
  return { run, pending, note };
}

export function OpenDraftButton({ itemId }: { itemId: string }) {
  const { run, pending, note } = useAction();
  return (
    <span className="flex items-center gap-2">
      <button type="button" className="cara-btn" disabled={pending} onClick={() => run(() => openDraftAction(itemId))}>
        Change terms (new version)
      </button>
      {note}
    </span>
  );
}

export function PublishPanel({ itemId, versionId, blockers }: { itemId: string; versionId: string; blockers: string[] }) {
  const { run, pending, note } = useAction();
  const [reason, setReason] = useState("");
  const [from, setFrom] = useState("");
  return (
    <div className="space-y-3">
      {blockers.length > 0 ? (
        <div className="cara-callout cara-callout-warning">
          Can&apos;t publish yet — complete: {blockers.join("; ")}
        </div>
      ) : (
        <div className="flex flex-wrap items-end gap-3">
          <label className="space-y-1">
            <span className="cara-label">Effective from (blank = now)</span>
            <input type="date" className="cara-input w-44!" value={from} onChange={(e) => setFrom(e.target.value)} />
          </label>
          <label className="min-w-[16rem] flex-1 space-y-1">
            <span className="cara-label">Reason (recorded)</span>
            <input className="cara-input" value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Approved price list Nov 2026" />
          </label>
          <button
            type="button"
            className="cara-btn cara-btn-primary"
            disabled={pending || !reason.trim()}
            onClick={() => run(() => publishAction({ itemId, versionId, effectiveFrom: from, reason }), () => setReason(""))}
          >
            Publish
          </button>
        </div>
      )}
      <div className="flex items-center gap-3">
        <button
          type="button"
          className="cara-btn cara-btn-danger"
          disabled={pending}
          onClick={() => {
            if (window.confirm("Discard this draft? The published terms stay as they are.")) run(() => discardDraftAction(itemId, versionId));
          }}
        >
          Discard draft
        </button>
        {note}
      </div>
    </div>
  );
}

export function RetireButton({ itemId }: { itemId: string }) {
  const { run, pending, note } = useAction();
  return (
    <span className="flex items-center gap-2">
      <button
        type="button"
        className="cara-btn cara-btn-danger"
        disabled={pending}
        onClick={() => {
          const reason = window.prompt("Why is this item no longer sold? (recorded)");
          if (reason?.trim()) run(() => retireAction(itemId, reason));
        }}
      >
        Stop selling
      </button>
      {note}
    </span>
  );
}

export function BranchPriceForm({ itemId, branches }: { itemId: string; branches: { id: string; name: string; price: string | null }[] }) {
  const { run, pending, note } = useAction();
  const [branchId, setBranchId] = useState(branches[0]?.id ?? "");
  const [price, setPrice] = useState("");
  const [reason, setReason] = useState("");
  if (branches.length === 0) return null;
  return (
    <div className="flex flex-wrap items-end gap-3">
      <label className="space-y-1">
        <span className="cara-label">Branch</span>
        <select className="cara-select w-48!" value={branchId} onChange={(e) => setBranchId(e.target.value)}>
          {branches.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
      </label>
      <label className="space-y-1">
        <span className="cara-label">Price ₹ (blank = use central)</span>
        <input className="cara-input w-36!" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} />
      </label>
      <label className="min-w-[14rem] flex-1 space-y-1">
        <span className="cara-label">Reason (recorded)</span>
        <input className="cara-input" value={reason} onChange={(e) => setReason(e.target.value)} />
      </label>
      <button
        type="button"
        className="cara-btn"
        disabled={pending || !reason.trim()}
        onClick={() => run(() => setBranchPriceAction({ itemId, branchId, price, reason }), () => (setPrice(""), setReason("")))}
      >
        Save branch price
      </button>
      {note}
    </div>
  );
}
