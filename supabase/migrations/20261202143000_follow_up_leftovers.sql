-- Follow-up queue leftovers (2026-12-02). Design:
-- docs/superpowers/specs/2026-11-22-follow-up-queue-design.md section 10.
--
-- 1. follow_up_close accepted any booking id. A booking item is now closed
--    as done only with a confirmed booking of the item's own contact in the
--    same organization (BOOKING_MISMATCH otherwise).
-- 2. A call turn that was cut off (cancelled or failed) keeps its proposals
--    as follow-ups, but the agent's later turns see only completed turns, so
--    it could record the same request again: two items. Now, when a later
--    turn of the same call records the same request while the earlier item
--    is still open, the earlier item is moved onto the new proposal (its
--    details become the new ones) instead of a second item being made, and
--    the earlier proposal is marked dismissed. "Same request": a booking
--    for the same resource and start time; a handoff (one per call is
--    enough); a message with the same text after case and spaces are
--    folded. A reworded message still makes a second item.
-- 3. The alert payload carries the item's organization id, so the email
--    link opens the item in its own workspace (?workspace=).
--
-- Every function keeps its signature, owner and grants (create or replace).

-- Replacing the call-turn trigger function waits for live call turns. Give
-- up after 5 seconds rather than queue behind a live call (and stall every
-- query behind this one); run it again when the lines are quiet.
set local lock_timeout='5s';

-- What follow_up_close (owned by jomcall_jobs, which bypasses row-level
-- security but needs the grant) reads of a booking.
grant select(id,org_id,contact_id,status)on app.booking to jomcall_jobs;

create or replace function app_private.follow_up_close(p_id uuid,p_revision int,p_state text,p_booking uuid default null)returns jsonb language plpgsql security definer set search_path='' as $$
declare v_org uuid:=nullif(current_setting('app.org_id',true),'')::uuid;f app.follow_up;begin
 if v_org is null or app_private.active_role(v_org)is null then raise exception 'NOT_FOUND';end if;
 select * into f from app.follow_up where org_id=v_org and id=p_id for update;
 if not found then raise exception 'NOT_FOUND';end if;
 if p_state is null or p_state not in('done','dismissed')then raise exception 'INVALID_STATE';end if;
 if f.revision is distinct from p_revision or f.state<>'open' then raise exception 'CONFLICT';end if;
 if p_booking is not null and(f.kind<>'booking' or p_state<>'done')then raise exception 'INVALID_STATE';end if;
 if f.kind='booking' and p_state='done' and p_booking is null then raise exception 'BOOKING_CONFIRM_REQUIRED';end if;
 -- The booking that closes the item is confirmed and is the item's own
 -- contact's (an item without a contact cannot be closed with a booking).
 if p_booking is not null and not exists(select 1 from app.booking b where b.org_id=v_org and b.id=p_booking
   and b.status='confirmed' and f.contact_id is not null and b.contact_id=f.contact_id)then
  raise exception 'BOOKING_MISMATCH';
 end if;
 update app.follow_up set state=p_state,closed_by=nullif(current_setting('app.user_id',true),'')::uuid,closed_at=now(),booking_id=p_booking,
  revision=revision+1,updated_at=now() where id=f.id returning * into f;
 return to_jsonb(f);
end$$;

-- The same request, for superseding a cut-off turn's item (rule 2 above).
create or replace function app_private.follow_up_same_request(p_kind text,a jsonb,b jsonb)returns boolean language sql immutable set search_path='' as $$
 select case p_kind
  when 'booking' then a->>'resourceId' is not distinct from b->>'resourceId' and a->>'startAt' is not distinct from b->>'startAt'
   and a->>'resourceId' is not null and a->>'startAt' is not null
  when 'handoff' then true
  when 'message' then nullif(lower(regexp_replace(btrim(coalesce(a->>'text','')),'\s+',' ','g')),'')
   =lower(regexp_replace(btrim(coalesce(b->>'text','')),'\s+',' ','g'))
  else false end
$$;

create or replace function app_private.follow_up_from_call_turn()returns trigger language plpgsql security definer set search_path='' as $$
declare p record;v_item uuid;v_old uuid;begin
 for p in select q.id,q.kind,q.details from app.call_proposal q
  where q.org_id=new.org_id and q.turn_id=new.id and not exists(select 1 from app.follow_up f where f.call_proposal_id=q.id)
  order by q.step loop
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
   update app.follow_up set call_proposal_id=p.id,details=p.details,revision=revision+1,updated_at=now()
    where org_id=new.org_id and id=v_item;
   update app.call_proposal set state='dismissed',revision=revision+1 where org_id=new.org_id and id=v_old;
  else
   insert into app.follow_up(org_id,namespace,source,call_id,call_proposal_id,contact_id,kind,details)
   select new.org_id,c.namespace,'call',new.call_id,p.id,c.contact_id,p.kind,p.details
    from app.call c where c.org_id=new.org_id and c.id=new.call_id
   on conflict do nothing;
  end if;
 end loop;
 return null;
end$$;

create or replace function app_private.follow_up_alert_payload(p_outbox uuid,p_namespace text)returns jsonb language plpgsql security definer set search_path='' as $$
declare o app.outbox;a app.follow_up_alert;f app.follow_up;v_email text;begin
 select * into o from app.outbox where id=p_outbox and namespace=p_namespace and kind='follow_up.alert';if not found then return null;end if;
 select * into a from app.follow_up_alert where id=o.resource_id and org_id=o.org_id for update;
 if not found or a.state<>'queued' then return null;end if;
 select * into f from app.follow_up where org_id=a.org_id and id=a.follow_up_id;
 if found and f.state='open'
  and exists(select 1 from app.member m where m.org_id=a.org_id and m.user_id=a.user_id and m.active)
  and(a.reason<>'assigned' or f.assignee_user_id is not distinct from a.user_id)
  and not exists(select 1 from app.contact c where c.org_id=f.org_id and c.id=f.contact_id and c.deletion_pending)then
  v_email=app_private.auth_user_email(a.user_id);
 end if;
 if v_email is null then
  update app.follow_up_alert set state='skipped' where id=a.id;
  return null;
 end if;
 update app.follow_up_alert set attempts=attempts+1 where id=a.id;
 return jsonb_build_object('operationId',o.operation_id,'email',v_email,'reason',a.reason,'kind',f.kind,'source',f.source,
  'createdAt',f.created_at,'followUpId',f.id,'orgId',f.org_id);
end$$;

-- follow_up_same_request is new: owned like the others, callable by none.
grant create on schema app_private to jomcall_jobs;
alter function app_private.follow_up_same_request(text,jsonb,jsonb)owner to jomcall_jobs;
revoke create on schema app_private from jomcall_jobs;
revoke all on function app_private.follow_up_same_request(text,jsonb,jsonb)from public;
