-- Bookings made directly from real phone calls (design:
-- docs/superpowers/specs/2026-12-03-bookings-from-calls-design.md).
--
-- A booking resource may let the agent book free times itself
-- (`agent_books`, off by default). On a real phone call, when the read-back
-- check passes, agent_call('record') tries to confirm the booking in the same
-- transaction (app_private.agent_book_from_call). The result is one of:
--   booked     a confirmed app.booking (source 'phone_agent') linked to the
--              proposal, which is stored already 'done';
--   taken      the slot was just taken: nothing is recorded (slot_taken);
--   proposal   any other reason (switch off, no contact, closed, lock wait):
--              a plain proposal for staff, exactly as before.
-- A booking from a turn the caller talked over or that was cancelled is
-- cancelled with the turn's proposals. The follow-up item of a booked
-- proposal is created 'done' with its booking, so it never offers Confirm.

set local lock_timeout='5s';

-- 1. Data -------------------------------------------------------------------

alter table app.booking_resource add column agent_books boolean not null default false;
grant update(agent_books)on app.booking_resource to jomcall_app;

alter table app.booking drop constraint booking_source_check;
alter table app.booking add constraint booking_source_check check(source in('staff','reviewed_test','phone_agent'));
alter table app.booking alter column creator_id drop not null;
alter table app.booking add constraint booking_creator_required check(creator_id is not null or source='phone_agent');
alter table app.booking add column call_id uuid;
alter table app.booking add constraint booking_call_fkey foreign key(org_id,call_id)references app.call(org_id,id)on delete set null(call_id);
create index booking_call on app.booking(org_id,call_id)where call_id is not null;

alter table app.call_proposal add column booking_id uuid;
alter table app.call_proposal add constraint call_proposal_booking_fkey foreign key(org_id,booking_id)references app.booking(org_id,id)on delete set null(booking_id);
create unique index call_proposal_booking on app.call_proposal(booking_id)where booking_id is not null;

alter table app.call drop constraint call_outcome_check;
alter table app.call add constraint call_outcome_check check(outcome is null or outcome in('answered','booked','booking_proposed','message','handoff','transferred','transfer_failed','refused','abandoned'));

-- What agent_book_from_call (owned by jomcall_agent_jobs, which bypasses
-- row-level security but needs grants) reads and writes. update(id) only
-- allows the row locks.
grant select,insert on app.booking to jomcall_agent_jobs;
grant update(status,revision)on app.booking to jomcall_agent_jobs;
grant select on app.booking_resource,app.location,app.location_schedule to jomcall_agent_jobs;
grant update(id)on app.booking_resource,app.location to jomcall_agent_jobs;
grant select(id,org_id,deletion_pending)on app.contact to jomcall_agent_jobs;
grant insert on app.audit_log to jomcall_agent_jobs;
-- The web role reads the link from a booking to its call.
grant select(call_id)on app.booking to jomcall_app;

-- 2. Open hours, as packages/domain/src/booking/availability.ts withinHours --

create function app_private.booking_within_hours(p_start timestamptz,p_end timestamptz,p_weekdays jsonb,p_closures jsonb)
returns boolean language plpgsql immutable set search_path='' as $$
declare v_day date;v_mid timestamptz;v_wd int;x jsonb;s int;e int;cs int:=null;ce int:=null;begin
 v_day=(p_start at time zone 'Asia/Kuala_Lumpur')::date;
 if exists(select 1 from jsonb_array_elements(coalesce(p_closures,'[]'))c where c->>'date'=to_char(v_day,'YYYY-MM-DD'))then return false;end if;
 v_mid=v_day::timestamp at time zone 'Asia/Kuala_Lumpur';
 v_wd=extract(isodow from v_day)::int-1;
 -- Adjacent intervals are one continuous open interval.
 for x in select y from jsonb_array_elements(coalesce(p_weekdays->v_wd,'[]'))y loop
  s=split_part(x->>'start',':',1)::int*60+split_part(x->>'start',':',2)::int;
  e=split_part(x->>'end',':',1)::int*60+split_part(x->>'end',':',2)::int;
  if ce is not null and ce=s then ce=e;
  else
   if cs is not null and p_start>=v_mid+cs*interval '1 minute' and p_end<=v_mid+ce*interval '1 minute' then return true;end if;
   cs=s;ce=e;
  end if;
 end loop;
 return cs is not null and p_start>=v_mid+cs*interval '1 minute' and p_end<=v_mid+ce*interval '1 minute';
end$$;
revoke all on function app_private.booking_within_hours(timestamptz,timestamptz,jsonb,jsonb)from public;
grant execute on function app_private.booking_within_hours(timestamptz,timestamptz,jsonb,jsonb)to jomcall_agent_jobs;

-- 3. The agent's booking step -------------------------------------------------

grant create on schema app_private to jomcall_agent_jobs;

-- Called by agent_call('record') after the read-back passed, inside its
-- transaction (the call row and the caller's contact are already locked).
-- Never raises: every failure is a plain proposal, except a clash ('taken').
create function app_private.agent_book_from_call(p_org uuid,p_call uuid,p_details jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare c app.call;res app.booking_resource;sch app.location_schedule;b app.booking;
 v_start timestamptz;v_end timestamptz;v_title text;v_lock text;begin
 select * into c from app.call where org_id=p_org and id=p_call;
 if not found or c.state<>'active' then return jsonb_build_object('status','proposal','reason','CALL');end if;
 if c.contact_id is null then return jsonb_build_object('status','proposal','reason','NO_CONTACT');end if;
 if exists(select 1 from app.contact k where k.org_id=p_org and k.id=c.contact_id and k.deletion_pending)then
  return jsonb_build_object('status','proposal','reason','CONTACT_DELETION_PENDING');
 end if;
 begin
  v_start=(p_details->>'startAt')::timestamptz;
 exception when others then return jsonb_build_object('status','proposal','reason','INVALID_BOOKING_TIME');end;
 if p_details->>'resourceId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
  return jsonb_build_object('status','proposal','reason','NOT_FOUND');
 end if;
 select * into res from app.booking_resource r where r.org_id=p_org and r.id=(p_details->>'resourceId')::uuid;
 if not found or res.location_id<>c.location_id then return jsonb_build_object('status','proposal','reason','NOT_FOUND');end if;
 if not res.agent_books then return jsonb_build_object('status','proposal','reason','AGENT_BOOKING_OFF');end if;

 -- Lock order as for staff bookings: contact (already, by agent_call), then
 -- location and resource, then the clash check. A short lock wait: a staff
 -- transaction holding the resource never stalls the caller.
 v_lock=current_setting('lock_timeout');
 perform set_config('lock_timeout','1500ms',true);
 begin
  perform 1 from app.location l where l.org_id=p_org and l.id=res.location_id and l.archived_at is null for update;
  if not found then
   perform set_config('lock_timeout',v_lock,true);
   return jsonb_build_object('status','proposal','reason','NOT_FOUND');
  end if;
  select * into res from app.booking_resource r where r.org_id=p_org and r.id=res.id for update;
 exception when lock_not_available then
  perform set_config('lock_timeout',v_lock,true);
  return jsonb_build_object('status','proposal','reason','LOCK_TIMEOUT');
 end;
 perform set_config('lock_timeout',v_lock,true);
 -- Checked again after the locks.
 if not res.active then return jsonb_build_object('status','proposal','reason','RESOURCE_INACTIVE');end if;
 if not res.agent_books then return jsonb_build_object('status','proposal','reason','AGENT_BOOKING_OFF');end if;

 -- Time rules of validTime (packages/domain/src/booking/commands.ts).
 if extract(epoch from v_start)::bigint%900<>0 or v_start<now()+interval '15 minutes' or v_start>now()+interval '90 days' then
  return jsonb_build_object('status','proposal','reason','INVALID_BOOKING_TIME');
 end if;
 v_end=v_start+res.duration_minutes*interval '1 minute';
 select * into sch from app.location_schedule s where s.org_id=p_org and s.location_id=res.location_id;
 if not found or sch.timezone<>'Asia/Kuala_Lumpur' or not app_private.booking_within_hours(v_start,v_end,sch.weekdays,sch.closures)then
  return jsonb_build_object('status','proposal','reason','OUTSIDE_OPEN_HOURS');
 end if;
 if exists(select 1 from app.booking x where x.org_id=p_org and x.resource_id=res.id and x.status='confirmed' and x.start_at<v_end and x.end_at>v_start)then
  return jsonb_build_object('status','taken');
 end if;
 v_title=left(btrim(coalesce(p_details->>'title','')),120);
 if v_title='' then v_title=left(res.name,120);end if;
 begin
  insert into app.booking(org_id,contact_id,resource_id,location_id,title,start_at,end_at,timezone,status,source,creator_id,call_id)
  values(p_org,c.contact_id,res.id,res.location_id,v_title,v_start,v_end,'Asia/Kuala_Lumpur','confirmed','phone_agent',null,c.id)returning * into b;
 exception when exclusion_violation then return jsonb_build_object('status','taken');end;
 insert into app.audit_log(org_id,actor_id,action,target_type,target_id,metadata)
 values(p_org,null,'booking.agent_confirmed','booking',b.id,jsonb_build_object('callId',c.id));
 -- Times in Kuala Lumpur, as the agent reads them out.
 return jsonb_build_object('status','booked','id',b.id,'title',b.title,
  'startAt',to_char(b.start_at at time zone 'Asia/Kuala_Lumpur','YYYY-MM-DD"T"HH24:MI:SS"+08:00"'),
  'endAt',to_char(b.end_at at time zone 'Asia/Kuala_Lumpur','YYYY-MM-DD"T"HH24:MI:SS"+08:00"'));
end$$;
alter function app_private.agent_book_from_call(uuid,uuid,jsonb)owner to jomcall_agent_jobs;
revoke all on function app_private.agent_book_from_call(uuid,uuid,jsonb)from public;

-- A booking the caller never heard confirmed (the turn was talked over or
-- cancelled) does not stand: cancel it with the turn's proposals.
create function app_private.agent_withdraw_bookings(p_org uuid,p_turn uuid)
returns void language plpgsql security definer set search_path='' as $$
declare v uuid;begin
 for v in select q.booking_id from app.call_proposal q where q.org_id=p_org and q.turn_id=p_turn and q.booking_id is not null loop
  update app.booking set status='cancelled',revision=revision+1 where org_id=p_org and id=v and status='confirmed';
  if found then
   insert into app.audit_log(org_id,actor_id,action,target_type,target_id,metadata)values(p_org,null,'booking.agent_withdrawn','booking',v,'{}');
  end if;
 end loop;
end$$;
alter function app_private.agent_withdraw_bookings(uuid,uuid)owner to jomcall_agent_jobs;
revoke all on function app_private.agent_withdraw_bookings(uuid,uuid)from public;

-- 4. agent_call: patched by text substitution of its current body ------------

do $migration$
declare body text;hits int;i int;
 olds text[]:=array[
  -- 1. After the read-back passed: try to book.
  $o$    update app.call set pending_readback=null,pending_readback_turn=null where id=c.id;
   else$o$,
  -- 2. The proposal carries its booking; a booked proposal is already done.
  $o$   insert into app.call_proposal(org_id,call_id,turn_id,step,kind,details)values(c.org_id,c.id,t.id,v_step,r->'proposal'->>'kind',r->'proposal'->'details')returning * into p;
   r=jsonb_build_object('kind','proposal','proposal',jsonb_build_object('id',p.id,'kind',p.kind,'details',p.details,'state',p.state));$o$,
  -- 3. turn_begin: a talked-over turn's bookings are withdrawn.
  $o$   delete from app.call_proposal where org_id=c.org_id and turn_id=old.id;$o$,
  -- 4. turn_cancel: the same.
  $o$  delete from app.call_proposal where org_id=c.org_id and turn_id=t.id;$o$,
  -- 5. call_end: a call that booked says so.
  $o$    when exists(select 1 from app.call_proposal q where q.org_id=c.org_id and q.call_id=c.id and q.kind='booking')then 'booking_proposed'$o$];
 news text[]:=array[
  $n$    update app.call set pending_readback=null,pending_readback_turn=null where id=c.id;
    r=r||jsonb_build_object('booking',app_private.agent_book_from_call(c.org_id,c.id,r->'proposal'->'details'));
    if r->'booking'->>'status'='taken' then r=jsonb_build_object('kind','slot_taken','details',r->'proposal'->'details');end if;
   else$n$,
  $n$   insert into app.call_proposal(org_id,call_id,turn_id,step,kind,details,booking_id,state)values(c.org_id,c.id,t.id,v_step,r->'proposal'->>'kind',r->'proposal'->'details',
    case when r->'booking'->>'status'='booked' then(r->'booking'->>'id')::uuid end,case when r->'booking'->>'status'='booked' then 'done' else 'pending' end)returning * into p;
   if p.booking_id is not null then
    r=jsonb_build_object('kind','booked','booking',jsonb_build_object('id',p.booking_id,'resourceId',r->'proposal'->'details'->>'resourceId','startAt',r->'booking'->>'startAt','endAt',r->'booking'->>'endAt','title',r->'booking'->>'title'));
   else
    r=jsonb_build_object('kind','proposal','proposal',jsonb_build_object('id',p.id,'kind',p.kind,'details',p.details,'state',p.state));
   end if;$n$,
  $n$   perform app_private.agent_withdraw_bookings(c.org_id,old.id);
   delete from app.call_proposal where org_id=c.org_id and turn_id=old.id;$n$,
  $n$  perform app_private.agent_withdraw_bookings(c.org_id,t.id);
  delete from app.call_proposal where org_id=c.org_id and turn_id=t.id;$n$,
  $n$    when exists(select 1 from app.call_proposal q join app.booking b on b.org_id=q.org_id and b.id=q.booking_id where q.org_id=c.org_id and q.call_id=c.id and b.status='confirmed')then 'booked'
    when exists(select 1 from app.call_proposal q where q.org_id=c.org_id and q.call_id=c.id and q.kind='booking')then 'booking_proposed'$n$];
begin
 select pg_get_functiondef('app_private.agent_call(text,text,uuid,text,uuid,uuid,jsonb)'::regprocedure) into body;
 if position('app_private.agent_book_from_call' in body)>0 then return;end if;
 for i in 1..array_length(olds,1) loop
  hits=(length(body)-length(replace(body,olds[i],'')))/length(olds[i]);
  if hits<>1 then raise exception 'agent_call: anchor % found % times',i,hits;end if;
  body=replace(body,olds[i],news[i]);
 end loop;
 execute body;
end
$migration$;
grant execute on function app_private.agent_book_from_call(uuid,uuid,jsonb),app_private.agent_withdraw_bookings(uuid,uuid)to jomcall_agent_jobs;
revoke create on schema app_private from jomcall_agent_jobs;

-- 5. Follow-up item of a booked proposal: created done, with its booking.
-- Body of 20261202143000_follow_up_leftovers.sql plus the booked case (the
-- follow-up workstream's function; flagged in the pull request). The item
-- carries booking_id with no closed_by, which the follow-up alerts use for
-- the agent-booked email (owner decision 2026-12-03, built by that workstream).

create or replace function app_private.follow_up_from_call_turn()returns trigger language plpgsql security definer set search_path='' as $$
declare p record;v_item uuid;v_old uuid;v_booked uuid;begin
 for p in select q.id,q.kind,q.details,q.booking_id from app.call_proposal q
  where q.org_id=new.org_id and q.turn_id=new.id and not exists(select 1 from app.follow_up f where f.call_proposal_id=q.id)
  order by q.step loop
  -- A booking the agent confirmed (and that still stands) closes the item.
  v_booked=null;
  if p.booking_id is not null then
   select b.id into v_booked from app.booking b where b.org_id=new.org_id and b.id=p.booking_id and b.status='confirmed';
  end if;
  -- An open item of this call from an earlier cut-off turn with the same
  -- request: move it onto this proposal (no new item, no new email).
  v_item=null;v_old=null;
  select f.id,o.id into v_item,v_old
   from app.follow_up f
   join app.call_proposal o on o.org_id=f.org_id and o.id=f.call_proposal_id
   join app.call_turn t on t.org_id=o.org_id and t.id=o.turn_id
   where f.org_id=new.org_id and f.call_id=new.call_id and f.state='open' and f.kind=p.kind
    and o.turn_id<>new.id and t.state in('cancelled','failed')
    and app_private.follow_up_same_request(p.kind,o.details,p.details)
   order by f.created_at,f.id limit 1
   for update of f;
  if v_item is not null then
   update app.follow_up set call_proposal_id=p.id,details=p.details,revision=revision+1,updated_at=now(),
    state=case when v_booked is not null then 'done' else state end,
    booking_id=coalesce(v_booked,booking_id),
    closed_at=case when v_booked is not null then now() else closed_at end
    where org_id=new.org_id and id=v_item;
   update app.call_proposal set state='dismissed',revision=revision+1 where org_id=new.org_id and id=v_old;
  else
   insert into app.follow_up(org_id,namespace,source,call_id,call_proposal_id,contact_id,kind,details,state,booking_id,closed_at)
   select new.org_id,c.namespace,'call',new.call_id,p.id,c.contact_id,p.kind,p.details,
    case when v_booked is not null then 'done' else 'open' end,v_booked,case when v_booked is not null then now() end
    from app.call c where c.org_id=new.org_id and c.id=new.call_id
   on conflict do nothing;
  end if;
 end loop;
 return null;
end$$;

-- 6. Call summaries: a call the agent booked counts like a booking request
-- when deciding whether one completed turn is enough.
do $migration$
declare body text;hits int;
 old constant text=$o$'message','booking_proposed'))then$o$;
 new constant text=$n$'message','booking_proposed','booked'))then$n$;
begin
 select pg_get_functiondef('app_private.call_summary(text,text,uuid,uuid,jsonb)'::regprocedure) into body;
 if position(new in body)>0 then return;end if;
 hits=(length(body)-length(replace(body,old,'')))/length(old);
 if hits<>1 then raise exception 'call_summary: expected one outcome list, found %',hits;end if;
 execute replace(body,old,new);
end
$migration$;
