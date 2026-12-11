"use client";

// Start a bill for a patient — from scratch, or by copying one of their quotes (§3.4
// BIL05, BIL10). A quote is optional and never locks the bill's price.
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { createBillAction } from "@/app/(dashboard)/billing/bills/actions";

type Branch = { id: string; name: string; entityCode: string };
type Quote = { id: string; treatment: string; status: string; totalPayable: number | null };

export function StartBill({
  leadId,
  branches,
  defaultBranchId,
  quotes,
  pos = false,
}: {
  leadId: string;
  branches: Branch[];
  defaultBranchId: string | null;
  quotes: Quote[];
  /// Open the new bill in the POS (items + payment on one screen) instead of the bill page.
  pos?: boolean;
}) {
  const router = useRouter();
  const [branchId, setBranchId] = useState(branches.find((b) => b.id === defaultBranchId)?.id ?? branches[0]?.id ?? "");
  const [err, setErr] = useState<string | null>(null);
  const [pending, start] = useTransition();

  if (branches.length === 0) return <p className="cara-note">No branch has a billing entity yet, so no bill can be started.</p>;

  const go = (quoteId: string | null) => {
    setErr(null);
    start(async () => {
      const r = await createBillAction({ leadId, branchId, quoteId });
      if (r.ok && r.id) {
        const warning = r.warning ? `warning=${encodeURIComponent(r.warning)}` : "";
        router.push(pos ? `/billing/pos?bill=${r.id}${warning ? `&${warning}` : ""}` : `/billing/bills/${r.id}${warning ? `?${warning}` : ""}`);
      }
      else setErr(r.error ?? "Could not start the bill");
    });
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <label className="space-y-1">
          <span className="cara-label">Supplied by</span>
          <select className="cara-select w-64!" value={branchId} onChange={(e) => setBranchId(e.target.value)}>
            {branches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name} ({b.entityCode})
              </option>
            ))}
          </select>
        </label>
        <button type="button" className="cara-btn cara-btn-primary" disabled={pending} onClick={() => go(null)}>
          {pos ? "Start sale" : "New bill"}
        </button>
      </div>
      {quotes.length > 0 && (
        <div className="space-y-1">
          <div className="cara-label">Or start from a quote</div>
          {quotes.map((q) => (
            <div key={q.id} className="flex flex-wrap items-center gap-3 text-sm">
              <span>
                {q.treatment} <span className="cara-note">· {q.status}{q.totalPayable != null ? ` · quoted ₹${q.totalPayable.toLocaleString("en-IN")}` : ""}</span>
              </span>
              <button type="button" className="text-xs underline" disabled={pending} onClick={() => go(q.id)}>
                Bill this quote
              </button>
            </div>
          ))}
        </div>
      )}
      {err && <p className="text-sm text-danger">{err}</p>}
    </div>
  );
}
