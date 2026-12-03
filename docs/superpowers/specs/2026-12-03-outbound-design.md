# Outbound follow-up for real workspaces: design

Date: 2026-12-03. Status: **owner's answers recorded 2026-12-03 (section 6); phase 1 built (section 7).** Backlog group F, item 4. Design written on branch `claude/follow-ups-outbound-ba97ba` (pull request #110, items 1 to 3); phase 1 built on branch `claude/outbound-callbacks`. Section 1 describes the state before phase 1.

## 1. Where it stands

- The architecture spec makes outbound the secondary use case (`2026-10-15-jomcall-design.md` sections 5, 7 and 9 item 6): leads from a lead-source connector are enrolled in a workflow; a WhatsApp template goes out within a minute and the agent qualifies the lead in chat; a call is scheduled only when the lead engages or asks for one; a contact is enrolled at most once per workflow unless re-entry is on; published revisions are immutable and runs keep the revision they started on; quiet hours and the do-not-contact list are checked before every send or call.
- Only the mock preview has an outbound screen (`web/components/product/outbound.tsx`: ordered steps, rules, revisions, a manual run clock, a run monitor, an unknown-outcome review queue), on fictional browser data. Hosted answers 404 (`web/app/app/outbound/page.tsx`); local hides the entry (`followUpNavHidden`).
- What real workspaces have today that outbound could stand on: contacts with consent records and a do-not-contact switch; the follow-up queue (with manual items and due times from item 1); WhatsApp Cloud sending with templates and the 24-hour window rule (hosted staging only, and Meta's App Review is in progress, so other workspaces show "waiting for Meta"); an inbound-only phone line (Twilio number, LiveKit inbound trunk and dispatch rule; no outbound trunk exists); the voice worker and spoken agent.

## 2. What the owner has ruled out (2026-12-02)

Every item needing an outside service not yet approved is skipped: lead forms (TikTok, Meta), Google Sheets, signed webhooks, HubSpot, Shopify, payment links, conversation scoring. So **no lead-source connector is built**: leads can only be contacts already in JomCall (callers, WhatsApp customers, contacts staff add by hand or import).

## 3. Risks that shape the design

- **Consent and PDPA.** Calling or messaging someone for promotion needs their consent; a reply to someone who asked to be contacted is different from a cold approach. JomCall stores consent per contact and channel; outbound must check it before every attempt, and record why a contact was contacted.
- **Malaysian rules on automated calls.** MCMC rules on unsolicited and automated calls are listed as unverified (spec section 11). An AI that dials people is the highest-risk thing JomCall could do; this needs the owner's (and perhaps a lawyer's) reading before any real call.
- **Approved services only.** The telephony path approved for hosted staging is Twilio for inbound numbers and LiveKit SIP self-hosted. Placing calls needs a LiveKit outbound trunk and Twilio termination on the same account: the same suppliers, but a new use that the owner has not approved. WhatsApp templates use the already-approved Cloud API, on hosted staging only, and depend on Meta.
- **Cost.** Outbound calls are billed by Twilio per minute (Malaysian mobile termination costs more than inbound); JomCall has no outbound price row.
- **No real call during development.** Every channel step runs against the existing fakes (`FakeTelephony`, the WhatsApp fake) until the owner switches a real one on.

## 4. Proposed shape (builder's recommendation, to be confirmed)

Build in two phases, so the useful and low-risk part ships first:

**Phase 1: callback workflows, no automated dialling.** Triggers from JomCall's own events, for contacts who already reached the business:
- a missed or unanswered call (refused at admission, or hung up before the agent answered);
- an agent item left for staff (message, booking request) that is still open after N hours;
- a contact a member enrols by hand from the contact page.
Steps: wait (with quiet hours), send a WhatsApp template (only when WhatsApp is connected, the contact has WhatsApp consent and the template is approved), create a follow-up task for staff ("call back"), stop. Rules: do-not-contact and consent checked before every step; once per contact per workflow unless re-entry is on; published revisions immutable; runs keep their revision; a send with an unclear outcome freezes the run and goes to review, never resent automatically. Screens: the editor, runs and review, adapted from the mock to real commands. No call is placed by software in this phase; the "call" step is a task for a person.

**Phase 2 (later, separate approval): AI callback calls.** An "AI call" step that dials through a LiveKit outbound trunk on the Twilio account, only for contacts with call consent who asked to be called back, within opening hours, with the AI disclosure first, one attempt per step, billed per second like inbound. Off behind a switch (`JOMCALL_OUTBOUND_CALLS`, default `disabled`) until the owner approves the outbound use of Twilio and reads the MCMC position. Development uses the fake telephony only.

## 5. Data (phase 1 sketch)

`app.workflow` (name, trigger kind, enabled), `app.workflow_revision` (immutable steps and rules, published by owners and admins), `app.workflow_run` (contact, revision, state, next step time, stop reason), `app.workflow_attempt` (step, channel, outcome, provider message id; unknown outcomes reviewed). Row-level security as elsewhere; the engine advances due runs every minute through the outbox; every attempt checks do-not-contact, consent and quiet hours in the same transaction that records it. PDPA export and deletion cover runs and attempts.

## 6. Questions for the owner (asked one at a time, highest impact first)

1. **Scope for this round:** phase 1 only (callback workflows: WhatsApp template plus a staff task, no software-dialled calls), or phase 1 and the AI call step built against the fake phone line, switched off?
2. **Triggers:** which of missed call, open item after N hours, and manual enrolment from a contact are wanted first?
3. **Consent rule:** may a workflow message a contact who called the business but has no recorded WhatsApp consent (treating the call as a request to be contacted), or only contacts with recorded consent?
4. **Quiet hours:** a fixed window for every workspace (for example 09:00 to 21:00 Kuala Lumpur), or the workspace's opening hours?
5. **Billing:** are outbound WhatsApp templates and (later) calls charged from the wallet, at what price, and on which plans?
6. **Hosted visibility:** while WhatsApp waits for Meta, should the Outbound page show for workspaces without WhatsApp (tasks only), or stay hidden?

Answers are recorded here with their date before any code.

### Answers

- Q1 (2026-12-03, owner): **callback only.** Workflows triggered by JomCall's own events; steps wait, WhatsApp template (only when connected and consented), staff task. No software-placed calls and no AI call step this round.
- Q2 (2026-12-03, owner): triggers **missed call** and **open item after N hours**. Manual enrolment from a contact is not in the first version.
- Q3 (2026-12-03, owner): **recorded WhatsApp consent only.** A contact without it gets only the staff task.
- Q4 (2026-12-03, owner): **fixed quiet hours, 09:00 to 21:00 Kuala Lumpur**, for every workspace. A template due outside them waits until 09:00; staff tasks are created at any time.
- Q5 (2026-12-03, owner): **existing WhatsApp metering.** A workflow template counts like an agent reply (`whatsapp_conversation`, the customer's 24-hour window), only on plans with the WhatsApp agent. No new price.
- Q6 (2026-12-03, owner): **show the page, tasks only** while WhatsApp is not connected; the WhatsApp step reads as unavailable until it is.

## 7. Phase 1 build (2026-12-03, builder's calls inside the owner's answers)

Calls marked **B** are the builder's; the owner can change them.

- **Workflows.** A workspace has callback workflows (`app.workflow`): a name, a trigger, an on/off switch, and its published revision. Owners and admins edit and publish; every member reads. A draft is edited freely; Publish freezes it as a new `app.workflow_revision` (steps and rules as JSON, never changed afterwards). Runs keep the revision they started on.
- **Triggers** (owner Q2):
  - *Missed call*: a real phone call to the workspace that was refused at admission, or ended before the agent answered (`answered_at` null), with a caller number. Browser test calls never count. **B:** `CALLER_LIMIT` refusals are left out (the caller already rang six times in an hour).
  - *Open item after N hours*: an agent follow-up (call or WhatsApp, not a manual task and not a workflow task) still open N hours after it was made; N from 1 to 72 (**B**).
- **Enrolment.** The engine looks for new trigger events every minute, only events from the last 24 hours and only after the workflow was switched on (no back-fill, **B**). One run per trigger event. **B:** a contact (or, with no contact, a caller number) is not enrolled again in the same workflow within 7 days.
- **Steps** (owner Q1), in order, at most 6:
  - *Wait* 5 minutes to 48 hours.
  - *WhatsApp template*: an approved template with **no variables** (**B**: no customer data is put into a message by a workflow). Sent only when every check passes at that moment: the workspace has a connected WhatsApp number; its plan includes the WhatsApp agent (owner Q5); the contact exists, has a phone number, is not do-not-contact and not waiting for deletion, and has a recorded WhatsApp yes for the template's purpose (owner Q3; marketing templates need the marketing yes); and, when no 24-hour WhatsApp window is open for that customer, the same billing check an agent reply passes (`channel_admission`: plan, then wallet), whose refusal skips the step and sends the owners the usual refusal email. Inside 09:00 to 21:00 Kuala Lumpur only (owner Q4); due outside, it waits until the next 09:00. A failed check skips the step with its reason and the run goes on; nothing is retried. The step queues one message in the customer's WhatsApp chat (author `agent`, kind `template`); the existing WhatsApp worker sends it under the same send rules, and it is billed as `whatsapp_conversation` like an agent reply (owner Q5). A send whose outcome is unclear is never sent again.
  - *Staff task*: a follow-up item of kind `task`, source `workflow`, with the workflow's fixed text (1 to 200 characters) and the contact or call it came from, at any hour. It shows on "To follow up" and emails owners and admins like an agent item.
- **Stopping.** Before every step the run checks again and stops with a reason when: the source item is no longer open (`ITEM_CLOSED`, open-item trigger); a later call from the same caller was answered (`REACHED`, missed-call trigger); the customer wrote in on WhatsApp after the run started (`CUSTOMER_REPLIED`). A run also stops when its steps are done, when its workflow is switched off (runs not yet finished stop with `WORKFLOW_OFF`), or when the contact is marked do-not-contact or deleted (deletion removes the run).
- **Screens** (owner Q6). "Callbacks" / "Panggilan balik" at `/app/outbound` in local and hosted apps: the list of workflows; one workflow's editor (name, trigger, hours, steps, Publish, on/off); its recent runs with each step's outcome. With no connected WhatsApp number the template step is shown as unavailable and cannot be added. Staff see the list and runs, read only.
- **PDPA.** Runs and steps belong to the contact: the contact export lists them, and deleting the contact deletes them.
- **Screen details (B).** Waits are picked from 15 minutes, 30 minutes, 1, 2 and 4 hours, 1 and 2 days (the server takes any 5 to 2880). A new workflow starts from a small draft (missed call: wait 15 minutes, then a task; open item: 4 hours, then a task) so the editor never opens empty. A template not yet approved is listed but cannot be picked. The screen shows the latest 30 runs; a run's contact name shows, never the caller's number.
- **Not built:** AI or software-placed calls, manual enrolment, conditions, template variables, a review queue (no step is ever resent, so nothing waits for review).
