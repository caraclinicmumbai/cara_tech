// WhatsApp Business Calling API (Meta Cloud API, direct). The audio is WebRTC between the
// counsellor's browser and Meta; this module only carries the signalling — SDP offers and
// answers — and the permission checks around it. Call events (the SDP answer, ringing,
// hang-up, the recording) arrive on the WhatsApp webhook's `calls` field.
//
//   POST /{phone-number-id}/calls            connect | pre_accept | accept | reject | terminate
//   GET  /{phone-number-id}/call_permissions  may we call this patient / ask them?
//   POST /{phone-number-id}/messages          interactive call_permission_request
//
// Calling has to be switched on for the number first (POST /{phone-number-id}/settings,
// calling.status ENABLED — see scripts/whatsappCalling.ts) and the Meta app subscribed to
// the `calls` webhook field.
import axios from "axios";
import { humanGraphError } from "@/lib/providers/whatsapp";
import { logger } from "@/lib/logger";
import { GRAPH_NET, withGraphRetry } from "@/lib/providers/graphHttp";

const GRAPH = "https://graph.facebook.com";

function graphVersion(): string {
  return process.env.META_GRAPH_VERSION ?? "v21.0";
}

function creds(): { token: string; phoneId: string } | null {
  const token = process.env.WHATSAPP_TOKEN;
  const phoneId = process.env.WHATSAPP_PHONE_NUMBER_ID;
  return token && phoneId ? { token, phoneId } : null;
}

/// Is WhatsApp calling switched on in Cara? Off unless WHATSAPP_CALLING=on, so deploying
/// this changes nothing until the number has calling enabled on Meta's side.
export function isWhatsAppCallingEnabled(): boolean {
  return !!creds() && process.env.WHATSAPP_CALLING?.trim().toLowerCase() === "on";
}

function digits(phone: string): string {
  return phone.replace(/[^\d]/g, "");
}

/// Meta's error code for "this patient hasn't allowed calls from the clinic".
export const NO_CALL_PERMISSION = 138006;

export type GraphResult<T> = { ok: true; data: T } | { ok: false; error: string; code?: number };

async function graph<T>(method: "get" | "post", path: string, body?: unknown): Promise<GraphResult<T>> {
  const c = creds();
  if (!c) return { ok: false, error: "WhatsApp is not configured" };
  try {
    const res = await axios.request<T>({
      method,
      url: `${GRAPH}/${graphVersion()}/${c.phoneId}/${path}`,
      data: body,
      headers: { Authorization: `Bearer ${c.token}`, "Content-Type": "application/json" },
      timeout: 15_000,
      ...GRAPH_NET,
    });
    return { ok: true, data: res.data };
  } catch (err) {
    const raw = axios.isAxiosError(err) ? JSON.stringify(err.response?.data ?? err.message) : String(err);
    logger.error(`WhatsApp calling ${method.toUpperCase()} ${path} failed: ${raw}`);
    const code = axios.isAxiosError(err) ? (err.response?.data?.error?.code as number | undefined) : undefined;
    return { ok: false, error: humanCallError(err, code), code };
  }
}

function humanCallError(err: unknown, code: number | undefined): string {
  switch (code) {
    case NO_CALL_PERMISSION:
      return "This patient hasn't allowed WhatsApp calls from the clinic yet — ask for permission first.";
    default:
      return humanGraphError(err);
  }
}

/// The recording request Meta plays a spoken disclosure for, to both sides, before any
/// audio is recorded (§compliance C1). Off with WHATSAPP_CALL_RECORDING=off.
function recording(): Record<string, unknown> | undefined {
  if (process.env.WHATSAPP_CALL_RECORDING?.trim().toLowerCase() === "off") return undefined;
  return {
    recording: {
      status: "ENABLED",
      purpose: process.env.WHATSAPP_CALL_RECORDING_PURPOSE ?? "quality and training",
      announcement_language: process.env.WHATSAPP_CALL_RECORDING_LANGUAGE ?? "en_IN",
    },
  };
}

export function isRecordingRequested(): boolean {
  return !!recording();
}

/// Ring a patient on WhatsApp from the clinic number. `opaque` comes back on every webhook
/// for this call — we pass our Call row id.
export async function startWhatsAppCall(to: string, sdpOffer: string, opaque: string): Promise<GraphResult<{ wacid: string }>> {
  const res = await graph<{ calls?: { id?: string }[] }>("post", "calls", {
    messaging_product: "whatsapp",
    to: digits(to),
    action: "connect",
    session: { sdp_type: "offer", sdp: sdpOffer },
    biz_opaque_callback_data: opaque,
    ...recording(),
  });
  if (!res.ok) return res;
  const wacid = res.data.calls?.[0]?.id;
  return wacid ? { ok: true, data: { wacid } } : { ok: false, error: "WhatsApp returned no call id" };
}

/// Answer a patient's call. pre_accept first sets up the media path so the patient's first
/// words aren't clipped; accept must carry the same SDP.
export async function answerWhatsAppCall(wacid: string, sdpAnswer: string, opaque: string): Promise<GraphResult<unknown>> {
  const session = { sdp_type: "answer", sdp: sdpAnswer };
  const pre = await graph("post", "calls", { messaging_product: "whatsapp", call_id: wacid, action: "pre_accept", session });
  if (!pre.ok) return pre;
  return graph("post", "calls", {
    messaging_product: "whatsapp",
    call_id: wacid,
    action: "accept",
    session,
    biz_opaque_callback_data: opaque,
    ...recording(),
  });
}

/// Hang up. Meta asks for this even when the other side already left, so billing is right.
export async function terminateWhatsAppCall(wacid: string): Promise<GraphResult<unknown>> {
  return graph("post", "calls", { messaging_product: "whatsapp", call_id: wacid, action: "terminate" });
}

export type CallPermission = {
  status: "no_permission" | "temporary" | "permanent";
  expiresAt: Date | null;
  canCall: boolean;
  canAsk: boolean;
};

type PermissionAction = { action_name?: string; can_perform_action?: boolean };

/// May we call this patient now, and may we ask them? Meta is the source of truth — a
/// permission can lapse or be revoked (4 unanswered calls) without telling us.
export async function getCallPermission(phone: string): Promise<GraphResult<CallPermission>> {
  const res = await graph<{
    permission?: { status?: string; expiration_time?: number };
    actions?: PermissionAction[];
  }>("get", `call_permissions?user_wa_id=${digits(phone)}`);
  if (!res.ok) return res;
  const status = res.data.permission?.status;
  const can = (name: string) => !!res.data.actions?.find((a) => a.action_name === name)?.can_perform_action;
  return {
    ok: true,
    data: {
      status: status === "temporary" || status === "permanent" ? status : "no_permission",
      expiresAt: res.data.permission?.expiration_time ? new Date(res.data.permission.expiration_time * 1000) : null,
      canCall: can("start_call"),
      canAsk: can("send_call_permission_request"),
    },
  };
}

/// Ask the patient to allow calls. Free-form inside the 24h window; outside it only an
/// approved template with a call_permission_request component may go
/// (WHATSAPP_CALL_PERMISSION_TEMPLATE).
export async function sendCallPermissionRequest(
  to: string,
  opts: { windowOpen: boolean; body: string },
): Promise<GraphResult<{ waId: string }>> {
  const template = process.env.WHATSAPP_CALL_PERMISSION_TEMPLATE?.trim();
  if (!opts.windowOpen && !template) {
    return {
      ok: false,
      error: "The patient hasn't messaged in the last 24 hours, and no call-permission template is set up — send them a message first.",
    };
  }
  const payload = opts.windowOpen
    ? {
        type: "interactive",
        interactive: {
          type: "call_permission_request",
          action: { name: "call_permission_request" },
          body: { text: opts.body },
        },
      }
    : {
        type: "template",
        template: { name: template, language: { code: process.env.WHATSAPP_CALL_PERMISSION_TEMPLATE_LANG ?? "en" } },
      };
  const res = await graph<{ messages?: { id?: string }[] }>("post", "messages", {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: digits(to),
    ...payload,
  });
  if (!res.ok) return res;
  const waId = res.data.messages?.[0]?.id;
  return waId ? { ok: true, data: { waId } } : { ok: false, error: "WhatsApp returned no message id" };
}

/// Download a call recording. The webhook's URL lives 5 minutes; the media id lasts 7 days
/// and is resolved to a fresh URL when the first one has gone.
export async function downloadCallRecording(media: { url?: string; id?: string }): Promise<{ buffer: Buffer; mime: string } | null> {
  const c = creds();
  if (!c) return null;
  const auth = { Authorization: `Bearer ${c.token}` };
  const get = async (url: string) => {
    const res = await withGraphRetry(
      () => axios.get<ArrayBuffer>(url, { headers: auth, responseType: "arraybuffer", timeout: 60_000, ...GRAPH_NET }),
      { idempotent: true },
    );
    return { buffer: Buffer.from(res.data), mime: String(res.headers["content-type"] ?? "audio/ogg") };
  };
  if (media.url) {
    try {
      return await get(media.url);
    } catch (err) {
      logger.warn(`WhatsApp recording URL failed, retrying via media id: ${String(err)}`);
    }
  }
  if (!media.id) return null;
  try {
    const meta = await withGraphRetry(
      () => axios.get<{ url?: string }>(`${GRAPH}/${graphVersion()}/${media.id}`, { headers: auth, timeout: 15_000, ...GRAPH_NET }),
      { idempotent: true },
    );
    return meta.data.url ? await get(meta.data.url) : null;
  } catch (err) {
    logger.error(`WhatsApp recording ${media.id} could not be downloaded: ${String(err)}`);
    return null;
  }
}

/// The number's calling settings, for the setup script and diagnostics.
export async function getCallingSettings(): Promise<GraphResult<unknown>> {
  return graph("get", "settings");
}

/// Switch calling on for the number. Used only by scripts/whatsappCalling.ts.
export async function enableCalling(): Promise<GraphResult<unknown>> {
  return graph("post", "settings", {
    calling: { status: "ENABLED", call_icon_visibility: "DEFAULT", callback_permission_status: "ENABLED" },
  });
}
