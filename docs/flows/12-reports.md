# 12 — Reports (§reports)

Fifteen management read-outs at `/reports`, over one shared date range. The Dashboard
answers *"what's happening right now"*; this answers *"what happened, and is it getting
better."*

Everything here is read-only and derived — no report writes anything, and no number on
these pages is typed by a human. The one exception is ad spend, which has to be
imported because nothing in the CRM knows what a click cost (see
[Ad spend](#ad-spend-the-cost-side) below).

## The reports

| # | Report | Answers |
|---|---|---|
| 1 | Lead Inflow | How many leads arrived, from where, on which days |
| 2 | AI Contact Rate | How many of them the AI actually reached |
| 3 | Handoff Speed | How fast a counsellor picked up what the AI handed over |
| 4 | Counsellor Performance | Leads handled, consultations booked, quotes, conversions |
| 5 | Source Attribution | Cost per lead, per consultation, per patient who came, per surgery |
| 6 | Lost Lead Analysis | Why we lose people before they're ever quoted |
| 7 | 💰 Treatment Mix | What we quote, what converts, at what value |
| 8 | 💰 Lost Quote Analysis | Quotes rejected, withdrawn or lapsed — and the pricing signal |
| 9 | 💰 Multi-Quote | How often one patient buys two treatments, and which pairs |
| 10 | 💰 Repeat Treatment | Who comes back, how long they take, what it's worth |
| 11 | Appointments | No-show rate, wait after check-in, room and doctor utilisation, recall compliance, booking lead time, and which sources / campaigns actually turn up — read from the calendar |
| 12 | Telecalling | Calls, talk time, connected or not, appointments booked and show rate, by day, week or month and by person |
| 13 | Speed to Call | How long new leads waited for a first call, and each lead's record against the 5-minute target |
| 14 | Telecaller Activity | When each telecaller was active or inactive, the ratio, and the exact inactive periods |
| 15 | Follow-Ups | The leads each telecaller has to follow up: overdue, missed today and due later today |

## Who sees what

Two capabilities, because the reports answer to different people.

| Capability | Covers | Granted by default to |
|---|---|---|
| `reports.view` | Reports 1–6 and the page itself | Telecalling Head, Branch Manager, Sales Head, Admin |
| `reports.revenue` | The four 💰 reports, plus the money columns inside 4 and 5 | Branch Manager, Sales Head, Admin |

A tab the viewer can't hold isn't rendered, and its URL falls back to the first tab
they can see rather than erroring. Both are editable on `/hierarchy` like any other
capability.

Telecallers don't hold `reports.view`. **My numbers** (`/my-numbers`) gives anyone whose login
is linked to a sales rep their own reports 12, 13 and 15, and needs no capability because it
only ever shows that person's own figures. Report 14 stays with the managers.

## The date range

One range for the whole page, held in the URL (`?preset=30d` or `?from=&to=`), so it
survives switching tabs and can be shared as a link. Presets are 7 / 30 / 90 / 365 days
ending today; the two date inputs take anything else.

**Ranges are IST calendar days, inclusive of both ends.** `lib/reports/range.ts` is the
only implementation — a range is `[IST midnight on from, IST midnight on the day after
to)`. Doing this the obvious way (`new Date("2026-08-30")`) gives UTC midnight, which is
05:30 IST, so everything the clinic did before breakfast lands in the previous day's
bucket. Every daily count on every report depends on that one function being right.

## The rules the numbers obey

These are shared across all ten reports (`lib/reports/shared.ts`), so the tabs can't
disagree with each other.

- **Null is not zero.** Every rate whose denominator is zero renders as an em dash, never
  as "0%". A report that prints 0% for *"there was nothing to divide by"* is worse than
  one that admits it doesn't know.
- **Reached** (report 2) means a person answered and a decision was recorded — so a firm
  "not interested" counts as a contact. The AI did its job; the answer was no. Calls with
  no outcome written back are attempts, never contacts.
- **Picked up** (report 3) means a *logged* action: a call recorded against the lead, or a
  counsellor-typed WhatsApp message. A counsellor who dials from their own handset leaves
  no trace and reads as never picked up — the same blind spot the handover SLA has.
- **Consulted** means the stage says so **or the patient bought something** — you cannot
  have a treatment without being consulted. Without that second clause, a patient who
  converted while their stage still read "in consideration" produced consult-to-surgery
  rates above 100%.
- **A quote is worth its invoice** where one exists, and its quoted total (after discount,
  including GST) where one doesn't. The invoice is the fact; the quote is the estimate.
- **A surgery is a converted quote**, so a patient taking two treatments is two surgeries —
  that's what cost-per-surgery divides by. Rates that would otherwise exceed 100% count
  *patients* instead.
- **Treatments are matched by name**, case- and space-insensitively (the same rule as the
  one-open-quote-per-treatment check). Two sizes of the same procedure count as two
  treatments, which is usually right — they're priced and sold separately.

## The telecalling reports

- **A telecalling call** is one a person handled: a click-to-call or an answered clinic-line
  call. AI calls are excluded. "Connected" is the same rule as the Calls page
  (`isConnectedCall`, `lib/callList.ts`). Average duration covers connected calls whose length
  the provider reported. Each period and person links to those calls on `/calls`.
- **Appointments** count only bookings made from a login linked to a sales rep. Booked is dated
  when the booking was made, excluding reschedules and tentative holds; show-ups and no-shows
  are dated by the appointment. Show rate is show-ups ÷ (show-ups + no-shows).
- **Speed to Call** starts the clock when the lead arrives, or at 10:00 IST if it arrived
  overnight, and stops at the first call by a person, connected or not. AI calls don't stop it.
  Inbound callers, walk-ins, merged leads and previous-CRM leads are left out. The result is
  credited to whoever called first, or to the owner until someone does. A lead still inside its
  five minutes doesn't count against the rate.
- **Telecaller Activity** counts the CRM being open (`RepActivitySession`, from the header's
  90-second heartbeat) or a call in progress, less any Break they set. The status pill isn't
  otherwise used, because someone auto-set Offline stays Offline until they tap it. With no shift
  roster, a day runs from first to last activity within 10:00–22:00 IST, and inactive periods
  are the gaps of 5 minutes or more in between. A day with no activity is counted apart.
- **Follow-Ups** is live, not ranged, and counts **leads, not follow-up steps** (changed
  2026-11-09 after the clinic saw the same lead listed three times). A lead's status comes from
  its soonest pending follow-up: missed today, overdue, due later today, or **carried over**
  (overdue on a previous-CRM lead, kept apart from the real figure). Leads marked lost aren't
  counted, matching the follow-up reminders. The page shows the totals; a per-telecaller table
  where clicking a name narrows the list (`?rep=`); and one row per lead with its status, next
  follow-up, any other follow-ups and its last call (connected or not). Up to 150 rows are
  listed; the rest are still counted. Slack uses the same per-lead counts.

### On Slack

`lib/reports/telecallingSlack.ts`, run by the worker. A team summary with a short analysis goes
to `TELECALLING_REPORT_CHANNEL` (falling back to `BRANCH_MANAGER_CHANNEL`, then
`SLACK_DEFAULT_CHANNEL`), and each telecaller with a Slack member id gets their own numbers by DM.

| Report | Sent (IST) | Covers | Compared with |
|---|---|---|---|
| Daily | 20:00 | Today so far | Yesterday up to the same time |
| Weekly | Monday 09:00 | Last Monday to Sunday | The week before |
| Monthly | 1st, 09:00 | Last calendar month | The month before |

The analysis is rules over the numbers, not generated text, and at most four lines. Messages
carry counts and staff names, never patient details.

## Ad spend — the cost side

Report 5 needs to know what the ads cost, and nothing in the CRM does. It's imported into
the `AdSpend` table, one row per (IST day, source, campaign).

**A day nobody imported is "unavailable", never zero.** This is the rule the whole report
is built around: if a missing Tuesday counted as ₹0, every cost-per-lead would read lower
than the truth, and the cheapest-looking channel would be whichever one we forgot to
import — which is exactly the direction that moves budget. So:

- A day with genuinely no spend must be imported as an explicit **0**.
- A day with no row is a hole, and every cost figure covering it is **withheld**, with the
  number of missing days named on screen.
- A total spend is only stated when *every* paid source is complete for the range.

Two ways in, both idempotent — re-importing a day replaces it, because the platforms
restate spend for a day or two after the fact:

```bash
# CSV (Meta / Google exports; headers matched loosely, ₹ and commas tolerated)
./node_modules/.bin/dotenv -e .env.local -- npx tsx scripts/importAdSpend.ts spend.csv            # dry run
./node_modules/.bin/dotenv -e .env.local -- npx tsx scripts/importAdSpend.ts spend.csv --apply --zero-fill
```

```http
POST /api/webhooks/ad-spend       x-webhook-secret: <WEBHOOK_SECRET>
{ "entries": [ { "day": "2026-08-30", "source": "facebook", "amount": 12500, "campaign": "Monsoon" } ] }
```

`--zero-fill` writes an explicit 0 for every (day, source) inside the file's range that
the file didn't mention — without it, one quiet Sunday makes the whole range unavailable.

Paid sources are `facebook`, `instagram`, `google` (they must match `Lead.source`).
Unpaid sources — referral, walk-in, website — have no ad cost, and their cost cells are
blank rather than zero.

## Leads export (CSV)

**Leads → Export CSV** (`leads.export`, managers/admin; every export is audited as
`lead.export`) downloads every lead the user can see, newest first, up to 20,000. After the
lead's own fields come the columns the clinic's previous CRM exported, under that sheet's
names. Dates and times are IST.

| Column | What it holds |
| --- | --- |
| `next_followup_date` | The soonest pending follow-up, "YYYY-MM-DD HH:mm" |
| `last_call_date`, `last_call_time` | The most recent call of any kind |
| `last_call_status` | Connected / Not Connected (the same rule as the call log) |
| `call_not_connected_reason` | The last call's outcome when it didn't connect |
| `call_attempt_count` | Calls the clinic made; a patient calling in isn't an attempt |
| `lead_closed_by_executive` | yes when a person marked the lead Lost, no when an automation did or it isn't lost, blank for leads that arrived lost from the previous CRM (who closed them wasn't kept) |
| `lead_closed_reason` | The lost tag and review, on lost leads |
| `alternate_number` | The lead's alternate number (Edit details on the lead page) |
| `quote_generated`, `quote_treatment_recommended`, `quote_amount_total` | Quotes except replaced and withdrawn ones; treatments joined with "; ", the total of their final payable amounts (blank when none is priced) |
| `total_comments` | Comments on the lead, not counting the previous-CRM import's summary |
| `Remark 1 (latest)`, `Remark 1 Added By`, `Remark 1 Timestamp`, … | Every comment, newest first, as many sets of columns as the lead with the most comments needs |

Leads brought over from the previous CRM have no calls in Cara, so their call columns are
empty; what the old CRM knew about their calls is in their remarks.

## Audit log (`/audit`, `audit.view`)

Every audited event with the **lead it concerns** — events filed against a quote,
appointment, bill or invoice are resolved back to their lead (`lib/auditReport.ts`).
Columns: when (IST), action, lead (linked), phone, stage, owner, branch, field, change,
reason, done by (name + email), IP and device, record. Filters: event type, **patient name
or phone** (also matches their quotes, appointments, bills and invoices), done by, dates.
The screen shows the latest 300; **Export CSV** downloads every matching row (up to
50,000) with the same columns plus raw ids, and is itself logged (`audit.export`).
Unlabelled event codes read as "Billing: payment record" rather than the raw code.

## Where the code lives

| Piece | File |
|---|---|
| Date range, IST days | `lib/reports/range.ts` |
| Shared definitions & formatting | `lib/reports/shared.ts` |
| Reports 1–3 | `lib/reports/funnel.ts` |
| Report 4 | `lib/reports/people.ts` |
| Report 5 | `lib/reports/attribution.ts` |
| Reports 6 & 8 | `lib/reports/lost.ts` |
| Reports 7, 9, 10 | `lib/reports/money.ts` |
| Report 11 | `lib/reports/appointments.ts` |
| Reports 12–15 | `lib/reports/telecalling.ts`, `speedToCall.ts`, `telecallerActivity.ts`, `followUpTracking.ts` |
| Slack delivery | `lib/reports/telecallingSlack.ts` |
| A telecaller's own view | `app/(dashboard)/my-numbers/page.tsx` |
| Ad spend + coverage | `lib/adSpend.ts` |
| Page, tabs, capability gate | `app/(dashboard)/reports/page.tsx` + `sections/` |
| Presentational primitives | `components/ReportUI.tsx`, `components/ReportRangePicker.tsx` |

## What these reports can't tell you

Stated here because a report that hides its limits is worse than one that has none.

- **"Consultation booked" is still stage-based** in reports 4 and 5 (plus anyone who
  bought), so a lead who booked and was later marked Lost reads as lost. The calendar's
  real counts sit beside it: report 5's **Came** column and report 11 count appointments
  a patient actually attended. Visits from before the calendar went live aren't in them.
- **Room utilisation assumes the room is free whenever the branch is open.** Room-level
  downtime isn't subtracted; doctors get hours and visits, not a percentage, because most
  have no roster to divide by.
- **One handover per lead.** `Lead.handoverAt` holds the most recent handover only, so a
  lead handed over twice contributes once, and an earlier handover outside the range isn't
  counted at all. Report 3 measures handovers as they stand, not a full event history.
- **No closing date on a quote.** Rejections and withdrawals are dated by the quote's last
  edit (report 8), which is the closing write in practice but not by construction.
- **Nothing marks quotes expired.** Report 8 derives *lapsed* from `expiresAt` having
  passed while the quote is still open. Without that, the quiet losses — usually the
  biggest category — would appear in no loss count at all.
- **Quotes with no owner belong to nobody's row** in report 4. The count and value of those
  are stated under the table rather than dropped, because otherwise every counsellor can
  read as zero while the clinic sold plenty.
- **Cohort vs window.** "Conversion rate" follows the quotes *raised* in the range and asks
  how many converted since — a cohort still deciding, so a recent range always understates
  its eventual rate. "Revenue" counts what *converted* in the range, whenever it was
  raised. Both appear on report 7, deliberately labelled apart.
- **An open tab counts as active.** The heartbeat proves the CRM is open, not that someone is at
  the desk, so a tab left open over lunch reads as active. Activity also only exists from the day
  this report was deployed.
- **Calls dialled from a personal phone leave no trace** in the telecalling reports or Speed to
  Call, the same blind spot as report 3.
- **An appointment booked by the front desk isn't a telecaller's**, even on that telecaller's
  lead, because credit follows who made the booking.
- **No export.** The tables are read on screen; there's no CSV download yet.
