"use client";

// Package master editor (§3.4 PKG01): name, validity, cancellation terms, branches, and the
// components — each an item from the price master, a number of units and an allocated
// selling base per unit (tax-exclusive). The package's price is the sum of the
// allocations; each component is taxed at its own item's rate on the bill.
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  createPackageAction,
  savePackageDraftAction,
  publishPackageAction,
  discardPackageDraftAction,
} from "@/app/(dashboard)/billing/packages/actions";
import type { PackageFields } from "@/lib/billing/packageMaster";

export type ItemChoice = { id: string; code: string; name: string; kind: string; gstRate: string; price: string; priceMode: string };
type Branch = { id: string; name: string };

const inr = (v: number) => `₹${v.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function PackageEditor(props: {
  mode: "new" | "draft";
  packageId?: string;
  versionId?: string;
  initial?: PackageFields;
  items: ItemChoice[];
  branches: Branch[];
  problems?: string[];
}) {
  const router = useRouter();
  const [code, setCode] = useState("");
  const [f, setF] = useState<PackageFields>(props.initial ?? { name: "", description: "", validityDays: "180", cancellationTerms: "", branchIds: [], components: [] });
  const [reason, setReason] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const set = (patch: Partial<PackageFields>) => setF((x) => ({ ...x, ...patch }));
  const comps = f.components;
  const setComp = (i: number, patch: Partial<(typeof comps)[number]>) => set({ components: comps.map((c, j) => (j === i ? { ...c, ...patch } : c)) });

  const base = comps.reduce((s, c) => s + (Number(c.units) || 0) * (Number(c.allocatedUnitBase) || 0), 0);
  const gst = comps.reduce((s, c) => {
    const it = props.items.find((x) => x.id === c.itemId);
    return s + ((Number(c.units) || 0) * (Number(c.allocatedUnitBase) || 0) * Number(it?.gstRate ?? 0)) / 100;
  }, 0);
  const listValue = comps.reduce((s, c) => {
    const it = props.items.find((x) => x.id === c.itemId);
    if (!it) return s;
    const unitBase = it.priceMode === "inclusive" ? Number(it.price) / (1 + Number(it.gstRate) / 100) : Number(it.price);
    return s + (Number(c.units) || 0) * unitBase;
  }, 0);

  const go = (fn: () => Promise<{ ok: boolean; error?: string; info?: string; packageId?: string }>, after?: (r: { packageId?: string }) => void) => {
    setMsg(null);
    start(async () => {
      const r = await fn();
      setMsg({ ok: r.ok, text: r.ok ? (r.info ?? "Saved") : (r.error ?? "Could not save") });
      if (r.ok) {
        after?.(r);
        router.refresh();
      }
    });
  };

  return (
    <div className="space-y-5">
      <div className="grid gap-4 sm:grid-cols-2">
        {props.mode === "new" && (
          <label className="space-y-1">
            <span className="cara-label">Package code</span>
            <input className="cara-input font-mono" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="PRP-4" />
          </label>
        )}
        <label className="space-y-1">
          <span className="cara-label">Name</span>
          <input className="cara-input" value={f.name} onChange={(e) => set({ name: e.target.value })} placeholder="PRP — 4 sessions" />
        </label>
        <label className="space-y-1">
          <span className="cara-label">Valid for (days from the invoice)</span>
          <input className="cara-input w-32!" inputMode="numeric" value={String(f.validityDays ?? "")} onChange={(e) => set({ validityDays: e.target.value })} />
        </label>
        <label className="space-y-1 sm:col-span-2">
          <span className="cara-label">Description (optional)</span>
          <input className="cara-input" value={f.description ?? ""} onChange={(e) => set({ description: e.target.value })} />
        </label>
        <label className="space-y-1 sm:col-span-2">
          <span className="cara-label">Cancellation terms (shown to the patient; required to publish)</span>
          <textarea className="cara-textarea" rows={2} value={f.cancellationTerms ?? ""} onChange={(e) => set({ cancellationTerms: e.target.value })} />
        </label>
      </div>

      <div className="space-y-2">
        <div className="cara-label">What the package includes</div>
        <table className="cara-table">
          <thead>
            <tr>
              <th>Item</th>
              <th>Units</th>
              <th>Allocated price per unit (₹, before GST)</th>
              <th className="text-right">Line</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {comps.map((c, i) => {
              const it = props.items.find((x) => x.id === c.itemId);
              return (
                <tr key={i}>
                  <td>
                    <select className="cara-select" value={c.itemId} onChange={(e) => setComp(i, { itemId: e.target.value })}>
                      <option value="">— choose —</option>
                      {props.items.map((x) => (
                        <option key={x.id} value={x.id}>
                          {x.name} ({x.code}, {x.kind}, {x.gstRate}%)
                        </option>
                      ))}
                    </select>
                    {it && <div className="cara-note">List price ₹{Number(it.price).toLocaleString("en-IN")} {it.priceMode === "inclusive" ? "incl. GST" : "+ GST"}</div>}
                  </td>
                  <td>
                    <input className="cara-input w-20!" inputMode="numeric" value={String(c.units)} onChange={(e) => setComp(i, { units: e.target.value })} />
                  </td>
                  <td>
                    <input className="cara-input w-36!" inputMode="decimal" value={c.allocatedUnitBase} onChange={(e) => setComp(i, { allocatedUnitBase: e.target.value })} />
                    {Number(c.allocatedUnitBase) === 0 && it?.kind === "product" && <div className="cara-note">Included at no charge</div>}
                  </td>
                  <td className="text-right">{inr((Number(c.units) || 0) * (Number(c.allocatedUnitBase) || 0))}</td>
                  <td>
                    <button type="button" className="text-xs underline" onClick={() => set({ components: comps.filter((_, j) => j !== i) })}>
                      remove
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <button type="button" className="cara-btn" onClick={() => set({ components: [...comps, { itemId: "", units: "1", allocatedUnitBase: "" }] })}>
          Add component
        </button>
        <p className="text-sm">
          Package price {inr(base)} + GST about {inr(gst)} = <strong>{inr(base + gst)}</strong>
          {listValue > base + 0.005 && <span className="cara-note"> · {inr(listValue - base)} below the items&apos; list prices</span>}
        </p>
      </div>

      {props.branches.length > 1 && (
        <div className="space-y-1">
          <span className="cara-label">Sold at (none ticked = every branch)</span>
          <div className="flex flex-wrap gap-3">
            {props.branches.map((b) => (
              <label key={b.id} className="flex items-center gap-1.5 text-sm">
                <input
                  type="checkbox"
                  checked={f.branchIds?.includes(b.id) ?? false}
                  onChange={(e) => set({ branchIds: e.target.checked ? [...(f.branchIds ?? []), b.id] : (f.branchIds ?? []).filter((x) => x !== b.id) })}
                />
                {b.name}
              </label>
            ))}
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          className="cara-btn cara-btn-primary"
          disabled={pending}
          onClick={() =>
            props.mode === "new"
              ? go(() => createPackageAction(code, f), (r) => r.packageId && router.push(`/billing/packages/${r.packageId}`))
              : go(() => savePackageDraftAction(props.packageId!, props.versionId!, f))
          }
        >
          {props.mode === "new" ? "Create draft" : "Save draft"}
        </button>
        {msg && <span className={msg.ok ? "text-sm text-success" : "text-sm text-danger"}>{msg.text}</span>}
      </div>

      {props.mode === "draft" && (
        <div className="space-y-3 border-t border-black/10 pt-4 dark:border-white/10">
          {props.problems && props.problems.length > 0 ? (
            <div className="cara-callout cara-callout-warning">Can&apos;t publish yet: {props.problems.join("; ")}</div>
          ) : (
            <div className="flex flex-wrap items-end gap-3">
              <label className="min-w-[16rem] flex-1 space-y-1">
                <span className="cara-label">Reason (recorded)</span>
                <input className="cara-input" value={reason} onChange={(e) => setReason(e.target.value)} />
              </label>
              <button type="button" className="cara-btn cara-btn-primary" disabled={pending || !reason.trim()} onClick={() => go(() => publishPackageAction(props.packageId!, props.versionId!, reason))}>
                Publish
              </button>
            </div>
          )}
          <button
            type="button"
            className="cara-btn cara-btn-danger"
            disabled={pending}
            onClick={() => window.confirm("Discard this draft?") && go(() => discardPackageDraftAction(props.packageId!, props.versionId!))}
          >
            Discard draft
          </button>
        </div>
      )}
    </div>
  );
}
