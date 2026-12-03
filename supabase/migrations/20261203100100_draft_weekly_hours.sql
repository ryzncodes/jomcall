-- Draft weekly hours (2026-12-03). The agent page saves a branch's weekly
-- hours here; they reach bookings, calls and WhatsApp when the agent is
-- published. Closed dates stay live (owner decision). Null means the draft
-- equals the live week. Every reader that serves customers keeps reading
-- the live weekdays column. Design: docs/superpowers/specs/2026-12-03-draft-schedules-design.md
alter table app.location_schedule
  add column draft_weekdays jsonb,
  add constraint location_schedule_draft_weekdays_shape check (
    draft_weekdays is null
    or (jsonb_typeof(draft_weekdays) = 'array' and jsonb_array_length(draft_weekdays) = 7)
  );
-- Table-level grants (select, insert, update to jomcall_app; select to
-- jomcall_agent_jobs) already cover the new column.
