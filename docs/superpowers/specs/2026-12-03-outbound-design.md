# Outbound follow-up for real workspaces: design (draft, awaiting the owner)

Date: 2026-12-03. Status: **owner's answers recorded 2026-12-03 (section 6); phase 1 only.** Backlog group F, item 4. Branch `claude/follow-ups-outbound-ba97ba` (design only; items 1 to 3 ship in their own pull request).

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
