"use client";

// A lead's WhatsApp call control (§whatsapp calls). Meta only lets the clinic ring a
// patient who has allowed it, so this first reads where the patient stands, then offers
// either the call (handed to the call dock in the layout) or a permission request.
import { useEffect, useState, useTransition } from "react";
import { askWhatsAppCallPermission, whatsappCallPermission } from "@/app/(dashboard)/whatsappCallActions";
import { WHATSAPP_CALL_EVENT, type WhatsAppCallRequest } from "@/components/WhatsAppCallDock";
import type { PermissionView } from "@/lib/whatsappCalls";

function until(d: Date | string | null): string {
  if (!d) return "";
  return ` until ${new Date(d).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" })}`;
}

export function WhatsAppCallButton({ leadId, leadName }: { leadId: string; leadName: string }) {
  const [perm, setPerm] = useState<PermissionView | null>(null);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, startTransition] = useTransition();

  // Bumped after a permission request, to read the new state from Meta.
  const [version, setVersion] = useState(0);

  useEffect(() => {
    let alive = true;
    void whatsappCallPermission(leadId).then((res) => {
      if (!alive) return;
      if (res.ok) setPerm(res.data);
      else setMsg({ ok: false, text: res.error });
    });
    return () => {
      alive = false;
    };
  }, [leadId, version]);

  if (!perm || !perm.enabled) return null;

  const call = () => {
    setMsg(null);
    window.dispatchEvent(new CustomEvent<WhatsAppCallRequest>(WHATSAPP_CALL_EVENT, { detail: { leadId, leadName } }));
  };

  const ask = () =>
    startTransition(async () => {
      setMsg(null);
      const res = await askWhatsAppCallPermission(leadId);
      setMsg(
        res.ok
          ? { ok: true, text: "Request sent on WhatsApp — the call button appears once the patient allows it." }
          : { ok: false, text: res.error },
      );
      setVersion((v) => v + 1);
    });

  return (
    <div className="flex flex-wrap items-center gap-2">
      {perm.canCall ? (
        <button onClick={call} className="rounded border border-black/15 px-3 py-1.5 text-sm font-medium dark:border-white/20">
          WhatsApp call
        </button>
      ) : (
        <button
          onClick={ask}
          disabled={pending || !perm.canAsk}
          title={perm.canAsk ? undefined : "WhatsApp allows one request a day and two a week"}
          className="rounded border border-black/15 px-3 py-1.5 text-sm font-medium disabled:opacity-50 dark:border-white/20"
        >
          {pending ? "Sending…" : "Ask permission to WhatsApp call"}
        </button>
      )}
      <span className="text-xs text-cara-muted">
        {perm.status === "permanent"
          ? "Patient allows WhatsApp calls"
          : perm.status === "temporary"
            ? `Patient allows WhatsApp calls${until(perm.expiresAt)}`
            : perm.canAsk
              ? "Patient hasn't allowed WhatsApp calls yet"
              : "Permission already requested — wait for the patient"}
      </span>
      {msg && <span className={`text-xs ${msg.ok ? "txt-good" : "txt-bad"}`}>{msg.text}</span>}
    </div>
  );
}
