"use client";

// Edit an item's terms (§3.4 BIL01): creates a new item with its first draft, or saves an
// open draft. Publishing is a separate, deliberate step on the item page — saving never
// changes what is billed.
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createItemAction, saveDraftAction } from "@/app/(dashboard)/billing/items/actions";
import type { VersionFields } from "@/lib/billing/items";

type Branch = { id: string; name: string };

const GST_RATES = ["0", "0.1", "0.25", "1", "1.5", "3", "5", "6", "7.5", "12", "18", "28", "40"];

export function ItemVersionForm(props: {
  mode: "new" | "draft";
  itemId?: string;
  versionId?: string;
  code?: string;
  kind?: string;
  initial?: VersionFields;
  branches: Branch[];
}) {
  const router = useRouter();
  const [code, setCode] = useState(props.code ?? "");
  const [kind, setKind] = useState(props.kind ?? "service");
  const [f, setF] = useState<VersionFields>(
    props.initial ?? {
      name: "",
      category: "",
      unit: "session",
      surgeryCategory: null,
      hsnSac: "",
      gstRate: "",
      zeroRateReference: "",
      priceMode: "",
      price: "",
      branchIds: [],
      stockTracked: false,
      completionSource: "",
    },
  );
  const [msg, setMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [pending, start] = useTransition();
  const set = (patch: Partial<VersionFields>) => setF((x) => ({ ...x, ...patch }));

  function save() {
    setMsg(null);
    start(async () => {
      if (props.mode === "new") {
        const r = await createItemAction({ code, kind, fields: f });
        if (r.ok && r.itemId) router.push(`/billing/items/${r.itemId}`);
        else setMsg({ kind: "err", text: r.error ?? "Could not save" });
      } else {
        const r = await saveDraftAction(props.itemId!, props.versionId!, f);
        setMsg(r.ok ? { kind: "ok", text: r.info ?? "Saved" } : { kind: "err", text: r.error ?? "Could not save" });
        if (r.ok) router.refresh();
      }
    });
  }

  const isProduct = kind === "product";
  const isZero = f.gstRate !== null && f.gstRate !== "" && Number(f.gstRate) === 0;

  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        {props.mode === "new" && (
          <>
            <label className="space-y-1">
              <span className="cara-label">Item code</span>
              <input className="cara-input font-mono" value={code} onChange={(e) => setCode(e.target.value.toUpperCase())} placeholder="HT-FULL" />
            </label>
            <label className="space-y-1">
              <span className="cara-label">Type</span>
              <select
                className="cara-select"
                value={kind}
                onChange={(e) => {
                  setKind(e.target.value);
                  if (e.target.value === "product") set({ priceMode: "exclusive", surgeryCategory: null });
                }}
              >
                <option value="service">Service (SAC)</option>
                <option value="product">Product (HSN)</option>
              </select>
            </label>
          </>
        )}
        <label className="space-y-1 sm:col-span-2">
          <span className="cara-label">Name</span>
          <input className="cara-input" value={f.name} onChange={(e) => set({ name: e.target.value })} />
        </label>
        <label className="space-y-1">
          <span className="cara-label">Category</span>
          <input className="cara-input" value={f.category} onChange={(e) => set({ category: e.target.value })} placeholder="Hair transplant, Hair care …" />
        </label>
        <label className="space-y-1">
          <span className="cara-label">Unit</span>
          <input className="cara-input" value={f.unit} onChange={(e) => set({ unit: e.target.value })} placeholder="session, surgery, unit, ml" />
        </label>
        <label className="space-y-1">
          <span className="cara-label">{isProduct ? "HSN code" : "SAC code"}</span>
          <input
            className="cara-input font-mono"
            value={f.hsnSac ?? ""}
            onChange={(e) => set({ hsnSac: e.target.value.replace(/\s/g, "") })}
            placeholder={isProduct ? "4, 6 or 8 digits" : "6 digits, starts 99"}
          />
        </label>
        <label className="space-y-1">
          <span className="cara-label">GST rate (total %)</span>
          <select className="cara-select" value={f.gstRate ?? ""} onChange={(e) => set({ gstRate: e.target.value })}>
            <option value="">— not set (blocks billing) —</option>
            {GST_RATES.map((r) => (
              <option key={r} value={r}>
                {r}%{r !== "0" ? ` (CGST ${Number(r) / 2}% + SGST ${Number(r) / 2}%)` : ""}
              </option>
            ))}
          </select>
        </label>
        {isZero && (
          <label className="space-y-1 sm:col-span-2">
            <span className="cara-label">Why this item is 0% (notification / reference)</span>
            <input className="cara-input" value={f.zeroRateReference ?? ""} onChange={(e) => set({ zeroRateReference: e.target.value })} />
          </label>
        )}
        <label className="space-y-1">
          <span className="cara-label">Price (₹)</span>
          <input className="cara-input" inputMode="decimal" value={f.price ?? ""} onChange={(e) => set({ price: e.target.value })} />
        </label>
        <label className="space-y-1">
          <span className="cara-label">Price mode</span>
          <select className="cara-select" value={f.priceMode ?? ""} onChange={(e) => set({ priceMode: e.target.value })}>
            <option value="">— not set (blocks billing) —</option>
            <option value="exclusive">Exclusive — GST is added on top</option>
            {!isProduct && <option value="inclusive">Inclusive — price already includes GST</option>}
          </select>
        </label>
        {!isProduct && (
          <label className="space-y-1">
            <span className="cara-label">Fixed surgery category</span>
            <select className="cara-select" value={f.surgeryCategory ?? ""} onChange={(e) => set({ surgeryCategory: e.target.value || null })}>
              <option value="">Not a surgery item</option>
              <option value="half_day">Half day surgery</option>
              <option value="full_day">Full day surgery</option>
            </select>
          </label>
        )}
        {!isProduct && (
          <label className="space-y-1">
            <span className="cara-label">Signed off as delivered by</span>
            <input className="cara-input" value={f.completionSource ?? ""} onChange={(e) => set({ completionSource: e.target.value })} placeholder="doctor, ot_team, therapist" />
          </label>
        )}
        {isProduct && (
          <label className="flex items-center gap-2 pt-6">
            <input type="checkbox" checked={!!f.stockTracked} onChange={(e) => set({ stockTracked: e.target.checked })} />
            <span className="text-sm">Stock is counted — check and reserve stock before invoicing</span>
          </label>
        )}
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
                  onChange={(e) =>
                    set({ branchIds: e.target.checked ? [...(f.branchIds ?? []), b.id] : (f.branchIds ?? []).filter((x) => x !== b.id) })
                  }
                />
                {b.name}
              </label>
            ))}
          </div>
        </div>
      )}

      <div className="flex items-center gap-3">
        <button type="button" className="cara-btn cara-btn-primary" disabled={pending} onClick={save}>
          {pending ? "Saving…" : props.mode === "new" ? "Create draft" : "Save draft"}
        </button>
        {msg && <span className={msg.kind === "ok" ? "text-sm text-success" : "text-sm text-danger"}>{msg.text}</span>}
      </div>
    </div>
  );
}
