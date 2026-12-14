# 18 — WhatsApp calling (§whatsapp calls)

Counsellors call patients — and answer patients who call — on the **clinic's WhatsApp
number**, from the browser. Any number of counsellors can use the one number at once;
each call belongs to whoever placed or picked it up. Off until `WHATSAPP_CALLING=on`.

## The rule

**Meta only connects a call the patient has allowed.** A patient who hasn't is sent an
"Allow calls" request first. A patient calling the clinic needs no permission.

```
lead page
  ├─ patient allows calls ........ "WhatsApp call"  → rings the patient on WhatsApp
  └─ patient hasn't .............. "Ask permission to WhatsApp call" → "Allow calls" message
                                     (free-form inside the 24h window, else the approved template)

patient calls the clinic's WhatsApp number
  └─ rings in Cara for everyone who may take that patient
       (the owner, managers; for a caller nobody owns, every telecaller)
     the first to Answer gets it — a first-time caller's lead becomes theirs
     nobody answers in ~60s → IVR Missed + "Return missed call" (same as flow 11)
```

## Trigger

- **Outbound:** the **WhatsApp call** button on a lead (needs `leads.call`).
- **Inbound:** Meta's `calls` webhook (`connect`, `USER_INITIATED`) on
  `/api/webhooks/whatsapp`.

## Step by step

### Outbound
1. The lead page reads the patient's permission from Meta
   (`GET /{phone-number-id}/call_permissions`) — every time, because a permission lapses
   after 7 days or is revoked after 4 unanswered calls without telling us.
2. **WhatsApp call** hands the call to the **call dock** (bottom-right, in the dashboard
   layout, so the call survives page changes). The dock opens the microphone, builds a
   WebRTC offer and gathers ICE fully (no trickle).
3. `startWhatsAppCall` creates the **Call row first** (`provider: whatsapp`,
   `callType: human_handover`, `outcome: ringing`, `handledById` = the counsellor's rep),
   then `POST /{phone-number-id}/calls` `action: connect` with our row id as
   `biz_opaque_callback_data`. The counsellor goes In-Consultation.
4. Meta's SDP answer arrives on the `calls` webhook (`connect`); it is put in Redis and the
   dock, polling `/api/whatsapp/calls/[id]` every second, applies it. Audio flows browser ↔ Meta.
5. `ACCEPTED` → connected. `REJECTED` → "The patient declined". `terminate` settles the
   row: a duration means `connected`, none means `no_answer` (or `cancelled` when the
   counsellor hung up first).

### Inbound
1. `connect` webhook with the patient's SDP offer → find-or-create the lead by number,
   log an **IVR Incoming** row (`provider: whatsapp`), put the call in Redis on the ringing
   list for 60s. Meta's retries don't ring twice.
2. Every open Cara tab with `leads.call` polls `/api/whatsapp/calls/incoming` every 2.5s and
   sees the calls **that user may take**: the lead's owner, anyone who can see the lead
   (managers, access grants), and — for a lead nobody owns — anyone who takes calls.
   Telecallers see a masked number ([flow 19](19-phone-number-privacy.md)).
3. **Answer** claims the call with one Redis `SET NX`: exactly one person wins, the ring
   stops for everyone else. The winner's browser gets the offer, answers it, and the
   server sends `pre_accept` + `accept` with the same SDP. A first-time caller's lead is
   claimed for whoever answered. If the browser can't answer (microphone blocked), the
   call goes back on the ringing list.
4. Nobody answers → Meta ends the call → `markInboundMissed`: **IVR Missed**, a "Return
   missed call" roadmap step, a bell and the counsellor Slack alert — the same as a
   missed phone call (flow 11).

### Recording, transcript and CQS
Recording is requested on `connect` / `accept`. **Meta plays a spoken disclosure to both
sides** before recording ("The audio of this call will be recorded for the following
purpose: …"), so `recordingConsent` is set when the call connects. After the call the
`call_recording_available` webhook brings an Ogg/Opus file; Meta deletes its copy after
7 days, so we **copy it into `CallRecording`** (bytes in Postgres, ~1 MB per 10 min) and
point `Call.recordingUrl` at it (`cara-recording:<id>`). It is then transcribed and
CQS-scored like any recording (flow 3), and plays in the call log. A DPDP erasure deletes
the row.

### Asking permission
**Ask permission** sends an interactive `call_permission_request` inside the 24h window,
or the approved `WHATSAPP_CALL_PERMISSION_TEMPLATE` outside it. Meta allows **one request a
day and two a week** per patient (reset by a connected call); the button greys out when
Meta says no more. The patient's answer arrives as a `call_permission` message on the
thread ("📞 Allowed WhatsApp calls until 21 Dec") and never reaches the chatbot.

## Key files

| File | Role |
|------|------|
| [lib/whatsappCalls.ts](../../lib/whatsappCalls.ts) | The flow: live state in Redis, outbound, inbound ring + claim, webhook handlers, recording copy |
| [lib/providers/whatsappCalls.ts](../../lib/providers/whatsappCalls.ts) | Meta Calling API: connect / pre_accept / accept / terminate, permissions, settings, recording download |
| [components/WhatsAppCallDock.tsx](../../components/WhatsAppCallDock.tsx) | The call dock: WebRTC, ringing card, timer, mute, hang-up |
| [components/WhatsAppCallButton.tsx](../../components/WhatsAppCallButton.tsx) | The lead page control: permission state, call / ask |
| [app/(dashboard)/whatsappCallActions.ts](<../../app/(dashboard)/whatsappCallActions.ts>) | Server actions (gated on `leads.call` + lead access) |
| [app/api/whatsapp/calls/](<../../app/api/whatsapp/calls/>) | Polling: `incoming` and `[callId]` (only the call's own handler) |
| [app/api/webhooks/whatsapp/route.ts](../../app/api/webhooks/whatsapp/route.ts) | `calls` field → `onCallEvent` / `onCallStatus`; permission replies |
| [lib/providers/recordings.ts](../../lib/providers/recordings.ts) | `provider: whatsapp` recordings are read from / erased in `CallRecording` |
| [scripts/whatsappCalling.ts](../../scripts/whatsappCalling.ts) | Read the number's calling settings; `WA_CALLING_ENABLE=1` switches calling on |

## Configuration

| Setting | Default | Effect |
|---|---|---|
| `WHATSAPP_CALLING` | off | `on` shows the dock and the lead button and lets calls ring in Cara |
| `WHATSAPP_CALL_RECORDING` | on | `off` stops asking Meta to record |
| `WHATSAPP_CALL_RECORDING_PURPOSE` | `quality and training` | Spoken in Meta's disclosure (max 250 chars) |
| `WHATSAPP_CALL_RECORDING_LANGUAGE` | `en_IN` | Disclosure language (`hi`, `kn`, `te`, `en_IN`…) |
| `WHATSAPP_CALL_PERMISSION_TEMPLATE` / `_LANG` | — / `en` | Approved template with a `call_permission_request` component, for asking outside the 24h window |

**Go-live, on Meta's side:** the number needs a messaging limit of at least 2,000 a day;
calling switched on (`scripts/whatsappCalling.ts`, status was `NOT_SET` on 2026-12-14); the
Meta app subscribed to the **`calls`** webhook field. Once calling is on, patients see a
call icon in the clinic's chat — have `WHATSAPP_CALLING=on` live first.

## Limitations

- **Untested against live Meta** at merge time: the webhook, ring, claim, hang-up and
  recording logic are tested locally; the browser audio leg is not. First call: a staff
  member's own phone.
- A patient calling in reaches **only counsellors with Cara open** in a browser tab.
  There is no fall-back to a phone; unanswered calls become IVR Missed after ~60s.
- The ringtone may stay silent until the counsellor has clicked somewhere in the tab
  (browser autoplay rules); the ringing card always shows.
- One call at a time per browser. Calls on poor networks rely on a public STUN server;
  there is no TURN relay, so a strict corporate firewall can block the audio.
- Meta's limits: one permission request a day / two a week, a per-patient daily call
  limit, permission revoked after 4 unanswered calls in a row. Patient-started calls are
  free; clinic-started calls are billed per minute by Meta.
- Meta notes recordings can be cut short when the patient changes network mid-call.
