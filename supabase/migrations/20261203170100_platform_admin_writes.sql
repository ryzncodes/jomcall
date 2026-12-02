-- Hosted admin, write actions (2026-12-03, owner answer Q2).
-- Design: docs/superpowers/specs/2026-12-03-hosted-admin-design.md
--
-- Two actions, both behind app_private.require_operator() (operator row,
-- second factor, sign-in under 12 hours), both written to the platform audit
-- and to the workspace's own audit log (so its owners see them in Settings):
--   * admin_assign_number: put a bought number on a workspace. The same rules
--     as the operator command (scripts/hosted/phone-assign-core.ts); a test
--     runs both and expects the same rows, so a change to one goes to both.
--   * admin_set_calls_paused: pause or resume a workspace's phone calls
--     (organization.calls_suspended_at; the phone line refuses with
--     CALLS_SUSPENDED while it is set).
-- No wallet adjustment and no plan change (owner, Q2).

grant create on schema app_private to jomcall_platform;
grant select(id,org_id,primary_location,archived_at,created_at) on app.location to jomcall_platform;
grant select(id,org_id,published_version_id,created_at) on app.agent to jomcall_platform;
grant select(updated_at,revision) on app.phone_number to jomcall_platform;
grant insert(org_id,location_id,agent_id,e164,label) on app.phone_number to jomcall_platform;
grant update(active,label,location_id,agent_id,revision,updated_at) on app.phone_number to jomcall_platform;
grant update(calls_suspended_at) on app.organization to jomcall_platform;
grant insert(org_id,action,target_type,target_id,metadata) on app.audit_log to jomcall_platform;
grant execute on function app_private.plan_entitlements(uuid,timestamptz) to jomcall_platform;

-- Assign a number. Outcomes: assigned, reactivated (the workspace's own
-- switched-off row), unchanged (already active here). Refusals are returned,
-- not raised, so the page can say which rule stopped it: NUMBER_IN_USE,
-- PLAN_REQUIRED, NUMBER_LIMIT, NO_LOCATION, NO_AGENT. Bad input raises
-- INVALID_NUMBER, INVALID_LABEL or NOT_FOUND.
create function app_private.admin_assign_number(p_org uuid,p_e164 text,p_label text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare
 v_label text:=btrim(coalesce(p_label,''));
 v_ent jsonb; v_plan text; v_allowed integer; v_active integer;
 v_held record; v_loc uuid; v_agent uuid; v_off uuid; v_id uuid; v_outcome text;
 v_refusal text;
begin
 perform app_private.require_operator();
 if p_e164 is null or p_e164 !~ '^\+[1-9][0-9]{6,14}$' then raise exception 'INVALID_NUMBER'; end if;
 if length(v_label)>80 then raise exception 'INVALID_LABEL'; end if;
 perform pg_advisory_xact_lock(hashtextextended('phone-number:'||p_e164,0));
 perform pg_advisory_xact_lock(hashtextextended('phone-assign:'||p_org::text,0));
 if not exists(select from app.organization o where o.id=p_org) then raise exception 'NOT_FOUND'; end if;
 v_ent:=app_private.plan_entitlements(p_org,now());
 v_plan:=coalesce(v_ent->>'plan','payg');
 v_allowed:=coalesce((v_ent->>'phoneNumbers')::integer,0);
 select count(*)::integer into v_active from app.phone_number n where n.org_id=p_org and n.active;
 select n.id,n.org_id into v_held from app.phone_number n where n.e164=p_e164 and n.active;
 if found and v_held.org_id<>p_org then v_refusal:='NUMBER_IN_USE';
 elsif found then
  return jsonb_build_object('outcome','unchanged','numberId',v_held.id,'plan',v_plan,'phoneNumbers',v_allowed,'activeNumbers',v_active);
 elsif v_allowed<=0 then v_refusal:='PLAN_REQUIRED';
 elsif v_active>=v_allowed then v_refusal:='NUMBER_LIMIT';
 end if;
 if v_refusal is null then
  select l.id into v_loc from app.location l where l.org_id=p_org and l.primary_location and l.archived_at is null order by l.created_at limit 1;
  if v_loc is null then v_refusal:='NO_LOCATION'; end if;
 end if;
 if v_refusal is null then
  select a.id into v_agent from app.agent a where a.org_id=p_org order by (a.published_version_id is null),a.created_at,a.id limit 1;
  if v_agent is null then v_refusal:='NO_AGENT'; end if;
 end if;
 if v_refusal is not null then
  return jsonb_build_object('outcome','refused','code',v_refusal,'plan',v_plan,'phoneNumbers',v_allowed,'activeNumbers',v_active);
 end if;
 select n.id into v_off from app.phone_number n where n.org_id=p_org and n.e164=p_e164 and not n.active order by n.updated_at desc limit 1 for update;
 if v_off is not null then
  update app.phone_number set active=true,label=v_label,location_id=v_loc,agent_id=v_agent,revision=revision+1,updated_at=now() where id=v_off;
  v_id:=v_off; v_outcome:='reactivated';
 else
  insert into app.phone_number(org_id,location_id,agent_id,e164,label) values(p_org,v_loc,v_agent,p_e164,v_label) returning id into v_id;
  v_outcome:='assigned';
 end if;
 insert into app.audit_log(org_id,action,target_type,target_id,metadata)
  values(p_org,'phone_number.assigned_by_operator','phone_number',v_id,jsonb_build_object('e164',p_e164,'plan',v_plan,'outcome',v_outcome,'operator','JomCall operations'));
 perform app_private.platform_audit_write('admin.number.assigned',p_org,'phone_number',v_id,jsonb_build_object('outcome',v_outcome,'plan',v_plan));
 return jsonb_build_object('outcome',v_outcome,'numberId',v_id,'plan',v_plan,'phoneNumbers',v_allowed,'activeNumbers',v_active+1);
end$$;

-- Pause or resume a workspace's phone calls. A reason (2 to 200 characters)
-- is required to pause and kept in the platform audit only; the workspace's
-- audit log says an operator paused or resumed calls, without the reason.
-- Pausing a paused workspace (or resuming a running one) changes nothing and
-- writes nothing.
create function app_private.admin_set_calls_paused(p_org uuid,p_paused boolean,p_reason text)
returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_reason text:=btrim(coalesce(p_reason,'')); v_at timestamptz; begin
 perform app_private.require_operator();
 if p_paused is null then raise exception 'INVALID_INPUT'; end if;
 if p_paused and (length(v_reason)<2 or length(v_reason)>200) then raise exception 'INVALID_REASON'; end if;
 select o.calls_suspended_at into v_at from app.organization o where o.id=p_org for update;
 if not found then raise exception 'NOT_FOUND'; end if;
 if p_paused = (v_at is not null) then
  return jsonb_build_object('outcome','unchanged','callsPausedAt',v_at);
 end if;
 update app.organization set calls_suspended_at=case when p_paused then now() end where id=p_org
  returning calls_suspended_at into v_at;
 insert into app.audit_log(org_id,action,target_type,target_id,metadata)
  values(p_org,case when p_paused then 'calls.paused_by_operator' else 'calls.resumed_by_operator' end,'organization',p_org,'{}');
 perform app_private.platform_audit_write(case when p_paused then 'admin.calls.paused' else 'admin.calls.resumed' end,
  p_org,'organization',p_org,case when p_paused then jsonb_build_object('reason',v_reason) else '{}'::jsonb end);
 return jsonb_build_object('outcome',case when p_paused then 'paused' else 'resumed' end,'callsPausedAt',v_at);
end$$;

alter function app_private.admin_assign_number(uuid,text,text) owner to jomcall_platform;
alter function app_private.admin_set_calls_paused(uuid,boolean,text) owner to jomcall_platform;
revoke all on function app_private.admin_assign_number(uuid,text,text),app_private.admin_set_calls_paused(uuid,boolean,text) from public;
grant execute on function app_private.admin_assign_number(uuid,text,text),app_private.admin_set_calls_paused(uuid,boolean,text) to jomcall_app;
revoke create on schema app_private from jomcall_platform;
