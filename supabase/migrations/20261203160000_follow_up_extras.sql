-- Follow-up extras and the weekly owner email (2026-12-03). Design:
-- docs/superpowers/specs/2026-12-03-follow-up-extras-design.md (E1-E6).
--
-- 1. Manual items (E1): any active member adds a follow-up of their own
--    (source 'manual', kind 'task', a text, optionally a contact, a due
--    time and an assignee) through app_private.follow_up_create. Staff may
--    assign their own item only to themselves. A manual item queues no
--    "new item" email; one assigned to someone other than its author queues
--    the existing "assigned" email.
-- 2. Overdue reminders (E2): app.follow_up_alert gains the reason
--    'overdue', queued by app_private.queue_scheduled_mail between 08:00
--    and 20:00 Kuala Lumpur time, once per item and revision, for items at
--    most 24 hours past due.
-- 3. Morning summary and weekly report (E3, E5): app.member_digest rows and
--    outbox kind member.digest, queued by the same function at 08:00 Kuala
--    Lumpur time (morning daily, weekly on Mondays); the counts are read
--    when the email is sent.
-- 4. Notification settings (E4): app.member_notification, one row per
--    member who changed a switch; a member reads and writes only their own.
--
-- Nothing here queues an email by itself: the new engine calls
-- queue_scheduled_mail. No back-fill.

set local lock_timeout='5s';

-- 1. Manual items --------------------------------------------------------

alter table app.follow_up add column created_by uuid;
alter table app.follow_up drop constraint follow_up_source_check;
alter table app.follow_up add constraint follow_up_source_check check(source in('call','whatsapp','manual'));
alter table app.follow_up drop constraint follow_up_kind_check;
alter table app.follow_up add constraint follow_up_kind_check check(kind in('booking','message','handoff','task'));
alter table app.follow_up drop constraint follow_up_check;
alter table app.follow_up add constraint follow_up_check check(
 (source='call' and call_proposal_id is not null and call_id is not null and conversation_proposal_id is null and conversation_id is null)
 or(source='whatsapp' and conversation_proposal_id is not null and conversation_id is not null and call_proposal_id is null and call_id is null)
 or(source='manual' and kind='task' and created_by is not null and call_proposal_id is null and call_id is null
   and conversation_proposal_id is null and conversation_id is null));
-- The agent never makes a task, and a person never makes an agent item.
alter table app.follow_up add constraint follow_up_task_manual check((kind='task')=(source='manual'));

grant create on schema app_private to jomcall_jobs;

-- Add a follow-up by hand. Any active member. The text is 1 to 500
-- characters after trimming; the contact (optional) must be this
-- workspace's and not waiting for deletion; the assignee (optional) an
-- active member, and for staff only themselves. Returns the new id.
create function app_private.follow_up_create(p_text text,p_contact uuid,p_due timestamptz,p_assignee uuid,p_namespace text)returns uuid language plpgsql security definer set search_path='' as $$
declare v_org uuid:=nullif(current_setting('app.org_id',true),'')::uuid;v_user uuid:=nullif(current_setting('app.user_id',true),'')::uuid;
 v_role text;v_text text:=btrim(coalesce(p_text,''));v_id uuid;begin
 if v_org is not null then v_role=app_private.active_role(v_org);end if;
 if v_role is null or v_user is null then raise exception 'NOT_FOUND';end if;
 if p_namespace is null or(p_namespace not in('local','staging','prod') and p_namespace!~'^test_[a-f0-9-]{36}$')then raise exception 'INVALID_NAMESPACE';end if;
 if char_length(v_text) not between 1 and 500 then raise exception 'INVALID_TEXT';end if;
 if p_contact is not null and not exists(select 1 from app.contact c where c.org_id=v_org and c.id=p_contact and not c.deletion_pending)then
  raise exception 'CONTACT_NOT_FOUND';
 end if;
 if p_assignee is not null then
  if not exists(select 1 from app.member m where m.org_id=v_org and m.user_id=p_assignee and m.active)then raise exception 'INVALID_ASSIGNEE';end if;
  if v_role not in('owner','admin') and p_assignee<>v_user then raise exception 'FORBIDDEN';end if;
 end if;
 insert into app.follow_up(org_id,namespace,source,contact_id,kind,details,created_by,assignee_user_id,due_at,assigned_by,assigned_at)
 values(v_org,p_namespace,'manual',p_contact,'task',jsonb_build_object('text',v_text),v_user,p_assignee,p_due,
  case when p_assignee is not null then v_user end,case when p_assignee is not null then now() end)
 returning id into v_id;
 return v_id;
end$$;

-- 4. Notification settings ---------------------------------------------
-- (before the alert functions, which read it)

create table app.member_notification(
 org_id uuid not null references app.organization(id)on delete cascade,
 user_id uuid not null,
 new_items boolean not null default true,
 assigned boolean not null default true,
 overdue boolean not null default true,
 morning boolean not null default false,
 weekly boolean not null default true,
 revision integer not null default 1,
 updated_at timestamptz not null default now(),
 primary key(org_id,user_id),
 foreign key(org_id,user_id)references app.member(org_id,user_id)on delete cascade
);
alter table app.member_notification enable row level security;
alter table app.member_notification force row level security;
grant select,insert,update(new_items,assigned,overdue,morning,weekly,revision,updated_at)on app.member_notification to jomcall_app;
create policy own_row on app.member_notification for all to jomcall_app
 using(org_id=nullif(current_setting('app.org_id',true),'')::uuid and user_id=nullif(current_setting('app.user_id',true),'')::uuid
  and app_private.active_role(org_id)is not null)
 with check(org_id=nullif(current_setting('app.org_id',true),'')::uuid and user_id=nullif(current_setting('app.user_id',true),'')::uuid
  and app_private.active_role(org_id)is not null);
grant select on app.member_notification to jomcall_jobs;

-- Whether a member gets one kind of email: their row, or the defaults.
create function app_private.notify_on(p_org uuid,p_user uuid,p_kind text)returns boolean language sql stable security definer set search_path='' as $$
 select coalesce((select case p_kind when 'new' then n.new_items when 'assigned' then n.assigned when 'overdue' then n.overdue
   when 'morning' then n.morning when 'weekly' then n.weekly end
  from app.member_notification n where n.org_id=p_org and n.user_id=p_user),
  case p_kind when 'morning' then false when 'new' then true when 'assigned' then true when 'overdue' then true when 'weekly' then true else false end)
$$;

-- 2. Alerts: manual items, settings, overdue ------------------------------

alter table app.follow_up_alert drop constraint follow_up_alert_reason_check;
alter table app.follow_up_alert add constraint follow_up_alert_reason_check check(reason in('new','assigned','overdue','agent_booked'));

-- New item: as before for agent items (owners and admins with the switch
-- on); a manual item emails only an assignee other than its author.
create or replace function app_private.follow_up_alert_new()returns trigger language plpgsql security definer set search_path='' as $$
declare v uuid;begin
 if current_setting('jomcall.follow_up_backfill',true)='on' then return null;end if;
 if new.source='manual' then
  if new.assignee_user_id is not null and new.assignee_user_id is distinct from new.created_by
   and app_private.notify_on(new.org_id,new.assignee_user_id,'assigned')then
   insert into app.follow_up_alert(org_id,namespace,follow_up_id,user_id,reason,event_revision)
   values(new.org_id,new.namespace,new.id,new.assignee_user_id,'assigned',new.revision)
   on conflict(follow_up_id,user_id,reason,event_revision)do nothing returning id into v;
   if v is not null then
    insert into app.outbox(org_id,namespace,kind,resource_id)values(new.org_id,new.namespace,'follow_up.alert',v);
   end if;
  end if;
  return null;
 end if;
 with a as(
  insert into app.follow_up_alert(org_id,namespace,follow_up_id,user_id,reason,event_revision)
  select new.org_id,new.namespace,new.id,m.user_id,'new',new.revision
   from app.member m where m.org_id=new.org_id and m.active and m.role in('owner','admin')
    and app_private.notify_on(m.org_id,m.user_id,'new')
   order by m.user_id
  on conflict(follow_up_id,user_id,reason,event_revision)do nothing
  returning id)
 insert into app.outbox(org_id,namespace,kind,resource_id)select new.org_id,new.namespace,'follow_up.alert',a.id from a;
 return null;
end$$;

-- A booking the agent made itself on a phone call (owner decision
-- 2026-12-03, bookings from calls): the call's follow-up is made already
-- done with its confirmed booking and no closer, either inserted or, for a
-- request repeated after a cut-off turn, an open item updated to done.
-- Owners and admins with the new-item switch on get one email each. A staff
-- "Confirm booking" sets closed_by, so it never matches.
create function app_private.follow_up_alert_agent_booked()returns trigger language plpgsql security definer set search_path='' as $$
begin
 if current_setting('jomcall.follow_up_backfill',true)='on' then return null;end if;
 with a as(
  insert into app.follow_up_alert(org_id,namespace,follow_up_id,user_id,reason,event_revision)
  select new.org_id,new.namespace,new.id,m.user_id,'agent_booked',new.revision
   from app.member m where m.org_id=new.org_id and m.active and m.role in('owner','admin')
    and app_private.notify_on(m.org_id,m.user_id,'new')
   order by m.user_id
  on conflict(follow_up_id,user_id,reason,event_revision)do nothing
  returning id)
 insert into app.outbox(org_id,namespace,kind,resource_id)select new.org_id,new.namespace,'follow_up.alert',a.id from a;
 return null;
end$$;
create trigger follow_up_alert_agent_booked after insert on app.follow_up for each row
 when(new.source='call' and new.state='done' and new.booking_id is not null and new.closed_by is null)
 execute function app_private.follow_up_alert_agent_booked();
create trigger follow_up_alert_agent_booked_update after update on app.follow_up for each row
 when(new.source='call' and old.state='open' and new.state='done' and new.booking_id is not null and new.closed_by is null
  and old.booking_id is distinct from new.booking_id)
 execute function app_private.follow_up_alert_agent_booked();
grant select(start_at)on app.booking to jomcall_jobs;

-- Engine: what to send for one claimed alert, checked again at send time
-- (body from 20261202143000, plus): the recipient's switch for the reason;
-- for an overdue reminder, the item is still past the due time it had when
-- queued (same revision) and the recipient is still its assignee, or, for
-- an unassigned item, still an owner or admin; for an agent booking, the
-- item is done and its booking still confirmed, and the recipient is still
-- an owner or admin. The payload adds dueAt and bookingStartAt.
create or replace function app_private.follow_up_alert_payload(p_outbox uuid,p_namespace text)returns jsonb language plpgsql security definer set search_path='' as $$
declare o app.outbox;a app.follow_up_alert;f app.follow_up;v_email text;v_role text;v_status text;v_start timestamptz;begin
 select * into o from app.outbox where id=p_outbox and namespace=p_namespace and kind='follow_up.alert';if not found then return null;end if;
 select * into a from app.follow_up_alert where id=o.resource_id and org_id=o.org_id for update;
 if not found or a.state<>'queued' then return null;end if;
 select * into f from app.follow_up where org_id=a.org_id and id=a.follow_up_id;
 select m.role into v_role from app.member m where m.org_id=a.org_id and m.user_id=a.user_id and m.active;
 if a.reason='agent_booked' then
  select b.status,b.start_at into v_status,v_start from app.booking b where b.org_id=f.org_id and b.id=f.booking_id;
 end if;
 if f.id is not null and v_role is not null
  and(case when a.reason='agent_booked' then f.state='done' and v_status='confirmed' and v_role in('owner','admin')
   else f.state='open' end)
  and app_private.notify_on(a.org_id,a.user_id,case when a.reason='agent_booked' then 'new' else a.reason end)
  and(a.reason<>'assigned' or f.assignee_user_id is not distinct from a.user_id)
  and(a.reason<>'overdue' or(f.revision=a.event_revision and f.due_at is not null and f.due_at<=now()
   and(f.assignee_user_id=a.user_id or(f.assignee_user_id is null and v_role in('owner','admin')))))
  and not exists(select 1 from app.contact c where c.org_id=f.org_id and c.id=f.contact_id and c.deletion_pending)then
  v_email=app_private.auth_user_email(a.user_id);
 end if;
 if v_email is null then
  update app.follow_up_alert set state='skipped' where id=a.id;
  return null;
 end if;
 update app.follow_up_alert set attempts=attempts+1 where id=a.id;
 return jsonb_build_object('operationId',o.operation_id,'email',v_email,'reason',a.reason,'kind',f.kind,'source',f.source,
  'createdAt',f.created_at,'followUpId',f.id,'orgId',f.org_id,'dueAt',f.due_at,'bookingStartAt',v_start);
end$$;

-- 3. Digests -------------------------------------------------------------

create table app.member_digest(
 id uuid primary key default gen_random_uuid(),
 org_id uuid not null references app.organization(id)on delete cascade,
 namespace text not null,
 user_id uuid not null,
 kind text not null check(kind in('morning','weekly')),
 -- The Kuala Lumpur date: the morning's day, or the Monday a week ends on.
 period date not null,
 state text not null default 'queued' check(state in('queued','sent','skipped','failed')),
 attempts integer not null default 0,
 created_at timestamptz not null default now(),
 sent_at timestamptz,
 unique(org_id,user_id,kind,period),
 foreign key(org_id,user_id)references app.member(org_id,user_id)on delete cascade
);
alter table app.member_digest enable row level security;
alter table app.member_digest force row level security;
grant select,insert,update on app.member_digest to jomcall_jobs;

-- What the weekly figures read. Column grants only: never the call's
-- billing columns, never a message body.
grant select(id,org_id,namespace,answered_at,after_hours)on app.call to jomcall_jobs;
grant select(id,org_id,conversation_id,author,status,created_at)on app.message to jomcall_jobs;
grant select(id,org_id,namespace,state)on app.whatsapp_channel to jomcall_jobs;
grant select(id,org_id,deletion_pending)on app.contact to jomcall_jobs;

-- The weekly window: Monday 00:00 to the next Monday 00:00, Kuala Lumpur.
create function app_private.digest_window(p_period date)returns tstzrange language sql immutable set search_path='' as $$
 select tstzrange((p_period-7)::timestamp at time zone 'Asia/Kuala_Lumpur',p_period::timestamp at time zone 'Asia/Kuala_Lumpur','[)')
$$;

-- Engine, every few minutes. Queues what is due by the database clock in
-- Kuala Lumpur time; a second call (or a second engine) queues nothing new.
-- p_orgs limits the run to those organizations (tests); a test namespace
-- without it queues no digest, so test files sharing a local database do
-- not queue each other's. Returns the number of emails queued.
create function app_private.queue_scheduled_mail(p_namespace text,p_now timestamptz default now(),p_orgs uuid[] default null)returns int language plpgsql security definer set search_path='' as $$
declare v_kl timestamp:=p_now at time zone 'Asia/Kuala_Lumpur';v_hour int:=extract(hour from v_kl);v_day date:=v_kl::date;
 v_n int:=0;v_k int;v_all boolean:=p_orgs is not null or p_namespace in('local','staging','prod');begin
 if p_namespace is null or(p_namespace not in('local','staging','prod') and p_namespace!~'^test_[a-f0-9-]{36}$')then raise exception 'INVALID_NAMESPACE';end if;
 -- A digest still queued after a day was lost on the way: no email.
 update app.member_digest set state='failed' where namespace=p_namespace and state='queued' and created_at<p_now-interval '1 day';

 -- Overdue reminders, waking hours only.
 if v_hour between 8 and 19 then
  with due as(
   select f.* from app.follow_up f
    where f.namespace=p_namespace and f.state='open' and f.due_at<=p_now and f.due_at>p_now-interval '24 hours'
     and(p_orgs is null or f.org_id=any(p_orgs))
     and not exists(select 1 from app.contact c where c.org_id=f.org_id and c.id=f.contact_id and c.deletion_pending)),
  who as(
   select d.org_id,d.namespace,d.id,d.revision,m.user_id from due d
    join app.member m on m.org_id=d.org_id and m.active
     and(m.user_id=d.assignee_user_id or(d.assignee_user_id is null and m.role in('owner','admin')))
    where app_private.notify_on(m.org_id,m.user_id,'overdue')),
  a as(
   insert into app.follow_up_alert(org_id,namespace,follow_up_id,user_id,reason,event_revision)
   select org_id,namespace,id,user_id,'overdue',revision from who order by id,user_id
   on conflict(follow_up_id,user_id,reason,event_revision)do nothing returning org_id,namespace,id)
  insert into app.outbox(org_id,namespace,kind,resource_id)select org_id,namespace,'follow_up.alert',id from a;
  get diagnostics v_k=row_count;v_n=v_n+v_k;
 end if;

 if not v_all then return v_n;end if;

 -- Morning summary, 08:00 to 11:00, to members who switched it on, in
 -- workspaces with open items in this namespace.
 if v_hour between 8 and 10 then
  with a as(
   insert into app.member_digest(org_id,namespace,user_id,kind,period)
   select m.org_id,p_namespace,m.user_id,'morning',v_day from app.member m
    where m.active and(p_orgs is null or m.org_id=any(p_orgs))
     and app_private.notify_on(m.org_id,m.user_id,'morning')
     and exists(select 1 from app.follow_up f where f.org_id=m.org_id and f.namespace=p_namespace and f.state='open')
    order by m.org_id,m.user_id
   on conflict(org_id,user_id,kind,period)do nothing returning id,org_id)
  insert into app.outbox(org_id,namespace,kind,resource_id)select org_id,p_namespace,'member.digest',id from a;
  get diagnostics v_k=row_count;v_n=v_n+v_k;
 end if;

 -- Weekly report, Mondays 08:00 to 12:00, to owners and admins with the
 -- switch on, for workspaces with a phone number, a connected WhatsApp
 -- number in this namespace, or an answered call in the week.
 if extract(isodow from v_kl)=1 and v_hour between 8 and 11 then
  with a as(
   insert into app.member_digest(org_id,namespace,user_id,kind,period)
   select m.org_id,p_namespace,m.user_id,'weekly',v_day from app.member m
    where m.active and m.role in('owner','admin')and(p_orgs is null or m.org_id=any(p_orgs))
     and app_private.notify_on(m.org_id,m.user_id,'weekly')
     and(exists(select 1 from app.phone_number n where n.org_id=m.org_id and n.active)
      or exists(select 1 from app.whatsapp_channel h where h.org_id=m.org_id and h.namespace=p_namespace and h.state='connected')
      or exists(select 1 from app.call c where c.org_id=m.org_id and c.namespace=p_namespace and c.answered_at<@app_private.digest_window(v_day)))
    order by m.org_id,m.user_id
   on conflict(org_id,user_id,kind,period)do nothing returning id,org_id)
  insert into app.outbox(org_id,namespace,kind,resource_id)select org_id,p_namespace,'member.digest',id from a;
  get diagnostics v_k=row_count;v_n=v_n+v_k;
 end if;
 return v_n;
end$$;

-- Engine: the figures for one claimed digest, read now. Null (and the
-- digest skipped) when the member left, switched it off, lost the owner or
-- admin role (weekly), has no email address, or (morning) nothing is open.
-- Counts only: nothing an item, a call or a chat says.
create function app_private.member_digest_payload(p_outbox uuid,p_namespace text)returns jsonb language plpgsql security definer set search_path='' as $$
declare o app.outbox;d app.member_digest;v_role text;v_email text;v_counts jsonb;w tstzrange;begin
 select * into o from app.outbox where id=p_outbox and namespace=p_namespace and kind='member.digest';if not found then return null;end if;
 select * into d from app.member_digest where id=o.resource_id and org_id=o.org_id for update;
 if not found or d.state<>'queued' then return null;end if;
 select m.role into v_role from app.member m where m.org_id=d.org_id and m.user_id=d.user_id and m.active;
 if v_role is not null and app_private.notify_on(d.org_id,d.user_id,d.kind)and(d.kind<>'weekly' or v_role in('owner','admin'))then
  if d.kind='morning' then
   select jsonb_build_object('open',count(*),'mine',count(*)filter(where f.assignee_user_id=d.user_id),
     'overdue',count(*)filter(where f.due_at<now()),'newToday',count(*)filter(where f.created_at>now()-interval '24 hours'))
    into v_counts from app.follow_up f
    where f.org_id=d.org_id and f.state='open'
     and not exists(select 1 from app.contact c where c.org_id=f.org_id and c.id=f.contact_id and c.deletion_pending);
   if (v_counts->>'open')::int>0 then v_email=app_private.auth_user_email(d.user_id);end if;
  else
   w=app_private.digest_window(d.period);
   select jsonb_build_object(
     'callsAnswered',(select count(*)from app.call c where c.org_id=d.org_id and c.answered_at<@w),
     'afterHours',(select count(*)from app.call c where c.org_id=d.org_id and c.answered_at<@w and c.after_hours),
     'chatsAnswered',(select count(distinct g.conversation_id)from app.message g where g.org_id=d.org_id and g.author='agent'
       and g.status in('sent','delivered','read')and g.created_at<@w),
     'bookingRequests',(select count(*)from app.follow_up f where f.org_id=d.org_id and f.source<>'manual' and f.kind='booking' and f.created_at<@w),
     'messages',(select count(*)from app.follow_up f where f.org_id=d.org_id and f.kind='message' and f.created_at<@w),
     'handoffs',(select count(*)from app.follow_up f where f.org_id=d.org_id and f.kind='handoff' and f.created_at<@w),
     'openNow',(select count(*)from app.follow_up f where f.org_id=d.org_id and f.state='open'
       and not exists(select 1 from app.contact c where c.org_id=f.org_id and c.id=f.contact_id and c.deletion_pending)))
    into v_counts;
   v_email=app_private.auth_user_email(d.user_id);
  end if;
 end if;
 if v_email is null then
  update app.member_digest set state='skipped' where id=d.id;
  return null;
 end if;
 update app.member_digest set attempts=attempts+1 where id=d.id;
 return jsonb_build_object('operationId',o.operation_id,'email',v_email,'kind',d.kind,'period',d.period,'orgId',d.org_id,'counts',v_counts);
end$$;

create function app_private.ack_member_digest(p_outbox uuid,p_namespace text,p_failed boolean)returns void language sql security definer set search_path='' as $$
 update app.member_digest d set state=case when p_failed then 'failed' else 'sent' end,sent_at=case when p_failed then null else now() end
 from app.outbox o where o.id=p_outbox and o.namespace=p_namespace and o.kind='member.digest' and d.id=o.resource_id and d.org_id=o.org_id and d.state='queued'
$$;

-- Owners and grants ------------------------------------------------------

alter function app_private.follow_up_create(text,uuid,timestamptz,uuid,text)owner to jomcall_jobs;
alter function app_private.notify_on(uuid,uuid,text)owner to jomcall_jobs;
alter function app_private.follow_up_alert_agent_booked()owner to jomcall_jobs;
alter function app_private.digest_window(date)owner to jomcall_jobs;
alter function app_private.queue_scheduled_mail(text,timestamptz,uuid[])owner to jomcall_jobs;
alter function app_private.member_digest_payload(uuid,text)owner to jomcall_jobs;
alter function app_private.ack_member_digest(uuid,text,boolean)owner to jomcall_jobs;
revoke create on schema app_private from jomcall_jobs;
revoke all on function app_private.follow_up_create(text,uuid,timestamptz,uuid,text)from public;
revoke all on function app_private.notify_on(uuid,uuid,text)from public;
revoke all on function app_private.follow_up_alert_agent_booked()from public;
revoke all on function app_private.digest_window(date)from public;
revoke all on function app_private.queue_scheduled_mail(text,timestamptz,uuid[])from public;
revoke all on function app_private.member_digest_payload(uuid,text)from public;
revoke all on function app_private.ack_member_digest(uuid,text,boolean)from public;
grant execute on function app_private.follow_up_create(text,uuid,timestamptz,uuid,text)to jomcall_app;
grant execute on function app_private.queue_scheduled_mail(text,timestamptz,uuid[]),app_private.member_digest_payload(uuid,text),
 app_private.ack_member_digest(uuid,text,boolean)to jomcall_worker;

-- The engine claims the new kind with the others. Rewritten from the
-- current body; the expected text must be found exactly once.
do $migration$
declare body text;
 old text:=$o$'billing.refusal_notice','follow_up.alert')and$o$;
 new text:=$n$'billing.refusal_notice','follow_up.alert','member.digest')and$n$;
begin
 select pg_get_functiondef('app_private.claim_outbox(text,integer)'::regprocedure) into body;
 if position('member.digest' in body)>0 then return;end if;
 if (length(body)-length(replace(body,old,'')))/length(old)<>1 then raise exception 'claim_outbox: anchor not found once';end if;
 execute replace(body,old,new);
end
$migration$;
