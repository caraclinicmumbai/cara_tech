// Role-based access control (§3.1). One central map from role → capabilities so
// every enforcement point (route guards, server actions, UI hiding) asks the same
// question: `can(role, capability)`. Roles are stored as plain strings on
// `User.role` (extensible — new roles just extend ROLES + ROLE_CAPABILITIES).

export const ROLES = [
  "front_desk",
  "telecaller",
  "telecalling_head",
  "branch_manager",
  "sales_head",
  // ── Post-sales / clinical roles (§post-sales) — the ERP side of the house. They
  //    work inside /post-sales and are deliberately NOT granted leads.view or
  //    calls.view: "the post-sales team sees the summary — not the full call
  //    recordings", so there is no route from the ERP to a recording at all. ──
  "doctor",
  "ot_team",
  "post_sales_consultant",
  // Accounts (§3.4): verifies bank transfers and EMI Delivery Orders, and later matches
  // settlements and reviews refunds. Works in /billing — no sales lead list, no calls.
  "accounts",
  "crm_admin",
] as const;

export type Role = (typeof ROLES)[number];

export const ROLE_LABELS: Record<Role, string> = {
  front_desk: "Front-Desk Staff",
  telecaller: "Telecaller / Counsellor",
  telecalling_head: "Telecalling Head",
  branch_manager: "Branch Manager",
  sales_head: "Sales Head",
  doctor: "Doctor / Surgeon",
  ot_team: "OT Team",
  post_sales_consultant: "Post-Sales Consultant",
  accounts: "Accounts",
  crm_admin: "CRM Admin",
};

/// Every gated capability in the app. Add one here, grant it in ROLE_CAPABILITIES,
/// then check it with `can()` at the route / action / UI layer.
export const CAPABILITIES = [
  "leads.view",
  "leads.create",
  "leads.walkin",
  "leads.editStage",
  "leads.editTag",
  // Edit a lead's core details (name / phone / email / interest). Phone edits require a
  // reason (audited). Anyone who works leads.
  "leads.edit",
  "leads.call",
  // See a patient's full phone number. Without it the number is masked everywhere
  // (lib/phoneMask.ts) and the only way to reach the patient is through Cara — click-to-
  // call or WhatsApp — so every call is logged and recorded. Telecallers don't get it.
  "leads.viewPhone",
  "leads.whatsapp",
  "leads.merge",
  "leads.markLost",
  // Add / delete staff notes on a lead (§notes). Anyone who works leads; a manager
  // (all-leads scope) can delete anyone's note, others only their own.
  "leads.comment",
  // Handover (§handover): transfer a lead's owner. Same-branch is open to counsellors
  // (their own lead) + managers; cross-branch is manager/admin-only + a written reason.
  "leads.handover",
  // Grant a colleague temporary access to a lead without changing ownership. Managers/admin.
  "leads.grantAccess",
  // Hand many leads over at once (someone leaving, rebalancing a team). Managers/admin.
  "leads.handover.bulk",
  "leads.softDelete",
  "leads.restore",
  "leads.permanentDelete",
  // Export the leads list as CSV (audited). Managers/admin.
  "leads.export",
  // Quotes (Phase 2 §multi-quote): view the quotes on a lead; manage = create /
  // revise price / send / reject / withdraw; convert = mark won (needs an invoice);
  // unlock = reopen a converted (locked) quote — Admin-only, so it's granted to no
  // role here and reaches only crm_admin's wildcard.
  "quotes.view",
  "quotes.manage",
  "quotes.convert",
  "quotes.unlock",
  // §branch credit — the invoicing branch owns the credit for a quote. A branch that
  // believes the credit is theirs raises a dispute within 7 days (`quotes.disputeRaise`,
  // branch managers + admin); the Sales Head decides, once, finally
  // (`quotes.disputeDecide`). Nobody edits the credit directly.
  "quotes.disputeRaise",
  "quotes.disputeDecide",
  // Post-sales ERP (§post-sales). `view` = see the board, a journey and its handover
  // summary — granted to sales too, so a counsellor can see where their patient got
  // to. `manage` = move journey stages, assign the clinical team, record the surgery
  // date: the POST-SALES TEAM OWNS THESE STAGES and sales counsellors deliberately do
  // NOT get it. `checkins` = resolve / reschedule a care check-in. `policy` = edit the
  // per-treatment stage time limits.
  "postsales.view",
  "postsales.manage",
  "postsales.checkins",
  "postsales.policy",
  // Appointments & scheduling (§3.2). `view` = see the calendar and appointments;
  // `book` = book / reschedule / cancel (front desk, call centre); `checkin` = run the
  // day — check in, start, complete, mark no-show; `configure` = branch hours and
  // holidays, resources and rosters, appointment types, patient flags, the module's
  // switches.
  "appointments.view",
  "appointments.book",
  "appointments.checkin",
  "appointments.configure",
  // Book over a clash on a CONSULTATION room, with a logged reason (§2.1.c). Never
  // applies to an OT or the OT team. Branch managers by default.
  "appointments.override",
  // §2.2 cross-branch. `viewAllBranches` = see patient details on EVERY branch's
  // calendar; without it, other branches show free/busy only ("Booked") — 2.2.b.
  // `bookAnyBranch` = book / move / cancel at a branch other than your own — the call
  // centre, head office and branch managers (2.2.c).
  "appointments.viewAllBranches",
  "appointments.bookAnyBranch",
  // §2.9.a — approve / reject doctors' leave (head office; + admin). Anyone linked to a
  // doctor/staff resource can REQUEST their own leave without a capability.
  "appointments.approveLeave",
  // §2.7 — intake answers are HEALTH DATA. `viewIntake` = read a patient's intake answers
  // and photos (clinical team + branch managers); everyone else sees only "complete /
  // pending" and the red-flag count. `verifyIntake` = mark a patient-reported answer
  // verified (clinicians).
  "appointments.viewIntake",
  "appointments.verifyIntake",
  // §3, decision 3.c — refund a patient's credit (a deposit kept from a missed visit).
  // Applying credit to a booking needs only `book`; giving money back is a manager's call.
  "appointments.refund",
  // Personal calendar (/calendar): everyone has their own without a capability. This one
  // opens a COLLEAGUE's — their appointments, tasks and blocked time. Managers by default.
  "calendar.viewOthers",
  "calls.view",
  "analytics.view",
  // Reports (§reports) — the management read-outs, split in two because they answer to
  // different people. `reports.view` covers the operational set (inflow, AI contact,
  // handoff speed, counsellor performance, source attribution, lost leads) — the floor
  // it's run from. `reports.revenue` covers the four money reports (treatment mix, lost
  // quotes, multi-quote, repeat treatment), which put quote values and per-treatment
  // pricing in front of whoever holds it; that stays with the people who set prices.
  "reports.view",
  "reports.revenue",
  "templates.manage",
  "chatbot.manage",
  // Win-back (§follow-up): review lost leads and approve them (singly/in a batch) for one
  // more automated try. Sales Head + Telecalling Head by default (+ Admin wildcard).
  "campaigns.winback",
  // Follow-up campaigns (§follow-up): view running campaign enrolments (the /campaigns
  // overview + the per-lead card) and STOP a lead's campaign. Everyone who works leads.
  "campaigns.manage",
  "reps.manage",
  "settings.manage",
  "users.manage",
  // View the audit trail (§compliance) — all recorded changes. Managers/admin.
  "audit.view",
  // Hierarchy settings (§3.1): edit the role → capability matrix itself. Admin-only by
  // default (granted to no role below, so it reaches only crm_admin's wildcard).
  "hierarchy.manage",
  // Branches (§branches): create / edit clinic branches. Admin-only by default (grant it
  // to a CEO/owner login via the Hierarchy screen if needed).
  "branches.manage",
  // Billing (§3.4, docs/billing-plan.md). `master` = maintain the service/product master:
  // codes, HSN/SAC, GST rates, price modes, prices, branch prices; upload and publish
  // versions. "Authorized Admin" in the PRD — granted to no role here, so it reaches only
  // crm_admin's wildcard until someone is given it in Hierarchy. CRM admin alone never
  // implies the money capabilities that later phases add (ENO03).
  "billing.master",
  // `prepaid.view` = see a patient's payments, daily prepaid records and the payments
  // desk. `payment.record` = take money at the desk: cash and a Successful POS are
  // confirmed by the person recording them; UPI / bank transfers are recorded as pending;
  // attach an EMI Delivery Order. `payment.verify` = Accounts confirms a transfer by
  // finding it in the bank, or rejects a claim. `emi.verify` = check a lender's DO and
  // accept its financed amount — separate, because the PRD lets a cashier verify DOs
  // "only if assigned that permission".
  "billing.prepaid.view",
  "billing.payment.record",
  "billing.payment.verify",
  "billing.emi.verify",
  // `bill` = prepare a bill: add items, quantities, an authorized final price with a
  // reason, discounts within the limit, choose what pays for it (the PRD's "billing
  // previews" — Sales and the desk). `invoice.issue` = issue the paid invoice (the
  // cashier). `discount.approve` = approve a bill whose discount goes past the limit —
  // never one you prepared yourself.
  "billing.bill",
  "billing.invoice.issue",
  "billing.discount.approve",
  // Packages (§3.4 PKG). `package.view` = see a patient's packages and sessions — given to
  // the clinical roles too, without any payment visibility. `package.manage` = book a
  // session for an appointment, release it, hand over an included product, request an
  // extension or a stop. `package.signoff` = record a treatment as performed (the only way
  // a session is used — PKG07). `package.approve` = decide extensions and stops; never
  // your own request.
  "billing.package.view",
  "billing.package.manage",
  "billing.package.signoff",
  "billing.package.approve",
  // Corrections & refunds (§3.4 INV11, PAY10–PAY12). Cancelling an issued invoice is a
  // request and an INDEPENDENT approval (never your own); the replacement is then issued
  // with `invoice.issue`. A refund only ever comes from unused money: request, approve
  // (never your own), execute. `exception.resolve` = Accounts records how a residual or a
  // spent reversal was settled — it moves no money. Bank reversals need `payment.verify`.
  "billing.invoice.cancel.request",
  "billing.invoice.cancel.approve",
  "billing.refund.request",
  "billing.refund.approve",
  "billing.refund.execute",
  "billing.exception.resolve",
  // Reconciliation, cash and reporting (§3.4 PAY13–PAY16, G07, ENO10). `reconcile` =
  // match bank deposits to card/EMI payments and record unidentified money. `cash` = run a
  // branch cash drawer (open, record drops/deposits, close with the count). `cash.review`
  // = review a closed drawer and its variance — never one you closed. `period` = close an
  // accounting period (forward only). `reports` = the billing money reports and export.
  "billing.reconcile",
  "billing.cash",
  "billing.cash.review",
  "billing.period",
  "billing.reports",
  // Launch & hardening (§3.4 PKG12, ENO08, INV12). `transfer.request` = ask to move a
  // patient's prepaid money or package sessions to another GSTIN. `transfer.approve` = one
  // side's sign-off (never your own request; the two sides are different people).
  // `transfer.execute` = carry out a fully approved transfer. `merge.review` = attest two
  // patient records holding money are the same person and move the money. `invoice.send`
  // = send an issued invoice to the patient on WhatsApp.
  "billing.transfer.request",
  "billing.transfer.approve",
  "billing.transfer.execute",
  "billing.merge.review",
  "billing.invoice.send",
] as const;

export type Capability = (typeof CAPABILITIES)[number];

/// The roles a CRM Admin may edit in the Hierarchy screen — everyone below Admin.
/// crm_admin is always all-access and cannot be edited (can't lock yourself out).
export const EDITABLE_ROLES = ROLES.filter((r) => r !== "crm_admin") as Exclude<Role, "crm_admin">[];

/// Capabilities grouped by feature area, with human labels — drives the Hierarchy
/// matrix UI and any capability picker. Every capability in CAPABILITIES appears once.
export const CAPABILITY_GROUPS: {
  key: string;
  label: string;
  capabilities: { key: Capability; label: string }[];
}[] = [
  {
    key: "leads",
    label: "Leads",
    capabilities: [
      { key: "leads.view", label: "View leads" },
      { key: "leads.create", label: "Create leads" },
      { key: "leads.walkin", label: "Walk-in entry" },
      { key: "leads.editStage", label: "Move pipeline stage" },
      { key: "leads.editTag", label: "Edit tag / interest" },
      { key: "leads.edit", label: "Edit details (name/phone/email)" },
      { key: "leads.call", label: "Click-to-call" },
      { key: "leads.viewPhone", label: "See full patient phone numbers" },
      { key: "leads.whatsapp", label: "Send WhatsApp" },
      { key: "leads.merge", label: "Merge duplicates" },
      { key: "leads.markLost", label: "Mark lost" },
      { key: "leads.comment", label: "Add notes / comments" },
      { key: "leads.handover", label: "Hand over (transfer owner)" },
      { key: "leads.grantAccess", label: "Grant temporary access" },
      { key: "leads.handover.bulk", label: "Bulk hand over (many leads at once)" },
      { key: "leads.softDelete", label: "Move to trash" },
      { key: "leads.restore", label: "Restore from trash" },
      { key: "leads.permanentDelete", label: "Permanently delete" },
      { key: "leads.export", label: "Export leads (CSV)" },
    ],
  },
  {
    key: "quotes",
    label: "Quotes",
    capabilities: [
      { key: "quotes.view", label: "View quotes" },
      { key: "quotes.manage", label: "Create / revise / send" },
      { key: "quotes.convert", label: "Convert (mark won)" },
      { key: "quotes.unlock", label: "Reopen locked quote" },
      { key: "quotes.disputeRaise", label: "Dispute branch credit" },
      { key: "quotes.disputeDecide", label: "Decide a credit dispute" },
    ],
  },
  {
    key: "postsales",
    label: "Post-Sales (ERP)",
    capabilities: [
      { key: "postsales.view", label: "View journeys & handover summary" },
      { key: "postsales.manage", label: "Move stages / assign clinical team" },
      { key: "postsales.checkins", label: "Manage care check-ins" },
      { key: "postsales.policy", label: "Edit per-treatment stage limits" },
    ],
  },
  {
    key: "appointments",
    label: "Appointments",
    capabilities: [
      { key: "appointments.view", label: "View calendar & appointments" },
      { key: "appointments.book", label: "Book / reschedule / cancel" },
      { key: "appointments.checkin", label: "Check in / start / complete / no-show" },
      { key: "appointments.configure", label: "Configure hours, resources, types & flags" },
      { key: "appointments.override", label: "Override a consultation-room clash" },
      { key: "appointments.viewAllBranches", label: "See patient details at every branch" },
      { key: "appointments.bookAnyBranch", label: "Book at any branch (not just own)" },
      { key: "appointments.approveLeave", label: "Approve doctors' leave / mark emergency" },
      { key: "appointments.viewIntake", label: "Read intake forms (health data)" },
      { key: "appointments.verifyIntake", label: "Verify intake answers (clinical)" },
      { key: "appointments.refund", label: "Refund a patient's credit" },
    ],
  },
  {
    key: "calendar",
    label: "Calendar",
    capabilities: [{ key: "calendar.viewOthers", label: "Open a colleague's calendar" }],
  },
  {
    key: "calls",
    label: "Calls",
    capabilities: [{ key: "calls.view", label: "View call history" }],
  },
  {
    key: "analytics",
    label: "Analytics",
    capabilities: [
      { key: "analytics.view", label: "Dashboard & CQS" },
      { key: "reports.view", label: "Reports — leads, calls, counsellors" },
      { key: "reports.revenue", label: "Reports — money (quote values & pricing)" },
    ],
  },
  {
    key: "messaging",
    label: "Messaging & Automation",
    capabilities: [
      { key: "templates.manage", label: "WhatsApp templates" },
      { key: "chatbot.manage", label: "Chatbot flows" },
      { key: "campaigns.winback", label: "Approve win-back retries" },
      { key: "campaigns.manage", label: "View & stop campaigns" },
    ],
  },
  {
    key: "admin",
    label: "Team & Access",
    capabilities: [
      { key: "reps.manage", label: "Manage sales reps" },
      { key: "users.manage", label: "Manage staff logins" },
      { key: "audit.view", label: "View audit log" },
      { key: "hierarchy.manage", label: "Manage role hierarchy" },
      { key: "branches.manage", label: "Manage branches" },
      { key: "settings.manage", label: "System settings" },
    ],
  },
  {
    key: "billing",
    label: "Billing",
    capabilities: [
      { key: "billing.master", label: "Maintain price & tax master, entities, EMI partners" },
      { key: "billing.prepaid.view", label: "View patient payments & prepaid records" },
      { key: "billing.payment.record", label: "Take payments (cash, POS, UPI/bank, EMI DO)" },
      { key: "billing.payment.verify", label: "Verify bank/UPI payments (Accounts)" },
      { key: "billing.emi.verify", label: "Verify EMI Delivery Orders" },
      { key: "billing.bill", label: "Prepare bills (items, final price, discounts, funding)" },
      { key: "billing.invoice.issue", label: "Issue paid invoices" },
      { key: "billing.discount.approve", label: "Approve discounts beyond the limit" },
      { key: "billing.package.view", label: "View patient packages & sessions" },
      { key: "billing.package.manage", label: "Book / release sessions, hand over products, request changes" },
      { key: "billing.package.signoff", label: "Sign off a treatment as performed" },
      { key: "billing.package.approve", label: "Approve package extensions & stops" },
      { key: "billing.invoice.cancel.request", label: "Request an invoice cancellation" },
      { key: "billing.invoice.cancel.approve", label: "Approve an invoice cancellation (not your own)" },
      { key: "billing.refund.request", label: "Request a refund of unused money" },
      { key: "billing.refund.approve", label: "Approve a refund (not your own)" },
      { key: "billing.refund.execute", label: "Pay out / record refund outcomes" },
      { key: "billing.exception.resolve", label: "Resolve Accounts exceptions" },
      { key: "billing.reconcile", label: "Match bank deposits (reconciliation)" },
      { key: "billing.cash", label: "Run a cash drawer (open / close)" },
      { key: "billing.cash.review", label: "Review cash drawer variances" },
      { key: "billing.period", label: "Close accounting periods" },
      { key: "billing.reports", label: "Billing reports & export" },
      { key: "billing.transfer.request", label: "Request a transfer to another GSTIN" },
      { key: "billing.transfer.approve", label: "Approve one side of a transfer (not your own)" },
      { key: "billing.transfer.execute", label: "Carry out an approved transfer" },
      { key: "billing.merge.review", label: "Review & merge duplicate patients holding money" },
      { key: "billing.invoice.send", label: "Send invoices to patients on WhatsApp" },
    ],
  },
];

// Per the owner's access matrix. CRM Admin is a super-user (all capabilities) and
// is handled as a wildcard in `can()`, so it's omitted here.
const CAPS: Record<Exclude<Role, "crm_admin">, Capability[]> = {
  front_desk: [
    "leads.view",
    "leads.create",
    "leads.walkin",
    "leads.editStage",
    "leads.editTag",
    "leads.edit",
    "leads.call",
    "leads.viewPhone",
    "leads.whatsapp",
    "leads.merge",
    "leads.markLost",
    "leads.comment",
    "calls.view",
    "analytics.view",
    // Front desk is part of the post-sales floor (§post-sales): they see the board and
    // close out care check-ins they made by phone, but they don't move clinical stages.
    "postsales.view",
    "postsales.checkins",
    "appointments.view",
    "appointments.book",
    "appointments.checkin",
    // The front desk is the cashier (§3.4): takes cash and card, records transfers for
    // Accounts to verify, attaches EMI DOs.
    "billing.prepaid.view",
    "billing.payment.record",
    "billing.bill",
    "billing.invoice.issue",
    "billing.package.view",
    "billing.package.manage",
    "billing.refund.request",
    "billing.cash",
    "billing.transfer.request",
    "billing.invoice.send",
  ],
  telecaller: [
    "leads.view",
    "leads.create",
    "leads.walkin",
    "leads.editStage",
    "leads.editTag",
    "leads.edit",
    "leads.call",
    "leads.whatsapp",
    "leads.merge",
    "leads.markLost",
    "leads.comment",
    "leads.handover",
    "quotes.view",
    "quotes.manage",
    "quotes.convert",
    "calls.view",
    "campaigns.manage",
    // A counsellor can SEE where their converted patient got to, but not edit the
    // clinical stages — "The Post-Sales team owns these stages. Sales counsellors
    // can't edit them." (§post-sales)
    "postsales.view",
    "appointments.view",
    "appointments.book",
    "appointments.viewAllBranches",
    "appointments.bookAnyBranch",
    // Counsellors see what the patient has paid — not take it — and may prepare the bill
    // (final price within their limit); the desk issues it.
    "billing.prepaid.view",
    "billing.bill",
    "billing.package.view",
  ],
  telecalling_head: [
    "leads.view",
    "leads.editStage",
    "leads.editTag",
    "leads.edit",
    "leads.call",
    "leads.viewPhone",
    "leads.whatsapp",
    "leads.merge",
    "leads.markLost",
    "leads.comment",
    "leads.handover",
    "leads.grantAccess",
    "leads.handover.bulk",
    "quotes.view",
    "quotes.manage",
    "quotes.convert",
    "calls.view",
    "analytics.view",
    "audit.view",
    "reps.manage",
    "calendar.viewOthers",
    // Runs the telecalling floor, so the floor's read-outs — but not the money reports:
    // per-treatment pricing is the Sales Head's and the Branch Manager's call.
    "reports.view",
    // Runs the telecalling floor — approves lost leads for a win-back retry.
    "campaigns.winback",
    "campaigns.manage",
    "postsales.view",
    "appointments.view",
    "appointments.book",
    "appointments.viewAllBranches",
    "appointments.bookAnyBranch",
    "billing.prepaid.view",
    "billing.bill",
    "billing.package.view",
  ],
  branch_manager: [
    "leads.view",
    "leads.create",
    "leads.walkin",
    "leads.editStage",
    "leads.editTag",
    "leads.edit",
    "leads.call",
    "leads.viewPhone",
    "leads.whatsapp",
    "leads.merge",
    "leads.markLost",
    "leads.comment",
    "leads.handover",
    "leads.grantAccess",
    "leads.handover.bulk",
    "leads.softDelete",
    "leads.restore",
    "leads.export",
    "quotes.view",
    "quotes.manage",
    "quotes.convert",
    // A branch manager raises the credit dispute for their branch (§branch credit).
    "quotes.disputeRaise",
    "calls.view",
    "analytics.view",
    "reports.view",
    "reports.revenue",
    "audit.view",
    "templates.manage",
    "chatbot.manage",
    "reps.manage",
    "calendar.viewOthers",
    "campaigns.manage",
    // Runs the clinic floor end to end — including the post-sales pipeline and the
    // per-treatment stage limits.
    "postsales.view",
    "postsales.manage",
    "postsales.checkins",
    "postsales.policy",
    "appointments.view",
    "appointments.book",
    "appointments.checkin",
    "appointments.configure",
    "appointments.override",
    "appointments.viewAllBranches",
    "appointments.bookAnyBranch",
    "appointments.viewIntake",
    "appointments.refund",
    "billing.prepaid.view",
    "billing.payment.record",
    "billing.bill",
    "billing.invoice.issue",
    "billing.discount.approve",
    "billing.package.view",
    "billing.package.manage",
    "billing.package.approve",
    "billing.invoice.cancel.request",
    "billing.refund.request",
    "billing.cash",
    "billing.cash.review",
    "billing.reports",
    "billing.transfer.request",
    "billing.transfer.approve",
    "billing.invoice.send",
  ],
  sales_head: [
    "leads.view",
    "leads.editStage",
    "leads.editTag",
    "leads.edit",
    "leads.call",
    "leads.viewPhone",
    "leads.whatsapp",
    "leads.merge",
    "leads.markLost",
    "leads.comment",
    "leads.handover",
    "leads.grantAccess",
    "leads.handover.bulk",
    "leads.softDelete",
    "leads.restore",
    "leads.permanentDelete",
    "leads.export",
    "quotes.view",
    "quotes.manage",
    "quotes.convert",
    // §branch credit — the Sales Head decides a dispute, once and finally, and may
    // raise one on a branch's behalf.
    "quotes.disputeRaise",
    "quotes.disputeDecide",
    "calls.view",
    "analytics.view",
    // Sets prices, so reads the pricing evidence — the full report set.
    "reports.view",
    "reports.revenue",
    "audit.view",
    "reps.manage",
    "calendar.viewOthers",
    "campaigns.winback",
    "campaigns.manage",
    // Oversight of the clinical pipeline, but not editing it — the post-sales team owns
    // those stages.
    "postsales.view",
    "appointments.view",
    "appointments.book",
    "appointments.viewAllBranches",
    "appointments.bookAnyBranch",
    "appointments.approveLeave",
    "appointments.refund",
    "billing.prepaid.view",
    "billing.bill",
    "billing.discount.approve",
    "billing.package.view",
    "billing.package.approve",
    "billing.refund.approve",
    "billing.reports",
    "billing.transfer.approve",
  ],

  // ── The post-sales / clinical roles (§post-sales). Note what is ABSENT from all
  //    three: leads.view and calls.view. They never reach the sales lead record, so
  //    they cannot reach a call recording or transcript — the handover summary on the
  //    journey page is their whole view of the patient, by design. ──
  doctor: [
    "postsales.view",
    "leads.viewPhone",
    "postsales.manage",
    "postsales.checkins",
    "appointments.view",
    "appointments.checkin",
    "appointments.viewIntake",
    "appointments.verifyIntake",
    "billing.package.view",
    "billing.package.signoff",
  ],
  ot_team: [
    "postsales.view",
    "leads.viewPhone",
    // The OT team drives Pre-Op → Surgery Done and records the surgery date.
    "postsales.manage",
    "appointments.view",
    "billing.package.view",
    "billing.package.signoff",
  ],
  post_sales_consultant: [
    "postsales.view",
    "leads.viewPhone",
    "postsales.manage",
    "postsales.checkins",
    "appointments.view",
    "appointments.book",
    "appointments.viewIntake",
    "appointments.verifyIntake",
    "billing.package.view",
    "billing.package.manage",
    "billing.package.signoff",
  ],
  accounts: [
    "billing.prepaid.view",
    "leads.viewPhone",
    "billing.payment.record",
    "billing.payment.verify",
    "billing.emi.verify",
    "billing.bill",
    "billing.invoice.issue",
    "audit.view",
    "billing.package.view",
    "billing.invoice.cancel.request",
    "billing.invoice.cancel.approve",
    "billing.refund.request",
    "billing.refund.approve",
    "billing.refund.execute",
    "billing.exception.resolve",
    "billing.reconcile",
    "billing.cash",
    "billing.cash.review",
    "billing.period",
    "billing.reports",
    "billing.transfer.request",
    "billing.transfer.approve",
    "billing.transfer.execute",
    "billing.merge.review",
    "billing.invoice.send",
  ],
};

/// The built-in DEFAULT matrix — the fallback used when a role has no admin override
/// row, and the "Reset to default" target in the Hierarchy screen. The live, possibly
/// admin-overridden matrix is `effectiveCapabilities` below.
export const ROLE_CAPABILITIES: Record<Role, ReadonlySet<Capability>> = {
  front_desk: new Set(CAPS.front_desk),
  telecaller: new Set(CAPS.telecaller),
  telecalling_head: new Set(CAPS.telecalling_head),
  branch_manager: new Set(CAPS.branch_manager),
  sales_head: new Set(CAPS.sales_head),
  doctor: new Set(CAPS.doctor),
  ot_team: new Set(CAPS.ot_team),
  post_sales_consultant: new Set(CAPS.post_sales_consultant),
  accounts: new Set(CAPS.accounts),
  crm_admin: new Set(CAPABILITIES), // super-user
};

// The effective (admin-overridden) matrix, hydrated from the DB by lib/permissions.ts.
// Null until warmed; while cold, `can()` falls back to the built-in defaults above so
// gating is never *more* permissive than intended. crm_admin is always all-access and
// is not represented here.
//
// Stored on globalThis so the value is SHARED between module graphs in a single Node
// process — critically the proxy/route-guard graph and the app (RSC/action) graph.
// Without this, an admin save would refresh the app graph (nav updates instantly) but
// leave the proxy's route guard stale (see lib/permissions.ts for the TTL safety net).
type EffectiveMatrix = Record<Exclude<Role, "crm_admin">, ReadonlySet<Capability>> | null;
const globalForCaps = globalThis as unknown as { __caraEffectiveCaps?: EffectiveMatrix };

/// Install the live matrix (called by lib/permissions.ts after loading DB overrides).
/// Pass null to revert to defaults. crm_admin is intentionally excluded — it is always
/// all-access via the wildcard in `can()` and can never be edited.
export function setEffectiveCapabilities(matrix: EffectiveMatrix): void {
  globalForCaps.__caraEffectiveCaps = matrix;
}

export function isRole(v: string | undefined | null): v is Role {
  return !!v && (ROLES as readonly string[]).includes(v);
}

/// The single access question. Unknown roles get nothing. crm_admin is the super-user
/// (all capabilities, never editable). Everyone else is checked against the live
/// effective matrix when warmed, otherwise the built-in defaults.
export function can(role: string | undefined | null, capability: Capability): boolean {
  if (!isRole(role)) return false;
  if (role === "crm_admin") return true;
  const matrix = globalForCaps.__caraEffectiveCaps ?? ROLE_CAPABILITIES;
  return matrix[role].has(capability);
}

/// Roles scoped to only the leads they own. Front-Desk and Telecaller work their own
/// book. The post-sales/clinical roles are listed here as a DEFENCE IN DEPTH measure:
/// they hold no `leads.view` capability, so they never reach a lead list at all — but
/// if one were ever granted it from the Hierarchy screen, they'd see only leads they
/// own (which is none) rather than the entire patient database.
const OWN_SCOPE_ROLES: readonly string[] = [
  "front_desk",
  "telecaller",
  "doctor",
  "ot_team",
  "post_sales_consultant",
];

/// Lead visibility scope for a role: "own" = only leads they own; "all" = everything.
export function leadScope(role: string | undefined | null): "own" | "all" {
  return role && OWN_SCOPE_ROLES.includes(role) ? "own" : "all";
}

/// The capability a top-level route requires, or null for routes any signed-in user
/// may reach. Used by the proxy route guard. Order matters — more specific paths first.
///
/// /leads and /calls are gated on `leads.view` / `calls.view` rather than left open:
/// the post-sales roles hold neither, which is what keeps the clinical team out of the
/// sales record and away from call recordings (§post-sales "the post-sales team sees
/// the summary — not the full call recordings").
export function routeCapability(pathname: string): Capability | null {
  if (pathname.startsWith("/dashboard") || pathname.startsWith("/cqs")) return "analytics.view";
  // The money reports are gated a second time inside the page on `reports.revenue`;
  // this guard only decides who reaches /reports at all.
  if (pathname.startsWith("/reports")) return "reports.view";
  if (pathname.startsWith("/post-sales/policies")) return "postsales.policy";
  if (pathname.startsWith("/post-sales")) return "postsales.view";
  if (pathname.startsWith("/appointments/setup")) return "appointments.configure";
  if (pathname.startsWith("/appointments")) return "appointments.view";
  if (pathname.startsWith("/templates")) return "templates.manage";
  if (pathname.startsWith("/chatbot")) return "chatbot.manage";
  if (pathname.startsWith("/settings")) return "settings.manage";
  if (pathname.startsWith("/hierarchy")) return "hierarchy.manage";
  if (pathname.startsWith("/branches")) return "branches.manage";
  if (pathname.startsWith("/win-back")) return "campaigns.winback";
  if (pathname.startsWith("/campaigns")) return "campaigns.manage";
  if (pathname.startsWith("/audit")) return "audit.view";
  if (pathname.startsWith("/users")) return "users.manage";
  if (pathname.startsWith("/leads/deleted")) return "leads.restore";
  if (pathname.startsWith("/leads/walk-in")) return "leads.walkin";
  if (pathname.startsWith("/leads")) return "leads.view";
  if (pathname.startsWith("/whatsapp")) return "leads.whatsapp";
  if (pathname.startsWith("/calls")) return "calls.view";
  if (pathname.startsWith("/quotes")) return "quotes.view";
  if (pathname.startsWith("/billing/items")) return "billing.master";
  if (pathname.startsWith("/billing/entities")) return "billing.master";
  if (pathname.startsWith("/billing/packages")) return "billing.master";
  if (pathname.startsWith("/billing/patient-packages")) return "billing.package.view";
  if (pathname.startsWith("/billing/exceptions")) return "billing.exception.resolve";
  if (pathname.startsWith("/billing/reconcile")) return "billing.reconcile";
  if (pathname.startsWith("/billing/cash")) return "billing.cash";
  if (pathname.startsWith("/billing/reports")) return "billing.reports";
  if (pathname.startsWith("/billing/pos")) return "billing.bill";
  if (pathname.startsWith("/billing")) return "billing.prepaid.view";
  return null;
}

/// A page every signed-in user can reach, whatever their capabilities. It exists so
/// the route guard always has somewhere safe to send a denied user — without it, a role
/// that can reach neither /leads nor /post-sales would bounce between a gated page and
/// the redirect target forever.
export const NO_ACCESS_PATH = "/no-access";

/// Where a role lands after signing in, and where the route guard sends someone who
/// lacks a page's capability. The clinical roles have no business on the sales lead
/// list — and /leads is gated on `leads.view`, which they don't hold — so they go
/// straight to the post-sales board. Falls back to NO_ACCESS_PATH when the role can't
/// reach its own landing page (possible once an admin edits the Hierarchy matrix),
/// which is what keeps the guard loop-free.
export function landingPath(role: string | undefined | null): string {
  const preferred =
    role === "doctor" || role === "ot_team" || role === "post_sales_consultant"
      ? "/post-sales"
      : role === "accounts"
        ? "/billing/payments"
        : "/leads";
  const cap = routeCapability(preferred);
  if (cap && !can(role, cap)) return NO_ACCESS_PATH;
  return preferred;
}
