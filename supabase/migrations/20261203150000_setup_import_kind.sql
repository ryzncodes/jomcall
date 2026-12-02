-- Import sessions (2026-12-03). The agent page's "Add from a document" uses
-- the guided setup reader and review in a session of its own kind, so it
-- never takes over (or is taken over by) the setup screen's session. One
-- open session per agent and kind. Uploads, reading limits and the 7-day
-- file deletion are unchanged: they work per upload, whatever the kind.
-- Design: docs/superpowers/specs/2026-12-03-what-it-knows-design.md
alter table app.setup_session
  add column kind text not null default 'setup'
  constraint setup_session_kind check (kind in ('setup', 'import'));
drop index app.setup_session_one_open;
create unique index setup_session_one_open
  on app.setup_session(org_id, agent_id, kind) where state = 'open';
