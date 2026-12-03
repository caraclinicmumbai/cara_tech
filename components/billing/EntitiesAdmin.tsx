"use client";

// Billing entities (one per GSTIN), which branch collects under which, and the EMI
// partners list (§3.4 ENO13, PKG12, PAY08).
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  saveEntityAction,
  setEntityActiveAction,
  setBranchEntityAction,
  addEmiPartnerAction,
  setEmiPartnerActiveAction,
} from "@/app/(dashboard)/billing/entities/actions";
import type { EntityInput } from "@/lib/billing/entities";

export type EntityRow = EntityInput & { id: string; stateName: string; active: boolean; branchNames: string[]; hasMoney: boolean };
type BranchRow = { id: string; name: string; entityId: string | null; hasMoney: boolean };
type PartnerRow = { id: string; code: string; name: string; active: boolean };

const EMPTY: EntityInput = { code: "", legalName: "", gstin: "", invoicePrefix: "", addressLine1: "", addressLine2: "", city: "", pincode: "" };

function useRun() {
  const router = useRouter();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<{ ok: boolean; error?: string; info?: string }>, after?: () => void) => {
    setMsg(null);
    start(async () => {
      const r = await fn();
      setMsg({ ok: r.ok, text: r.ok ? (r.info ?? "Saved") : (r.error ?? "Could not save") });
      if (r.ok) {
        after?.();
        router.refresh();
      }
    });
  };
  const note = msg && <span className={msg.ok ? "text-sm text-success" : "text-sm text-danger"}>{msg.text}</span>;
  return { run, pending, note };
}

function EntityForm({ initial, id, onDone, locked }: { initial: EntityInput; id: string | null; onDone: () => void; locked: boolean }) {
  const [f, setF] = useState(initial);
  const { run, pending, note } = useRun();
  const F = (k: keyof EntityInput, label: string, cls = "") => (
    <label className={`space-y-1 ${cls}`}>
      <span className="cara-label">{label}</span>
      <input
        className={`cara-input ${k === "gstin" || k === "code" || k === "invoicePrefix" ? "font-mono" : ""}`}
        value={f[k] ?? ""}
        disabled={locked && (k === "gstin" || k === "code")}
        onChange={(e) => setF({ ...f, [k]: k === "gstin" || k === "code" || k === "invoicePrefix" ? e.target.value.toUpperCase() : e.target.value })}
      />
    </label>
  );
  return (
    <div className="space-y-3">
      <div className="grid gap-3 sm:grid-cols-3">
        {F("code", "Code / invoice series (e.g. CHPL-MH)")}
        {F("gstin", "GSTIN")}
        {F("legalName", "Legal name")}
        {F("invoicePrefix", "Invoice prefix (≤5, e.g. MH)")}
        {F("addressLine1", "Address", "sm:col-span-2")}
        {F("addressLine2", "Address line 2")}
        {F("city", "City")}
        {F("pincode", "PIN code")}
      </div>
      {locked && <p className="cara-note">Money has been recorded under this GSTIN, so its GSTIN and code are fixed.</p>}
      <div className="flex items-center gap-3">
        <button type="button" className="cara-btn cara-btn-primary" disabled={pending} onClick={() => run(() => saveEntityAction(id, f), onDone)}>
          {id ? "Save" : "Add entity"}
        </button>
        <button type="button" className="cara-btn" onClick={onDone}>
          Cancel
        </button>
        {note}
      </div>
    </div>
  );
}

export function EntitiesAdmin({ entities, branches, partners }: { entities: EntityRow[]; branches: BranchRow[]; partners: PartnerRow[] }) {
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [pName, setPName] = useState("");
  const [pCode, setPCode] = useState("");
  const branchRun = useRun();
  const partnerRun = useRun();
  const entRun = useRun();

  return (
    <div className="space-y-6">
      <div className="cara-card space-y-4 p-5">
        <div className="flex items-center justify-between">
          <div className="cara-sec-hd">Billing entities (GSTINs)</div>
          {editing === null && (
            <button type="button" className="cara-btn" onClick={() => setEditing("new")}>
              Add entity
            </button>
          )}
        </div>
        <p className="cara-note">
          One per GSTIN. Prepaid money and sessions stay inside their entity: a branch under a different GSTIN can&apos;t use them
          without an approved transfer, even under the CARA name.
        </p>
        {editing === "new" && <EntityForm initial={EMPTY} id={null} locked={false} onDone={() => setEditing(null)} />}
        {entities.length === 0 && editing !== "new" && <p className="cara-note">No entities yet — add one before any branch can take money.</p>}
        {entities.map((e) =>
          editing === e.id ? (
            <EntityForm key={e.id} initial={e} id={e.id} locked={e.hasMoney} onDone={() => setEditing(null)} />
          ) : (
            <div key={e.id} className="flex flex-wrap items-start justify-between gap-3 border-t border-black/10 pt-3 dark:border-white/10">
              <div className="text-sm">
                <div>
                  <span className="font-mono font-semibold">{e.code}</span> · {e.legalName}{" "}
                  {!e.active && <span className="cara-badge">inactive</span>}
                </div>
                <div className="cara-note">
                  GSTIN <span className="font-mono">{e.gstin}</span> · {e.stateName} · invoices{" "}
                  {e.invoicePrefix ? <span className="font-mono">{e.invoicePrefix}/YYyy/00001</span> : <strong>no prefix yet — can&apos;t issue</strong>}
                  {e.city ? ` · ${e.city}` : ""}
                </div>
                <div className="cara-note">Branches: {e.branchNames.length ? e.branchNames.join(", ") : "none yet"}</div>
              </div>
              <div className="flex gap-2">
                <button type="button" className="cara-btn" onClick={() => setEditing(e.id)}>
                  Edit
                </button>
                <button type="button" className="cara-btn" disabled={entRun.pending} onClick={() => entRun.run(() => setEntityActiveAction(e.id, !e.active))}>
                  {e.active ? "Deactivate" : "Activate"}
                </button>
              </div>
            </div>
          ),
        )}
        {entRun.note}
      </div>

      <div className="cara-card space-y-3 p-5">
        <div className="cara-sec-hd">Which GSTIN each branch collects under</div>
        <table className="cara-table">
          <tbody>
            {branches.map((b) => (
              <tr key={b.id}>
                <td>{b.name}</td>
                <td>
                  <select
                    className="cara-select w-72!"
                    value={b.entityId ?? ""}
                    disabled={branchRun.pending || (b.hasMoney && !!b.entityId)}
                    onChange={(ev) => branchRun.run(() => setBranchEntityAction(b.id, ev.target.value || null))}
                  >
                    <option value="">— not set (can&apos;t take money) —</option>
                    {entities
                      .filter((e) => e.active || e.id === b.entityId)
                      .map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.code} — {e.gstin}
                        </option>
                      ))}
                  </select>
                  {b.hasMoney && b.entityId && <div className="cara-note">Fixed: this branch has collected money</div>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {branchRun.note}
      </div>

      <div className="cara-card space-y-3 p-5">
        <div className="cara-sec-hd">EMI partners</div>
        <ul className="space-y-1 text-sm">
          {partners.map((p) => (
            <li key={p.id} className="flex items-center gap-3">
              <span className={p.active ? "" : "line-through opacity-60"}>
                {p.name} <span className="cara-note font-mono">{p.code}</span>
              </span>
              <button type="button" className="cara-btn" disabled={partnerRun.pending} onClick={() => partnerRun.run(() => setEmiPartnerActiveAction(p.id, !p.active))}>
                {p.active ? "Deactivate" : "Activate"}
              </button>
            </li>
          ))}
        </ul>
        <div className="flex flex-wrap items-end gap-3">
          <label className="space-y-1">
            <span className="cara-label">Partner name</span>
            <input className="cara-input w-56!" value={pName} onChange={(e) => setPName(e.target.value)} />
          </label>
          <label className="space-y-1">
            <span className="cara-label">Code</span>
            <input className="cara-input w-32! font-mono" value={pCode} onChange={(e) => setPCode(e.target.value.toUpperCase())} />
          </label>
          <button
            type="button"
            className="cara-btn"
            disabled={partnerRun.pending || !pName.trim() || !pCode.trim()}
            onClick={() => partnerRun.run(() => addEmiPartnerAction(pName, pCode), () => (setPName(""), setPCode("")))}
          >
            Add partner
          </button>
          {partnerRun.note}
        </div>
      </div>
    </div>
  );
}
