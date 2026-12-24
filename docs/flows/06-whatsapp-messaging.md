# Flow 6 — WhatsApp messaging

One continuous WhatsApp thread per patient, on one number, covering automated and
manual messages plus every inbound reply — so any agent can pick up where the last
left off (continuity across staff turnover).

## Design decision

Built **directly on the Meta WhatsApp Business Cloud API**, not a third-party BSP
(11za/DoubleTick). Rationale: a BSP _is_ the Cloud API plus a separate inbox; the
clinic needs one unified system inside Cara (full thread on the patient profile), and
the one-number-one-WABA rule means the same number must serve automated outreach and
manual follow-up.

## Inbound (patient → clinic)

1. **Webhook** `POST /api/webhooks/whatsapp` (verified via `META_APP_SECRET`).
2. Matches the sender to a lead by phone (last 10 digits). An **unknown number**
   auto-creates a lead (`findOrCreateLeadByPhone`, source `whatsapp`, manual queue,
   never auto-called) — except a `STOP` from an unknown number, which does not.
3. Stores the message on the thread (`Message`), updates delivery statuses by `waId`,
   pings Slack, and handles **`STOP`** as an opt-out (suppresses all outreach).
4. **Media** (scalp photos / reports) is stored by `mediaId` and rendered via a
   session-gated proxy (`/api/whatsapp/media/[mediaId]`) — Meta media expires (~30d),
   so it's fetched on demand rather than stored.

## One conversation per NUMBER, not per lead record

WhatsApp has exactly one conversation per phone number. The CRM can hold **several lead
records for that number** — a walk-in typed in at the desk, a web form, an ad enquiry,
all the same patient. Inbound replies are routed to the **oldest** matching record
(step 2 above), which used to mean:

- a counsellor working any *other* record saw an empty thread, and
- the 24h window read as closed on that record while it was open at Meta's end, pushing
  them into sending a template for a conversation the patient had just started.

So the thread is keyed on the **number**. `leadIdsSharingPhone()` (`lib/messages.ts`)
resolves every non-deleted record sharing the last 10 digits, and the lead page, the
live SSE stream and `isServiceWindowOpen()` all read across that set. Open any of the
patient's records and you see the same, complete conversation — the one the patient
sees at their end.

A lead with siblings shows a banner naming the other records, because a thread
containing messages that were never sent *from this record* needs explaining. **Merging
the duplicates is still the fix**; this makes the conversation legible until someone
does, rather than silently hiding replies.

> Deliberately unchanged: the WhatsApp **inbox** lists one row per record that actually
> holds messages, so a patient appears once there. And sends still go from the record
> you're on — same number, so the patient can't tell the difference.

## Outbound (clinic → patient)

- **Inside the 24h customer-service window:** a free-form text from an agent
  (`sendLeadWhatsApp` server action) is sent and logged with the sending agent.
- **Attachments (inside the window):** the composer's 📎 button (or pasting a screenshot)
  picks photos, videos, voice notes and documents, up to 10 at a time. Each is posted to
  `POST /api/leads/[id]/whatsapp/attachment` (a route, not a Server Action — those cap
  bodies at 1 MB), uploaded to Meta (`uploadWhatsAppMedia`) and sent by media id
  (`sendWhatsAppMedia`) via `sendLeadAttachment`. Text typed in the box goes as the first
  file's caption (audio can't carry one, so it follows as a separate text). The row keeps
  the `mediaId`, so the thread shows a sent photo/file exactly like a received one.
  Allowed types and sizes are Meta's (`lib/whatsappMedia.ts`): JPG/PNG ≤ 5 MB, MP4/3GP
  ≤ 16 MB, AAC/AMR/MP3/M4A/OGG ≤ 16 MB, PDF/Word/Excel/PowerPoint/TXT ≤ 100 MB — checked
  in the browser before upload and again on the server.
- **Outside the window:** only an **approved template** can re-open the chat. The lead
  page offers a template picker (`listApprovedTemplates`) that shows a **live preview of
  the message the patient will receive** and **pre-fills the body variables from the
  lead** (`lib/templateFill.ts` — name, treatment, clinic/branch, rep, guessed from the
  words before each `{{n}}`). The agent can overwrite any slot; sending is blocked while
  one is blank, because Meta rejects an empty parameter. The picker opens on a **search
  box** over the list (each entry shows the name, language and the start of the text).
  Every typed word must appear in the name, category or text, in any order; templates
  whose name matches are listed first, and Enter picks the top one. The "/" menu below
  uses the same search (`searchTemplates`).
- **What the thread stores:** a template send is logged with its **rendered body** (the
  approved text with the variables filled in), not the template's internal name, so the
  chat reads as the patient read it. `Message.templateName` is kept alongside it and
  shown as a small chip on the bubble.
- **Templates with a FILE header ask for the file.** A template whose header is a document /
  image / video needs that file supplied with the send — Meta refuses it without one
  (*"(#132012) Format mismatch, expected DOCUMENT, received UNKNOWN"*). The picker lists them
  with a 📎 PDF / Photo / Video tag; picking one shows a file chooser, and Send stays off until
  a file is chosen. The send goes through `POST /api/leads/[id]/whatsapp/template-media`
  (a route, not a Server Action, because the file can exceed the 1 MB action limit), which
  checks the template is approved and enabled and the file is the header's kind, uploads it to
  Meta, sends the template with the file in its header, and logs the message with its
  `mediaId` so the thread can open the file. Quote PDFs still go from the Quotes panel, which
  builds the PDF itself (§quote lifecycle).
- **Send errors are translated, not dumped.** Meta's raw JSON used to land in front of a
  counsellor; `humanGraphError` turns the common codes into a sentence they can act on
  (window closed, variable count, unreachable number) and keeps the payload in the log.
- **In-CRM template builder** (`/templates`): staff create/submit templates to Meta
  (`createTemplate`) and watch them move PENDING → APPROVED without leaving Cara.
- **Disabling / deleting templates** (`/templates`, per row):
  - **Disable** is CRM-side and reversible. Meta has no "off" switch, so the CRM keeps the
    discontinued template **names** (every language) in `AppSetting`
    `whatsapp.disabledTemplates`. A disabled template is left out of every picker
    (`listUsableTemplates`), skipped by the quote-PDF auto-lookup, and **refused in
    `sendLeadTemplate`** — the one gate every send path goes through (agent, chatbot,
    reminders, series, outreach). Old messages still render its text. **Enable** undoes it.
  - **Delete** removes that one language version from the WABA (`deleteTemplate`,
    `name` + `hsm_id`). Permanent, and Meta won't accept the same name again for 30 days.
  - Both are audited (`settings.template.disable|enable|delete`) and need `templates.manage`.

## The WhatsApp tab (inbox)

`/whatsapp` is the inbox: every patient conversation in one place, laid out like
WhatsApp Web — chats down the left, the selected thread on the right. It exists so an
inbound reply reaches a counsellor as a **notification**, rather than waiting to be
found by opening leads one at a time.

- **The list** (`lib/whatsappInbox.ts` → `listConversations`) is one row per lead that
  has a thread, newest activity first: name, last-message preview ("You: …" when we
  sent it), WhatsApp-style timestamp (time today / "Yesterday" / date), unread count,
  whether the 24h window is open, and the owning counsellor.
- **Unread is per USER** (`ChatRead`, one row per user × lead). The clinic shares one
  number, but two counsellors working side by side each need their own sense of what's
  new — one opening a chat must not clear the other's badge. Opening a conversation
  marks it read up to that instant; a reply arriving in an already-open chat re-marks it.
- **A person's reply answers it for everyone.** Any manual outbound message (from this
  tab or the lead page; `automated: false`) clears the unread before it for the whole
  team — otherwise a chat a telecaller answered from the lead page stayed "unread" for
  them and for every manager, scattered hundreds of rows down. Bot and campaign sends
  don't count.
- **All / Unread filter** above the list; a chat opened under Unread stays listed until
  another is picked.
- **Scope is the usual one**: a telecaller sees conversations for leads they own or
  cover, a manager sees all (`leadWhereForUser`). The lead id in `?lead=` is re-checked
  server-side, never trusted from the list.
- **The thread pane is the same `WhatsAppChat`** the lead page uses (`variant="fill"`),
  so the live SSE stream, 24h-window rules, template picker and delivery ticks are one
  implementation, not two.
- **The list polls** every 15s (paused while the tab is hidden, refreshed on focus)
  while the open thread streams; a new reply bumps its chat to the top and raises the
  badge without a reload. The sidebar tab carries the same unread total, server-rendered
  so it's right on first paint, and refreshed when a chat is read (`readConversation`
  revalidates the layout).

## "/" quick replies in the composer

Inside the 24-hour window, typing `/` at the start of a word lists the approved templates,
narrowing by name or text as you type (arrows + Enter, or click;
`components/TemplateSlashMenu.tsx`). Picking one puts its text in the reply box with the
patient's details filled in, to read or edit first, and it goes out as an ordinary text
reply. A variable we can't fill stays as `{{2}}`, and Send is disabled until it's replaced.
File-header templates aren't listed. Outside the window there's no text box: WhatsApp accepts
only the approved template itself, so **Send template** remains the way.

## Live thread (realtime)

The chat updates itself — an agent never reloads to see a reply.

1. Every write to a thread (inbound webhook, agent send, chatbot send, delivery receipt)
   goes through `lib/messages.ts`, which publishes the lead id on one Redis channel
   (`lib/realtime.ts`).
2. `GET /api/leads/[id]/messages/stream` is an **SSE** endpoint, session- and
   ownership-gated like the page. It wakes on the Redis nudge, reads rows newer than its
   cursor, and pushes them to the open chat window.
3. The cursor is `Message.updatedAt`, so **status ticks** (sent → delivered → read) stream
   too, not just new messages. It rides on the SSE `id:` field, which the browser replays
   as `Last-Event-ID` when it reconnects.
4. Redis is only a nudge: the stream also polls on a slow timer, so a Redis outage costs
   a few seconds of latency instead of breaking chat.

A patient's reply also **re-opens the composer live** — the client derives the 24h window
from the thread rather than the page's render-time snapshot.

## Chatbot flows (`lib/chatbotRuntime.ts`)

Flows are built on `/chatbot` (`components/flow/FlowBuilder.tsx`, block settings in
`components/flow/nodeConfig.ts`) and run on inbound WhatsApp messages, or on a stage change.

1. An inbound text, button tap or list pick (never media or voice notes) resumes the lead's
   active session, or starts the highest-priority flow whose trigger matches.
   - A message is a **reply** when we spoke last, or when we messaged the patient in the
     last 24 hours (failed sends excluded). Otherwise the patient started the conversation.
   - **Welcome** fires on the patient's first message, only if they started the conversation.
     **Inbound message** fires only when they started it. **Reply to our template** fires
     only on a reply whose message from us was a template. **Keyword** fires on any message.
   - So a template the team sends never leads into the welcome flow, and the bot never
     starts inside a conversation the team is having.
2. The runtime walks the graph, sending as it goes, and pauses at an **Ask**, **Buttons**
   or **List** block until the next reply.
3. **Buttons** (max 3, ≤20 chars) and **List** items (max 10, ≤24 chars) each have their
   own branch (`btn-i` / `row-i`). A list wired with one exit still sends every choice
   through it. The choice is saved to the block's "Save choice as" variable.
4. A reply is matched by the tapped option id. Failing that, it is matched by typed title
   (case-insensitive, the cut-down title counts) or by number ("2"). A template quick-reply
   payload falls back to its title. A reply that matches no option re-sends the
   buttons / list; the conversation never ends silently.

## Automated outreach triggers (`lib/outreach.ts`)

Fired from `recordCall` (flow 3), each off unless its template env is set:

| Trigger | Env | When |
|---------|-----|------|
| New lead | `WHATSAPP_TEMPLATE_NEW_LEAD` | At intake (excl. duplicate/walk-in/held) |
| Confirmed | `WHATSAPP_TEMPLATE_CONFIRMED` | Call outcome `confirmed` |
| Unreachable | `WHATSAPP_TEMPLATE_UNREACHABLE` | Attempt ladder exhausted |
| Callback | `WHATSAPP_TEMPLATE_CALLBACK` | Callback scheduled ({{1}}=name, {{2}}=time) |

## WhatsApp calls

Calls on the clinic's WhatsApp number — placing them, answering them, the call-permission
request and its reply on the thread — are [flow 18](18-whatsapp-calling.md). The `calls`
webhook field is handled in the same route as messages.

## When Meta can't be reached (2026-12-24)

From 2026-12-22 production saw calls to graph.facebook.com fail at random (connection
reset, TLS dropped, 15 s timeout): a few sends a day failed, and the template picker said
"No approved templates found" — the fetch error was swallowed into an empty list, and the
chat then kept that empty list until the page was reloaded. Now (`lib/providers/graphHttp.ts`):

- Every Graph call connects over **IPv4** (`GRAPH_NET`), as Plivo recording downloads do.
- **One retry** (`withGraphRetry`): reads (template list, media, lead ads) on any network
  failure; **sends only when the request never reached Meta** (refused, unreachable, TLS
  not established). A reset or timeout after the send was written is not retried — the
  message may have been delivered — and the counsellor reads "Couldn't reach WhatsApp just
  now. Check the chat before sending again".
- The approved-template list keeps the **last list Meta returned** and serves it while
  Meta can't be reached. With no earlier list, the picker says it couldn't reach WhatsApp
  and offers **Try again**; "No approved templates" now means Meta really returned none.

## Key files

- `lib/providers/whatsapp.ts` — Graph API send + media fetch; `isWhatsAppConfigured`
- `lib/messages.ts` — conversation service (record inbound, send text/template, 24h window)
- `lib/whatsappTemplates.ts` — list/create templates; render an approved body with its params
- `lib/templateFill.ts` — pre-fill a template's `{{n}}` variables from the lead
- `lib/realtime.ts` — Redis pub/sub nudge for the live thread
- `lib/whatsappInbox.ts` — conversation list, unread counts, read markers
- `app/(dashboard)/whatsapp/page.tsx` + `components/WhatsAppInbox.tsx` — the WhatsApp tab
- `app/api/whatsapp/conversations` — the list the tab polls
- `lib/outreach.ts` — automated trigger templates
- `app/api/webhooks/whatsapp/route.ts` — inbound webhook
- `app/api/leads/[id]/messages/stream/route.ts` — SSE live thread
- `components/WhatsAppChat.tsx` — thread + composer (with attachments) + template picker
- `lib/whatsappMedia.ts` — which files WhatsApp accepts, by kind and size
- `app/api/leads/[id]/whatsapp/attachment/route.ts` — attachment upload + send
- `app/(dashboard)/templates/page.tsx` — template builder + disable / delete (`components/TemplateRowActions.tsx`)
- `scripts/backfillTemplateBodies.ts` — one-off repair of legacy `[template] <name>` rows

## Configuration

| Env | Meaning |
|-----|---------|
| `WHATSAPP_TOKEN` | Permanent System User token |
| `WHATSAPP_PHONE_NUMBER_ID` | Sender phone number id |
| `WHATSAPP_WABA_ID` | WhatsApp Business Account id (templates) |
| `WHATSAPP_VERIFY_TOKEN` | Webhook verification handshake |
| `WHATSAPP_TEMPLATE_*` | Automated-outreach template names |

## Limitations

- **The app must be subscribed to the WABA** (`POST /{WABA_ID}/subscribed_apps`) for
  inbound to deliver — configuring the webhook in the dashboard alone is not enough.
  (This is set up in prod.)
- **Outside the 24h window, only approved templates can be sent.** Free-form replies
  fail until the patient messages again or a template re-opens the window.
- **Attachments only inside the 24h window**, like free text — outside it the composer is
  replaced by the template picker. **iPhone HEIC photos and .mov videos are refused**
  (WhatsApp doesn't accept them); export as JPG / MP4 or send as PDF.
- **Media URLs expire (~30 days).** Old images are re-fetched on demand and will 404 if
  Meta has expired them.
- **Automated triggers are off until each template is approved** and its name set in
  the env var.
- **Disabling a template silently stops any automation that uses it** (chatbot node,
  appointment reminder, series step, outreach trigger) — the send is refused and logged,
  but the Templates screen doesn't list where a template is used. Swap the automation to a
  new template before disabling the old one.
- **Variable auto-fill is a best guess** from the words before each `{{n}}` — a slot with
  no clue in the wording (a date, an amount) is left blank for the agent to type.
- **Templates sent before this change** were logged as `[template] <name>`;
  `scripts/backfillTemplateBodies.ts` rewrites them with the approved body, but their
  parameter values were never recorded, so those bubbles still show `{{1}}`. A row whose
  template is no longer approved reads "Template message — text not recorded".
- **Chatbot gaps:** Delay blocks don't wait, Jump To ends the flow, Assign Label does
  nothing. Duplicate button / list titles are rejected by WhatsApp (the builder warns).
- **One number = one WABA.** This number is independent of any numbers on other BSPs
  (e.g. Zenoti/11za); they don't share threads.
