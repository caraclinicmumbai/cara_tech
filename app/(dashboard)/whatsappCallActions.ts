"use server";

// Server Actions behind WhatsApp calling (§whatsapp calls): the call dock in the dashboard
// layout and the WhatsApp call button on a lead. Gated on `leads.call` like click-to-call;
// the service layer (lib/whatsappCalls.ts) checks that a call belongs to whoever acts on it.
import { requireCapability, userCanAccessLead } from "@/lib/authz";
import {
  answerIncoming,
  callPermissionFor,
  claimIncoming,
  hangUp,
  releaseIncoming,
  requestCallPermission,
  startOutboundCall,
  type PermissionView,
} from "@/lib/whatsappCalls";

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string };

// SDP is a few KB; anything far bigger isn't one.
const MAX_SDP = 20_000;

export async function whatsappCallPermission(leadId: string): Promise<Result<{ data: PermissionView }>> {
  const user = await requireCapability("leads.call");
  if (!(await userCanAccessLead(user, leadId))) return { ok: false, error: "Not found" };
  return callPermissionFor(leadId);
}

export async function askWhatsAppCallPermission(leadId: string): Promise<Result> {
  const user = await requireCapability("leads.call");
  if (!(await userCanAccessLead(user, leadId))) return { ok: false, error: "Not found" };
  return requestCallPermission(user, leadId);
}

export async function startWhatsAppCall(leadId: string, sdpOffer: string): Promise<Result<{ callId: string }>> {
  const user = await requireCapability("leads.call");
  if (!(await userCanAccessLead(user, leadId))) return { ok: false, error: "Not found" };
  if (!sdpOffer || sdpOffer.length > MAX_SDP) return { ok: false, error: "Invalid call setup" };
  return startOutboundCall(user, leadId, sdpOffer);
}

export async function hangUpWhatsAppCall(callId: string): Promise<Result> {
  const user = await requireCapability("leads.call");
  return hangUp(user, callId);
}

export async function claimWhatsAppCall(callId: string): Promise<Result<{ offerSdp: string }>> {
  const user = await requireCapability("leads.call");
  return claimIncoming(user, callId);
}

export async function answerWhatsAppCall(callId: string, sdpAnswer: string): Promise<Result> {
  const user = await requireCapability("leads.call");
  if (!sdpAnswer || sdpAnswer.length > MAX_SDP) return { ok: false, error: "Invalid call setup" };
  return answerIncoming(user, callId, sdpAnswer);
}

export async function releaseWhatsAppCall(callId: string): Promise<void> {
  const user = await requireCapability("leads.call");
  await releaseIncoming(user, callId);
}
