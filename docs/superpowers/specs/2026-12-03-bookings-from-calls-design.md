# Bookings made directly from real calls: design

Date: 2026-12-03. Status: owner answered all three questions on 2026-12-03 (section 9); building. Branch `claude/bookings-from-calls-326fc3` (from `main` at `ed70ca1`). Backlog group E.

## 1. Why

Today a real phone call never creates a booking. The agent checks free times, reads the booking back, the caller says yes, and `book_slot` records a **booking proposal** (`app.call_proposal`, kind `booking`). When the turn ends it becomes an item in the follow-up queue (`/app/follow-ups`), and a person presses **Confirm booking** (follow-up design D5). Until then the slot is not held: the agent's availability check counts only confirmed bookings, so a second caller can be offered the same time, and the first caller hangs up without knowing whether they have an appointment.

Success: for a business that switches it on, a caller who says yes to a free time gets that time in JomCall's own calendar during the call, hears that it is booked, and staff see it at once and can undo it.

## 2. Goals, non-goals, anti-goals

Goals
- The agent confirms a free slot itself on a real phone call, after the read-back the system already enforces, for a business that opted in.
- No double booking under any timing (two callers, a caller and staff, a schedule edit).
- Staff see every agent booking, know it came from a call, and can cancel or move it.
- When the agent cannot book (opt-in off, slot just taken, no contact, any refusal), today's proposal path stays exactly as it is.

Non-goals (owner decision for this round: no outside services)
- Google Calendar, Cal.com or any external calendar sync.
- Reminders or confirmations sent to the caller (SMS, WhatsApp, email).
- Payments or deposits for a booking.
- Bookings from the browser voice test and typed tests (they keep their own apply flow).

Anti-goals (a failure even if it works)
- Two confirmed bookings on one resource at the same time.
- The agent telling a caller "booked" when nothing was confirmed, or "noted for staff" when it was confirmed.
- A booking created from a turn the caller did not hear (barge-in, cancelled turn).
- An agent booking staff cannot see or cannot undo.
- The agent booking for a business that did not switch it on.

## 3. Current path (verified in code, 2026-12-03)

1. `check_availability` reads the call's location schedule and confirmed bookings through `app_private.agent_call('availability')`; slots are computed in `calculateAvailability` (`packages/domain/src/booking/availability.ts`).
2. `book_slot` reaches `app_private.agent_call('record')` (`supabase/migrations/20261114190000_phone_calls.sql`). The first call stores the details as `app.call.pending_readback` and answers `readback_required`; a second call with the same details, in the next turn, where the caller's words say yes (`isAffirmative`, `packages/domain/src/phone/readback.ts`), inserts the `app.call_proposal`.
3. When the turn ends, `app_private.follow_up_from_call_turn` creates an `app.follow_up` (follow-up queue, owned by the follow-up workstream). An owner or admin email is queued.
4. Staff press Confirm booking: `requestBookingInTransaction` then `confirmBookingInTransaction` with the resource lock, hours check and clash check, then `follow_up_close(..., booking)`.

A caller with a withheld number has no contact (`app.call.contact_id` null); an unknown number gets a new contact named "Caller +60…" at call start.

## 4. Approach

**Chosen: confirm inside `agent_call('record')`, at the moment the read-back is accepted.** In the same transaction that today inserts the proposal, when the business opted in and the caller has a contact, the database also inserts an `app.booking` with `status='confirmed'`, `source='phone_agent'`, after taking the resource lock and re-checking open hours and clashes. The tool result tells the agent which happened: `booked` (with the time) or `proposal` (as today). The exclusion constraint `booking_no_confirmed_overlap` stays the final guard.

Rejected:
- *Create the booking when the turn ends (in the follow-up trigger).* The caller would already have heard an answer before the clash check ran, so "booked" could be false.
- *A `requested` booking that holds the slot until staff confirm.* Availability counts only confirmed bookings; changing that rule touches the browser test path, staff bookings and the follow-up confirm flow, and still leaves the caller unsure.
- *Build the booking in TypeScript in the agent process.* The agent login role must not write bookings directly; every agent write goes through `agent_call` with the call's token and the turn's lease.

## 5. Design

### 5.1 Opt-in (per booking resource; builder's default)
- A new column `app.booking_resource.agent_books` (boolean, default `false`). Edited by owners and admins on the Bookings page with each resource ("The agent may book free times itself" / "Ejen boleh menempah masa kosong sendiri"), EN and BM.
- Per resource, not per agent: `record` already resolves the resource, a business can let the agent book a chair but not a doctor, and it follows the saved setting at once like bookings already follow saved hours. No agent setting, snapshot or Publish change (the agent page belongs to another workstream).
- With it off on every resource, nothing changes from today. The prompt does not vary with the switch: the tool result kind decides what the agent says, so one gate re-run covers both states.

### 5.2 When the agent may confirm
All must hold, checked in SQL in the `record` transaction; otherwise a proposal is recorded as today and the agent says it is noted for staff:
1. The read-back check passed (unchanged rule).
2. The resource has `agent_books = true`.
3. The call has a contact, and that contact is not pending deletion.
4. The resource is active, belongs to the call's location, and the location's schedule is `Asia/Kuala_Lumpur`.
5. The start is on the 15-minute grid, at least 15 minutes ahead and at most 90 days ahead, and the whole appointment is inside open hours and not on a closure date (same rules as `validTime`).
6. No confirmed booking overlaps it on that resource (checked after `app_private.lock_booking_resource`; the exclusion constraint catches anything else).

If check 6 fails, nothing is recorded, the pending read-back is cleared, and the result is `slot_taken`: the agent says that time was just taken and offers to check other times. Checks 2-5 failing record a proposal, as today.

### 5.3 Data
- `app.booking.source` gains `phone_agent` (phone only this round, owner 2026-12-03). `creator_id` becomes nullable, required for every source except the agent ones (check constraint).
- `app.booking.call_id` (nullable, foreign key to the call, `on delete set null`) so the booking links to its call and the call to its booking.
- `app.call_proposal.booking_id` (nullable): the confirmed booking this proposal created. The proposal is still inserted, so the call log outcome, the call summary and the follow-up queue keep working.
- Audit: `booking.agent_confirmed`, actor null, written by `agent_call`.

### 5.4 Turn cancelled after booking
A turn's proposals are deleted when the caller talks over the agent (`turn_begin`) or the turn is cancelled (`turn_cancel`). When such a proposal carries a `booking_id`, that booking is cancelled in the same statement (status `cancelled`, audit `booking.agent_withdrawn`), so a booking the caller never heard confirmed does not stand. `call_end`, `maintain` and `turn_fail` keep a turn's proposals (follow-up rule), so a booking made in a turn cut off by a hang-up, a crash or a failure stands, like the proposal does today, and staff see it.

### 5.4a Locks
Order as documented for bookings: contact (`for share`, to read `deletion_pending`), then location and resource (`app_private.lock_booking_resource`), then the clash check. The booking step runs under `set local lock_timeout` of 1.5 s; on a timeout the step falls back to a plain proposal, so a staff transaction holding the resource never stalls the caller. The agent function's owner role gets `select, insert, update` on `app.booking` and execute on `lock_booking_resource`.

### 5.4b Call outcome
`call_end` sets a new outcome `booked` when any proposal of the call carries a confirmed booking, checked before `booking_proposed`. The call log words gain "Booked" / "Ditempah" (`web/lib/core/call-words.ts`); the call summary treats `booked` like `booking_proposed` when deciding to summarise.

### 5.5 What the caller is told
- Booked: one sentence with the service, the day and the time, in the caller's language, that it is booked. No promise of a reminder or message (none is sent).
- Slot taken: that time was just taken; offer to check another time.
- Proposal (off, no contact, other refusal): unchanged, noted for staff.

### 5.6 Staff view and undo
- Bookings page: agent bookings show "Booked by the agent on a call" / "Ditempah oleh ejen semasa panggilan" and link to the call. Cancel and Reschedule work as for any booking (existing commands, any active member).
- Call page: the booking shows with its time and a link to Bookings.
- Follow-up queue: a proposal that carries a confirmed booking must not become an open item offering Confirm booking (staff pressing it would book the slot twice or fail against the agent's own booking). The follow-up trigger belongs to the follow-up workstream: the change needed is that `follow_up_from_call_turn` creates such an item already `done`, with `booking_id`, so it shows in Done with the existing "Cancel booking and reopen". It emails the owner and admins (section 9 Q2), through the follow-up workstream's alert code.
- Cancelling never contacts the caller (no outbound); the screen shows the caller's number so staff can phone them.

### 5.7 Prompt and tools
- `book_slot` description and the phone rules say: when the result kind is `booked`, say it is booked; when `proposal`, say it is noted for staff; when `slot_taken`, offer other times.
- These are prompt and tool-list changes: both paid 48-case gates must be re-run by the owner before the switch is used on a real business (owner step, not run by this branch).
- The call summary false-success guard (`packages/inference/src/call-summary.ts`) forbids "booking confirmed" wording because no call created a booking. For a call with an agent booking, the guard must allow it. (Change kept minimal; noted for the summary workstream.)

### 5.8 PDPA
Bookings are already in the contact export and are deleted with the contact. `call_id` adds no personal data.

## 6. Constraints
- Production is `staging.jomcall.com`. The migration is applied there only by the owner, before the pull request merges (Vercel deploys the web on merge), then the agent is rebuilt.
- `agent_call` is patched by text substitution of its current body (the pattern of later migrations), with a check that each anchor is found exactly once.
- No new dependency, no new outbound service.

## 7. Risks
- **Wrong slot from mishearing.** Read-back plus a yes is the guard; a wrong yes still books. Mitigation: staff see and can cancel; opt-in is off by default.
- **Time zone.** Only `Asia/Kuala_Lumpur` schedules can be booked by the agent (same as today's booking code).
- **Lock waits during a call.** The resource lock is held for one short transaction; `agent_call` keeps its existing lock timeout behaviour.
- **Model says booked on a proposal result.** Only the structured result decides; the call log and Bookings show the truth; the summary guard checks it.

## 8. Testing
- Database: opt-in off records a proposal; on with a free slot creates one confirmed booking and links it; a taken slot returns `slot_taken` and records nothing; withheld caller falls back to a proposal; closed day, outside hours, inactive resource fall back; two concurrent `record` calls for one slot give one booking; barge-in after booking cancels it; hang-up keeps it.
- Follow-up queue: an agent booking does not offer Confirm booking (per Q2).
- Domain and web: setting saved and frozen on publish; Bookings badge and call link; call page shows the booking.
- Browser: local app at 390 px, EN, BM, dark.

## 9. Open questions for the owner
Asked one at a time, highest impact first. The opt-in is the builder's default (per resource, off), not a question.
- Q1. WhatsApp now or later? **Answered 2026-12-03: phone only this round; WhatsApp agent booking waits for the next round.**
- Q2. Should an agent booking email the owner and admins? **Answered 2026-12-03: yes (option A), one email per agent booking to the owner and active admins, in the follow-up emails' no-customer-data style (kind, booking time, link). The follow-up workstream (F) builds it: a new alert reason `agent_booked`, fired when this branch's trigger inserts a `done` item with a `booking_id` and no `closed_by`, sent only while the booking is still confirmed.**
- Q3. What the caller hears when booked. **Answered 2026-12-03: option A, a plain confirmation ("Done, you're booked for a haircut on Friday 5 December at 3 pm."), with no reminder mention and no "the team will call you" line.**

## 10. Build note (2026-12-03, branch `claude/bookings-from-calls-326fc3`)

Built as designed, with these decisions and deviations:

- Migration `20261203120000_bookings_from_calls.sql`. `agent_call` is patched by text substitution at five anchors (read-back accepted, proposal insert, `turn_begin` and `turn_cancel` deletions, `call_end` outcome); `call_summary` at one anchor (the outcome list for one-turn calls). Each anchor must be found exactly once or the migration fails.
- The booking step is its own function, `app_private.agent_book_from_call`, owned by the agent's function owner. It never raises: a lock wait over 1.5 s, a missing contact, a resource with the switch off, a closed day, a time off the 15-minute grid or under 15 minutes ahead all record a plain proposal. Only a clash gives `slot_taken`. The staff `lock_booking_resource` function needs a signed-in member, so the agent function takes the same row locks itself in the same order (contact share lock already held by `agent_call`, then location, then resource).
- The `booked` result carries the start and end in Kuala Lumpur time (`+08:00`), so the agent reads out the right hour.
- An empty title falls back to the resource name.
- The proposal of a booked turn is stored `done` with its `booking_id`; its follow-up item is created `done` with the booking and no `closed_by` (`follow_up_from_call_turn`, replaced from the follow-up workstream's 20261202143000 body plus this case). The owner email for an agent booking (owner decision Q2) is built by the follow-up workstream on that item; until it lands, no email is sent.
- The phone rule for booked results is added to the prompt only when a resource at the call's location has the switch on, so every other business's prompt is byte for byte unchanged (the existing fixture test still passes). The `book_slot` tool description is unchanged.
- The call summary may say "booked" only when the call's outcome is `booked`; message claims ("sent") are still rejected. The guard's regular expressions are now reset before each test (they carry a `g` flag).
- The resource switch is in the existing resource form on Bookings (`agentBooks` on `updateBookingResource`; left out means unchanged, so an older client cannot switch it off by accident). New resources start with it off.
- Agent bookings show "Booked by the agent" in the day list and "Booked by the agent on a phone call." with a View call link in the booking detail. The call log outcome reads "Booked by the agent" / "Ditempah oleh ejen".

Known limits
- A wrong yes still books (read-back is the only guard); staff cancel it in Bookings. Cancelling does not tell the caller.
- Switching the setting on or off applies from the caller's next turn (the prompt rule) and immediately for the booking step.
- In a call with one agent booking and a second unconfirmed request, the summary guard allows booking wording for both.
- The call outcome is `booked` while the call's agent booking is still confirmed at hang-up; a later cancel by staff does not change the call row.
- The paid 48-case gates do not exercise the booked rule (their fixtures have no switched-on resource); they must still be re-run because the phone prompt and tool results changed.

Not verified: no real phone call has booked; no person has used the switch; no email (it belongs to the follow-up workstream).
