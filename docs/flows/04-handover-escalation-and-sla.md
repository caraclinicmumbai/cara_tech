# Flow 4 — Handover, escalation & SLA

When the AI should stop and a human should take over: who gets the lead, how they
call it back (recorded), and what happens if they don't act in time.

## Trigger

Inside `recordCall` (flow 3), `evaluateHandover` (`lib/handover.ts`) checks the call
against 11 triggers. Any hit fires the handover.

### The 11 triggers

`price_request`, `clinical_question`, `emotional_distress`, `wants_human`,
`competitor_mention`, `unresolved_objection`, `high_cqs` (CQS ≥ threshold),
`unsupported_language` (outside `HANDOVER_SUPPORTED_LANGUAGES`), `hearing_impaired`,
`abusive`, `wrong_person_landline`.

Triggers come from two places: the ElevenLabs agent flags conversational ones
(passed as reason keys / booleans); the server owns the **CQS** and **language**
thresholds.

## Step-by-step

1. **Route to sales.** The AI drip stops (`cancelScheduledCalls`), `status` →
   `manual_followup` (or stays `confirmed`), and `needsHandover` / `handoverReason` /
   `handoverAt` / `handoverTriggers[]` are set.
2. **No re-assignment — it goes to the owner.** The lead was assigned a counsellor
   round-robin **at intake** (flow 1), so the handover simply routes to that person.
   Only a legacy lead with no owner gets one picked here (`pickOwnerRep`).
3. **Notify the rep — in the software first.** `notifyHandover` raises an **in-app
   notification** on the owner's login (`lib/notifications.ts`), shown on the **bell in
   the dashboard header** with an unread count; clicking it opens the lead and marks it
   read. It's a durable row, not a toast, so a telecaller who was away still sees the
   handover when they next sign in. Deduped per lead + trigger set, so a re-scored call
   doesn't stack bells.
   - The bell needs the counsellor to have a **CRM login linked to their `SalesRep`**
     (`User.salesRepId`). A rep with no login can only be reached on Slack.
   - Slack is an **additional** channel, not a replacement: the same alert is DM'd to
     the rep's `slackUserId` with the reason(s), transcript and a tap-to-call link
     (default channel if no rep / no Slack id). Leave `SLACK_BOT_TOKEN` unset for
     in-app-only notification.
   - **Owner away → a colleague covers, ownership doesn't move.** If the owner is
     `in_consultation` / `break` / `offline` (§presence), `pickReplacementFor` finds an
     available colleague — same speciality first — who gets the ping plus a **temporary
     access grant** (`grantCoverAccess`, `COVER_GRANT_DAYS` = 2, audited as a system
     grant, idempotent across repeat handovers). The alert names both: who's covering
     and who still owns it. The grant lapses on its own; the lead never leaves the
     counsellor it was assigned at intake.
4. **Distinct hot-lead alert.** If `high_cqs` fired, the alert is rendered as a
   **🔥 hot lead — close now** message (leads with the score) instead of the generic
   🤝 handover, so a ready-to-buy lead is visually distinct from a problem-handover.
5. **Counsellor oversight copy** is sent in parallel (flow 5).
6. **Recorded click-to-call (Plivo; Twilio kept for rollback — `CALL_PROVIDER`).** From the lead page, a counsellor hits "📞 Call &
   record": Twilio rings **their own** phone, then dials the lead, bridges, and records
   dual-channel. The recording webhook stores it as a `Call` (`human_handover`) and an
   in-app player streams it (session-gated proxy). The recording is then transcribed +
   scored (flow 3). The proxy downloads the audio over IPv4 only, retrying once on a
   connection error (`downloadRecording()` in `lib/providers/plivo.ts`): production has no
   outbound IPv6, and Node's 250 ms per-address attempts to Plivo's Mumbai media host kept
   failing, so the player showed "Recording unavailable" until a later try (fixed 2026-11-17).
   - **Whose phone rings is decided by who clicked**, not by who owns the lead
     (`User.salesRepId` → that rep's number). Click-to-call means "put me on the phone
     with this patient", so a colleague covering an absent owner, or a manager stepping
     in, reaches the patient from their own handset — and the recording, the `Call` row
     (`handledById`) and the In-Consultation status all belong to the person who
     actually spoke. A login with no linked counsellor profile is refused with a message
     rather than quietly ringing somebody else.
   - **Both numbers are normalised and sanity-checked first** (`lib/phone.ts`). Numbers
     are stored as typed — `9536108238`, `+91 7506452973` — and Twilio needs strict
     E.164, so a bare 10-digit mobile is read as `+91`. A number that can't be dialled
     (or an Indian mobile mis-prefixed `+1`, which is E.164-shaped but unroutable)
     **refuses the call with the reason on screen** instead of starting one that dies.
   - **The two legs use different caller IDs** (`lib/providers/twilio.ts`). The patient
     must see an **Indian** number or they don't pick up — an unknown `+1` arrives with a
     Truecaller spam warning — so `TWILIO_CALLER_ID` is strictly patient-facing. But that
     number is often a **staff mobile**, and ringing a handset from its own number is
     `From == To`, which Twilio refuses: one shared caller ID would break click-to-call
     for exactly one counsellor. `TWILIO_REP_CALLER_ID` rings the counsellor from a number
     the clinic owns, `repCallerId(avoid)` refuses the collision (falling back to
     `TWILIO_OWNED_NUMBER`), and `scripts/preflight.ts` fails if the patient caller ID is
     any active rep's phone.
   - **Setting the variable is not the same as the number being used.** A `<Dial
     callerId>` Twilio doesn't recognise is not an error: it silently substitutes the
     parent leg's `From`. The call connects, the counsellor hears nothing unusual, the
     CRM files a success, and no alert fires — the patient simply sees the old number.
     Twilio accepts a caller ID only if the account **owns** it or has **verified** it,
     so `preflight.ts` asks the account directly (`callerIdStatus`) rather than trusting
     the variable. Without that check the only witness is Twilio's call log, which is
     how a `+1` survived being "fixed" twice.
   - **Every press of the button is in the call log** (`lib/clickToCallLog.ts`). The
     `Call` row is created **at the click**, outcome `ringing`, and its id rides on every
     provider callback url as `callId=`. Each callback *updates* that row:
     - **dial-result** (`<Dial action>`) — authoritative about the patient leg: `connected`
       with the talk time, or `no_answer` / `unreachable` with why. It rings the rep's
       bell and tells them out loud why a failed call is ending.
     - **recording** — attaches the audio (one conditional update, so a retried callback
       can't transcribe twice), then transcription + CQS (flow 3).
     - **counsellor-leg hang-up** (Plivo `hangup_url`, Twilio `StatusCallback`) — the
       safety net. Writes only while the row is still `ringing`: `rep_missed` if the
       counsellor's own phone wasn't answered (no other callback fires then), `cancelled`
       if they hung up before the patient answered. Always reverts In-Consultation.
     - A row still `ringing` after 15 minutes reads **"No result from the phone
       provider"** — almost always callbacks being refused (signature / public url).
     - Each call also writes a `lead.call` entry to the lead's change history.

     Before this (field test, 2026-10), the row was only written at the *end*: by
     dial-result for a failure, by the recording callback for a success. A counsellor
     who missed their own phone, or a connected call whose recording callback never
     landed, left no trace at all.
   - **The patient's phone rings for `CLICK_TO_CALL_RING_SECONDS` (25s)** — `timeout` on
     the `<Dial>`. On Plivo, `dialMusic="real"` plays the patient's actual network audio to
     the counsellor instead of a synthetic ringtone: Indian carriers rarely send a clean
     "rejected", they play an announcement over early media and keep the leg up, and the
     synthetic tone made a call declined after three rings sound like ten more.
7. **Hot-call escalation (human path).** If a recorded human call itself scores ≥
   threshold, `escalateHotCall` raises the escalation flag and pings the owning rep.

## Staff-to-staff handover (the lead page's ownership panel)

Separate from the AI path above: a counsellor (or manager) transferring a lead to a
colleague by hand — `handoverLead` in `lib/leadOwnership.ts`, via the **Ownership &
access** panel on the lead page.

- **Who may.** The current owner or a manager/admin. Cross-branch (both branches known
  and different) additionally requires a manager **and** a written reason.
- **The receiver must be assignable** — active, with a login (`ASSIGNABLE_REP`).
- **This is how the post-consultation team gets leads.** The automatic rota only picks the
  pre-consultation team (flow 1), so a patient reaches a post-consultation rep only when
  someone hands them over here. The picker groups reps by team ("Pre-consultation team" /
  "Post-consultation team").
- **Cover stays on the owner's team first.** When an owner is unavailable, the colleague
  who covers (an AI handover's temporary grant, or a call on the clinic line) is picked
  from their own team, and same speciality first (`pickReplacementFor`). Only if nobody
  there is free does it widen to anyone available. Cover never moves ownership.
- **Pending follow-ups move with the lead** (rep-owned steps of the old owner), in the
  same transaction as the owner change. Left behind, they reminded the previous owner
  about a patient they no longer had.
- **The ownership history starts at the first owner** (`lead.assign` — "Assigned to X",
  rota or creator), not at the first handover.
- **Access across many leads** (`leads.grantAccess`, leads table): tick rows, or "Select all
  N leads" for everything the current filters match, then grant or revoke with the same
  options as a single lead: who, how long, why (`bulkLeadAccessAction`). The set is re-read on
  the server through the actor's own scope. Leads already granted are skipped; the grantee
  gets one bell. Up to 100 leads audit per lead, and each change also writes one summary row
  (`lead.access.grant.bulk` / `.revoke.bulk`). Above 100 only the summary is written, so the
  lead's ownership history won't list that grant, though the panel's active grants will. A
  grant covers the leads that exist at that moment, not future ones.
- **Bulk handover** (`leads.handover.bulk` — telecalling head, branch manager, sales head,
  admin; leads table): same selection as bulk access (ticked rows, or "Select all N leads"
  for the current filters, re-read through the actor's scope), then **Hand over** to one
  counsellor (`bulkHandoverAction` → `bulkHandoverLeads`). Same rules as a single handover:
  the receiver must be assignable, any lead owned in another branch makes a written reason
  mandatory, and each lead's pending follow-ups move from its own previous owner. Leads the
  receiver already owns are skipped. **Every moved lead gets its own `lead.handover` audit
  row** (`meta.bulk: true`), so ownership history and "handed over to X" work exactly as for
  one lead, plus one `lead.handover.bulk` summary. At most 1,000 leads per run — narrow the
  filters and repeat for more. The receiver gets one bell and one Slack DM.
- **Removing a rep** (Users → Sales reps → Remove, `removeRep` in `lib/salesReps.ts`):
  their leads, open quotes and pending follow-ups go to a colleague you pick (must be
  assignable), in one transaction; each lead gets a `lead.handover` audit entry
  ("X was removed from the roster"), then the rep is soft-deleted (`SalesRep.deletedAt`)
  and unlinked from its login. Soft so past calls and audit entries keep their name.
- **The receiver is told in-app**, same as an AI handover: a bell naming who handed it
  over and why, plus the Slack DM when configured. A **temporary access grant** raises
  its own bell for the grantee.
- **The giver doesn't get a 404.** Handing your own lead away usually costs you access
  to it, so the page you're standing on would answer not-found the instant the transfer
  lands. Instead the lead page shows **"{lead} is now with {rep}"** with the date, the
  reason, and a way back to the list. It's shown to exactly two people — the previous
  owner (matched on `meta.fromRepId` in the handover audit entry) and whoever performed
  the transfer (`actorId`) — so the record's existence still isn't leaked to anyone
  else, who continue to get the plain 404.

## Handover SLA (`lib/handoverSla.ts`)

When a "call this lead" handover alert is sent, a **2-hour timer** is scheduled
(BullMQ delayed job, idempotent per handover cycle). When it fires, the worker checks
whether the lead was **attended** — the handover was resolved, or a call was logged
after the handover. If still unattended, it **escalates to the counsellor** on Slack.
Skips if superseded by a newer handover or the lead is gone.

## Key files

- `lib/handover.ts` — triggers, `evaluateHandover`, `notifyHandover`, `escalateHotCall`
- `lib/salesReps.ts` — round-robin rota (`pickOwnerRep`, `pickReplacementFor`)
- `lib/leadOwnership.ts` — `grantCoverAccess` (cover an away owner without moving ownership)
- `lib/notifications.ts` — in-app notifications (`notifyRep`, feed, mark-read)
- `components/NotificationBell.tsx` + `app/api/notifications` — the header bell and its feed
- `lib/providers/twilio.ts` — recorded click-to-call + end-of-dial TwiML
- `lib/phone.ts` — `dialablePhone` / `toDialable` (E.164 normalisation + sanity check)
- `lib/clickToCallLog.ts` — the click-time `Call` row: outcomes, labels, callback precedence
- `app/api/{twilio,plivo}/dial-result` — how the patient leg ended (updates the row)
- `app/api/plivo/hangup`, `app/api/twilio/call-status` — the counsellor leg ended
- `lib/handoverSla.ts` — 2h unattended-handover escalation (worker queue)
- `app/api/twilio/*`, `app/api/webhooks/twilio/recording` — TwiML + recording webhook

## Configuration

| Env | Default | Meaning |
|-----|---------|---------|
| `HANDOVER_CQS_THRESHOLD` | `75` | CQS at/above this fast-tracks (high_cqs) |
| `HANDOVER_SUPPORTED_LANGUAGES` | `en,hi,mr` | Languages the AI handles; others → handover |
| `HANDOVER_SLA_HOURS` | `2` | Hours before an unattended handover escalates |
| `HANDOVER_ESCALATION_CHANNEL` | → counsellor channel | Where the SLA escalation goes |
| `TWILIO_*` | — | Account SID, auth token, caller id, public base |
| `CALL_PROVIDER` | `twilio` | `plivo` in production; flip back to roll back |
| `CLICK_TO_CALL_RING_SECONDS` | `25` | How long the patient's phone rings on a click-to-call |

## Limitations

- **Triggers depend on the ElevenLabs agent emitting reason keys.** Until the agent is
  configured to emit `handover_reasons` / `cqs` / `language` data points, only the
  server-owned CQS/language triggers fire for AI calls.
- **A rep dialling from their personal phone** (via the `tel:` link, not the in-app
  Call & record button) leaves no `Call` record, so the SLA reads it as **unattended**
  and may falsely escalate. Low-harm; nudge reps to use the in-app button.
- **Interactive Slack "Call & record" button** — the handover DM has a button that
  rings the rep who clicks and dials+records the lead (`/api/slack/interact`, verified
  via `SLACK_SIGNING_SECRET`). Requires Interactivity enabled in the Slack app with the
  Request URL set to `<base>/api/slack/interact`. The lead page has the same button.
- **Rep roster must be seeded** (`SalesRep` rows with phone + Slack id) for individual
  DMs and the call button; without it, alerts fall back to the channel and assignment
  is a no-op.
- **SLA escalation requires the worker** running to process the delayed job.
