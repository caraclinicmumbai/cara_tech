// How a click-to-call ENDED (§3.1). Twilio POSTs here when the `<Dial>` finishes,
// whatever the outcome — this is the only callback that fires when the patient leg
// never connects (wrong number, busy, no answer). The recording callback only fires
// on a call that actually happened, so without this a failed call left no trace at
// all: the rep heard "connecting you…", then silence, and the CRM showed nothing.
//
// The Call row already exists — created when the counsellor pressed Call, its id on this
// url (lib/clickToCallLog.ts). This route is authoritative about the patient leg, so it
// always writes: "connected" with the talk time, or why it never connected. It used to
// leave connected calls to the recording callback, and a connected call whose recording
// never arrived was never logged. Requests without a callId (placed before that change)
// keep the old failures-only behaviour.
import { NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import { verifyTwilioSignature, publicBase, dialFailedTwiML, patientCallerId } from "@/lib/providers/twilio";
import { endConsultation } from "@/lib/presence";
import { notifyRep } from "@/lib/notifications";
import { findClickToCall } from "@/lib/clickToCallLog";
import { logger } from "@/lib/logger";
import { maskPhone } from "@/lib/phoneMask";

/// Twilio's DialCallStatus values that mean "no conversation took place".
const FAILED: Record<string, string> = {
  busy: "The patient's line was busy",
  "no-answer": "The patient didn't answer",
  failed: "The call could not be placed",
  canceled: "The call was cancelled before it connected",
};

export async function POST(req: Request) {
  const url = new URL(req.url);
  const leadId = url.searchParams.get("leadId");
  const repId = url.searchParams.get("repId") ?? undefined;

  const form = await req.formData();
  const params: Record<string, string> = {};
  for (const [k, v] of form.entries()) params[k] = String(v);

  const signedUrl = `${publicBase()}${url.pathname}${url.search}`;
  if (!verifyTwilioSignature(signedUrl, params, req.headers.get("x-twilio-signature"))) {
    logger.warn("Twilio dial-result webhook: bad signature");
    return NextResponse.json({ error: "Invalid signature" }, { status: 403 });
  }
  if (!leadId) return NextResponse.json({ error: "Missing leadId" }, { status: 400 });

  const status = params.DialCallStatus ?? "unknown";
  const xml = () =>
    new NextResponse(dialFailedTwiML(status), {
      status: 200,
      headers: { "Content-Type": "text/xml" },
    });

  const call = await findClickToCall(url.searchParams.get("callId"), leadId);

  if (status === "completed" || status === "answered") {
    const talk = parseInt(params.DialCallDuration ?? "", 10);
    logger.info(`Click-to-call to lead ${leadId} connected (${Number.isFinite(talk) ? talk : "?"}s)`);
    if (call) {
      await prisma.call
        .update({
          where: { id: call.id },
          data: {
            outcome: "connected",
            // Talk time with the patient — authoritative over the counsellor-leg length the
            // status callback may have written first.
            ...(Number.isFinite(talk) ? { duration: talk } : {}),
            ...(params.CallSid && !call.providerSid ? { providerSid: params.CallSid } : {}),
          },
        })
        .catch((err) => logger.error(`Twilio dial-result: could not update call ${call.id}: ${String(err)}`));
    }
    return xml();
  }

  const summary = FAILED[status] ?? `The call ended (${status})`;
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { name: true, phone: true } });
  // Log the caller ID we dialled FROM, not just the outcome. A `failed` patient leg
  // looks identical whether the lead's number is wrong or Twilio refused our own caller
  // ID (error 13247) — and when it's the caller ID it fails for every patient at once,
  // which is invisible one call at a time. The From is what tells the two apart.
  logger.warn(
    `Click-to-call to lead ${leadId} did not connect: ${status}` +
      (params.DialCallSid ? ` (leg ${params.DialCallSid})` : "") +
      ` — dialled from ${patientCallerId() || "unset"}`,
  );

  const outcome = status === "no-answer" || status === "busy" ? "no_answer" : "unreachable";
  // The note and the bell are read by staff who may not hold leads.viewPhone, so they
  // carry the masked number — enough to spot a wrong one; the log above has the rest.
  const note = `Call not connected — ${summary}${lead?.phone ? ` (dialled ${maskPhone(lead.phone)})` : ""}.`;

  if (call) {
    // Twilio retries webhooks; a row already carrying this outcome has been told.
    if (call.outcome === outcome) return xml();
    await prisma.call
      .update({
        where: { id: call.id },
        data: {
          outcome,
          transcript: note,
          ...(params.CallSid && !call.providerSid ? { providerSid: params.CallSid } : {}),
        },
      })
      .catch((err) => logger.error(`Twilio dial-result: could not update call ${call.id}: ${String(err)}`));
  } else {
    // Legacy: a call placed before rows were created at the click. Idempotent on the
    // leg's CallSid, because Twilio retries webhooks.
    if (params.DialCallSid) {
      const seen = await prisma.call.findUnique({ where: { providerSid: params.DialCallSid } });
      if (seen) return xml();
    }
    await prisma.call
      .create({
        data: {
          leadId,
          callType: "human_handover",
          outcome,
          providerSid: params.DialCallSid || undefined,
          handledById: repId,
          transcript: note,
        },
      })
      .catch((err) => logger.error(`Failed to log unconnected call for lead ${leadId}: ${String(err)}`));
  }

  // The rep is off the phone again — undo the auto "in consultation" from the click.
  if (repId) await endConsultation(repId).catch(() => {});

  // And tell them in the app, since the call itself said nothing useful.
  if (repId) {
    await notifyRep(repId, {
      kind: "call_failed",
      title: `📵 Call didn't connect — ${lead?.name ?? "lead"}`,
      body: `${summary}${lead?.phone ? ` · dialled ${maskPhone(lead.phone)}` : ""}. Check the number on the lead, then try again.`,
      leadId,
    });
  }

  return xml();
}
