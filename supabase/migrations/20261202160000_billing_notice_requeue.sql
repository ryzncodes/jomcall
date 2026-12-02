-- A lost owner billing email is sent again (2026-12-02).
--
-- Billing notices (app.billing_notice: plan and wallet refusals, plan fee
-- emails) reach the engine through the outbox, kind
-- 'billing.refusal_notice'. Until now reconciliation (unsettled_outbox)
-- looked at privacy jobs and invitations only, so a notice whose queue job
-- was lost stayed 'pending' for good and its email was never sent.
--
-- 1. unsettled_outbox also lists a delivered billing notice outbox row
--    whose notice is still pending.
-- 2. fail_terminal_outbox (the job failed or was cancelled at the queue)
--    marks such a notice failed. This is all an engine from before this
--    change does with the new rows, so applying the migration before the
--    engine is rebuilt never sends an email twice.
-- 3. requeue_lost_outbox (new; the job is missing from the queue) puts the
--    outbox row back for claim_outbox with the same operation id, so the
--    email is sent once more under the same Message-ID. It never requeues:
--      - a notice that is no longer pending (sent, failed, skipped);
--      - a phone or WhatsApp refusal notice from an earlier Kuala Lumpur
--        day (marked skipped: that day's refusal has its own email, and the
--        refusal email is not checked again at send time, unlike the plan
--        emails, which billing_notice_payload checks and skips when no
--        longer true);
--      - a row already claimed 5 times (marked failed).
--    For every other outbox kind it does what fail_terminal_outbox does.
-- 4. plan_phone_numbers (new): how many phone numbers the plan in force
--    includes, for any active member. In hosted mode the web refuses to
--    switch a number back on beyond it (NUMBER_LIMIT), so a workspace on a
--    one-number plan cannot hold two active numbers by switching an old one
--    back on after the operator assigned a new one
--    (scripts/hosted/phone-assign.ts applies the same count).
--
-- Re-runnable.

grant create on schema app_private to jomcall_jobs;

create or replace function app_private.unsettled_outbox(p_namespace text,p_after uuid,p_limit int)
returns setof app.outbox language sql security definer set search_path='' as $$
 select o.* from app.outbox o
 left join app.privacy_job j on o.kind='privacy.process' and j.id=o.resource_id and j.org_id=o.org_id
 left join app.invitation i on o.kind='invitation.deliver' and i.id=o.resource_id and i.org_id=o.org_id
 left join app.billing_notice b on o.kind='billing.refusal_notice' and b.id=o.resource_id and b.org_id=o.org_id
 where o.namespace=p_namespace and o.delivered_at is not null
 and (p_after is null or o.id>p_after)
 and (
   (j.state='pending' and j.namespace=p_namespace and not exists(
     select 1 from app.outbox newer where newer.namespace=o.namespace and newer.resource_id=o.resource_id
     and newer.kind=o.kind and (newer.created_at,newer.id)>(o.created_at,o.id)))
   or (i.state='pending' and i.delivery_state='pending' and i.delivery_operation_id=o.operation_id)
   or (b.delivery_state='pending' and b.namespace=p_namespace)
 ) order by o.id limit least(greatest(p_limit,1),20)
$$;

create or replace function app_private.fail_terminal_outbox(p_outbox uuid,p_namespace text)
returns void language plpgsql security definer set search_path='' as $$
declare o app.outbox;j app.privacy_job;begin
 select * into o from app.outbox where id=p_outbox and namespace=p_namespace and delivered_at is not null;
 if not found then return;end if;
 if o.kind='privacy.process' then
   select * into j from app.privacy_job where id=o.resource_id and org_id=o.org_id and namespace=p_namespace for update;
   if not found or j.state<>'pending' then return;end if;
   -- An explicit retry creates a new operation; an old terminal result cannot poison it.
   if exists(select 1 from app.outbox newer where newer.namespace=o.namespace and newer.resource_id=o.resource_id
     and newer.kind=o.kind and (newer.created_at,newer.id)>(o.created_at,o.id))then return;end if;
   update app.privacy_job set state='failed',attempts=greatest(attempts,5),error_code='PROCESSING_FAILED' where id=j.id;
 elsif o.kind='invitation.deliver' then
   perform app_private.ack_invitation(o.id,p_namespace,true);
 elsif o.kind='billing.refusal_notice' then
   perform app_private.ack_billing_notice(o.id,p_namespace,true);
 end if;
end $$;

-- Returns what it did: requeued, skipped, failed or none.
create or replace function app_private.requeue_lost_outbox(p_outbox uuid,p_namespace text)
returns text language plpgsql security definer set search_path='' as $$
declare o app.outbox;b app.billing_notice;begin
 select * into o from app.outbox where id=p_outbox and namespace=p_namespace and delivered_at is not null for update;
 if not found then return 'none';end if;
 if o.kind<>'billing.refusal_notice' then
   perform app_private.fail_terminal_outbox(o.id,p_namespace);
   return 'failed';
 end if;
 select * into b from app.billing_notice where id=o.resource_id and org_id=o.org_id and namespace=p_namespace for update;
 if not found or b.delivery_state<>'pending' then return 'none';end if;
 if o.attempts>=5 then
   update app.billing_notice set delivery_state='failed',delivered_at=now() where id=b.id;
   return 'failed';
 end if;
 if b.channel<>'plan' and b.kl_day<>(now() at time zone 'Asia/Kuala_Lumpur')::date then
   update app.billing_notice set delivery_state='skipped',delivered_at=now() where id=b.id;
   return 'skipped';
 end if;
 update app.outbox set delivered_at=null,lease_until=null where id=o.id;
 return 'requeued';
end $$;

alter function app_private.unsettled_outbox(text,uuid,int) owner to jomcall_jobs;
alter function app_private.fail_terminal_outbox(uuid,text) owner to jomcall_jobs;
alter function app_private.requeue_lost_outbox(uuid,text) owner to jomcall_jobs;
revoke create on schema app_private from jomcall_jobs;
revoke all on function app_private.unsettled_outbox(text,uuid,int),app_private.fail_terminal_outbox(uuid,text),app_private.requeue_lost_outbox(uuid,text) from public;
grant execute on function app_private.unsettled_outbox(text,uuid,int),app_private.fail_terminal_outbox(uuid,text),app_private.requeue_lost_outbox(uuid,text) to jomcall_worker;

-- Owned by the migration login, as plan_has_phone_number is.
create or replace function app_private.plan_phone_numbers(p_org uuid) returns int language plpgsql stable security definer set search_path='' as $$begin
 if app_private.active_role(p_org) is null then raise exception 'NOT_FOUND'; end if;
 return greatest(coalesce((app_private.plan_entitlements(p_org,now())->>'phoneNumbers')::int,0),0);
end$$;
revoke all on function app_private.plan_phone_numbers(uuid) from public;
grant execute on function app_private.plan_phone_numbers(uuid) to jomcall_app;
