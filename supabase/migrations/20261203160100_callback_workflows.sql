-- Callback workflows, phase 1 (outbound design, docs/superpowers/specs/
-- 2026-12-03-outbound-design.md, sections 6 and 7). A workflow starts from
-- JomCall's own events (a missed call, or an agent follow-up still open
-- after some hours) and runs fixed steps: wait, a WhatsApp template (only
-- with recorded consent, a connected number, the plan's WhatsApp agent and
-- the usual billing check, 09:00 to 21:00 Kuala Lumpur), and a task for
-- staff. No step places a call. The engine advances runs every minute.

-- 1. Workflows, frozen revisions, runs and their steps ---------------------

create table app.workflow(
 id uuid primary key default gen_random_uuid(),
 org_id uuid not null references app.organization(id)on delete cascade,
 namespace text not null,
 name text not null check(char_length(btrim(name))between 1 and 80),
 trigger text not null check(trigger in('missed_call','open_item')),
 -- The editable draft: {"hours": 1-72 or null, "steps": [...]}.
 draft jsonb not null default '{"hours":null,"steps":[]}'::jsonb check(jsonb_typeof(draft)='object' and octet_length(draft::text)<=8192),
 enabled boolean not null default false,
 enabled_at timestamptz,
 published_revision_id uuid,
 revision integer not null default 1,
 created_by uuid,
 created_at timestamptz not null default now(),updated_at timestamptz not null default now(),
 unique(org_id,id),
 check(not enabled or(enabled_at is not null and published_revision_id is not null))
);
create index workflow_org on app.workflow(org_id,created_at);
create index workflow_enabled on app.workflow(namespace)where enabled;

create table app.workflow_revision(
 id uuid primary key default gen_random_uuid(),
 org_id uuid not null,
 workflow_id uuid not null,
 number integer not null check(number>=1),
 trigger text not null check(trigger in('missed_call','open_item')),
 definition jsonb not null check(jsonb_typeof(definition)='object' and octet_length(definition::text)<=8192),
 published_by uuid,
 published_at timestamptz not null default now(),
 unique(org_id,id),unique(workflow_id,number),
 foreign key(org_id,workflow_id)references app.workflow(org_id,id)on delete cascade
);
alter table app.workflow add constraint workflow_published_revision foreign key(org_id,published_revision_id)references app.workflow_revision(org_id,id);

create table app.workflow_run(
 id uuid primary key default gen_random_uuid(),
 org_id uuid not null,
 namespace text not null,
 workflow_id uuid not null,
 revision_id uuid not null,
 trigger text not null check(trigger in('missed_call','open_item')),
 call_id uuid,follow_up_id uuid,
 contact_id uuid,
 caller_e164 text check(caller_e164 is null or caller_e164~'^\+[1-9][0-9]{1,14}$'),
 state text not null default 'active' check(state in('active','done','stopped')),
 step_index integer not null default 0 check(step_index between 0 and 6),
 next_at timestamptz not null default now(),
 stop_reason text check(stop_reason is null or stop_reason~'^[A-Z_]{1,40}$'),
 started_at timestamptz not null default now(),
 finished_at timestamptz,
 unique(org_id,id),
 -- One run per trigger event and workflow.
 unique(workflow_id,call_id),unique(workflow_id,follow_up_id),
 check((trigger='missed_call' and call_id is not null and follow_up_id is null)or(trigger='open_item' and follow_up_id is not null and call_id is null)),
 check((state='active')=(finished_at is null)),
 check((state='stopped')=(stop_reason is not null)),
 foreign key(org_id,workflow_id)references app.workflow(org_id,id)on delete cascade,
 foreign key(org_id,revision_id)references app.workflow_revision(org_id,id),
 -- PDPA deletion of the contact, or of the call, deletes its runs.
 foreign key(org_id,contact_id)references app.contact(org_id,id)on delete cascade,
 foreign key(org_id,call_id)references app.call(org_id,id)on delete cascade,
 foreign key(org_id,follow_up_id)references app.follow_up(org_id,id)on delete cascade
);
create index workflow_run_due on app.workflow_run(namespace,next_at)where state='active';
create index workflow_run_list on app.workflow_run(org_id,workflow_id,started_at desc);
create index workflow_run_contact on app.workflow_run(org_id,contact_id)where contact_id is not null;
create index workflow_run_caller on app.workflow_run(workflow_id,caller_e164,started_at)where caller_e164 is not null;

create table app.workflow_step(
 id uuid primary key default gen_random_uuid(),
 org_id uuid not null,
 run_id uuid not null,
 step_index integer not null check(step_index between 0 and 5),
 kind text not null check(kind in('wait','template','task')),
 outcome text not null check(outcome in('done','skipped')),
 reason text check(reason is null or reason~'^[A-Z_]{1,40}$'),
 message_id uuid,follow_up_id uuid,
 created_at timestamptz not null default now(),
 unique(run_id,step_index),
 check((outcome='skipped')=(reason is not null)),
 foreign key(org_id,run_id)references app.workflow_run(org_id,id)on delete cascade
);

do $$declare t text;begin foreach t in array array['workflow','workflow_revision','workflow_run','workflow_step']loop
 execute format('alter table app.%I enable row level security',t);
 execute format('alter table app.%I force row level security',t);
 execute format('grant select on app.%I to jomcall_app',t);
 execute format('create policy tenant_read on app.%I for select to jomcall_app using(org_id=nullif(current_setting(''app.org_id'',true),'''')::uuid and app_private.active_role(org_id)is not null)',t);
 execute format('grant select,insert,update on app.%I to jomcall_jobs',t);
end loop;end $$;

-- 2. Workflow tasks on the follow-up queue ---------------------------------

alter table app.follow_up add column workflow_run_id uuid;
alter table app.follow_up add constraint follow_up_workflow_run foreign key(org_id,workflow_run_id)references app.workflow_run(org_id,id)on delete cascade;
alter table app.follow_up drop constraint follow_up_source_check;
alter table app.follow_up add constraint follow_up_source_check check(source in('call','whatsapp','manual','workflow'));
alter table app.follow_up drop constraint follow_up_check;
alter table app.follow_up add constraint follow_up_check check(
 (source='call' and call_proposal_id is not null and call_id is not null and conversation_proposal_id is null and conversation_id is null and workflow_run_id is null)
 or(source='whatsapp' and conversation_proposal_id is not null and conversation_id is not null and call_proposal_id is null and call_id is null and workflow_run_id is null)
 or(source='manual' and kind='task' and created_by is not null and call_proposal_id is null and call_id is null
   and conversation_proposal_id is null and conversation_id is null and workflow_run_id is null)
 -- A workflow task names its run, and the call or chat it came from when there is one.
 or(source='workflow' and kind='task' and created_by is null and workflow_run_id is not null
   and call_proposal_id is null and conversation_proposal_id is null));
alter table app.follow_up drop constraint follow_up_task_manual;
alter table app.follow_up add constraint follow_up_task_manual check((kind='task')=(source in('manual','workflow')));
create index follow_up_workflow_run on app.follow_up(org_id,workflow_run_id)where workflow_run_id is not null;

-- 3. What the runner reads and writes (column grants, never a body it does
-- not send, never the call's billing columns) -------------------------------

grant select(caller_e164,state,refusal,contact_id,started_at)on app.call to jomcall_jobs;
grant select(phone_e164,do_not_contact)on app.contact to jomcall_jobs;
grant select(id,org_id,contact_id,channel,purpose,granted,created_at)on app.consent_record to jomcall_jobs;
grant select(id,org_id,channel_id,name,language,category,status,body,variables,disabled_by_staff)on app.whatsapp_template to jomcall_jobs;
grant select(wa_id,state)on app.conversation to jomcall_jobs;
grant insert(org_id,channel_id,contact_id,wa_id)on app.conversation to jomcall_jobs;
grant select(direction)on app.message to jomcall_jobs;
grant insert(org_id,conversation_id,direction,author,kind,body,template_id,status)on app.message to jomcall_jobs;
grant select(org_id,channel_id,contact_id,starts_at)on app.whatsapp_usage_window to jomcall_jobs;
grant select on app.member to jomcall_jobs;
grant execute on function app_private.channel_admission(uuid,text,timestamptz,text)to jomcall_jobs;
grant execute on function app_private.plan_entitlements(uuid,timestamptz)to jomcall_jobs;

grant create on schema app_private to jomcall_jobs;

-- 4. Checking a definition ------------------------------------------------

-- Refuses a definition that cannot be published, with a fixed code:
-- INVALID_HOURS, INVALID_STEPS, TEMPLATE_UNUSABLE. Templates must be this
-- workspace's, utility or marketing, with no variables (phase 1 never puts
-- customer data into a message).
create function app_private.workflow_check(p_org uuid,p_trigger text,p_def jsonb)returns void language plpgsql stable security definer set search_path='' as $$
declare s jsonb;v_n int;v_hours jsonb:=p_def->'hours';v_acts int:=0;v_min int;v_text text;begin
 if p_trigger='open_item' then
  if coalesce(jsonb_typeof(v_hours),'')<>'number' or(v_hours::text)!~'^[0-9]+$' or(v_hours::text)::int not between 1 and 72 then raise exception 'INVALID_HOURS';end if;
 elsif v_hours is not null and jsonb_typeof(v_hours)<>'null' then raise exception 'INVALID_HOURS';
 end if;
 if coalesce(jsonb_typeof(p_def->'steps'),'')<>'array' then raise exception 'INVALID_STEPS';end if;
 v_n:=jsonb_array_length(p_def->'steps');
 if v_n<1 or v_n>6 then raise exception 'INVALID_STEPS';end if;
 for s in select value from jsonb_array_elements(p_def->'steps')loop
  if jsonb_typeof(s)<>'object' then raise exception 'INVALID_STEPS';end if;
  case coalesce(s->>'kind','')
   when 'wait' then
    if coalesce(jsonb_typeof(s->'minutes'),'')<>'number' or(s->>'minutes')!~'^[0-9]+$' then raise exception 'INVALID_STEPS';end if;
    v_min:=(s->>'minutes')::int;
    if v_min not between 5 and 2880 then raise exception 'INVALID_STEPS';end if;
   when 'template' then
    if coalesce(s->>'templateId','')!~'^[0-9a-f-]{36}$' then raise exception 'INVALID_STEPS';end if;
    if not exists(select 1 from app.whatsapp_template t where t.org_id=p_org and t.id=(s->>'templateId')::uuid
     and t.variables=0 and t.category in('utility','marketing'))then raise exception 'TEMPLATE_UNUSABLE';end if;
    v_acts:=v_acts+1;
   when 'task' then
    v_text:=btrim(coalesce(s->>'text',''));
    if char_length(v_text)not between 1 and 200 then raise exception 'INVALID_STEPS';end if;
    v_acts:=v_acts+1;
   else raise exception 'INVALID_STEPS';
  end case;
 end loop;
 -- A workflow of waits only does nothing.
 if v_acts=0 then raise exception 'INVALID_STEPS';end if;
end$$;

-- 5. Web commands (owners and admins) --------------------------------------

create function app_private.workflow_manager()returns uuid language plpgsql stable security definer set search_path='' as $$
declare v_org uuid:=nullif(current_setting('app.org_id',true),'')::uuid;begin
 if v_org is null or app_private.active_role(v_org)is null then raise exception 'NOT_FOUND';end if;
 if app_private.active_role(v_org)not in('owner','admin')then raise exception 'FORBIDDEN';end if;
 return v_org;
end$$;

-- Create a workflow (switched off, unpublished). The draft is checked only
-- for shape here; publishing checks it fully.
create function app_private.workflow_create(p_name text,p_trigger text,p_draft jsonb,p_namespace text)returns uuid language plpgsql security definer set search_path='' as $$
declare v_org uuid:=app_private.workflow_manager();v_id uuid;begin
 if p_namespace is null or(p_namespace not in('local','staging','prod') and p_namespace!~'^test_[a-f0-9-]{36}$')then raise exception 'INVALID_NAMESPACE';end if;
 if char_length(btrim(coalesce(p_name,'')))not between 1 and 80 then raise exception 'INVALID_NAME';end if;
 if p_trigger not in('missed_call','open_item')then raise exception 'INVALID_TRIGGER';end if;
 if(select count(*)from app.workflow where org_id=v_org)>=20 then raise exception 'TOO_MANY_WORKFLOWS';end if;
 insert into app.workflow(org_id,namespace,name,trigger,draft,created_by)
 values(v_org,p_namespace,btrim(p_name),p_trigger,coalesce(p_draft,'{"hours":null,"steps":[]}'::jsonb),nullif(current_setting('app.user_id',true),'')::uuid)
 returning id into v_id;
 return v_id;
end$$;

-- Save the draft (name and steps). The trigger stays as created.
create function app_private.workflow_save(p_id uuid,p_name text,p_draft jsonb,p_expected int)returns int language plpgsql security definer set search_path='' as $$
declare v_org uuid:=app_private.workflow_manager();w app.workflow;begin
 select * into w from app.workflow where org_id=v_org and id=p_id for update;
 if not found then raise exception 'NOT_FOUND';end if;
 if w.revision<>p_expected then raise exception 'CONFLICT';end if;
 if char_length(btrim(coalesce(p_name,'')))not between 1 and 80 then raise exception 'INVALID_NAME';end if;
 if coalesce(jsonb_typeof(p_draft),'')<>'object' or octet_length(p_draft::text)>8192 then raise exception 'INVALID_STEPS';end if;
 update app.workflow set name=btrim(p_name),draft=p_draft,revision=revision+1,updated_at=now()where id=w.id;
 return w.revision+1;
end$$;

-- Freeze the draft as the next revision. New runs use it; runs already
-- going keep theirs.
create function app_private.workflow_publish(p_id uuid,p_expected int)returns int language plpgsql security definer set search_path='' as $$
declare v_org uuid:=app_private.workflow_manager();w app.workflow;v_rev uuid;v_n int;begin
 select * into w from app.workflow where org_id=v_org and id=p_id for update;
 if not found then raise exception 'NOT_FOUND';end if;
 if w.revision<>p_expected then raise exception 'CONFLICT';end if;
 perform app_private.workflow_check(v_org,w.trigger,w.draft);
 select coalesce(max(number),0)+1 into v_n from app.workflow_revision where workflow_id=w.id;
 insert into app.workflow_revision(org_id,workflow_id,number,trigger,definition,published_by)
 values(v_org,w.id,v_n,w.trigger,jsonb_build_object('hours',w.draft->'hours','steps',w.draft->'steps'),nullif(current_setting('app.user_id',true),'')::uuid)
 returning id into v_rev;
 update app.workflow set published_revision_id=v_rev,revision=revision+1,updated_at=now()where id=w.id;
 return w.revision+1;
end$$;

-- Switch on (needs a published revision; only events from now on count) or
-- off (runs still going stop with WORKFLOW_OFF).
create function app_private.workflow_set_enabled(p_id uuid,p_on boolean,p_expected int)returns int language plpgsql security definer set search_path='' as $$
declare v_org uuid:=app_private.workflow_manager();w app.workflow;begin
 select * into w from app.workflow where org_id=v_org and id=p_id for update;
 if not found then raise exception 'NOT_FOUND';end if;
 if w.revision<>p_expected then raise exception 'CONFLICT';end if;
 if p_on and w.published_revision_id is null then raise exception 'NOT_PUBLISHED';end if;
 if p_on and not w.enabled then
  update app.workflow set enabled=true,enabled_at=now(),revision=revision+1,updated_at=now()where id=w.id;
 elsif not p_on and w.enabled then
  update app.workflow set enabled=false,revision=revision+1,updated_at=now()where id=w.id;
  update app.workflow_run set state='stopped',stop_reason='WORKFLOW_OFF',finished_at=now()where workflow_id=w.id and state='active';
 else
  update app.workflow set revision=revision+1,updated_at=now()where id=w.id;
 end if;
 return w.revision+1;
end$$;

-- 6. The runner (engine, every minute) --------------------------------------

-- The next 09:00 Kuala Lumpur at or after p_now, or p_now itself inside
-- 09:00 to 21:00 (owner decision Q4).
create function app_private.workflow_send_time(p_now timestamptz)returns timestamptz language sql immutable set search_path='' as $$
 select case
  when extract(hour from p_now at time zone 'Asia/Kuala_Lumpur')between 9 and 20 then p_now
  when extract(hour from p_now at time zone 'Asia/Kuala_Lumpur')<9 then(date_trunc('day',p_now at time zone 'Asia/Kuala_Lumpur')+interval '9 hours')at time zone 'Asia/Kuala_Lumpur'
  else(date_trunc('day',p_now at time zone 'Asia/Kuala_Lumpur')+interval '33 hours')at time zone 'Asia/Kuala_Lumpur'
 end
$$;

-- Why a run should stop now, or null.
create function app_private.workflow_stop_reason(r app.workflow_run)returns text language plpgsql stable security definer set search_path='' as $$
declare k app.contact;begin
 if not(select enabled from app.workflow where id=r.workflow_id)then return 'WORKFLOW_OFF';end if;
 if r.contact_id is not null then
  select * into k from app.contact where org_id=r.org_id and id=r.contact_id;
  if not found or k.deletion_pending then return 'CONTACT_UNAVAILABLE';end if;
  if k.do_not_contact then return 'DO_NOT_CONTACT';end if;
  -- The customer wrote in on WhatsApp after the run began.
  if exists(select 1 from app.conversation c join app.message m on(m.org_id=c.org_id and m.conversation_id=c.id)
   where c.org_id=r.org_id and c.contact_id=r.contact_id and m.direction='inbound' and m.created_at>r.started_at)then return 'CUSTOMER_REPLIED';end if;
 end if;
 if r.trigger='open_item' and not exists(select 1 from app.follow_up f where f.org_id=r.org_id and f.id=r.follow_up_id and f.state='open')then
  return 'ITEM_CLOSED';
 end if;
 -- A later call from the same caller was answered.
 if r.trigger='missed_call' and exists(select 1 from app.call c where c.org_id=r.org_id and c.answered_at is not null and c.started_at>r.started_at
  and((r.caller_e164 is not null and c.caller_e164=r.caller_e164)or(r.contact_id is not null and c.contact_id=r.contact_id)))then
  return 'REACHED';
 end if;
 return null;
end$$;

-- Queue one WhatsApp template for a run, or say why not.
create function app_private.workflow_template(r app.workflow_run,p_template uuid,p_now timestamptz,out v_reason text,out v_message uuid)language plpgsql security definer set search_path='' as $$
declare t record;ch record;k app.contact;v_consent boolean;v_ent jsonb;v_kind text;v_wa text;v_conv uuid;v_conv_contact uuid;begin
 select id,channel_id,category,status,body,variables,disabled_by_staff into t from app.whatsapp_template where org_id=r.org_id and id=p_template;
 if not found or t.status<>'approved' or t.disabled_by_staff then v_reason:='TEMPLATE_NOT_APPROVED';return;end if;
 if t.variables<>0 or t.category not in('utility','marketing')then v_reason:='TEMPLATE_UNUSABLE';return;end if;
 select id,state into ch from app.whatsapp_channel where org_id=r.org_id and id=t.channel_id;
 if not found or ch.state<>'connected' then v_reason:='CHANNEL_NOT_CONNECTED';return;end if;
 if r.contact_id is null then v_reason:='NO_CONTACT';return;end if;
 select * into k from app.contact where org_id=r.org_id and id=r.contact_id;
 if k.phone_e164 is null then v_reason:='NO_PHONE';return;end if;
 -- Recorded consent only (owner decision Q3): the latest answer for the purpose.
 select g.granted into v_consent from app.consent_record g where g.org_id=r.org_id and g.contact_id=k.id and g.channel='whatsapp'
  and g.purpose=case when t.category='marketing' then 'marketing' else 'service' end order by g.created_at desc,g.id desc limit 1;
 if v_consent is not true then v_reason:='CONSENT_REQUIRED';return;end if;
 -- Only plans with the WhatsApp agent (owner decision Q5).
 v_ent:=app_private.plan_entitlements(r.org_id,p_now);
 if not coalesce((v_ent->>'whatsappAgent')::boolean,false)then v_reason:='NO_WHATSAPP_ENTITLEMENT';return;end if;
 -- The billing check an agent reply passes when no window is open. A failed
 -- check skips the step: a workflow message is never sent unchecked.
 if not exists(select 1 from app.whatsapp_usage_window w where w.org_id=r.org_id and w.channel_id=ch.id and w.contact_id=k.id
  and w.starts_at>p_now-interval '24 hours')then
  begin
   v_kind:=app_private.channel_admission(r.org_id,'whatsapp',p_now,r.namespace);
  exception when others then v_kind:='BILLING_CHECK_FAILED';
  end;
  if v_kind is not null then v_reason:=v_kind;return;end if;
 end if;
 v_wa:=substr(k.phone_e164,2);
 select c.id,c.contact_id into v_conv,v_conv_contact from app.conversation c where c.org_id=r.org_id and c.channel_id=ch.id and c.wa_id=v_wa and c.state='open';
 if v_conv is not null and v_conv_contact<>k.id then v_reason:='CONTACT_MISMATCH';return;end if;
 if v_conv is null then
  insert into app.conversation(org_id,channel_id,contact_id,wa_id)values(r.org_id,ch.id,k.id,v_wa)returning id into v_conv;
 end if;
 -- Sent by the WhatsApp worker under the same send rules, and billed like an
 -- agent reply when the provider accepts it.
 insert into app.message(org_id,conversation_id,direction,author,kind,body,template_id,status)
 values(r.org_id,v_conv,'outbound','agent','template',t.body,t.id,'queued')returning id into v_message;
end$$;

-- Start runs for new trigger events, then advance due runs. Returns how
-- many steps ran. p_orgs limits both to some organizations (tests).
create function app_private.workflow_tick(p_namespace text,p_now timestamptz default now(),p_orgs uuid[] default null)returns int language plpgsql security definer set search_path='' as $$
declare w record;e record;r app.workflow_run;d jsonb;s jsonb;v_steps int:=0;v_stop text;v_reason text;v_msg uuid;v_fu uuid;v_k uuid;v_i int;begin
 -- Enrolment: events from the last 24 hours, after the workflow was switched on.
 for w in select x.id,x.org_id,x.trigger,x.enabled_at,x.published_revision_id,v.definition from app.workflow x
  join app.workflow_revision v on(v.org_id=x.org_id and v.id=x.published_revision_id)
  where x.namespace=p_namespace and x.enabled and(p_orgs is null or x.org_id=any(p_orgs))loop
  if w.trigger='missed_call' then
   for e in select c.id,c.caller_e164,c.contact_id from app.call c
    where c.org_id=w.org_id and c.caller_e164 is not null and c.started_at>=greatest(w.enabled_at,p_now-interval '24 hours')and c.started_at<=p_now
     and((c.state='refused' and coalesce(c.refusal,'')<>'CALLER_LIMIT')or(c.state='ended' and c.answered_at is null))
     and not exists(select 1 from app.workflow_run q where q.workflow_id=w.id and q.call_id=c.id)
    order by c.started_at limit 50 loop
    v_k:=coalesce(e.contact_id,(select k.id from app.contact k where k.org_id=w.org_id and k.phone_e164=e.caller_e164 and not k.deletion_pending order by k.created_at limit 1));
    -- Not again for the same caller within 7 days.
    if exists(select 1 from app.workflow_run q where q.workflow_id=w.id and q.started_at>p_now-interval '7 days'
     and(q.caller_e164=e.caller_e164 or(v_k is not null and q.contact_id=v_k)))then continue;end if;
    insert into app.workflow_run(org_id,namespace,workflow_id,revision_id,trigger,call_id,contact_id,caller_e164,next_at,started_at)
    values(w.org_id,p_namespace,w.id,w.published_revision_id,'missed_call',e.id,v_k,e.caller_e164,p_now,p_now);
   end loop;
  else
   for e in select f.id,f.contact_id,c.caller_e164 from app.follow_up f left join app.call c on(c.org_id=f.org_id and c.id=f.call_id)
    where f.org_id=w.org_id and f.state='open' and f.source in('call','whatsapp')
     and f.created_at+make_interval(hours=>(w.definition->>'hours')::int)<=p_now
     and f.created_at+make_interval(hours=>(w.definition->>'hours')::int)>=greatest(w.enabled_at,p_now-interval '24 hours')
     and not exists(select 1 from app.workflow_run q where q.workflow_id=w.id and q.follow_up_id=f.id)
    order by f.created_at limit 50 loop
    if e.contact_id is not null and exists(select 1 from app.workflow_run q where q.workflow_id=w.id and q.contact_id=e.contact_id
     and q.started_at>p_now-interval '7 days')then continue;end if;
    insert into app.workflow_run(org_id,namespace,workflow_id,revision_id,trigger,follow_up_id,contact_id,caller_e164,next_at,started_at)
    values(w.org_id,p_namespace,w.id,w.published_revision_id,'open_item',e.id,e.contact_id,e.caller_e164,p_now,p_now);
   end loop;
  end if;
 end loop;

 -- Advance: each due run goes as far as it can now (a wait, the quiet hours
 -- or its end).
 for r in select * from app.workflow_run q where q.namespace=p_namespace and q.state='active' and q.next_at<=p_now
  and(p_orgs is null or q.org_id=any(p_orgs))order by q.next_at,q.id limit 100 for update skip locked loop
  select definition into d from app.workflow_revision where org_id=r.org_id and id=r.revision_id;
  for v_i in 1..7 loop
   v_stop:=app_private.workflow_stop_reason(r);
   if v_stop is not null then
    update app.workflow_run set state='stopped',stop_reason=v_stop,finished_at=p_now where id=r.id;exit;
   end if;
   s:=d->'steps'->r.step_index;
   if s is null then
    update app.workflow_run set state='done',finished_at=p_now where id=r.id;exit;
   end if;
   if s->>'kind'='wait' then
    insert into app.workflow_step(org_id,run_id,step_index,kind,outcome,created_at)values(r.org_id,r.id,r.step_index,'wait','done',p_now);
    update app.workflow_run set step_index=step_index+1,next_at=p_now+make_interval(mins=>(s->>'minutes')::int)where id=r.id returning * into r;
    v_steps:=v_steps+1;exit;
   elsif s->>'kind'='template' then
    if app_private.workflow_send_time(p_now)>p_now then
     update app.workflow_run set next_at=app_private.workflow_send_time(p_now)where id=r.id;exit;
    end if;
    select x.v_reason,x.v_message into v_reason,v_msg from app_private.workflow_template(r,(s->>'templateId')::uuid,p_now)x;
    insert into app.workflow_step(org_id,run_id,step_index,kind,outcome,reason,message_id,created_at)
    values(r.org_id,r.id,r.step_index,'template',case when v_reason is null then 'done' else 'skipped' end,v_reason,v_msg,p_now);
   else
    -- A task for staff, at any hour, with the call or chat it came from.
    insert into app.follow_up(org_id,namespace,source,kind,details,contact_id,call_id,conversation_id,workflow_run_id)
    select r.org_id,r.namespace,'workflow','task',jsonb_build_object('text',btrim(s->>'text')),r.contact_id,
     coalesce(r.call_id,f.call_id),f.conversation_id,r.id
    from(select 1)one left join app.follow_up f on(f.org_id=r.org_id and f.id=r.follow_up_id)
    returning id into v_fu;
    insert into app.workflow_step(org_id,run_id,step_index,kind,outcome,follow_up_id,created_at)values(r.org_id,r.id,r.step_index,'task','done',v_fu,p_now);
   end if;
   update app.workflow_run set step_index=step_index+1,next_at=p_now where id=r.id returning * into r;
   v_steps:=v_steps+1;
  end loop;
 end loop;
 return v_steps;
end$$;

alter function app_private.workflow_check(uuid,text,jsonb)owner to jomcall_jobs;
alter function app_private.workflow_manager()owner to jomcall_jobs;
alter function app_private.workflow_create(text,text,jsonb,text)owner to jomcall_jobs;
alter function app_private.workflow_save(uuid,text,jsonb,int)owner to jomcall_jobs;
alter function app_private.workflow_publish(uuid,int)owner to jomcall_jobs;
alter function app_private.workflow_set_enabled(uuid,boolean,int)owner to jomcall_jobs;
alter function app_private.workflow_send_time(timestamptz)owner to jomcall_jobs;
alter function app_private.workflow_stop_reason(app.workflow_run)owner to jomcall_jobs;
alter function app_private.workflow_template(app.workflow_run,uuid,timestamptz)owner to jomcall_jobs;
alter function app_private.workflow_tick(text,timestamptz,uuid[])owner to jomcall_jobs;
revoke all on function app_private.workflow_check(uuid,text,jsonb),app_private.workflow_manager(),
 app_private.workflow_create(text,text,jsonb,text),app_private.workflow_save(uuid,text,jsonb,int),app_private.workflow_publish(uuid,int),
 app_private.workflow_set_enabled(uuid,boolean,int),app_private.workflow_send_time(timestamptz),app_private.workflow_stop_reason(app.workflow_run),
 app_private.workflow_template(app.workflow_run,uuid,timestamptz),app_private.workflow_tick(text,timestamptz,uuid[])from public;
grant execute on function app_private.workflow_create(text,text,jsonb,text),app_private.workflow_save(uuid,text,jsonb,int),
 app_private.workflow_publish(uuid,int),app_private.workflow_set_enabled(uuid,boolean,int)to jomcall_app;
grant execute on function app_private.workflow_tick(text,timestamptz,uuid[])to jomcall_worker;
revoke create on schema app_private from jomcall_jobs;

-- Contact merge (20261203110000): a contact's workflow runs follow it to
-- the surviving contact, as its calls and follow-ups do, and go back on
-- undo. The PDPA export lists them (workflowRuns). The function keeps its
-- owner and grants; only the list changes.
create or replace function app_private.contact_merge_tables()returns text[] language sql immutable set search_path='' as $$
 select array['booking','call','consent_record','contact_note','conversation','follow_up','knowledge_gap_ask','test_session','whatsapp_usage_window','workflow_run']
$$;
