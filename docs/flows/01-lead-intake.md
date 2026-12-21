# Flow 1 — Lead intake

How a lead enters the system, gets normalised, deduped, vetted, and either enters
the AI calling flow or is held for a human.

## Triggers

A new lead arrives from one of these channels:

| Source key | Channel | Entry point |
|------------|---------|-------------|
| `web_form` | Website contact form (WordPress CF7) | `POST /api/intake/web-form` |
| `facebook` / `instagram` | Meta Lead Ads | `POST /api/intake/meta` (webhook) |
| `google` | Google Lead Form | `POST /api/intake/google` |
| `walk_in` | Front desk / iPad | `/leads/walk-in` → `POST /api/leads/walk-in` |
| `whatsapp` | Cold inbound WhatsApp message | `POST /api/webhooks/whatsapp` (see flow 6) |
| `manual` / `referral` | Staff entry | Dashboard |

## Step-by-step

1. **Adapter normalises the payload.** Each channel has an adapter
   (`lib/providers/meta.ts`, `google.ts`) that maps the provider's shape to a common
   lead, including attribution (`campaign`, `adId`, `externalId`).
2. **`ingestLead` (`lib/leadIntake.ts`)** is the single funnel for all sources. It:
   - **Dedups on `source` + `externalId`** so a provider re-delivery can't double-insert.
   - **Duplicate detection (§3.1.1):** matches an existing lead by **phone only**
     (last 10 digits). Email is intentionally not matched — two leads may share an
     email legitimately. A match is linked via `duplicateOfId`, routed to
     `manual_followup`, and **never auto-called** — a counsellor reviews/merges. The
     duplicate's lead page shows a **Merge** button (`mergeDuplicateLead` action): it
     re-parents the duplicate's calls + messages onto the original, backfills fields
     the original is missing, deletes the duplicate, and opens the survivor.
     **The merged record keeps the ORIGINAL's counsellor** — the person already working
     this patient — even though the re-enquiry was round-robined to whoever was next on
     the rota. The merge control names them up front ("Stays with Rohit — leaves Hero")
     and repeats it in the confirm, because merging takes the lead off the duplicate
     owner's list. Only when the original has no counsellor at all does the duplicate's
     owner carry over (`meta.ownerFilledFromDuplicate` records that in the audit).
     The merge moves only calls and messages, and deleting the duplicate cascades its
     other rows, so a duplicate holding quotes, appointments, post-sales journeys,
     consent records, credits, intake forms or treatment plans is **refused** with the
     counts (`lib/leadMergeGuard.ts`, 2026-12-21). Its comments, flags and follow-up
     steps still go with it.
   - **Patient ID (`Lead.uhid`, 2026-12-21):** every lead carries a permanent ID such as
     `CARA-2026-004812`: the year the record was created (IST) and a serial that never
     resets and is never reused. The database assigns it on insert
     (`next_patient_uhid()`, sequence `patient_uhid_seq`), so every way a lead is
     created gets one with no code of its own; existing leads were numbered in creation
     order. It shows beside the name on the lead page, in the "Possible duplicate"
     notice, and on the patient's money page; the leads list and the desk's patient
     search find a patient by the whole ID or its last digits. A merge keeps the
     surviving record's ID and writes the merged one's to the audit
     (`mergedFromUhid` / `mergedUhid`). The leads CSV export is unchanged (its column
     order matches the previous CRM's sheet). Business-approved as the alternative to
     a separate Patient table (master data blueprint response, 2026-12).
     How each way in treats a known number: WhatsApp, inbound calls, the appointments
     desk and online booking reuse the existing lead; ad and web-form intake creates a
     linked duplicate for a person to review (above).
   - **Shared phone numbers (`/leads/shared-numbers`, 2026-12-21):** every number on
     more than one live lead (compared by its last 10 digits), with each lead's stage,
     owner, quotes, appointments and whether it holds money. A reviewer records
     **Same person** or **Different people** (family members often share a phone),
     with an optional note; **Undo** takes it back. Recording a verdict changes no
     lead and merges nothing (`PhoneGroupReview`, keyed by the 10 digits, with the
     group's lead ids at review time). A lead joining or leaving the group shows it
     again as **Changed since review**. Open to `leads.merge` holders who see every
     lead (an own-leads role would see only part of a group); the screen names a
     group by a lead id, never by the number, and audits each verdict
     (`lead.sharedPhone.review`).
   - **Held-for-review (anti-spam):** more than 5 web-form submissions from one IP in
     10 minutes flags the lead `heldForReview` (status `manual_followup`, no AI call).
     A separate hard ceiling (50/10 min) returns HTTP 429 outright.
   - **Consent (walk-in):** walk-in requires `consentMethod`/`consentAt`/`consentBy`
     captured at the desk before the record is created.
3. **Routing decision:**
   - Sources in `NEVER_AUTO_CALL` (e.g. `walk_in`) and held/duplicate leads go to the
     **manual queue** — captured, not dialled.
   - Sources in `PAUSE_AUTO_CALL_SOURCES` (default `facebook,instagram`) are captured
     but **not dialled** (pending Meta App Review).
   - Everything else enters the **AI calling flow** (flow 2): an immediate attempt at
     intake (DND-adjusted).
4. **Attribution surfaces in the UI** — the Meta campaign shows as a column in the
   leads list.

## Ownership at intake

**Every lead gets a telecaller the moment it arrives** — before any AI call, not at
handover. `pickOwnerRep` (`lib/salesReps.ts`) takes the least-recently-assigned active
counsellor (sales heads excluded, `SalesRep.lastAssignedAt` is the rota cursor) and
`assignLeadToRep` records it on the lead + the audit trail as a system assignment.

- **Only the pre-consultation team is in the rota.** Each rep is on a team
  (`SalesRep.team`, set in Users → Sales reps → Team; `lib/salesTeams.ts`):
  **Pre-consultation** works new leads up to the consultation, **Post-consultation** takes
  the patient on afterwards. Every automatic pick (`ROTA_REP` in `lib/salesReps.ts`): intake,
  ads, website, WhatsApp, first-time callers on the clinic line and missed-call follow-ups,
  draws on the pre-consultation team only. The post-consultation team gets a lead only by
  handover (flow 4). Existing reps defaulted to Pre-consultation, so nothing changed until
  someone is moved.

- **A lead a counsellor creates is theirs.** When the creator (`createdById`) is an
  assignable rep, they become the owner directly (audited `lead.assign`, reason "Created
  the lead", actor = them) and the rota is skipped. The rota decides only for leads that
  arrive on their own, or are entered by someone who isn't a counsellor (front desk
  without a rep, admins, sales heads). Field test 2026-10: a counsellor's own patient
  went to a colleague, and both of them could see it.
- **Only reps with a login are assignable** (`ASSIGNABLE_REP`: active, not a sales head,
  not removed, linked to a `User`). A rep record with no login used to sort first in
  the rota (never assigned → `lastAssignedAt` null) and collect leads nobody could open.
  The same rule gates the handover and quote-owner pickers and `handoverLead` itself.
- Applies to **every** lead — walk-ins, duplicates, held-for-review, and a cold
  WhatsApp enquiry that auto-creates a lead (`findOrCreateLeadByPhone`, flow 6).
- **Presence is a preference, not a filter.** An `available` counsellor is picked
  first; if the whole team is on break/offline the lead still goes to the
  least-recently-assigned active rep. Ownership means "whose lead is this to follow
  up", not "who can answer right now" — an ownerless lead shows up in nobody's *my
  leads* and gives a later handover nobody to notify.
- **No notification fires here.** The counsellor is pinged when the AI hands the lead
  over (flow 4), and that handover goes to **this same owner** rather than picking a
  new one.
- Only an empty roster (no active non-head rep) leaves a lead unowned; that logs a
  warning. `scripts/backfillLeadOwners.ts` assigns any leads already in that state.

## Follow-up dates

**Every** lead gets **one** follow-up at intake (`seedFollowUpSteps`, clinic decision
2026-11-09), owned by its telecaller:

- A lead that came in on its own (form, ad, WhatsApp) gets **"First call", due now**. The
  reminder sweep pings the telecaller within 5 minutes, which is the speed-to-call target.
- A lead someone is already dealing with (**walk-in, inbound caller, duplicate,
  held-for-review**) gets **"Follow up", due tomorrow** (`callNow: false`).
- More follow-ups are added by hand on the lead page (below). Call outcomes and stage moves
  still keep the dates current.
- This replaced a six-step ladder (AI first call, AI reconfirmation, counsellor call,
  WhatsApp, callback, sales-head review). Its AI steps were never done once AI calling
  stopped: new leads showed overdue at once and nobody was reminded until day 3. Migration
  `20261109140632_single_follow_up` cleaned up existing leads. Each keeps one follow-up: its
  soonest step owned by a person. Other pending ladder or AI steps were marked `skipped`
  with a note, and a remaining AI step was handed to the telecaller. Follow-ups added by
  hand, including the dates imported from the old CRM, were not touched. Nothing was deleted.
- `scripts/backfillFollowUpDates.ts` gives the same single follow-up to leads that have
  none, anchored at 10:00 IST rather than back-dated. It leaves **converted and lost**
  leads alone: a next-follow-up date on a closed lead is noise.

What's visible is the **next follow-up**, the soonest pending step with a date, plus the
list of later ones on the lead page:

- **Lead page** — a `Follow Up` field: **editable** (date *and* time) by anyone with
  `leads.edit` who can see the lead, plus the step title, an overdue marker, and the
  patient's own requested callback time underneath when they named one. Removing the
  roadmap panel had left this read-only — dates the desk could see and not set, which
  is half a feature.
  - It retargets the **step the column is already reading** (the earliest pending one),
    so the field and the leads table can't disagree, and moving a follow-up doesn't
    accumulate duplicates. With nothing pending, it creates one owned by the lead's
    counsellor. Clearing the date leaves the step in place, just off the column.
  - Times are **IST wall-clock**, parsed as IST on the server rather than trusting the
    browser's timezone — "3:30 pm" means half past three at the clinic.
    (`parseIstDateTimeLocal` / `istDateTimeLocal` in `lib/datetime.ts`.)
  - A date input plus **hour / minute / AM-PM selects**, not `<input type="datetime-local">`.
    The native control renders in whatever format the browser and OS locale decide — the
    desk got a 24-hour clock and a spinner they couldn't scroll. Three selects give a
    12-hour clock everywhere, and a `<select>` is a native scrollable list on every
    platform. Minutes are offered in fives; picking a date with no time yet defaults to
    **10:00 AM**, when the clinic is open, rather than midnight.
  - **Multiple follow-ups** (`components/FollowUpList.tsx`): under the field, **Mark done**
    closes the next follow-up, and the following one becomes the date. Later follow-ups are
    listed with **Done** and **Remove**, and **+ Add follow-up** schedules another (date,
    time, optional "what for"). Removing keeps the row as `skipped`; nothing is deleted.
    Audited as `lead.followup.add` / `.done` / `.skip`. Moving the next date past a later
    one makes that one the next, and the field reloads to show it.
  - **One line, its own row** at the top of the details grid. The controls are full-width
    by default (`.cara-input`), so in a third-of-a-width grid cell each one landed on its
    own line and three paragraphs of explanation sat under them — the most-used field on
    the page was also the tallest. The controls now size to their content
    (`.cara-control-compact`) and the prose is a word or two on the same row
    — *step title* or `Overdue` — with the full sentence on hover.
  - Audited as `lead.followup.due` with the old and new timestamps.

### The reminder (§follow-up reminders)

A date on a lead is a promise to call somebody back, and until now nothing told the
counsellor the moment arrived — they had to remember to go and look, which is what the
date was meant to replace. `runFollowUpReminders()` (`lib/followUpReminders.ts`) sweeps
every 5 minutes from the worker (`FOLLOWUP_REMINDER_MINUTES`) and, for each step that has
come due:

- raises the **in-app bell** for the accountable counsellor — the step's owner, falling
  back to the lead's. The bell is FIRST because it needs nothing configured;
- **also** posts to Slack when Slack is wired up (a DM where the rep has a `slackUserId`,
  the shared channel otherwise). Slack is an addition, never a replacement: a Slack
  outage must not mean a silent reminder. *Slack is not connected in production yet — the
  bell works regardless.*

Rules worth knowing:

- **One reminder per due date** (`LeadFollowUpStep.remindedAt`). Moving the date clears
  it, so a rescheduled follow-up reminds again at its new time — the reschedule is
  exactly when a reminder matters most.
- **Nothing older than 24h is reminded.** Past that it's archaeology, not a reminder, and
  a worker outage shouldn't produce a burst of week-old bells. The overdue marker in the
  leads table covers those.
- **AI-owned steps and lost leads are skipped**, marked reminded so they aren't re-read
  every sweep. AI steps only exist on old leads; moving one's date hands it to the
  telecaller. A step with no owner at all is logged and skipped rather than retried
  forever.
- No enabling flag: a reminder for a date a human typed is never unwanted.
- **Leads table** — the `Follow up` column, same source (earliest pending step),
  highlighted when overdue, and **filterable by date**: the column's ▾ opens a calendar
  (a native date picker, so it's keyboard- and mobile-friendly) plus *Today*, *Tomorrow*
  and *Overdue* shortcuts. Picking a day shows the leads due that day. **Created** and
  **Updated** carry the same calendar filter (with *Today* / *Yesterday* — history can't
  be overdue). The comparison is on the IST calendar day (`istDateKey`), not a formatted
  label or a UTC date — anything dated after 6:30pm IST would otherwise land on the wrong
  day. That trap is easy to hit from SQL too: these columns are naive `timestamp`s holding
  UTC, so the correct conversion is `("col" AT TIME ZONE 'UTC') AT TIME ZONE
  'Asia/Kolkata'` — the single-cast form silently shifts everything by 5:30.

## Key files

- `lib/leadIntake.ts` — `ingestLead`, `NEVER_AUTO_CALL`, `PAUSE_AUTO_CALL_SOURCES`
- `lib/salesReps.ts` — `pickOwnerRep` (rota) / `assignLeadToRep` (ownership + audit)
- `scripts/backfillLeadOwners.ts` — assign leads that predate ownership-at-intake
- `lib/providers/meta.ts`, `lib/providers/google.ts` — channel adapters
- `lib/rateLimit.ts` — IP throttle / held-for-review counters (Redis)
- `app/api/intake/*` — intake endpoints

## Configuration

| Env | Default | Meaning |
|-----|---------|---------|
| `PAUSE_AUTO_CALL_SOURCES` | `facebook,instagram` | Sources captured but not auto-dialled |
| `WEB_FORM_ALLOWED_ORIGINS` | — | CORS allowlist for the public form |
| `META_APP_SECRET` | — | Verifies Meta webhook signature (X-Hub-Signature-256) |

## Limitations

- **Meta auto-call is paused.** `facebook`/`instagram` leads are stored but not called
  until Meta grants Advanced Access to `leads_retrieval` (App Review pending). They sit
  in the manual queue.
- **CF7 web form can't be origin-gated.** WordPress posts server-to-server, so the
  origin allowlist doesn't apply to it; it relies on a shared secret / honeypot instead.
- **Duplicate detection matches on phone last-10 only** (email is not matched). A
  patient who enquires from a brand-new number won't be linked to their prior record.
- **Held-for-review uses a fixed window count.** The counter is `limit − remaining` over
  a single rate-limit window, not a precise rolling histogram — burst boundaries are
  approximate.
- **The IP throttle is fail-open.** If Redis is unavailable the throttle allows the
  submission through rather than blocking legitimate leads.
