# 19 — Patient phone number privacy (`leads.viewPhone`)

Telecallers reach patients **only through Cara** — click-to-call (flow 4) or WhatsApp
calling ([flow 18](18-whatsapp-calling.md)) — so every call is logged, recorded and
scored. A number they could read, they could dial from their own handset, and that call
would never reach the call log.

## The rule

The capability **`leads.viewPhone`** ("See full patient phone numbers") is held by every
role **except Telecaller / Counsellor**, and is editable per role in Hierarchy. Without it,
a patient's number shows as **`+91 98XXX XX123`** — the country code, first two and last
three digits: enough to recognise a patient, not enough to dial.

## Trigger

Every place a patient number leaves the server for a staff user.

## Step by step

1. Masking happens **on the server, before the number leaves it** (`lib/phoneMask.ts`:
   `maskPhone`, `phoneFor(role, phone)`, `withPhoneFor(role, row)`). Props handed to client
   components ride in the page payload even when not shown, so masking in the browser
   would hide nothing.
2. Where it applies: lead page (header, details, alternate number, duplicate notice,
   phone edits in Change history, WhatsApp template prefill), leads list, call log,
   WhatsApp inbox, recall and rebooking lists (the number links to the lead instead of
   `tel:`), appointment card, post-sales handover summary, billing pages (patient money,
   payments, New sale, packages, invoice "send to"), staff PDF downloads (quote, history
   summary, invoice reprint), CSV lead export, `GET /api/leads`, `GET /api/calls`,
   click-to-call error messages, "dialled …" notes and bells on failed calls.
   **Copies sent to the patient** (quote and invoice PDFs over WhatsApp) keep the real
   number.
3. **Slack never carries a full patient number, for anyone** — a channel can't tell who's
   reading. Alerts show the masked number; managers open the lead.
4. **Editing:** forms send back what they were shown. `editLead` treats the mask coming
   back unchanged as "unchanged" and keeps the real number; a number the telecaller types
   in is a real edit (with the usual reason).
5. Search by number still works in the leads list and inbox — someone who already has a
   number can find the patient, but can't read one they don't.

## Key files

| File | Role |
|------|------|
| [lib/phoneMask.ts](../../lib/phoneMask.ts) | The mask and the per-role helpers |
| [lib/rbac.ts](../../lib/rbac.ts) | `leads.viewPhone` and its default grants |
| [prisma/migrations/20261214120000_lead_view_phone](../../prisma/migrations/20261214120000_lead_view_phone/migration.sql) | Grants it to customised roles that hold it by default |

`GET /api/calls` was tightened at the same time: it now needs `calls.view`, is scoped to
the user's leads and returns only the lead's id, name, number (masked), stage and status
(it used to return every call with the whole lead record to any signed-in user).

## Configuration

None beyond the Hierarchy matrix. To let a telecaller see numbers again, grant them
**See full patient phone numbers**.

## Limitations

- The audit log, deleted-leads list, intake forms and win-back queue still show full
  numbers; no role without `leads.viewPhone` reaches them by default.
- Masking stops reading, not memory: a patient can still give their number aloud.
