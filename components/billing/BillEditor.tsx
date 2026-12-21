"use client";

// Preparing a bill and issuing it (§3.4 BIL10, BIL06, PAY06, INV07). Every field saves
// as it changes and the server recalculates; staff enter prices, quantities and
// discounts — never a tax amount. Issuing sends the exact calculation the person is
// looking at (its hash): if anything changed underneath, the server refuses rather than
// charge a total nobody reviewed.
import { Fragment, useId, useMemo, useState, useTransition, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import Link from "next/link";
import {
  addLineAction,
  addPackageAction,
  updateLineAction,
  removeLineAction,
  setBillDiscountAction,
  refreshPricesAction,
  setFundingAction,
  approveBillAction,
  abandonBillAction,
  issueInvoiceAction,
} from "@/app/(dashboard)/billing/bills/actions";
import type { BillView } from "@/lib/billing/bills";

export type ItemOption = { id: string; code: string; name: string; category: string; price: string; priceMode: string; unit: string; gstRate: string };
export type PackageOption = { id: string; code: string; name: string; total: string; summary: string };

type Result = { ok: boolean; error?: string; info?: string };

const inr = (v: string | number) => `₹${Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const newKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

function useRun() {
  const router = useRouter();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<Result>, after?: (r: Result) => void) => {
    setMsg(null);
    start(async () => {
      const r = await fn();
      if (!r.ok || r.info) setMsg({ ok: r.ok, text: r.ok ? r.info! : (r.error ?? "Could not save") });
      if (r.ok) after?.(r);
      router.refresh();
    });
  };
  return { run, pending, msg };
}

function Note({ msg }: { msg: { ok: boolean; text: string } | null }) {
  if (!msg) return null;
  return <span className={msg.ok ? "text-sm text-success" : "text-sm text-danger"}>{msg.text}</span>;
}

function LineRow({ bill, line, calc, editable }: { bill: BillView; line: BillView["lines"][number]; calc: NonNullable<BillView["calc"]>["lines"][number] | undefined; editable: boolean }) {
  const { run, pending, msg } = useRun();
  const [qty, setQty] = useState(line.quantity);
  const [fp, setFp] = useState(line.finalUnitPrice ?? "");
  const [reason, setReason] = useState(line.finalPriceReason ?? "");
  const [dType, setDType] = useState(line.discountType ?? "");
  const [dVal, setDVal] = useState(line.discountValue ?? "");
  // Ticks show at once; the server confirms (and the page re-renders) behind it.
  const [stock, setStock] = useState(line.stockConfirmed);
  const save = (edit: Parameters<typeof updateLineAction>[2]) => run(() => updateLineAction(bill.id, line.id, edit));
  const over = calc && Number(calc.effectiveDiscountPct) > bill.limitPct;

  return (
    <tr>
      <td>
        <div className="font-medium">{calc?.name ?? line.itemId}</div>
        <div className="cara-note">
          <span className="font-mono">{calc?.itemCode}</span> · {calc?.hsnSac} · {calc?.gstRate}% ·{" "}
          {calc?.priceMode === "inclusive" ? "price incl. GST" : "+ GST"}
          {line.priceSource === "branch" && " · branch price"}
          {line.packageGroup && " · package allocation"}
          {line.surgeryCategory && " · fixed surgery price"}
        </div>
        {line.stale && <div className="text-xs text-danger">{line.stale}</div>}
        {line.stockTracked && (
          <label className="mt-1 flex items-center gap-1.5 text-xs">
            <input
              type="checkbox"
              checked={stock}
              disabled={!editable}
              onChange={(e) => {
                setStock(e.target.checked);
                save({ stockConfirmed: e.target.checked });
              }}
            />
            In hand to supply now
          </label>
        )}
        <Note msg={msg} />
      </td>
      <td>
        <input className="cara-input w-20!" value={qty} disabled={!editable || !!line.packageGroup} onChange={(e) => setQty(e.target.value)} onBlur={() => qty !== line.quantity && save({ quantity: qty })} />
        <div className="cara-note">{line.unit}</div>
      </td>
      <td className="whitespace-nowrap">{inr(line.unitPrice)}</td>
      <td>
        <input
          className="cara-input w-28!"
          placeholder={line.packageGroup ? "package price" : "same"}
          value={fp}
          disabled={!editable || !!line.packageGroup}
          onChange={(e) => setFp(e.target.value)}
          onBlur={() => (fp || "") !== (line.finalUnitPrice ?? "") && (fp === "" ? save({ finalUnitPrice: null }) : reason.trim() && save({ finalUnitPrice: fp, finalPriceReason: reason }))}
        />
        {(fp || line.finalUnitPrice) && (
          <input
            className="cara-input mt-1 w-28! text-xs"
            placeholder="reason (required)"
            value={reason}
            disabled={!editable}
            onChange={(e) => setReason(e.target.value)}
            onBlur={() => fp && reason.trim() && (fp !== line.finalUnitPrice || reason !== line.finalPriceReason) && save({ finalUnitPrice: fp, finalPriceReason: reason })}
          />
        )}
      </td>
      <td>
        <div className="flex gap-1">
          <select className="cara-select w-16! px-1!" value={dType} disabled={!editable} onChange={(e) => { setDType(e.target.value); if (!e.target.value) { setDVal(""); save({ discountType: null }); } }}>
            <option value="">—</option>
            <option value="percent">%</option>
            <option value="amount">₹</option>
          </select>
          {dType && (
            <input
              className="cara-input w-20!"
              value={dVal}
              disabled={!editable}
              onChange={(e) => setDVal(e.target.value)}
              onBlur={() => save({ discountType: dType as "percent" | "amount", discountValue: dVal })}
            />
          )}
        </div>
        {calc && Number(calc.effectiveDiscountPct) > 0 && (
          <div className={`text-xs ${over ? "text-danger" : "cara-note"}`}>{calc.effectiveDiscountPct}% below approved</div>
        )}
      </td>
      <td className="whitespace-nowrap text-right">{calc ? inr(calc.taxableValue) : "—"}</td>
      <td className="whitespace-nowrap text-right">{calc ? inr(calc.tax) : "—"}</td>
      <td className="whitespace-nowrap text-right font-medium">{calc ? inr(calc.gross) : "—"}</td>
      <td>
        {editable && (
          <button type="button" className="text-xs underline" disabled={pending} onClick={() => run(() => removeLineAction(bill.id, line.id))}>
            {line.packageGroup ? "remove package" : "remove"}
          </button>
        )}
      </td>
    </tr>
  );
}

type Pickable =
  | { kind: "item"; id: string; name: string; code: string; group: string; note: string }
  | { kind: "package"; id: string; name: string; code: string; group: string; note: string; summary: string };

/// The item picker: a dropdown of everything on sale at this branch, grouped by category
/// (packages first), that narrows as you type. Every word typed must appear in the name,
/// code or category, in any order; names that start with the query rank first.
function AddItem({ billId, options, packages }: { billId: string; options: ItemOption[]; packages: PackageOption[] }) {
  const { run, pending, msg } = useRun();
  const listId = useId();
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);

  const all = useMemo<Pickable[]>(
    () => [
      ...packages
        .map((o) => ({ kind: "package" as const, id: o.id, name: o.name, code: o.code, group: "Packages", note: `${inr(o.total)} + GST`, summary: o.summary }))
        .sort((a, b) => a.name.localeCompare(b.name)),
      ...options
        .map((o) => ({
          kind: "item" as const,
          id: o.id,
          name: o.name,
          code: o.code,
          group: o.category || "Other",
          note: `${inr(o.price)} ${o.priceMode === "inclusive" ? "incl." : "+"} ${o.gstRate}% / ${o.unit}`,
        }))
        .sort((a, b) => a.group.localeCompare(b.group) || a.name.localeCompare(b.name)),
    ],
    [options, packages],
  );

  const shown = useMemo(() => {
    const words = q.trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return all;
    const t = q.trim().toLowerCase();
    return all
      .filter((o) => {
        const hay = `${o.name} ${o.code} ${o.group} ${o.kind === "package" ? o.summary : ""}`.toLowerCase();
        return words.every((w) => hay.includes(w));
      })
      .sort((a, b) => Number(b.name.toLowerCase().startsWith(t)) - Number(a.name.toLowerCase().startsWith(t)));
  }, [q, all]);

  const pick = (o: Pickable) => {
    setOpen(false);
    setQ("");
    run(() => (o.kind === "package" ? addPackageAction(billId, o.id) : addLineAction(billId, o.id, "1")));
  };

  return (
    <div className="space-y-2">
      <div className="max-w-2xl">
        <input
          className="cara-input"
          placeholder={`Add an item or package (${all.length} on sale)`}
          value={q}
          disabled={pending}
          role="combobox"
          aria-expanded={open && shown.length > 0}
          aria-controls={listId}
          aria-autocomplete="list"
          aria-activedescendant={open && shown[active] ? `${listId}-${active}` : undefined}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          // Delay so a click on an option lands before the list closes.
          onBlur={() => setTimeout(() => setOpen(false), 120)}
          onChange={(e) => {
            setQ(e.target.value);
            setActive(0);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setOpen(true);
              setActive((i) => Math.min(i + 1, shown.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setActive((i) => Math.max(i - 1, 0));
            } else if (e.key === "Enter" && open && shown[active]) {
              e.preventDefault();
              pick(shown[active]);
            } else if (e.key === "Escape") {
              setOpen(false);
            }
          }}
        />
        {open && shown.length > 0 && (
          <ul
            id={listId}
            role="listbox"
            // In the page flow, not floating: the Items card scrolls sideways for its wide
            // table, which would clip a floating list at the card's edge.
            className="mt-1 max-h-80 w-full overflow-y-auto rounded border border-black/15 bg-cara-surface py-1 text-sm shadow-sm dark:border-white/20"
          >
            {shown.map((o, i) => (
              <Fragment key={`${o.kind}:${o.id}`}>
                {/* A heading each time the group changes — browsing reads by category. */}
                {!q.trim() && (i === 0 || shown[i - 1].group !== o.group) && (
                  <li role="presentation" className="px-3 pb-1 pt-2 text-xs font-medium uppercase tracking-wide text-black/45 dark:text-white/45">
                    {o.group}
                  </li>
                )}
                <li
                  id={`${listId}-${i}`}
                  role="option"
                  aria-selected={i === active}
                  // Narrow screens: the price goes under the name, or it squeezes the name out.
                  className={`flex cursor-pointer flex-col gap-0.5 px-3 py-1.5 sm:flex-row sm:items-baseline sm:justify-between sm:gap-3 ${i === active ? "bg-black/5 dark:bg-white/10" : ""}`}
                  onMouseEnter={() => setActive(i)}
                  // mousedown, not click: it fires before the input's blur.
                  onMouseDown={(e) => {
                    e.preventDefault();
                    pick(o);
                  }}
                >
                  <span className="min-w-0">
                    <span className="block sm:truncate">
                      {o.kind === "package" && <span className="cara-badge cara-badge-info">Package</span>} {o.name}{" "}
                      <span className="cara-note font-mono">{o.code}</span>
                    </span>
                    {o.kind === "package" ? (
                      <span className="cara-note block truncate">{o.summary}</span>
                    ) : (
                      q.trim() && <span className="cara-note block truncate">{o.group}</span>
                    )}
                  </span>
                  <span className="cara-note whitespace-nowrap tabular-nums sm:shrink-0">{o.note}</span>
                </li>
              </Fragment>
            ))}
          </ul>
        )}
      </div>
      {q.trim() && shown.length === 0 && (
        <p className="cara-note">No item on sale at this branch matches. Missing items are added by Admin in the price & tax master.</p>
      )}
      {all.length === 0 && (
        <p className="cara-note">Nothing is on sale at this branch yet. Items are put on sale by Admin in the price & tax master.</p>
      )}
      <Note msg={msg} />
    </div>
  );
}

function Funding({ bill, editable }: { bill: BillView; editable: boolean }) {
  const { run, pending, msg } = useRun();
  const initial = Object.fromEntries(bill.funding.map((f) => [`${f.kind}:${f.id}`, f.amount]));
  const [amounts, setAmounts] = useState<Record<string, string>>(initial);
  const total = Number(bill.calc?.grandTotal ?? 0);
  // A replacement bill is paid first from the cancelled invoice's held money.
  const held = Number(bill.correction?.applied ?? 0);
  const chosen = held + Object.values(amounts).reduce((s, v) => s + (Number(v) || 0), 0);
  const left = Math.round((total - chosen) * 100) / 100;
  const rows = [
    ...bill.options,
    // A saved choice whose source is now fully used elsewhere still shows, so it can be cleared.
    ...bill.funding.filter((f) => !bill.options.some((o) => o.kind === f.kind && o.id === f.id)).map((f) => ({ kind: f.kind as "prepaid" | "direct", id: f.id, label: f.label, available: f.available })),
  ];

  return (
    <div className="space-y-3">
      {bill.correction && (
        <div className="text-sm">
          Held from cancelled invoice <span className="font-mono">{bill.correction.invoiceNumber}</span>: <strong>{inr(bill.correction.applied)}</strong> applied
          {Number(bill.correction.residual) > 0 && <span className="text-danger"> · {inr(bill.correction.residual)} not needed — it stays restricted for Accounts (no refund, no prepaid)</span>}
        </div>
      )}
      {rows.length === 0 && !bill.correction && (
        <p className="cara-note">
          This patient has no available prepaid money or unused bill payment under {bill.entity.code}. Take a payment first.
        </p>
      )}
      {rows.length > 0 && (
        <table className="cara-table">
          <thead>
            <tr>
              <th>Pay with</th>
              <th className="text-right">Available</th>
              <th>Use</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((o) => {
              const k = `${o.kind}:${o.id}`;
              return (
                <tr key={k}>
                  <td>
                    {o.label}
                    <div className="cara-note">{o.kind === "prepaid" ? "prepaid (advance)" : "payment taken for a bill"}</div>
                  </td>
                  <td className="text-right">{inr(o.available)}</td>
                  <td>
                    <div className="flex items-center gap-2">
                      <input className="cara-input w-32!" value={amounts[k] ?? ""} disabled={!editable} onChange={(e) => setAmounts({ ...amounts, [k]: e.target.value })} />
                      {editable && (
                        <button
                          type="button"
                          className="text-xs underline"
                          onClick={() => {
                            const others = chosen - (Number(amounts[k]) || 0);
                            const need = Math.max(0, Math.round((total - others) * 100) / 100);
                            setAmounts({ ...amounts, [k]: Math.min(need, Number(o.available)).toFixed(2) });
                          }}
                        >
                          use what&apos;s needed
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span>
          Chosen {inr(chosen)} of {inr(total)} ·{" "}
          {left > 0 ? <strong className="text-danger">{inr(left)} still to pay</strong> : left < 0 ? <strong className="text-danger">{inr(-left)} too much</strong> : <strong className="text-success">fully covered</strong>}
        </span>
        {editable && (
          <button
            type="button"
            className="cara-btn"
            disabled={pending}
            onClick={() =>
              run(() =>
                setFundingAction(
                  bill.id,
                  Object.entries(amounts)
                    .filter(([, v]) => Number(v) > 0)
                    .map(([k, amount]) => {
                      const [kind, id] = k.split(":");
                      return kind === "prepaid" ? { kind: "prepaid" as const, recordId: id, amount } : { kind: "direct" as const, portionId: id, amount };
                    }),
                ),
              )
            }
          >
            Save payment selection
          </button>
        )}
        <Link href={`/billing/patients/${bill.leadId}`} className="underline">
          Take a payment for this bill
        </Link>
        <Note msg={msg} />
      </div>
    </div>
  );
}

export function BillEditor({
  bill,
  options,
  packages,
  canEdit,
  canIssue,
  canApprove,
  viewerId,
  checkout,
}: {
  bill: BillView;
  options: ItemOption[];
  packages: PackageOption[];
  canEdit: boolean;
  canIssue: boolean;
  canApprove: boolean;
  viewerId: string | null;
  /// The POS passes its till here: it replaces choosing the funding and issuing.
  checkout?: ReactNode;
}) {
  const router = useRouter();
  const editable = canEdit && bill.status === "draft";
  const c = bill.calc;
  const top = useRun();
  const [opKey] = useState(newKey);
  const [bdType, setBdType] = useState(bill.billDiscountType ?? "");
  const [bdVal, setBdVal] = useState(bill.billDiscountValue ?? "");
  const [approveReason, setApproveReason] = useState("");
  const quoteDiff = bill.quote?.totalPayable != null && c ? Number(c.grandTotal) - bill.quote.totalPayable : null;

  return (
    <div className="space-y-6">
      {bill.correction && (
        <div className="cara-callout cara-callout-warning text-sm">
          Replacement for cancelled invoice <span className="font-mono">{bill.correction.invoiceNumber}</span>. The {inr(bill.correction.held)} it held pays this bill
          first. A higher total needs the difference paid; a lower one leaves the rest restricted for Accounts. Fix what was wrong, then check
          prices and discounts.
        </div>
      )}
      {bill.quote && (
        <div className="cara-callout cara-callout-info text-sm">
          Copied from quote “{bill.quote.treatment}” — quoted {bill.quote.totalPayable != null ? inr(bill.quote.totalPayable) : "—"}
          {quoteDiff != null && quoteDiff !== 0 && <>, this bill {inr(c!.grandTotal)} ({quoteDiff > 0 ? "+" : "−"}{inr(Math.abs(quoteDiff))})</>}. The quote stays as it is;
          the final price is set here.
        </div>
      )}

      <div className="cara-card cara-scroll-x space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="cara-sec-hd">Items</div>
          {editable && bill.lines.length > 0 && (
            <button type="button" className="cara-btn" disabled={top.pending} onClick={() => top.run(() => refreshPricesAction(bill.id))}>
              Refresh prices to today&apos;s list
            </button>
          )}
        </div>
        {bill.lines.length > 0 && (
          <table className="cara-table">
            <thead>
              <tr>
                <th>Item</th>
                <th>Qty</th>
                <th>Approved price</th>
                <th>Final price</th>
                <th>Discount</th>
                <th className="text-right">Taxable</th>
                <th className="text-right">GST</th>
                <th className="text-right">Total</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {bill.lines.map((l, i) => (
                <Fragment key={`${l.id}:${l.quantity}:${l.finalUnitPrice}:${l.discountValue}`}>
                  {l.packageGroup && bill.lines[i - 1]?.packageGroup !== l.packageGroup && (
                    <tr>
                      <td colSpan={9} className="font-medium">
                        <span className="cara-badge cara-badge-info">Package</span> {l.packageName} <span className="cara-note">— sessions are added to the patient&apos;s package when this invoice is paid and issued</span>
                      </td>
                    </tr>
                  )}
                  <LineRow bill={bill} line={l} calc={c?.lines.find((x) => x.key === l.id)} editable={editable} />
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
        {editable && <AddItem billId={bill.id} options={options} packages={packages} />}
        {bill.notes.length > 0 && (
          <div className="cara-callout cara-callout-info space-y-1 text-sm">
            {bill.notes.map((n) => (
              <div key={n}>{n}</div>
            ))}
          </div>
        )}
        <Note msg={top.msg} />
      </div>

      {c && (
        <div className="grid gap-6 lg:grid-cols-2">
          <div className="cara-card space-y-3 p-5">
            <div className="cara-sec-hd">Bill discount</div>
            <div className="flex items-center gap-2">
              <select className="cara-select w-28!" value={bdType} disabled={!editable} onChange={(e) => { setBdType(e.target.value); if (!e.target.value) { setBdVal(""); top.run(() => setBillDiscountAction(bill.id, null, null)); } }}>
                <option value="">None</option>
                <option value="percent">Percent</option>
                <option value="amount">Rupees</option>
              </select>
              {bdType && (
                <input className="cara-input w-32!" value={bdVal} disabled={!editable} onChange={(e) => setBdVal(e.target.value)} onBlur={() => top.run(() => setBillDiscountAction(bill.id, bdType as "percent" | "amount", bdVal))} />
              )}
            </div>
            <p className="cara-note">Spread over the items before GST. Discounts beyond {bill.limitPct}% of the approved price need approval.</p>
          </div>

          <div className="cara-card space-y-2 p-5 text-sm">
            <div className="cara-sec-hd">Total</div>
            <table className="w-full">
              <thead className="cara-note text-xs">
                <tr>
                  <th className="text-left font-normal">GST rate</th>
                  <th className="text-right font-normal">Taxable</th>
                  {c.taxProfile === "igst" ? <th className="text-right font-normal">IGST</th> : (<><th className="text-right font-normal">CGST</th><th className="text-right font-normal">SGST</th></>)}
                </tr>
              </thead>
              <tbody>
                {c.rateGroups.map((g) => (
                  <tr key={g.rate}>
                    <td>{g.rate}%</td>
                    <td className="text-right">{inr(g.taxableValue)}</td>
                    {c.taxProfile === "igst" ? <td className="text-right">{inr(g.igst)}</td> : (<><td className="text-right">{inr(g.cgst)}</td><td className="text-right">{inr(g.sgst)}</td></>)}
                  </tr>
                ))}
              </tbody>
            </table>
            {c.roundOff !== "0.00" && <div className="flex justify-between"><span>Round off</span><span>{inr(c.roundOff)}</span></div>}
            <div className="flex justify-between border-t border-black/10 pt-2 text-base font-semibold dark:border-white/10">
              <span>To pay</span>
              <span>{inr(c.grandTotal)}</span>
            </div>
            {c.savings && <div className="cara-note">Patient saves {inr(c.savings)} on the approved prices.</div>}
          </div>
        </div>
      )}
      {bill.calcError && bill.lines.length > 0 && <div className="cara-callout cara-callout-danger">{bill.calcError}</div>}

      {c && !checkout && (
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">How it&apos;s paid</div>
          <Funding key={bill.funding.map((f) => f.id + f.amount).join("|") + c.grandTotal} bill={bill} editable={editable} />
        </div>
      )}

      {bill.needsApproval && bill.status === "draft" && (
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Discount approval</div>
          {bill.approved ? (
            <p className="text-sm">
              Approved by <strong>{bill.approved.by}</strong> — {bill.approved.reason}. Any change to the bill needs a fresh approval.
            </p>
          ) : canApprove && viewerId !== bill.createdById ? (
            <div className="flex flex-wrap items-end gap-3">
              <label className="min-w-[16rem] flex-1 space-y-1">
                <span className="cara-label">Why this price is approved</span>
                <input className="cara-input" value={approveReason} onChange={(e) => setApproveReason(e.target.value)} />
              </label>
              <button type="button" className="cara-btn cara-btn-primary" disabled={top.pending || !approveReason.trim()} onClick={() => top.run(() => approveBillAction(bill.id, c!.hash, approveReason))}>
                Approve this bill
              </button>
            </div>
          ) : (
            <p className="cara-note">
              Waiting for a manager to approve — someone other than the person who prepared the bill.
            </p>
          )}
        </div>
      )}

      {bill.status === "draft" && checkout}

      {bill.status === "draft" && !checkout && (
        <div className="cara-card space-y-3 p-5">
          <div className="cara-sec-hd">Issue the invoice</div>
          {bill.blockers.length > 0 ? (
            <ul className="list-disc space-y-1 pl-5 text-sm">
              {bill.blockers.map((b) => (
                <li key={b}>{b}</li>
              ))}
            </ul>
          ) : (
            <p className="text-sm">Ready: every rupee of {inr(c!.grandTotal)} is covered by confirmed money. Issuing uses it once and numbers the invoice.</p>
          )}
          <div className="flex flex-wrap items-center gap-3">
            {canIssue && (
              <button
                type="button"
                className="cara-btn cara-btn-primary"
                disabled={top.pending || bill.blockers.length > 0 || !c}
                onClick={() =>
                  top.run(
                    () => issueInvoiceAction(bill.id, c!.hash, opKey),
                    (r) => {
                      const id = (r as Result & { invoiceId?: string }).invoiceId;
                      if (id) router.push(`/billing/invoices/${id}`);
                    },
                  )
                }
              >
                Issue paid invoice
              </button>
            )}
            {!canIssue && <span className="cara-note">The desk issues the invoice once it&apos;s ready.</span>}
            {editable && (
              <button
                type="button"
                className="cara-btn"
                disabled={top.pending}
                onClick={() => window.confirm("Abandon this bill? Nothing has been charged.") && top.run(() => abandonBillAction(bill.id), () => router.push(`/billing/patients/${bill.leadId}`))}
              >
                Abandon bill
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
