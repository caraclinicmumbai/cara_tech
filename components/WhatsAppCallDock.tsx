"use client";

// The WhatsApp call dock (§whatsapp calls). Lives in the dashboard layout, so a call keeps
// going while the counsellor moves between pages. It does two jobs:
//   • rings for patients calling the clinic's WhatsApp number — every counsellor who may
//     take that patient sees it; the first to accept gets it;
//   • holds the one active call: the browser's microphone and the patient's audio over
//     WebRTC, a timer, mute and hang-up.
// A lead's "WhatsApp call" button (WhatsAppCallButton) starts an outbound call by
// dispatching WHATSAPP_CALL_EVENT; the dock does the rest.
//
// Signalling is non-trickle: we gather ICE fully, send one SDP to the server, and read
// Meta's SDP back by polling /api/whatsapp/calls/[id]. Meta's side is ICE-lite.
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import {
  answerWhatsAppCall,
  claimWhatsAppCall,
  hangUpWhatsAppCall,
  releaseWhatsAppCall,
  startWhatsAppCall,
} from "@/app/(dashboard)/whatsappCallActions";

export const WHATSAPP_CALL_EVENT = "cara:whatsapp-call";
export type WhatsAppCallRequest = { leadId: string; leadName: string };

type CallView = {
  callId: string;
  leadId: string;
  leadName: string;
  phone: string;
  direction: "outbound" | "inbound";
  state: "ringing" | "incoming" | "connecting" | "connected" | "ended";
  remoteSdp: string | null;
  connectedAt: number | null;
  endedReason: string | null;
};

type Active = {
  callId: string | null;
  leadId: string;
  leadName: string;
  phone: string;
  direction: "outbound" | "inbound";
  status: "starting" | "ringing" | "connecting" | "connected" | "ended";
  connectedAt: number | null;
  note: string | null;
  muted: boolean;
};

type PeerConnectionRefs = { pc: RTCPeerConnection; mic: MediaStream };

const ICE_SERVERS: RTCIceServer[] = [{ urls: "stun:stun.l.google.com:19302" }];

/// Resolve once ICE gathering is complete (or after a short cap — Meta is ICE-lite, so the
/// host and server-reflexive candidates gathered by then are what matters).
function gathered(pc: RTCPeerConnection, capMs = 3000): Promise<void> {
  if (pc.iceGatheringState === "complete") return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      pc.removeEventListener("icegatheringstatechange", check);
      clearTimeout(t);
      resolve();
    };
    const check = () => pc.iceGatheringState === "complete" && done();
    const t = setTimeout(done, capMs);
    pc.addEventListener("icegatheringstatechange", check);
  });
}

function micError(err: unknown): string {
  const name = (err as { name?: string })?.name;
  return name === "NotAllowedError"
    ? "Microphone blocked — allow it in the browser's address bar, then try again."
    : name === "NotFoundError"
      ? "No microphone found on this computer."
      : "Couldn't start the microphone.";
}

/// A soft two-tone ring while a call is waiting. Browsers only allow sound after the page
/// has been clicked once, so this may stay silent until then — the card still shows.
function useRingtone(on: boolean) {
  useEffect(() => {
    if (!on) return;
    let ctx: AudioContext | null = null;
    try {
      ctx = new AudioContext();
    } catch {
      return;
    }
    const ring = () => {
      if (!ctx || ctx.state !== "running") return;
      for (const [i, f] of [[0, 660], [0.25, 880]] as const) {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.frequency.value = f;
        g.gain.value = 0.06;
        o.connect(g).connect(ctx.destination);
        o.start(ctx.currentTime + i);
        o.stop(ctx.currentTime + i + 0.2);
      }
    };
    void ctx.resume().catch(() => {});
    ring();
    const t = setInterval(ring, 2000);
    return () => {
      clearInterval(t);
      void ctx?.close().catch(() => {});
    };
  }, [on]);
}

function elapsed(from: number | null, now: number): string {
  if (!from) return "";
  const s = Math.max(0, Math.floor((now - from) / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function WhatsAppCallDock() {
  const [incoming, setIncoming] = useState<CallView[]>([]);
  const [dismissed, setDismissed] = useState<string[]>([]);
  const [active, setActive] = useState<Active | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const pcRef = useRef<PeerConnectionRefs | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const remoteSetRef = useRef(false);

  const teardown = useCallback(() => {
    const refs = pcRef.current;
    pcRef.current = null;
    remoteSetRef.current = false;
    refs?.mic.getTracks().forEach((t) => t.stop());
    refs?.pc.close();
    if (audioRef.current) audioRef.current.srcObject = null;
  }, []);

  const end = useCallback(
    (note: string) => {
      teardown();
      setActive((a) => (a ? { ...a, status: "ended", note } : a));
      setTimeout(() => setActive((a) => (a?.status === "ended" ? null : a)), 5000);
    },
    [teardown],
  );

  /// Microphone + peer connection, with the patient's audio wired to the <audio> element.
  const openPeer = useCallback(async (): Promise<PeerConnectionRefs> => {
    const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    mic.getTracks().forEach((t) => pc.addTrack(t, mic));
    pc.ontrack = (e) => {
      if (audioRef.current) {
        audioRef.current.srcObject = e.streams[0] ?? new MediaStream([e.track]);
        void audioRef.current.play().catch(() => {});
      }
    };
    const refs = { pc, mic };
    pcRef.current = refs;
    return refs;
  }, []);

  // ── Outbound: a lead's button asked for a call ──
  const startOutbound = useCallback(
    async (req: WhatsAppCallRequest) => {
      if (pcRef.current) return;
      setActive({
        callId: null, leadId: req.leadId, leadName: req.leadName, phone: "", direction: "outbound",
        status: "starting", connectedAt: null, note: null, muted: false,
      });
      let refs: PeerConnectionRefs;
      try {
        refs = await openPeer();
      } catch (err) {
        return end(micError(err));
      }
      try {
        const offer = await refs.pc.createOffer();
        await refs.pc.setLocalDescription(offer);
        await gathered(refs.pc);
        const res = await startWhatsAppCall(req.leadId, refs.pc.localDescription?.sdp ?? offer.sdp ?? "");
        if (!res.ok) return end(res.error);
        setActive((a) => (a ? { ...a, callId: res.callId, status: "ringing" } : a));
      } catch (err) {
        end(`Couldn't start the call: ${String(err)}`);
      }
    },
    [openPeer, end],
  );

  useEffect(() => {
    const onReq = (e: Event) => void startOutbound((e as CustomEvent<WhatsAppCallRequest>).detail);
    window.addEventListener(WHATSAPP_CALL_EVENT, onReq);
    return () => window.removeEventListener(WHATSAPP_CALL_EVENT, onReq);
  }, [startOutbound]);

  // ── Inbound: accept a ringing call ──
  const accept = useCallback(
    async (call: CallView) => {
      if (pcRef.current) return;
      setActive({
        callId: call.callId, leadId: call.leadId, leadName: call.leadName, phone: call.phone, direction: "inbound",
        status: "connecting", connectedAt: null, note: null, muted: false,
      });
      setIncoming((list) => list.filter((c) => c.callId !== call.callId));
      const claim = await claimWhatsAppCall(call.callId);
      if (!claim.ok) return end(claim.error);
      let refs: PeerConnectionRefs;
      try {
        refs = await openPeer();
      } catch (err) {
        await releaseWhatsAppCall(call.callId);
        return end(micError(err));
      }
      try {
        await refs.pc.setRemoteDescription({ type: "offer", sdp: claim.offerSdp });
        remoteSetRef.current = true;
        const answer = await refs.pc.createAnswer();
        await refs.pc.setLocalDescription(answer);
        await gathered(refs.pc);
        const res = await answerWhatsAppCall(call.callId, refs.pc.localDescription?.sdp ?? answer.sdp ?? "");
        if (!res.ok) return end(res.error);
      } catch (err) {
        await releaseWhatsAppCall(call.callId);
        end(`Couldn't answer: ${String(err)}`);
      }
    },
    [openPeer, end],
  );

  // ── Poll the active call: Meta's SDP answer, connected, ended ──
  const activeId = active?.callId ?? null;
  const activeStatus = active?.status;
  useEffect(() => {
    if (!activeId || activeStatus === "ended") return;
    let stop = false;
    const tick = async () => {
      const res = await fetch(`/api/whatsapp/calls/${activeId}`, { cache: "no-store" }).catch(() => null);
      if (stop || !res) return;
      if (res.status === 404) return end("Call ended");
      if (!res.ok) return;
      const { call } = (await res.json()) as { call: CallView };
      const refs = pcRef.current;
      if (call.remoteSdp && refs && !remoteSetRef.current && call.direction === "outbound") {
        remoteSetRef.current = true;
        await refs.pc.setRemoteDescription({ type: "answer", sdp: call.remoteSdp }).catch(() => end("Couldn't connect the audio."));
      }
      if (call.state === "ended") return end(call.endedReason ?? "Call ended");
      setActive((a) =>
        a && a.callId === call.callId
          ? {
              ...a,
              phone: call.phone,
              status: call.state === "connected" ? "connected" : a.status,
              connectedAt: call.connectedAt ?? a.connectedAt,
            }
          : a,
      );
    };
    void tick();
    const t = setInterval(tick, 1000);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [activeId, activeStatus, end]);

  // ── Poll for patients calling in (only while free) ──
  useEffect(() => {
    if (active) return;
    let stop = false;
    const tick = async () => {
      const res = await fetch("/api/whatsapp/calls/incoming", { cache: "no-store" }).catch(() => null);
      if (stop || !res?.ok) return;
      const { calls } = (await res.json()) as { calls: CallView[] };
      setIncoming(calls);
    };
    void tick();
    const t = setInterval(tick, 2500);
    return () => {
      stop = true;
      clearInterval(t);
    };
  }, [active]);

  // Timer, and a warning before leaving the page mid-call.
  const live = !!active && active.status !== "ended";
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => {
      clearInterval(t);
      window.removeEventListener("beforeunload", warn);
    };
  }, [live]);

  const ringing = incoming.filter((c) => !dismissed.includes(c.callId));
  useRingtone(!active && ringing.length > 0);

  const hangUp = async () => {
    if (!active) return;
    if (active.callId) await hangUpWhatsAppCall(active.callId);
    end(active.status === "connected" ? "Call ended" : "Cancelled");
  };

  const toggleMute = () => {
    const refs = pcRef.current;
    if (!refs || !active) return;
    const muted = !active.muted;
    refs.mic.getAudioTracks().forEach((t) => (t.enabled = !muted));
    setActive({ ...active, muted });
  };

  return (
    <>
      <audio ref={audioRef} autoPlay className="hidden" />
      {(active || ringing.length > 0) && (
        <div className="fixed bottom-4 right-4 z-50 w-80 space-y-2">
          {!active &&
            ringing.map((c) => (
              <div key={c.callId} className="cara-card space-y-2 p-3 shadow-lg">
                <div className="text-[11px] uppercase tracking-[1.5px] text-cara-muted">WhatsApp call</div>
                <div>
                  <div className="font-medium text-cara-ink">{c.leadName}</div>
                  <div className="text-xs text-cara-muted">{c.phone}</div>
                </div>
                <div className="flex gap-2">
                  <button className="cara-btn cara-btn-primary flex-1" onClick={() => void accept(c)}>
                    Answer
                  </button>
                  <button className="cara-btn" onClick={() => setDismissed((d) => [...d, c.callId])}>
                    Ignore
                  </button>
                </div>
              </div>
            ))}

          {active && (
            <div className="cara-card space-y-2 p-3 shadow-lg">
              <div className="text-[11px] uppercase tracking-[1.5px] text-cara-muted">
                WhatsApp call · {active.direction === "outbound" ? "outgoing" : "incoming"}
              </div>
              <div>
                <Link href={`/leads/${active.leadId}`} className="font-medium text-cara-ink hover:underline">
                  {active.leadName}
                </Link>
                {active.phone && <div className="text-xs text-cara-muted">{active.phone}</div>}
              </div>
              <div className="text-sm">
                {active.status === "starting" && "Starting…"}
                {active.status === "ringing" && "Ringing the patient on WhatsApp…"}
                {active.status === "connecting" && "Connecting…"}
                {active.status === "connected" && <span className="txt-good">Connected · {elapsed(active.connectedAt, now)}</span>}
                {active.status === "ended" && <span className="text-cara-muted">{active.note ?? "Call ended"}</span>}
              </div>
              {active.status !== "ended" && (
                <div className="flex gap-2">
                  {active.status === "connected" && (
                    <button className="cara-btn" onClick={toggleMute}>
                      {active.muted ? "Unmute" : "Mute"}
                    </button>
                  )}
                  <button className="cara-btn flex-1 txt-bad" onClick={() => void hangUp()}>
                    {active.status === "connected" ? "Hang up" : "Cancel"}
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}
