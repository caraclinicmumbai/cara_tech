"use client";

// Send an issued invoice's PDF to the patient on WhatsApp (§3.4 INV12, ENO20). One key per
// click, so a double-click or a retried request sends once; sending again after a success
// asks first. A failure is listed on Accounts review.
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { sendInvoiceAction } from "@/app/(dashboard)/billing/exceptions/actions";

const newKey = () => (typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);

export type DeliveryRow = { id: string; status: string; error: string | null; at: string; by: string | null };

export function SendInvoice({ invoiceId, phone, deliveries, canSend }: { invoiceId: string; phone: string; deliveries: DeliveryRow[]; canSend: boolean }) {
  const router = useRouter();
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const [opKey, setOpKey] = useState(newKey);
  const sentBefore = deliveries.some((d) => d.status === "sent");

  const send = () => {
    if (sentBefore && !window.confirm("This invoice was already sent. Send it again?")) return;
    setMsg(null);
    start(async () => {
      const r = await sendInvoiceAction(invoiceId, opKey);
      setMsg({ ok: r.ok && r.data?.status === "sent", text: r.ok ? (r.info ?? "Done") : (r.error ?? "Could not send") });
      setOpKey(newKey());
      router.refresh();
    });
  };

  return (
    <div className="space-y-2">
      {canSend && (
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" className="cara-btn" disabled={pending} onClick={send}>
            {pending ? "Sending…" : sentBefore ? "Send again on WhatsApp" : "Send on WhatsApp"}
          </button>
          <span className="cara-note">to {phone}</span>
          {msg && <span className={msg.ok ? "text-sm text-success" : "text-sm text-danger"}>{msg.text}</span>}
        </div>
      )}
      {deliveries.length === 0 ? (
        <p className="cara-note">Not sent yet.</p>
      ) : (
        deliveries.map((d) => (
          <div key={d.id} className="text-sm">
            <span className="cara-badge">{d.status}</span> {new Date(d.at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" })}
            {d.by && <span className="cara-note"> · {d.by}</span>}
            {d.error && <span className="cara-note"> — {d.error}</span>}
          </div>
        ))
      )}
    </div>
  );
}
