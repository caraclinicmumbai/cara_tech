"use client";

// Hand many leads to one counsellor at once (§handover) — someone leaving, or rebalancing
// a team. Shown above the leads table to whoever holds `leads.handover.bulk` (managers and
// admin). Unlike access, this changes who OWNS the leads; their follow-ups move too.
import { useState, useTransition } from "react";
import { bulkHandoverAction } from "@/app/(dashboard)/leads/ownershipActions";

const inputCls = "rounded border border-black/15 bg-background px-2 py-1 text-sm dark:border-white/20";

export function BulkHandoverBar({
  count,
  reps,
  scopeLabel,
  target,
  onDone,
}: {
  count: number;
  reps: { id: string; label: string }[];
  scopeLabel: string;
  target: { leadIds: string[] } | { query: string };
  onDone: () => void;
}) {
  const [pending, startTransition] = useTransition();
  const [toRepId, setToRepId] = useState("");
  const [reason, setReason] = useState("");
  const leads = `${count.toLocaleString("en-IN")} lead${count === 1 ? "" : "s"}`;
  const who = reps.find((r) => r.id === toRepId)?.label ?? "";

  function run() {
    if (!window.confirm(`Hand over ${leads} to ${who}? They become the owner, and pending follow-ups move with each lead.`)) return;
    startTransition(async () => {
      const res = await bulkHandoverAction({ ...target, scopeLabel, toRepId, reason: reason || null });
      if (!res.ok) {
        window.alert(res.error ?? "Could not hand the leads over");
        return;
      }
      window.alert(
        `${res.moved} lead(s) handed over to ${res.toRepName}.` +
          (res.skipped ? ` ${res.skipped} already belonged to them.` : "") +
          (res.crossBranch ? ` ${res.crossBranch} were cross-branch.` : ""),
      );
      setReason("");
      onDone();
    });
  }

  return (
    <div className="flex flex-wrap items-center gap-2 rounded border border-black/10 px-2 py-1.5 dark:border-white/15">
      <span className="font-medium">Hand over {leads}</span>
      <select className={inputCls} value={toRepId} aria-label="New owner" onChange={(e) => setToRepId(e.target.value)}>
        <option value="">To counsellor…</option>
        {reps.map((r) => <option key={r.id} value={r.id}>{r.label}</option>)}
      </select>
      <input className={inputCls} placeholder="Reason (required if cross-branch)" value={reason} onChange={(e) => setReason(e.target.value)} />
      <button
        type="button"
        disabled={pending || !toRepId}
        onClick={run}
        className="rounded bg-foreground px-3 py-1 text-sm font-medium text-background disabled:opacity-50"
      >
        {pending ? "Working…" : "Hand over"}
      </button>
    </div>
  );
}
