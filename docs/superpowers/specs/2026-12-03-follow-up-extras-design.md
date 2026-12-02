# Follow-up extras and the weekly owner email: design

Date: 2026-12-03. Status: builder's design for backlog group F (follow-ups and outbound). The decisions marked E1 to E6 are the builder's calls and await the owner's reading; the owner may change any of them. Branch `claude/follow-ups-outbound-ba97ba`.

Covers backlog items F1 (the follow-up queue features left out in `2026-11-22-follow-up-queue-design.md` section 3), F2 (follow-up limits) and F3 (the weekly owner email, `docs/backlog/2026-11-18-mvp-focus-and-call-insights.md` section 3, layer 1). Outbound workflows (F4) have their own design, `2026-12-03-outbound-design.md`.

## 1. F2: limits checked against `main` (2026-12-02, after #101)

All three are already fixed on `main` and need no change:

- Sidebar count: polls every minute while the page is visible (`FOLLOW_UP_COUNT_POLL_MS`, `web/components/core/chrome.tsx`).
- Lists stopping at 50: the follow-up page pages with "Show more"; the call page and the chat carry `followUpsMore` and say only the first 50 are shown.
- Undo note: "Booking confirmed. Undo also cancels the booking." (EN and BM).

The assignee stays shown by email (owner decision).

## 2. Goals and anti-goals

Goals
- Staff can add their own follow-up ("call Mr Tan back about the quote") to the same list.
- An item that passes its due time without being closed reminds someone, once.
- A member who wants one email a day instead of one per item can have it.
- Each member chooses which follow-up emails they get.
- Owners get one email a week that shows what JomCall caught for them.

Anti-goals (a failure even if it works)
- Customer data in any email (decision D4 of the follow-up design stands: no caller name, number, message text, nor organization name).
- An email storm on the first engine run after deploy (old overdue items, a backlog of weeks).
- A setting that one member changes for another.
- Any new outbound service: every email goes through the engine's existing outbox and mail path (`engine/src/mail.ts`; Resend SMTP relay on hosted).

## 3. Decisions (builder's calls)

- **E1. Manual items.** Any active member may add an item: free text (1 to 500 characters), optionally a contact, a due time and an assignee. A new `source` value `manual` and a new `kind` value `task`. Staff may assign their own item only to themselves or leave it unassigned; owners and admins may assign it to any active member (the existing assignment rule). A manual item sends no "new item" email (a person made it); assigning it to someone other than its author sends the existing "assigned to you" email. The item stores its author (`created_by`). Editing the text after creation is not built: close it and add another.
- **E2. Overdue reminders.** When an open item's due time passes, one email goes to its assignee, or to the owner and admins when it is unassigned. Once per item and due time: a new due time (or a reassignment, which bumps the revision) can remind again. Reminders are queued only between 08:00 and 20:00 Kuala Lumpur time: "Today" and "Tomorrow" due times are stored as 23:59, so without this nearly every reminder would arrive at midnight; an item that goes overdue at night is reminded the next morning. Items already more than 24 hours overdue when they would be queued get no email, so the first run after deploy sends nothing for old items; they still count as overdue in the morning summary.
- **E3. Morning summary.** At 08:00 Kuala Lumpur time, one email to each member who switched it on, only when the workspace has open items: open items, assigned to you, overdue, new in the last 24 hours, with a link. Off by default, so nothing changes for anyone at deploy. Queued between 08:00 and 11:00 only: an engine that was down all morning skips the day rather than emailing at night.
- **E4. Notification settings, per member and workspace.** Five switches: new items (owners and admins only, as today), assigned to me, overdue reminders, morning summary, weekly report (owners and admins only). Defaults keep today's behaviour: new, assigned and overdue on; morning off; weekly on. A member changes only their own row; the database enforces it. Shown on the Settings page in a section every role sees, and linked from the follow-up page.
- **E5. Weekly report.** Monday 08:00 Kuala Lumpur (queued 08:00 to 12:00), to the owner and admins with the switch on, about the previous Monday 00:00 to Monday 00:00. Sent only for a workspace with an active phone number, a connected WhatsApp number, or an answered call in that week (a workspace still setting up gets nothing). Figures: calls answered (and how many after hours), WhatsApp chats the agent answered, booking requests, messages taken, requests for staff, follow-ups still open now. Subject carries the two headline numbers, for example "Your JomCall week: 12 calls answered, 3 booking requests". A zero week is still sent (it tells the owner to check their forwarding). No organization name (D4, for consistency with the other emails; a member of two workspaces tells them apart by the link, which opens the right workspace).
- **E6. One delivery path for scheduled emails.** Overdue reminders reuse the follow-up alert row and outbox kind (`follow_up.alert`, new reason `overdue`). Morning and weekly emails use one new table `app.member_digest` and one new outbox kind `member.digest`. The engine calls one database function every five minutes (`app_private.queue_scheduled_mail`) that queues whatever is due; the database decides what is due by its own clock in Kuala Lumpur time; unique keys make a second run (or a second engine) queue nothing. Content is computed when the email is sent, and the send is skipped when the setting was switched off, the member left, or (overdue) the item was closed or its due time changed.

## 4. Data

- `app.follow_up`: `source` gains `manual`, `kind` gains `task`, new nullable `created_by`; the source check allows a manual row with no proposal, call or conversation. The "new item" trigger skips manual items; an insert with an assignee other than the author queues the "assigned" alert.
- `app.follow_up_alert.reason` gains `overdue`.
- `app.member_notification(org_id, user_id, new_items, assigned, overdue, morning, weekly, revision, updated_at)`: one row per member who changed a setting; a missing row means the defaults. Row-level security: a member reads and writes only their own row. A trigger is not needed: rows go with the member (foreign key, cascade).
- `app.member_digest(id, org_id, namespace, user_id, kind ('morning' | 'weekly'), period (the Kuala Lumpur date: the day, or the Monday the week ends on), state, attempts, created_at, sent_at, unique(org_id, user_id, kind, period))`: ids only, no customer data.
- `app_private.follow_up_create` (web role): checks the rules in E1 and inserts. `app_private.notification_settings_save` is not needed: plain row-level security on the member's own row is enough.
- `app_private.queue_scheduled_mail(namespace, now)` (worker role): overdue alerts, then morning and weekly digests. `app_private.member_digest_payload` and `app_private.ack_member_digest` (worker role) as the alert pair does.
- `claim_outbox` claims `member.digest` too.

## 5. Commands and screens

- `createFollowUp` (POST `/follow-ups`): `{text, contactId?, dueAt?, assigneeUserId?}`, idempotency key, audit `follow_up.create`.
- `notificationSettings` (GET `/notification-settings`) and `saveNotificationSettings` (PUT, `expectedRevision`).
- Follow-up page: an "Add follow-up" button opens a short form (text, due: none / today / tomorrow / date and time, assignee for owners and admins or "me" for staff). A manual item shows "Added by <email>" in place of the channel, and Done / Dismiss as any message item.
- Settings: an "Email notifications" section with the switches the member's role uses.
- The contact timeline and the PDPA export show a manual item linked to a contact as "Follow-up added by staff" with its text (it is about that customer).

## 6. Emails (English, then Bahasa Melayu; no customer data)

- Overdue: "A follow-up is overdue / Satu susulan sudah lewat": the kind, where it came from (a call, WhatsApp, or "added by your team"), its due time, the link.
- Assigned (manual): "A follow-up was assigned to you": "A team member added a follow-up and assigned it to you."
- Morning: "Your JomCall follow-ups today / Susulan JomCall anda hari ini": four counts and a link. The figures, never what an item says.
- Weekly: counts only, as in E5, a link to Home and a line saying how to switch it off (Settings, Email notifications).

## 7. Deploy order

Migration first (adds columns with defaults, new tables, replaces functions; no back-fill, so it queues nothing). Then the engine rebuild, then the web merge: an older engine claims `member.digest` rows only if something queues them, and only the new engine calls `queue_scheduled_mail`, so nothing is queued until the new engine runs. A manual item assigned to someone queues a `follow_up.alert` with source `manual`, which an older engine fails to read; that is why the engine goes before the web. Do not roll the engine back while `member.digest` rows or `overdue` alerts are queued.

## 8. Risks and known limits

- `queue_scheduled_mail` looks only at organizations with follow-ups, calls or a WhatsApp channel in the engine's namespace, and takes an optional list of organizations (tests pass their own), so test files on the shared local database do not queue each other's digests.
- The morning summary and weekly report read every organization once each run window; at today's size that is cheap, and the unique key stops repeats.
- A member of two workspaces gets two separate digests.
- Overdue reminders for unassigned items go to every owner and admin with the switch on; a busy business may prefer the morning summary and switch reminders off.

## Addendum (2026-12-03): agent-booking email

Owner decision 2026-12-03: owners and admins get an email for each booking the agent makes itself on a phone call. The bookings-from-calls work (`docs/superpowers/specs/2026-12-03-bookings-from-calls-design.md` section 5.6, its own branch) makes that call's follow-up already `done` with its confirmed booking and `closed_by` null, by insert or, when the same request was repeated after a cut-off turn, by moving the open item to done. Two triggers (`follow_up_alert_agent_booked`, after insert and after that update) queue alert reason `agent_booked` for each active owner and admin whose new-item switch is on; a staff "Confirm booking" sets `closed_by` and never matches. At send time the booking must still be `confirmed`, else the alert is skipped. The email (English then BM) says the agent booked an appointment from a phone call, the appointment's Kuala Lumpur time and the link; no name, number, service or business name. The follow-up page now opens a linked done item on the Done tab.
