// Transcribe + CQS-score a recorded human-handover call (§3.1).
//
// AI calls arrive with a transcript already (ElevenLabs post-call webhook), so
// they're scored inline at intake. Human-handover calls only have a Twilio
// recording — this turns that recording into a transcript (ElevenLabs Scribe),
// scores it (Claude / scoreCQS), and writes both back onto the Call.
//
// Best-effort and self-contained: every step degrades to a no-op on failure so a
// missing transcript or unfunded API key never throws into the webhook.
import { prisma } from "@/lib/prisma";
import { fetchRecording } from "@/lib/providers/recordings";
import { transcribeAudio } from "@/lib/providers/elevenlabs";
import { scoreCQS } from "@/lib/cqs";
import { isEscalationScore, escalateHotCall } from "@/lib/handover";
import { isSalesHeadScore, notifySalesHead } from "@/lib/salesHead";
import { logger } from "@/lib/logger";

/// Download the recording, transcribe it, score it, and persist transcript + CQS
/// onto the call. Fire-and-forget from the webhook (don't block Twilio's
/// callback): it can take 30–90s for a long call.
export async function transcribeAndScoreCall(
  callId: string,
  recordingUrl: string,
): Promise<void> {
  try {
    // Which provider holds this audio is a property of the CALL, not of the URL.
    const owner = await prisma.call.findUnique({
      where: { id: callId },
      select: { provider: true },
    });
    const audio = await fetchRecording(recordingUrl, owner?.provider);
    if (!audio) {
      logger.warn(`Transcription: could not fetch recording for call ${callId}`);
      return;
    }

    // Provider recordings are MP3; a stored WhatsApp recording is Ogg/Opus.
    const ogg = audio.mime.includes("ogg");
    const transcript = await transcribeAudio(audio.buffer, ogg ? "call.ogg" : "call.mp3", ogg ? "audio/ogg" : "audio/mpeg");
    if (!transcript) {
      logger.warn(`Transcription: empty/failed transcript for call ${callId}`);
      return;
    }

    const scored = await scoreCQS(transcript);
    const updated = await prisma.call.update({
      where: { id: callId },
      data: {
        transcript,
        cqs: scored?.cqs,
        cqsBreakdown: scored?.breakdown,
      },
      select: { leadId: true },
    });
    logger.info(
      `Transcribed + scored handover call ${callId} (CQS ${scored?.cqs ?? "n/a"}, ${transcript.length} chars)`,
    );

    // Sales-head CQS-extreme ping (§3.1) — a very high / very low score on a human
    // callback, DMing the sales head (independent of the hot-lead escalation below).
    if (scored && isSalesHeadScore(scored.cqs)) {
      const lead = await prisma.lead.findUnique({
        where: { id: updated.leadId },
        select: { id: true, name: true, phone: true },
      });
      if (lead) await notifySalesHead(lead, scored.cqs);
    }

    // Hot-lead escalation (§3.1): a human call that scored ≥ threshold is
    // high-intent — raise the escalation flag and ping the owning rep so it gets
    // prioritised, mirroring the AI path's high_cqs handover.
    if (scored && isEscalationScore(scored.cqs)) {
      const lead = await prisma.lead.findUnique({
        where: { id: updated.leadId },
        select: {
          id: true,
          name: true,
          phone: true,
          assignedRepId: true,
          handoverTriggers: true,
          handoverReason: true,
        },
      });
      if (lead) await escalateHotCall(lead, scored.cqs, transcript);
    }
  } catch (err) {
    logger.error(`transcribeAndScoreCall failed for ${callId}: ${String(err)}`);
  }
}
