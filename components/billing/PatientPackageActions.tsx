"use client";

// Actions on one patient package (§3.4 PKG05–PKG15). What a person sees depends on what
// they may do: the desk books and releases sessions and hands over included products;
// clinicians sign off treatment under their own name; managers decide extensions and
// stops (never their own request).
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import {
  reserveAction,
  releaseAction,
  handOverAction,
  signOffAction,
  reverseAction,
  requestChangeAction,
  decideChangeAction,
} from "@/app/(dashboard)/billing/patient-packages/actions";
import type { PackageView } from "@/lib/billing/packages";

type View = NonNullable<PackageView>;
type Result = { ok: boolean; error?: string; info?: string };
const newKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
const when = (iso: string) => new Intl.DateTimeFormat("en-IN", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Asia/Kolkata" }).format(new Date(iso));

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

export function ItemActions({ pkg, item, canManage, canSignOff, branches, defaultBranchId }: { pkg: View; item: View["items"][number]; canManage: boolean; canSignOff: boolean; branches: { id: string; name: string }[]; defaultBranchId: string | null }) {
  const { run, pending, note } = useRun();
  const [appt, setAppt] = useState("");
  const [signAppt, setSignAppt] = useState("");
  const [branchId, setBranchId] = useState(defaultBranchId ?? branches[0]?.id ?? "");
  const [attest, setAttest] = useState(false);
  const [signNote, setSignNote] = useState("");
  const [opKey, setOpKey] = useState(newKey);
  const open = pkg.status === "active" && !pkg.expired;
  const bookable = pkg.appointments.filter((a) => a.status !== "completed" && !item.balance.reservedFor.includes(a.id));
  const signable = pkg.appointments.filter((a) => ["checked_in", "in_progress", "completed"].includes(a.status));
  const isProduct = item.kind === "product";

  return (
    <div className="space-y-2">
      {canManage && open && !isProduct && (
        <div className="flex flex-wrap items-center gap-2">
          <select className="cara-select w-80!" value={appt} onChange={(e) => setAppt(e.target.value)}>
            <option value="">{bookable.length ? "Book a session for an appointment…" : "No upcoming appointment at a branch under this package's GSTIN"}</option>
            {bookable.map((a) => (
              <option key={a.id} value={a.id}>
                {when(a.startAt)} · {a.type} · {a.branch} ({a.status})
              </option>
            ))}
          </select>
          <button type="button" className="cara-btn" disabled={pending || !appt || item.balance.available < 1} onClick={() => run(() => reserveAction(pkg.id, item.id, appt), () => setAppt(""))}>
            Book session
          </button>
        </div>
      )}
      {canManage && item.balance.reservedFor.length > 0 && (
        <div className="flex flex-wrap gap-2 text-sm">
          {item.balance.reservedFor.map((id) => {
            const a = pkg.appointments.find((x) => x.id === id);
            return (
              <span key={id} className="cara-chip">
                Booked {a ? `${when(a.startAt)} · ${a.branch}` : "appointment"}{" "}
                <button type="button" className="underline" disabled={pending} onClick={() => run(() => releaseAction(pkg.id, id))}>
                  release
                </button>
              </span>
            );
          })}
        </div>
      )}
      {canManage && open && isProduct && item.balance.available > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <select className="cara-select w-56!" value={branchId} onChange={(e) => setBranchId(e.target.value)}>
            {branches.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>
          <button type="button" className="cara-btn" disabled={pending} onClick={() => run(() => handOverAction(pkg.id, item.id, branchId, opKey), () => setOpKey(newKey()))}>
            Record handed over
          </button>
        </div>
      )}
      {canSignOff && open && !isProduct && (item.balance.available > 0 || item.balance.reserved > 0) && (
        <div className="space-y-2 rounded border border-black/10 p-3 dark:border-white/10">
          <div className="text-sm font-medium">Sign off a treatment performed</div>
          <div className="flex flex-wrap items-center gap-2">
            <select className="cara-select w-80!" value={signAppt} onChange={(e) => setSignAppt(e.target.value)}>
              <option value="">No appointment — choose the branch</option>
              {signable.map((a) => (
                <option key={a.id} value={a.id}>
                  {when(a.startAt)} · {a.type} · {a.branch} ({a.status})
                </option>
              ))}
            </select>
            {!signAppt && (
              <select className="cara-select w-56!" value={branchId} onChange={(e) => setBranchId(e.target.value)}>
                {branches.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
              </select>
            )}
            <input className="cara-input w-64!" placeholder="Note (optional)" value={signNote} onChange={(e) => setSignNote(e.target.value)} />
          </div>
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" checked={attest} onChange={(e) => setAttest(e.target.checked)} />I performed (or supervised) one session of {item.name} for {pkg.lead.name}, and sign it off under my own login.
          </label>
          <button
            type="button"
            className="cara-btn cara-btn-primary"
            disabled={pending || !attest}
            onClick={() =>
              run(
                () => signOffAction(pkg.id, { itemId: item.id, appointmentId: signAppt || null, branchId: signAppt ? null : branchId, attested: attest, note: signNote, operationKey: opKey }),
                () => {
                  setAttest(false);
                  setSignNote("");
                  setOpKey(newKey());
                },
              )
            }
          >
            Sign off
          </button>
        </div>
      )}
      {note}
    </div>
  );
}

export function ReverseButton({ packageId, eventId }: { packageId: string; eventId: string }) {
  const { run, pending, note } = useRun();
  return (
    <span>
      <button
        type="button"
        className="text-xs underline"
        disabled={pending}
        onClick={() => {
          const r = window.prompt("Why is this sign-off being reversed? (a signed correction — the session is given back)");
          if (r?.trim()) run(() => reverseAction(packageId, eventId, r));
        }}
      >
        reverse
      </button>{" "}
      {note}
    </span>
  );
}

export function ChangeRequests({ pkg, canManage, canApprove, viewerId }: { pkg: View; canManage: boolean; canApprove: boolean; viewerId: string | null }) {
  const { run, pending, note } = useRun();
  const [kind, setKind] = useState<"" | "extend" | "stop">("");
  const [date, setDate] = useState("");
  const [reason, setReason] = useState("");
  const pending_ = pkg.changes.filter((c) => c.status === "requested");
  return (
    <div className="space-y-3">
      {pending_.map((c) => (
        <div key={c.id} className="space-y-2 rounded border border-black/10 p-3 text-sm dark:border-white/10">
          <div>
            <strong>{c.kind === "stop" ? "Stop the package" : `Extend to ${c.newValidUntil}`}</strong> — requested by {c.requestedBy}: {c.reason}
          </div>
          {canApprove && viewerId !== c.requestedById ? (
            <div className="flex gap-2">
              <button
                type="button"
                className="cara-btn cara-btn-primary"
                disabled={pending}
                onClick={() => {
                  const n = window.prompt(c.kind === "stop" ? "Approving retires every unused session. Note the basis (terms, approval)" : "Note for the decision");
                  if (n?.trim()) run(() => decideChangeAction(pkg.id, c.id, true, n));
                }}
              >
                Approve
              </button>
              <button
                type="button"
                className="cara-btn"
                disabled={pending}
                onClick={() => {
                  const n = window.prompt("Why is it rejected?");
                  if (n?.trim()) run(() => decideChangeAction(pkg.id, c.id, false, n));
                }}
              >
                Reject
              </button>
            </div>
          ) : (
            <div className="cara-note">Waiting for a manager other than the requester.</div>
          )}
        </div>
      ))}
      {canManage && pkg.status !== "stopped" && pending_.length === 0 && (
        <div className="flex flex-wrap items-end gap-2">
          <select className="cara-select w-56!" value={kind} onChange={(e) => setKind(e.target.value as "" | "extend" | "stop")}>
            <option value="">Request a change…</option>
            <option value="extend">Extend validity</option>
            <option value="stop">Stop the package</option>
          </select>
          {kind === "extend" && <input type="date" className="cara-input w-44!" value={date} onChange={(e) => setDate(e.target.value)} />}
          {kind && <input className="cara-input w-72!" placeholder="Reason (required)" value={reason} onChange={(e) => setReason(e.target.value)} />}
          {kind && (
            <button type="button" className="cara-btn" disabled={pending || !reason.trim() || (kind === "extend" && !date)} onClick={() => run(() => requestChangeAction(pkg.id, kind, reason, kind === "extend" ? date : null), () => (setKind(""), setReason(""), setDate("")))}>
              Send for approval
            </button>
          )}
        </div>
      )}
      {note}
    </div>
  );
}
