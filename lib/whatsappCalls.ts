// WhatsApp calling (§whatsapp calls): a counsellor calls a patient — or answers one — on the
// clinic's WhatsApp number, from the browser. Many counsellors can use the one number at
// once; each call belongs to whoever placed or picked it up.
//
// The pieces:
//   • the audio is WebRTC between the counsellor's browser and Meta
//     (components/WhatsAppCallDock.tsx); Cara never touches it while the call is live;
//   • the signalling (SDP offer/answer) goes browser → server action → Meta, and back via
//     the WhatsApp webhook's `calls` field (app/api/webhooks/whatsapp);
//   • live state lives in Redis for the length of a call, and the browser polls it — a
//     call lasts minutes, and Redis is already shared by the web and worker services;
//   • the durable record is an ordinary Call row: provider "whatsapp", callType
//     "human_handover" outbound and "inbound" inbound, so the call log, reports, CQS and
//     the handover SLA treat it exactly like a phone call;
//   • Meta records the call (with its own spoken disclosure to both sides) and deletes the
//     file after 7 days, so we copy it into CallRecording and transcribe + score it like
//     any other recording.
//
// Inbound calls ring every counsellor who may take that patient (the owner, managers, and
// for a caller nobody owns yet, every telecaller) in the Cara tab they have open. The
// first to accept gets it; a first-time caller's lead becomes theirs.
import type { Call } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { redis } from "@/lib/redis";
import { can } from "@/lib/rbac";
import { canSeeLead, type SessionUser } from "@/lib/authz";
import { phoneFor } from "@/lib/phoneMask";
import { writeAudit } from "@/lib/audit";
import { beginConsultation, endConsultation } from "@/lib/presence";
import { findOrCreateLeadByPhone, isServiceWindowOpen, messageBlock, saveMessage } from "@/lib/messages";
import { startInboundCall, markInboundConnected, markInboundMissed } from "@/lib/inboundCallLog";
import { claimUnownedLead } from "@/lib/salesReps";
import { transcribeAndScoreCall } from "@/lib/callTranscription";
import { STORED_RECORDING_PREFIX } from "@/lib/providers/recordings";
import {
  answerWhatsAppCall,
  downloadCallRecording,
  getCallPermission,
  isRecordingRequested,
  isWhatsAppCallingEnabled,
  sendCallPermissionRequest,
  startWhatsAppCall,
  terminateWhatsAppCall,
  type CallPermission,
} from "@/lib/providers/whatsappCalls";
import { logger } from "@/lib/logger";

// ── Live state (Redis) ───────────────────────────────────────────────────────────────

type LiveState = "ringing" | "incoming" | "connecting" | "connected" | "ended";

type LiveCall = {
  callId: string;
  wacid: string | null;
  leadId: string;
  direction: "outbound" | "inbound";
  state: LiveState;
  /// The User who placed or picked up the call — the only one who sees the SDP.
  handlerUserId: string | null;
  /// Meta's SDP answer to our offer (outbound) or the patient's offer (inbound).
  remoteSdp: string | null;
  connectedAt: number | null;
  endedReason: string | null;
};

const LIVE_TTL_S = 3 * 60 * 60;
/// Meta gives ~30–60s to answer an inbound call before it rings out.
const INCOMING_TTL_MS = 60_000;
const INCOMING_KEY = "wa-calls:incoming";
const liveKey = (callId: string) => `wa-call:${callId}`;
const claimKey = (callId: string) => `wa-call-claim:${callId}`;

async function readLive(callId: string): Promise<LiveCall | null> {
  const raw = await redis.get(liveKey(callId)).catch(() => null);
  return raw ? (JSON.parse(raw) as LiveCall) : null;
}

async function writeLive(live: LiveCall): Promise<void> {
  await redis.set(liveKey(live.callId), JSON.stringify(live), "EX", LIVE_TTL_S);
}

async function patchLive(callId: string, patch: Partial<LiveCall>): Promise<LiveCall | null> {
  const live = await readLive(callId);
  if (!live) return null;
  // An ended call stays ended: a late "connect" must not revive it.
  if (live.state === "ended" && patch.state && patch.state !== "ended") return live;
  const next = { ...live, ...patch };
  await writeLive(next);
  return next;
}

// ── What the browser sees ────────────────────────────────────────────────────────────

export type LiveCallView = {
  callId: string;
  leadId: string;
  leadName: string;
  /// Masked for a role without leads.viewPhone.
  phone: string;
  direction: "outbound" | "inbound";
  state: LiveState;
  remoteSdp: string | null;
  connectedAt: number | null;
  endedReason: string | null;
};

async function viewFor(user: SessionUser, live: LiveCall): Promise<LiveCallView | null> {
  const lead = await prisma.lead.findUnique({ where: { id: live.leadId }, select: { name: true, phone: true } });
  if (!lead) return null;
  return {
    callId: live.callId,
    leadId: live.leadId,
    leadName: lead.name,
    phone: phoneFor(user.role, lead.phone),
    direction: live.direction,
    state: live.state,
    // The SDP is for the browser that owns the call, nobody else's.
    remoteSdp: live.handlerUserId === user.id ? live.remoteSdp : null,
    connectedAt: live.connectedAt,
    endedReason: live.endedReason,
  };
}

/// A call's live state, for the browser that placed or picked it up.
export async function liveCallFor(user: SessionUser, callId: string): Promise<LiveCallView | null> {
  const live = await readLive(callId);
  if (!live || live.handlerUserId !== user.id) return null;
  return viewFor(user, live);
}

type Fail = { ok: false; error: string };

async function repFor(user: SessionUser) {
  return user.salesRepId
    ? prisma.salesRep.findUnique({ where: { id: user.salesRepId }, select: { id: true, name: true } })
    : null;
}

// ── Permission to call ───────────────────────────────────────────────────────────────

export type PermissionView = CallPermission & { windowOpen: boolean; enabled: true } | { enabled: false };

/// Where this patient stands: may we call, may we ask. Meta is asked every time — a
/// permission lapses after 7 days, or is revoked after 4 unanswered calls, silently.
export async function callPermissionFor(leadId: string): Promise<{ ok: true; data: PermissionView } | Fail> {
  if (!isWhatsAppCallingEnabled()) return { ok: true, data: { enabled: false } };
  const lead = await prisma.lead.findUnique({ where: { id: leadId }, select: { phone: true } });
  if (!lead) return { ok: false, error: "Lead not found" };
  const [perm, windowOpen] = await Promise.all([getCallPermission(lead.phone), isServiceWindowOpen(leadId)]);
  if (!perm.ok) return perm;
  return { ok: true, data: { ...perm.data, windowOpen, enabled: true } };
}

/// Ask the patient, on WhatsApp, to allow calls from the clinic. Meta allows one request a
/// day and two a week per patient. Logged on the thread like any message.
export async function requestCallPermission(user: SessionUser, leadId: string): Promise<{ ok: true } | Fail> {
  if (!isWhatsAppCallingEnabled()) return { ok: false, error: "WhatsApp calling is not switched on" };
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) return { ok: false, error: "Lead not found" };
  const blocked = await messageBlock(lead);
  if (blocked) return { ok: false, error: blocked };

  const clinic = process.env.CLINIC_NAME ?? "Cara Clinic";
  const body = `${clinic} would like to call you on WhatsApp to help with your enquiry. Tap below to allow calls.`;
  const windowOpen = await isServiceWindowOpen(leadId);
  const res = await sendCallPermissionRequest(lead.phone, { windowOpen, body });
  await saveMessage({
    leadId,
    direction: "outbound",
    waId: res.ok ? res.data.waId : undefined,
    type: "interactive",
    body: `📞 Asked permission to call on WhatsApp`,
    status: res.ok ? "sent" : "failed",
    error: res.ok ? undefined : res.error,
    automated: false,
    sentBy: user.email ?? undefined,
  }).catch((err) => logger.error(`Call-permission request: could not log on lead ${leadId}: ${String(err)}`));
  if (!res.ok) return res;
  void writeAudit({
    actorId: user.id, actorEmail: user.email, action: "lead.call", entityType: "lead", entityId: leadId,
    newValue: "Asked permission to call on WhatsApp",
  });
  return { ok: true };
}

// ── Outbound ─────────────────────────────────────────────────────────────────────────

/// Place a WhatsApp call to a lead. `sdpOffer` is the browser's complete offer (ICE
/// gathered). The Call row exists before Meta is asked, so every press is in the log.
export async function startOutboundCall(
  user: SessionUser,
  leadId: string,
  sdpOffer: string,
): Promise<{ ok: true; callId: string } | Fail> {
  if (!isWhatsAppCallingEnabled()) return { ok: false, error: "WhatsApp calling is not switched on" };
  if (!user.id) return { ok: false, error: "Not signed in" };
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) return { ok: false, error: "Lead not found" };
  // Like click-to-call: an opt-out suppresses automated outreach, not a counsellor
  // calling back — and Meta won't connect a patient who hasn't allowed calls anyway.
  if (lead.deletedAt) return { ok: false, error: "Lead is in the trash" };

  const rep = await repFor(user);
  const call = await prisma.call.create({
    data: { leadId, callType: "human_handover", provider: "whatsapp", outcome: "ringing", handledById: rep?.id },
  });
  const res = await startWhatsAppCall(lead.phone, sdpOffer, call.id);
  if (!res.ok) {
    await prisma.call
      .update({ where: { id: call.id }, data: { outcome: "failed", transcript: res.error } })
      .catch(() => {});
    return res;
  }
  await prisma.call.update({ where: { id: call.id }, data: { providerSid: res.data.wacid } });
  await writeLive({
    callId: call.id, wacid: res.data.wacid, leadId, direction: "outbound", state: "ringing",
    handlerUserId: user.id, remoteSdp: null, connectedAt: null, endedReason: null,
  });
  if (rep) void beginConsultation(rep.id);
  void writeAudit({
    actorId: user.id, actorEmail: user.email, action: "lead.call", entityType: "lead", entityId: leadId,
    newValue: rep ? `WhatsApp call by ${rep.name}` : "WhatsApp call placed",
  });
  logger.info(`WhatsApp call ${call.id} to lead ${leadId} started (${res.data.wacid})`);
  return { ok: true, callId: call.id };
}

/// Hang up — either direction, by the counsellor on it.
export async function hangUp(user: SessionUser, callId: string): Promise<{ ok: true } | Fail> {
  const live = await readLive(callId);
  if (!live || live.handlerUserId !== user.id) return { ok: false, error: "Not your call" };
  if (live.wacid) await terminateWhatsAppCall(live.wacid);
  // The terminate webhook settles the row; this makes the browser's view immediate.
  await patchLive(callId, { state: "ended", endedReason: live.state === "connected" ? "You hung up" : "Cancelled" });
  return { ok: true };
}

// ── Inbound ──────────────────────────────────────────────────────────────────────────

async function mayTake(user: SessionUser, leadId: string): Promise<boolean> {
  if (!can(user.role, "leads.call")) return false;
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: {
      assignedRepId: true,
      createdById: true,
      accessGrants: { select: { granteeId: true, revokedAt: true, expiresAt: true } },
    },
  });
  if (!lead) return false;
  // Nobody owns a first-time caller yet — anyone who takes calls may pick it up.
  return !lead.assignedRepId || canSeeLead(user, lead);
}

/// The inbound calls ringing right now that this user may answer.
export async function incomingFor(user: SessionUser): Promise<LiveCallView[]> {
  if (!isWhatsAppCallingEnabled() || !can(user.role, "leads.call")) return [];
  const now = Date.now();
  await redis.zremrangebyscore(INCOMING_KEY, 0, now).catch(() => {});
  const ids = await redis.zrangebyscore(INCOMING_KEY, now, "+inf").catch(() => [] as string[]);
  const out: LiveCallView[] = [];
  for (const id of ids) {
    const live = await readLive(id);
    if (!live || live.state !== "incoming") continue;
    if (!(await mayTake(user, live.leadId))) continue;
    const view = await viewFor(user, live);
    if (view) out.push(view);
  }
  return out;
}

/// Take an inbound call. The first counsellor to claim it gets it (one Redis SET NX);
/// everyone else's ring stops on their next poll. Returns the patient's SDP offer, which
/// the browser answers with `answerIncoming`.
export async function claimIncoming(user: SessionUser, callId: string): Promise<{ ok: true; offerSdp: string } | Fail> {
  if (!user.id) return { ok: false, error: "Not signed in" };
  const live = await readLive(callId);
  if (!live || live.state !== "incoming" || !live.remoteSdp) return { ok: false, error: "That call has ended." };
  if (!(await mayTake(user, live.leadId))) return { ok: false, error: "You can't take this call." };
  const won = await redis.set(claimKey(callId), user.id, "EX", 120, "NX");
  if (won !== "OK") return { ok: false, error: "A colleague picked it up." };
  await redis.zrem(INCOMING_KEY, callId).catch(() => {});
  await patchLive(callId, { state: "connecting", handlerUserId: user.id });
  return { ok: true, offerSdp: live.remoteSdp };
}

/// The browser couldn't answer after all (no microphone, say) — put the call back.
export async function releaseIncoming(user: SessionUser, callId: string): Promise<void> {
  const holder = await redis.get(claimKey(callId)).catch(() => null);
  if (holder !== user.id) return;
  await redis.del(claimKey(callId)).catch(() => {});
  const live = await patchLive(callId, { state: "incoming", handlerUserId: null });
  if (live && live.state === "incoming") await redis.zadd(INCOMING_KEY, Date.now() + 30_000, callId).catch(() => {});
}

/// Send the browser's SDP answer to Meta and connect.
export async function answerIncoming(user: SessionUser, callId: string, sdpAnswer: string): Promise<{ ok: true } | Fail> {
  const holder = await redis.get(claimKey(callId)).catch(() => null);
  const live = await readLive(callId);
  if (!live || holder !== user.id || !live.wacid) return { ok: false, error: "That call has ended." };

  const res = await answerWhatsAppCall(live.wacid, sdpAnswer, callId);
  if (!res.ok) {
    await releaseIncoming(user, callId);
    return res;
  }
  const rep = await repFor(user);
  await markInboundConnected(callId, { repId: rep?.id });
  // A first-time caller becomes the lead of whoever answered (as on the phone line).
  if (rep) {
    await claimUnownedLead(live.leadId, rep.id, "Answered their first WhatsApp call to the clinic").catch(() => false);
    void beginConsultation(rep.id);
  }
  if (isRecordingRequested()) {
    // Meta played the recording disclosure to both sides before recording (§C1).
    await prisma.call.update({ where: { id: callId }, data: { recordingConsent: true } }).catch(() => {});
  }
  await patchLive(callId, { state: "connected", connectedAt: Date.now() });
  logger.info(`WhatsApp inbound call ${callId} answered by ${user.email ?? user.id}`);
  return { ok: true };
}

// ── Webhook (`calls` field) ──────────────────────────────────────────────────────────

export type WaCallEvent = {
  id?: string;
  from?: string;
  event?: string;
  direction?: string;
  status?: string;
  duration?: number;
  session?: { sdp_type?: string; sdp?: string };
  biz_opaque_callback_data?: string;
  call_recording?: { audio?: { id?: string; url?: string; mime_type?: string } };
};

export type WaCallStatus = { id?: string; status?: string; biz_opaque_callback_data?: string };

async function callForEvent(wacid?: string, opaque?: string): Promise<Call | null> {
  if (opaque) {
    const byId = await prisma.call.findUnique({ where: { id: opaque } });
    if (byId) return byId;
  }
  return wacid ? prisma.call.findUnique({ where: { providerSid: wacid } }) : null;
}

/// One entry of the webhook's `calls` array.
export async function onCallEvent(ev: WaCallEvent, contactName?: string): Promise<void> {
  if (!ev.id) return;
  switch (ev.event) {
    case "connect":
      if (ev.direction === "USER_INITIATED") return onIncoming(ev, contactName);
      return onOutboundAnswerSdp(ev);
    case "terminate":
      return onTerminate(ev);
    case "call_recording_available":
      return onRecording(ev);
    default:
      logger.info(`WhatsApp call ${ev.id}: unhandled event ${ev.event}`);
  }
}

/// Meta's SDP answer to our outbound offer — hand it to the browser.
async function onOutboundAnswerSdp(ev: WaCallEvent): Promise<void> {
  const call = await callForEvent(ev.id, ev.biz_opaque_callback_data);
  if (!call || !ev.session?.sdp) return;
  await patchLive(call.id, { remoteSdp: ev.session.sdp });
}

async function onIncoming(ev: WaCallEvent, contactName?: string): Promise<void> {
  if (!ev.from || !ev.session?.sdp || !ev.id) return;
  if (!isWhatsAppCallingEnabled()) {
    logger.warn(`WhatsApp call ${ev.id} from a patient arrived while calling is switched off in Cara`);
    return;
  }
  const { lead } = await findOrCreateLeadByPhone(ev.from, contactName);
  const call = await startInboundCall({ leadId: lead.id, providerSid: ev.id, provider: "whatsapp" });
  if (!call) return;
  // Meta retries webhooks; the first one set the call ringing.
  if (await readLive(call.id)) return;
  await writeLive({
    callId: call.id, wacid: ev.id, leadId: lead.id, direction: "inbound", state: "incoming",
    handlerUserId: null, remoteSdp: ev.session.sdp, connectedAt: null, endedReason: null,
  });
  await redis.zadd(INCOMING_KEY, Date.now() + INCOMING_TTL_MS, call.id);
  logger.info(`WhatsApp call ${call.id} from lead ${lead.id} is ringing in Cara`);
}

/// Ringing / accepted / rejected, for outbound calls. Rejected also sends a terminate.
export async function onCallStatus(st: WaCallStatus): Promise<void> {
  if (st.status !== "REJECTED" && st.status !== "ACCEPTED") return;
  const call = await callForEvent(st.id, st.biz_opaque_callback_data);
  if (!call) return;
  if (st.status === "ACCEPTED") {
    await prisma.call
      .update({
        where: { id: call.id },
        // Meta played the recording disclosure to both sides before recording (§C1).
        data: { outcome: "connected", ...(isRecordingRequested() ? { recordingConsent: true } : {}) },
      })
      .catch(() => {});
    await patchLive(call.id, { state: "connected", connectedAt: Date.now() });
    return;
  }
  await prisma.call
    .updateMany({ where: { id: call.id, outcome: "ringing" }, data: { outcome: "no_answer", transcript: "The patient declined the WhatsApp call." } })
    .catch(() => {});
  await patchLive(call.id, { state: "ended", endedReason: "The patient declined" });
}

async function onTerminate(ev: WaCallEvent): Promise<void> {
  const call = await callForEvent(ev.id, ev.biz_opaque_callback_data);
  if (!call) return;
  const live = await readLive(call.id);
  const duration = typeof ev.duration === "number" && ev.duration > 0 ? ev.duration : null;

  if (call.callType === "inbound") {
    if (duration) await markInboundConnected(call.id, { duration });
    else await markInboundMissed(call.id, { reason: "Nobody in Cara answered the patient's WhatsApp call." });
  } else if (duration) {
    await prisma.call.update({ where: { id: call.id }, data: { outcome: "connected", duration } });
  } else {
    // Unanswered (or we cancelled first). Leave a decline/failure already recorded alone.
    const cancelled = live?.endedReason === "Cancelled";
    await prisma.call.updateMany({
      where: { id: call.id, outcome: "ringing" },
      data: cancelled ? { outcome: "cancelled" } : { outcome: "no_answer" },
    });
  }

  if (call.handledById) void endConsultation(call.handledById);
  await redis.zrem(INCOMING_KEY, call.id).catch(() => {});
  if (live && live.state !== "ended") {
    await patchLive(call.id, { state: "ended", endedReason: duration ? "Call ended" : "Not answered" });
  }
}

/// Copy Meta's recording into our database (it deletes its own after 7 days), then
/// transcribe and score it like a phone-call recording.
async function onRecording(ev: WaCallEvent): Promise<void> {
  const call = await callForEvent(ev.id, ev.biz_opaque_callback_data);
  const audio = ev.call_recording?.audio;
  if (!call || !audio) return;
  if (call.recordingUrl) return; // a retried webhook

  const file = await downloadCallRecording(audio);
  if (!file) {
    logger.error(`WhatsApp call ${call.id}: recording ${audio.id ?? "?"} could not be downloaded`);
    return;
  }
  const rec = await prisma.callRecording.upsert({
    where: { callId: call.id },
    create: { callId: call.id, mime: audio.mime_type ?? file.mime, size: file.buffer.length, bytes: new Uint8Array(file.buffer) },
    update: {},
  });
  const recordingUrl = `${STORED_RECORDING_PREFIX}${rec.id}`;
  const claimed = await prisma.call.updateMany({
    where: { id: call.id, recordingUrl: null },
    data: { recordingUrl, recordingConsent: true },
  });
  if (claimed.count === 0) return;
  logger.info(`WhatsApp call ${call.id}: recording stored (${file.buffer.length} bytes)`);
  void transcribeAndScoreCall(call.id, recordingUrl);
}

/// A patient answered a call-permission request. Logged on their thread; the permission
/// itself is read live from Meta whenever it matters.
export function permissionReplyText(reply: { response?: string; is_permanent?: boolean; expiration_timestamp?: string | number }): string {
  if (reply.response !== "accept") return "📞 Declined WhatsApp calls";
  if (reply.is_permanent) return "📞 Allowed WhatsApp calls (always)";
  const exp = reply.expiration_timestamp ? new Date(Number(reply.expiration_timestamp) * 1000) : null;
  return `📞 Allowed WhatsApp calls${exp ? ` until ${exp.toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "numeric", month: "short" })}` : ""}`;
}
