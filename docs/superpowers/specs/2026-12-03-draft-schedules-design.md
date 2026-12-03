# Draft schedules: opening hours wait for Publish (design, 2026-12-03)

Backlog group A, item 4. Replaces decision D3 of `2026-11-16-agent-page-design.md`.

## 1. Why

Today there is one stored schedule per branch (`app.location_schedule`). The agent says the hours frozen in the published version, but bookings, the booking tool and the after-hours transfer check read the stored schedule the moment it is saved. Between a save and Publish the agent can tell a caller one set of hours while a booking is checked against another. The agent page warns about this; the owner has to remember to publish.

Goal: an hours change on the agent page waits for Publish, like every other agent change. Until then nothing a customer meets changes.

## 2. Shape (recommended)

Draft columns beside the live ones, on the same row:

- `app.location_schedule` gains `draft_weekdays jsonb`, `draft_closures jsonb` (both null when the draft equals live) and `draft_revision int not null default 0`.
- Every reader that serves customers keeps reading the live columns, unchanged: `booking/availability.ts`, `booking/commands.ts`, the phone and WhatsApp SQL (after-hours check), the test-session context in `knowledge/snapshot.ts` for published tests. This keeps the change away from the bookings-from-calls work running at the same time.
- The agent page's hours editor writes the draft columns (new revision check on `draft_revision`). `saveSchedule` keeps its shape; a new field `target: "draft"` (default `"live"` so older callers, guided setup and the mock are unchanged) picks the columns.
- `loadHours` gains a `draft` flag: the agent page's change list, the change token and draft test sessions read `coalesce(draft, live)`; published tests and versions read what was frozen.
- Publish, in its existing transaction, copies each branch's draft into live, bumps `revision`, clears the draft, audits `schedule.published`, and only then freezes `hours` into the version, so the version and the live schedule always agree.
- Staff keep the read-only live hours.
- Restore still does not touch hours (D4 unchanged).

## 3. The future-bookings guard

`guardFutureBookings` refuses a schedule that would leave confirmed bookings outside opening hours (`BOOKINGS_AFFECTED`, with a count). With drafts it runs twice: at save time as a warning only (the draft is kept, the page shows the count), and at Publish as the real check (Publish refused with the same code and count, nothing published).

## 4. Questions for the owner

1. **Closed dates.** Should a closed date (for example "closed tomorrow, family emergency") also wait for Publish, or take effect for bookings as soon as it is saved, while the weekly hours wait? (Recommended: closed dates wait too, so there is one rule; the publish sheet already names a new closed date.)
2. Settings, Business adds and archives branches at once. A new branch has no live hours until the next Publish, so it takes no bookings until then. Acceptable? (Recommended: yes; the page says "Publish to open bookings at this branch".)

## 5. Risks

- An owner who saves hours and never publishes keeps the old hours live. Home already counts unpublished changes; the hours row will say "Not live until you publish".
- Two tabs: the draft has its own revision, so the existing conflict handling applies.
- Migration on hosted: additive columns, null by default, so the web on `main` before the merge keeps working. The migration goes on before the merge.

## 6. Checks

API tests: a draft save leaves bookings and the published test untouched; Publish moves draft to live and freezes it; a Publish that would orphan a booking is refused with the count; staff read live only; two-tab conflict on the draft. Browser check at 390 px, English, BM, dark.

## 7. Owner's answer and the shape built (2026-12-03)

**Closed dates (question 1), owner:** closed dates apply as soon as they are saved and stop bookings at once; weekly hours still wait for Publish. Reason: a saved emergency closure must never stay bookable because Publish was forgotten. Both rules are said plainly on the hours screen in English and BM.

This replaces section 2 where they differ:

- One new column only: `app.location_schedule.draft_weekdays jsonb` (null when the draft equals live). Closures and time zone stay on the live columns. No `draft_closures`, no `draft_revision`: the agent page saves weekdays and closures in one body with one revision, so every write (draft, live, publish) bumps the existing `revision`.
- `saveSchedule` gains `target`: `"live"` (default; guided setup, older callers, the mock) writes live as before and clears any draft, so a stale draft cannot overwrite setup's hours at the next Publish; `"draft"` (the agent page) puts weekdays in `draft_weekdays` and closures in the live column.
- Guard on a draft save: live weekdays with the new closures are checked and refused (`BOOKINGS_AFFECTED`) as today, because closures go live; the draft weekdays are only counted and returned as `draftAffected` (a warning, the draft is kept).
- Publish (agent row lock, then every active location `for update` in id order, as no path locks them the other way round): after the change token check, each branch with a draft is checked with draft weekdays and live closures; any affected booking refuses the Publish with `BOOKINGS_AFFECTED` and the total count; otherwise the draft is copied to live, cleared, `revision` bumped and `schedule.published` audited, then the version is written with the same hours.
- GET schedule: owners and admins get `weekdays` as the draft when there is one, plus `liveWeekdays` and `pending`; staff get the live week only.
- Known gap (owner's rule): a closed date stops bookings at once, but the agent says it only after the next Publish, because a published version holds frozen hours. The screen says so.
- Known limit: a draft test session states the draft hours, but its booking tool checks the live hours.
- New branches (question 2), owner 2026-12-03: as recommended. The "+ Branch" copy of the main week lands as a draft, so a new branch takes no bookings until Publish; the screen says "Publish to open bookings at this branch".
