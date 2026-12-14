// WhatsApp conversation service (§3.1.3). One place that persists every message
// (inbound replies, automated sends, manual agent sends) against a lead so the
// profile shows ONE continuous thread, and that enforces WhatsApp's 24h
// customer-service window before a free-form text can go out.
//
// The low-level Graph API call lives in lib/providers/whatsapp.ts; this module
// adds the lead lookup + persistence + window logic on top.
import type { Message, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { publishLeadMessageEvent } from "@/lib/realtime";
import { pickOwnerRep, assignLeadToRep } from "@/lib/salesReps";
import { extractBodyParams, isTemplateDisabled, renderTemplateBody } from "@/lib/whatsappTemplates";
import {
  sendWhatsAppText,
  sendWhatsAppTemplate,
  uploadWhatsAppMedia,
  sendWhatsAppDocument,
  sendWhatsAppDocumentTemplate,
  sendWhatsAppButtons,
  sendWhatsAppList,
  sendWhatsAppImageLink,
  sendWhatsAppMedia,
} from "@/lib/providers/whatsapp";
import type { AttachmentKind } from "@/lib/whatsappMedia";
import { logger } from "@/lib/logger";

// Meta's customer-service window: once a lead messages us, we may send free-form
// text for 24h. Outside it, only an approved TEMPLATE can re-open the thread.
export const SERVICE_WINDOW_MS = 24 * 60 * 60 * 1000;

/// The last 10 digits of a phone number — the comparison key used everywhere a
/// number is matched (dedupe, inbound routing, the shared thread), so `+919876543210`,
/// `919876543210` and `9876543210` are one person. Empty when there aren't enough
/// digits to be confident.
export function phoneKey(phone: string): string {
  const last10 = (phone.match(/\d/g)?.join("") ?? "").slice(-10);
  return last10.length >= 7 ? last10 : "";
}

/// Find the canonical lead for an inbound WhatsApp number (last-10-digit match,
/// oldest record — mirrors lib/leadIntake dedupe). Returns null if unknown.
export async function findLeadByPhone(phone: string) {
  const last10 = phoneKey(phone);
  if (!last10) return null;
  return prisma.lead.findFirst({
    where: { phone: { contains: last10 } },
    orderBy: { createdAt: "asc" },
  });
}

/// Every lead record that shares this lead's phone number — the same human being,
/// filed more than once.
///
/// **Why the thread is keyed on the NUMBER rather than the lead row.** WhatsApp has
/// one conversation per phone number; the CRM can hold several lead records for it
/// (a walk-in typed in by the front desk, a web form, an ad — all the same patient).
/// Inbound replies are routed to the OLDEST matching record, so a counsellor working
/// any of the others saw an empty thread and a permanently closed 24h window while
/// the reply sat on a record nobody had open. Reading the conversation by number
/// makes every record show the same, complete thread — which is what the patient
/// sees at their end, and the only version that is actually true.
///
/// Returns the ids oldest-first and always includes `leadId` itself, so a caller can
/// use the result unconditionally. Deleted records are excluded — a trashed duplicate
/// shouldn't drag its history back into view.
export async function leadIdsSharingPhone(leadId: string): Promise<string[]> {
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: { id: true, phone: true },
  });
  if (!lead) return [leadId];
  const key = phoneKey(lead.phone);
  if (!key) return [leadId];

  const siblings = await prisma.lead.findMany({
    where: { phone: { contains: key }, deletedAt: null },
    orderBy: { createdAt: "asc" },
    select: { id: true },
  });
  const ids = siblings.map((s) => s.id);
  return ids.includes(leadId) ? ids : [leadId, ...ids];
}

/// Find the lead for an inbound WhatsApp number, or create one when an unknown
/// number messages cold (Phase 2). New leads come in as source "whatsapp",
/// manual_followup, and are NEVER auto-called (a human triages the chat first).
/// `waName` is the sender's WhatsApp profile name, if the webhook provided it.
export async function findOrCreateLeadByPhone(
  phone: string,
  waName?: string,
): Promise<{ lead: NonNullable<Awaited<ReturnType<typeof findLeadByPhone>>>; created: boolean }> {
  const existing = await findLeadByPhone(phone);
  if (existing) return { lead: existing, created: false };

  const digits = phone.match(/\d/g)?.join("") ?? "";
  const lead = await prisma.lead.create({
    data: {
      name: waName?.trim() || "WhatsApp lead",
      phone: digits ? `+${digits}` : phone,
      source: "whatsapp",
      status: "manual_followup",
    },
  });
  logger.info(`Created lead ${lead.id} from inbound WhatsApp ${phone} (${waName ?? "no name"})`);

  // Ownership (§3.1 RBAC) — a cold WhatsApp enquiry is a lead like any other, so it
  // gets a counsellor round-robin the same way intake does. Without this the chat
  // would sit in nobody's "my leads" and there'd be no owner to hand over to.
  // Best-effort: an assignment failure must not lose the inbound message.
  try {
    const owner = await pickOwnerRep();
    if (owner) await assignLeadToRep(lead.id, owner.id);
    else logger.warn(`WhatsApp lead ${lead.id} has no owner — no active sales rep on the roster`);
  } catch (err) {
    logger.error(`Failed to assign owner for WhatsApp lead ${lead.id}: ${String(err)}`);
  }

  return { lead, created: true };
}

/// Persist a message and nudge any open chat window for that lead (§realtime).
/// Every write to the thread goes through here so the live stream can't miss one.
export async function saveMessage(data: Prisma.MessageUncheckedCreateInput): Promise<Message> {
  const message = await prisma.message.create({ data });
  void publishLeadMessageEvent(message.leadId);
  return message;
}

/// Is the 24h free-form window currently open for this lead? True iff the most recent
/// INBOUND message from this PHONE NUMBER arrived within the last 24h.
///
/// Meta grants the window per number, not per CRM record: once the patient writes to
/// us, we may reply freely for 24h no matter which of their duplicate records is on
/// screen. Checking one record's rows used to report the window closed while it was
/// open at Meta's end — the counsellor was pushed into sending a template for a
/// conversation the patient had just opened.
export async function isServiceWindowOpen(leadId: string, now = new Date()): Promise<boolean> {
  const ids = await leadIdsSharingPhone(leadId);
  const last = await prisma.message.findFirst({
    where: { leadId: { in: ids }, direction: "inbound" },
    orderBy: { createdAt: "desc" },
    select: { createdAt: true },
  });
  if (!last) return false;
  return now.getTime() - last.createdAt.getTime() < SERVICE_WINDOW_MS;
}

type RecordInboundInput = {
  leadId: string;
  waId?: string;
  type?: string;
  body?: string;
  mediaId?: string;
};

/// Persist an inbound reply. Idempotent on waId (Meta retries webhooks).
export async function recordInbound(input: RecordInboundInput): Promise<Message> {
  const data = {
    leadId: input.leadId,
    direction: "inbound",
    waId: input.waId,
    type: input.type ?? "text",
    body: input.body,
    mediaId: input.mediaId,
    status: "received",
    automated: false,
  };
  if (input.waId) {
    const message = await prisma.message.upsert({
      where: { waId: input.waId },
      create: data,
      update: {},
    });
    void publishLeadMessageEvent(message.leadId);
    return message;
  }
  return saveMessage(data);
}

/// Update an outbound message's delivery status from a status webhook.
export async function updateMessageStatus(
  waId: string,
  status: string,
  error?: string,
): Promise<void> {
  await prisma.message.updateMany({ where: { waId }, data: { status, error } });
  // Push the sent→delivered→read tick to any open chat window (§realtime).
  const row = await prisma.message.findFirst({ where: { waId }, select: { leadId: true } });
  if (row) void publishLeadMessageEvent(row.leadId);
}

/// Why a message may NOT go to this lead, or null when it may. The one consent rule for
/// every channel — WhatsApp here, and SMS / email in the reminder and recall senders, which
/// call this before sending (they used to skip consent entirely, so "no" stopped WhatsApp
/// only).
///   • a lead in the trash gets nothing;
///   • a CARE message (`clinical`) follows clinical consent and the patient's latest
///     "messages about my appointments" answer (ConsentRecord `appointment_messages`), not
///     the marketing opt-out;
///   • anything else follows the marketing opt-out.
export async function messageBlock(
  lead: { id: string; deletedAt: Date | null; optedOut: boolean; consentClinical: boolean | null },
  opts: { clinical?: boolean } = {},
): Promise<string | null> {
  if (lead.deletedAt) return "Lead is in the trash";
  if (!opts.clinical) return lead.optedOut ? "Lead has opted out of messaging" : null;
  if (lead.consentClinical === false) return "Clinical consent withheld — care messages are not permitted";
  const latest = await prisma.consentRecord.findFirst({
    where: { leadId: lead.id, purpose: "appointment_messages" },
    orderBy: { createdAt: "desc" },
    select: { granted: true },
  });
  if (latest?.granted === false) return "The patient declined messages about their appointments";
  return null;
}

/// `messageBlock` by lead id, for senders that hold only the id.
export async function messageBlockFor(leadId: string, opts: { clinical?: boolean } = {}): Promise<string | null> {
  const lead = await prisma.lead.findUnique({
    where: { id: leadId },
    select: { id: true, deletedAt: true, optedOut: true, consentClinical: true },
  });
  return lead ? messageBlock(lead, opts) : "Lead not found";
}

type SendOpts = {
  /// true = system/AI-sent (automated outreach); false/omitted = manual agent send.
  automated?: boolean;
  /// agent email for manual sends (shown in the thread; null for automated).
  sentBy?: string;
  /// true = a MEDICAL CARE message, not marketing (§post-sales check-ins). Care
  /// messages are governed by CLINICAL consent, so they are exempt from the
  /// `optedOut` marketing suppression — a patient who unsubscribed from promotions
  /// still gets their day-7 post-op check-in. An explicit `consentClinical === false`
  /// still refuses. Set by lib/postSales/ (care check-ins) and lib/scheduling/
  /// (appointment reminders and changes — transactional, §3.2 2.4); nothing else.
  clinical?: boolean;
};

/// Log a blocked/undelivered outbound so it's VISIBLE in the thread instead of
/// silently vanishing (e.g. a chatbot reply that couldn't go out because the 24h
/// window was closed). Returns the standard error result.
async function logBlocked(
  leadId: string,
  type: string,
  body: string,
  error: string,
  opts: SendOpts,
): Promise<{ ok: false; error: string }> {
  await saveMessage({
    leadId, direction: "outbound", type, body,
    status: "failed", error,
    automated: opts.automated ?? false, sentBy: opts.sentBy,
  }).catch(() => {});
  return { ok: false, error };
}

/// Send a free-form text to a lead and log it. Enforces the 24h window — returns
/// an error result (no send) if the window is closed; use a template instead.
export async function sendLeadText(
  leadId: string,
  body: string,
  opts: SendOpts = {},
): Promise<{ ok: true; message: Message } | { ok: false; error: string }> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) return { ok: false, error: "Lead not found" };
  // A care / appointment message follows CLINICAL consent, not the marketing opt-out
  // (§post-sales, §3.2 2.4) — see messageBlock.
  const blocked = await messageBlock(lead, opts);
  if (blocked) return { ok: false, error: blocked };
  if (!(await isServiceWindowOpen(leadId))) {
    return logBlocked(leadId, "text", body, "Outside the 24h window — needs an approved template", opts);
  }

  const res = await sendWhatsAppText(lead.phone, body);
  const message = await saveMessage({
    leadId,
    direction: "outbound",
    waId: res.ok ? res.waId : undefined,
    type: "text",
    body,
    status: res.ok ? "sent" : "failed",
    error: res.ok ? undefined : res.error,
    automated: opts.automated ?? false,
    sentBy: opts.sentBy,
  });
  if (!res.ok) {
    logger.error(`WhatsApp text to lead ${leadId} failed: ${res.error}`);
    return { ok: false, error: res.error };
  }
  return { ok: true, message };
}

/// Send a PDF (or other document) to a lead over WhatsApp and log it. Like free
/// text this is a session message — enforces the 24h window. Uploads the bytes to
/// Meta, then sends by media id.
export async function sendLeadDocument(
  leadId: string,
  file: { buffer: Buffer; filename: string; mime?: string },
  caption?: string,
  opts: SendOpts & {
    /// Approved document-header template used to send PROACTIVELY when the 24h
    /// window is closed. Omit to require an open window (fails otherwise).
    fallbackTemplate?: { name: string; lang: string; bodyParams?: string[] };
  } = {},
): Promise<{ ok: true; message: Message } | { ok: false; error: string }> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) return { ok: false, error: "Lead not found" };
  if (lead.optedOut) return { ok: false, error: "Lead has opted out of messaging" };

  const windowOpen = await isServiceWindowOpen(leadId);
  if (!windowOpen && !opts.fallbackTemplate) {
    return { ok: false, error: "Outside the 24h window — an approved document template is needed to send proactively" };
  }

  const mediaId = await uploadWhatsAppMedia(file.buffer, file.mime ?? "application/pdf", file.filename);
  if (!mediaId) return { ok: false, error: "Could not upload the document to WhatsApp" };

  // Inside the window → plain document message; outside → approved template.
  const res = windowOpen
    ? await sendWhatsAppDocument(lead.phone, mediaId, file.filename, caption)
    : await sendWhatsAppDocumentTemplate(
        lead.phone,
        opts.fallbackTemplate!.name,
        opts.fallbackTemplate!.lang,
        mediaId,
        file.filename,
        opts.fallbackTemplate!.bodyParams,
      );

  const message = await saveMessage({
    leadId,
    direction: "outbound",
    waId: res.ok ? res.waId : undefined,
    type: windowOpen ? "document" : "template",
    body: caption ? `[document] ${file.filename} — ${caption}` : `[document] ${file.filename}`,
    templateName: windowOpen ? undefined : opts.fallbackTemplate!.name,
    status: res.ok ? "sent" : "failed",
    error: res.ok ? undefined : res.error,
    automated: opts.automated ?? false,
    sentBy: opts.sentBy,
  });
  if (!res.ok) {
    logger.error(`WhatsApp document to lead ${leadId} failed: ${res.error}`);
    return { ok: false, error: res.error };
  }
  return { ok: true, message };
}

/// Send a chat attachment — a photo, video, voice note or document an agent picked
/// in the composer — and log it with its media id, so the thread shows it the way it
/// shows a patient's own photos. 24h window only, like free text. Audio can't carry a
/// caption on WhatsApp, so a caption typed with one follows as a separate text.
export async function sendLeadAttachment(
  leadId: string,
  file: { buffer: Buffer; filename: string; mime: string; kind: AttachmentKind },
  caption: string | undefined,
  opts: SendOpts = {},
): Promise<{ ok: true; message: Message } | { ok: false; error: string }> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) return { ok: false, error: "Lead not found" };
  const blocked = await messageBlock(lead, opts);
  if (blocked) return { ok: false, error: blocked };
  const label = file.kind === "image" ? (caption ?? "[image]") : `[${file.kind}] ${file.filename}${caption ? ` — ${caption}` : ""}`;
  if (!(await isServiceWindowOpen(leadId))) {
    return logBlocked(leadId, file.kind, label, "Outside the 24h window — needs an approved template", opts);
  }

  const mediaId = await uploadWhatsAppMedia(file.buffer, file.mime, file.filename);
  if (!mediaId) return { ok: false, error: `Could not upload "${file.filename}" to WhatsApp` };

  const res = await sendWhatsAppMedia(lead.phone, file.kind, mediaId, { filename: file.filename, caption });
  const message = await saveMessage({
    leadId,
    direction: "outbound",
    waId: res.ok ? res.waId : undefined,
    type: file.kind,
    body: file.kind === "audio" ? `[audio] ${file.filename}` : label,
    mediaId,
    status: res.ok ? "sent" : "failed",
    error: res.ok ? undefined : res.error,
    automated: opts.automated ?? false,
    sentBy: opts.sentBy,
  });
  if (!res.ok) {
    logger.error(`WhatsApp ${file.kind} to lead ${leadId} failed: ${res.error}`);
    return { ok: false, error: res.error };
  }
  if (file.kind === "audio" && caption) await sendLeadText(leadId, caption, opts);
  return { ok: true, message };
}

/// Send interactive reply buttons to a lead and log it (chatbot runtime, Phase 3).
/// 24h-window only, like free text.
export async function sendLeadButtons(
  leadId: string,
  text: string,
  buttons: { id: string; title: string }[],
  opts: SendOpts = {},
): Promise<{ ok: true; message: Message } | { ok: false; error: string }> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) return { ok: false, error: "Lead not found" };
  if (lead.optedOut) return { ok: false, error: "Lead has opted out of messaging" };
  if (!(await isServiceWindowOpen(leadId)))
    return logBlocked(leadId, "interactive", `${text}  [${buttons.map((x) => x.title).join(" / ")}]`, "Outside the 24h window — needs an approved template", opts);

  const res = await sendWhatsAppButtons(lead.phone, text, buttons);
  const message = await saveMessage({
    leadId, direction: "outbound", waId: res.ok ? res.waId : undefined,
    type: "interactive", body: `${text}  [${buttons.map((b) => b.title).join(" / ")}]`,
    status: res.ok ? "sent" : "failed", error: res.ok ? undefined : res.error,
    automated: opts.automated ?? true, sentBy: opts.sentBy,
  });
  return res.ok ? { ok: true, message } : { ok: false, error: res.error };
}

/// Send an interactive list to a lead and log it (chatbot runtime). 24h-window only.
export async function sendLeadList(
  leadId: string,
  text: string,
  buttonText: string,
  rows: { id: string; title: string; description?: string }[],
  opts: SendOpts = {},
): Promise<{ ok: true; message: Message } | { ok: false; error: string }> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) return { ok: false, error: "Lead not found" };
  if (lead.optedOut) return { ok: false, error: "Lead has opted out of messaging" };
  if (!(await isServiceWindowOpen(leadId)))
    return logBlocked(leadId, "interactive", `${text}  [list: ${rows.map((r) => r.title).join(", ")}]`, "Outside the 24h window — needs an approved template", opts);

  const res = await sendWhatsAppList(lead.phone, text, buttonText, rows);
  const message = await saveMessage({
    leadId, direction: "outbound", waId: res.ok ? res.waId : undefined,
    type: "interactive", body: `${text}  [list: ${rows.map((r) => r.title).join(", ")}]`,
    status: res.ok ? "sent" : "failed", error: res.ok ? undefined : res.error,
    automated: opts.automated ?? true, sentBy: opts.sentBy,
  });
  return res.ok ? { ok: true, message } : { ok: false, error: res.error };
}

/// Send an image (by link) to a lead and log it (chatbot runtime). 24h-window only.
export async function sendLeadImage(
  leadId: string,
  url: string,
  caption: string | undefined,
  opts: SendOpts = {},
): Promise<{ ok: true; message: Message } | { ok: false; error: string }> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) return { ok: false, error: "Lead not found" };
  if (lead.optedOut) return { ok: false, error: "Lead has opted out of messaging" };
  if (!(await isServiceWindowOpen(leadId)))
    return logBlocked(leadId, "image", caption ? `[image] ${caption}` : "[image]", "Outside the 24h window — needs an approved template", opts);

  const res = await sendWhatsAppImageLink(lead.phone, url, caption);
  const message = await saveMessage({
    leadId, direction: "outbound", waId: res.ok ? res.waId : undefined,
    type: "image", body: caption ? `[image] ${caption}` : "[image]",
    status: res.ok ? "sent" : "failed", error: res.ok ? undefined : res.error,
    automated: opts.automated ?? true, sentBy: opts.sentBy,
  });
  return res.ok ? { ok: true, message } : { ok: false, error: res.error };
}

/// Send an approved template to a lead and log it. Templates may be sent any time
/// (they're how you re-open a closed window / start business-initiated outreach).
export async function sendLeadTemplate(
  leadId: string,
  templateName: string,
  languageCode = "en_US",
  components?: unknown[],
  opts: SendOpts & {
    /// The file a media-header template carries (already uploaded to Meta, and named in
    /// `components`), logged so the thread can open it like any attachment.
    headerMediaId?: string;
  } = {},
): Promise<{ ok: true; message: Message } | { ok: false; error: string }> {
  const lead = await prisma.lead.findUnique({ where: { id: leadId } });
  if (!lead) return { ok: false, error: "Lead not found" };
  // A clinical care message is exempt from the marketing opt-out (§post-sales), but
  // never from clinical consent being withheld — see messageBlock.
  const blocked = await messageBlock(lead, opts);
  if (blocked) return { ok: false, error: blocked };
  // Discontinued in the CRM (Templates screen) — the one gate every send path
  // (agent, chatbot, reminders, series, outreach) goes through.
  if (await isTemplateDisabled(templateName)) {
    logger.warn(`WhatsApp template "${templateName}" is disabled — not sent to lead ${leadId}`);
    return { ok: false, error: `Template "${templateName}" has been disabled` };
  }

  const res = await sendWhatsAppTemplate(lead.phone, templateName, languageCode, components);
  // Log what the PATIENT actually received — the approved body with its {{n}}
  // variables filled in — not just the template's internal name. `templateName`
  // is kept alongside it so the thread can still label the bubble. Falls back to
  // the name when the template can't be resolved (WABA down / not approved).
  const rendered = await renderTemplateBody(
    templateName,
    languageCode,
    extractBodyParams(components),
  ).catch(() => null);

  const message = await saveMessage({
    leadId,
    direction: "outbound",
    waId: res.ok ? res.waId : undefined,
    type: "template",
    body: rendered ?? `[template] ${templateName}`,
    templateName,
    mediaId: opts.headerMediaId,
    status: res.ok ? "sent" : "failed",
    error: res.ok ? undefined : res.error,
    automated: opts.automated ?? true,
    sentBy: opts.sentBy,
  });
  if (!res.ok) {
    logger.error(`WhatsApp template "${templateName}" to lead ${leadId} failed: ${res.error}`);
    return { ok: false, error: res.error };
  }
  return { ok: true, message };
}
