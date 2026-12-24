// How Cara talks to Meta's Graph API (WhatsApp sends, templates, media, lead ads).
//
// Since 2026-12-22 production has seen calls to graph.facebook.com fail at random — "read
// ECONNRESET", "Client network socket disconnected before secure TLS connection was
// established", "timeout of 15000ms exceeded" — a handful a day, each one a send that
// didn't go or a template picker that came up empty. Two defences, used by every caller:
//
//   • IPv4 only (`GRAPH_NET`). graph.facebook.com publishes IPv4 and IPv6 addresses;
//     production has no outbound IPv6, and Node splits a short per-address connect budget
//     across both families. The same pattern broke Plivo recording downloads until they
//     were pinned to IPv4 (lib/providers/plivo.ts downloadRecording).
//   • One retry (`withGraphRetry`). A read is retried on any network failure. A send is
//     retried only when the request provably never reached Meta (refused, unreachable, or
//     dropped during the TLS handshake) — a reset or a timeout after the request was
//     written may already have delivered the message, and a patient mustn't get it twice.
import axios from "axios";

/// Spread into every Graph request's axios config.
export const GRAPH_NET = { family: 4 } as const;

const CONNECT_CODES = new Set(["ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "EAI_AGAIN", "ENOTFOUND"]);

/// No HTTP answer at all — the network failed, not Meta.
export function isNetworkError(err: unknown): boolean {
  return axios.isAxiosError(err) && !err.response;
}

/// The request never got to Meta, so even a non-repeatable call (a send) is safe to retry.
export function neverReachedMeta(err: unknown): boolean {
  if (!axios.isAxiosError(err) || err.response) return false;
  if (err.code && CONNECT_CODES.has(err.code)) return true;
  return /before secure TLS connection was established/i.test(err.message);
}

/// Run a Graph call, retrying once after a short pause when that's safe (see above).
export async function withGraphRetry<T>(fn: () => Promise<T>, opts: { idempotent: boolean }): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const again = opts.idempotent ? isNetworkError(err) : neverReachedMeta(err);
    if (!again) throw err;
    await new Promise((r) => setTimeout(r, 500));
    return fn();
  }
}

/// What a counsellor should read when the network, not Meta, failed a send.
export const GRAPH_UNREACHABLE =
  "Couldn't reach WhatsApp just now. Check the chat before sending again — the message may still have gone through.";
