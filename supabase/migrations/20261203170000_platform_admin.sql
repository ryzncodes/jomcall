-- Hosted admin, read only (2026-12-03).
-- Design: docs/superpowers/specs/2026-12-03-hosted-admin-design.md
--
-- Platform operators are not workspace members. An operator is a user with an
-- active row in app.platform_operator (added by the owner with
-- `npm run admin:operator`, never from the web) whose session passed a second
-- factor (aal2) and was signed in less than 12 hours ago. The web also checks
-- JOMCALL_OPERATOR_ALLOW; both must agree.
--
-- Every function here is owned by jomcall_platform, executable by
-- jomcall_app, and starts with app_private.require_operator(). jomcall_platform
-- reads only the columns granted below: never call turns, proposals,
-- summaries, conversation messages, contacts or notes. Caller numbers leave
-- masked. A guard test checks both.

do $$begin
 if not exists(select from pg_roles where rolname='jomcall_platform')then create role jomcall_platform nologin noinherit bypassrls;end if;
end$$;
grant jomcall_platform to postgres;
grant usage on schema app,app_private to jomcall_platform;
grant create on schema app_private to jomcall_platform;

create table app.platform_operator(
 user_id uuid primary key,
 email text not null check(length(email) between 3 and 254),
 added_at timestamptz not null default now(),
 added_by text not null check(length(added_by) between 2 and 100),
 removed_at timestamptz,
 removed_by text check(removed_by is null or length(removed_by) between 2 and 100)
);
alter table app.platform_operator enable row level security;
alter table app.platform_operator force row level security;

create table app.platform_audit(
 id uuid primary key default gen_random_uuid(),
 at timestamptz not null default now(),
 operator_user_id uuid,
 operator text not null check(length(operator) between 2 and 254),
 action text not null check(action ~ '^[a-z][a-z_.]{2,60}$'),
 org_id uuid references app.organization(id) on delete set null,
 target_type text check(target_type is null or target_type ~ '^[a-z_]{2,40}$'),
 target_id uuid,
 metadata jsonb not null default '{}' check(octet_length(metadata::text)<=4096)
);
create index platform_audit_at on app.platform_audit(at desc,id desc);
alter table app.platform_audit enable row level security;
alter table app.platform_audit force row level security;
-- Append only, also for the migration login: a row is never changed or
-- removed (a deleted organization only clears org_id).
create function app_private.platform_audit_frozen() returns trigger language plpgsql set search_path='' as $$begin
 if tg_op='UPDATE' and old.org_id is not null and new.org_id is null
  and (to_jsonb(new)-'org_id')=(to_jsonb(old)-'org_id') then return new; end if;
 raise exception 'PLATFORM_AUDIT_APPEND_ONLY';
end$$;
revoke all on function app_private.platform_audit_frozen() from public;
create trigger platform_audit_frozen before update or delete on app.platform_audit
 for each row execute function app_private.platform_audit_frozen();

-- The session's sign-in time and assurance level, for one session of one
-- user. Run as the migration login, which can read auth.sessions on hosted
-- Supabase (see 20261114220000_hosted_auth_reads.sql). Lists nothing.
create function app_private.auth_session_facts(p_session uuid,p_user uuid)
returns table(aal text,signed_in_at timestamptz)
language sql stable security definer set search_path='' as $$
 select a.aal::text,a.created_at from auth.sessions a
 where p_session is not null and p_user is not null and a.id=p_session and a.user_id=p_user
$$;
revoke all on function app_private.auth_session_facts(uuid,uuid) from public;
grant execute on function app_private.auth_session_facts(uuid,uuid) to jomcall_platform;

-- What jomcall_platform may read. Column lists on purpose: app.call without
-- the snapshot, room, tokens or contact; nothing from turns or messages.
grant select on app.platform_operator to jomcall_platform;
grant select,insert on app.platform_audit to jomcall_platform;
grant select(id,name,business_type,created_at,calls_suspended_at) on app.organization to jomcall_platform;
grant select(org_id,user_id,role,active) on app.member to jomcall_platform;
grant select(org_id,plan_code,pending_plan_code,anchor_date) on app.org_plan to jomcall_platform;
grant select(org_id,plan_code,starts_at,ends_at,fee_sen,included_voice_seconds,phone_numbers,whatsapp_agent,state,grace_until,charged_at) on app.plan_period to jomcall_platform;
grant select(org_id,kind,amount_sen,reason,created_at) on app.wallet_ledger to jomcall_platform;
grant select(id,org_id,e164,label,active,created_at) on app.phone_number to jomcall_platform;
grant select(id,org_id,area,state,created_at,ready_at) on app.phone_number_request to jomcall_platform;
grant select(id,org_id,state,refusal,outcome,caller_e164,started_at,answered_at,ended_at,duration_seconds,usage_state,billed_seconds,billing_check) on app.call to jomcall_platform;
grant select(org_id,starts_at,usage_state) on app.whatsapp_usage_window to jomcall_platform;
grant select(org_id,channel,reason,delivery_state,created_at) on app.billing_notice to jomcall_platform;
grant execute on function app_private.wallet_snapshot(uuid) to jomcall_platform;
grant execute on function app_private.auth_user_email(uuid) to jomcall_platform;

-- Cross-tenant reads by time.
create index if not exists call_started on app.call(started_at desc);

-- +60123456789 -> +6012*****89. Null stays null.
create function app_private.mask_e164(p text) returns text language sql immutable set search_path='' as $$
 select case when p is null then null when length(p)<=7 then repeat('*',length(p))
  else left(p,5)||repeat('*',length(p)-7)||right(p,2) end
$$;
revoke all on function app_private.mask_e164(text) from public;
grant execute on function app_private.mask_e164(text) to jomcall_platform;

-- The caller's own operator state, never raising: whether they are an
-- operator, the session's level, whether it is too old. Says nothing about
-- anyone else. The web uses it to choose between not found, the code
-- screens and the admin.
create function app_private.operator_status() returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_user uuid:=nullif(current_setting('app.user_id',true),'')::uuid;
 v_session uuid:=nullif(current_setting('app.session_id',true),'')::uuid; f record; begin
 if v_user is null or v_session is null
  or not exists(select 1 from app.platform_operator o where o.user_id=v_user and o.removed_at is null)
  then return jsonb_build_object('operator',false); end if;
 select * into f from app_private.auth_session_facts(v_session,v_user);
 if not found then return jsonb_build_object('operator',false); end if;
 return jsonb_build_object('operator',true,'aal',f.aal,
  'reauth',f.signed_in_at < now()-interval '12 hours');
end$$;

-- Raises unless the caller is an operator on a fresh aal2 session. Returns
-- the operator's user id.
create function app_private.require_operator() returns uuid language plpgsql stable security definer set search_path='' as $$
declare s jsonb:=app_private.operator_status(); begin
 if not coalesce((s->>'operator')::boolean,false) then raise exception 'OPERATOR_REQUIRED'; end if;
 if s->>'aal' is distinct from 'aal2' then raise exception 'OPERATOR_MFA_REQUIRED'; end if;
 if (s->>'reauth')::boolean then raise exception 'OPERATOR_REAUTH'; end if;
 return nullif(current_setting('app.user_id',true),'')::uuid;
end$$;

create function app_private.platform_audit_write(p_action text,p_org uuid,p_target_type text,p_target_id uuid,p_metadata jsonb)
returns void language plpgsql security definer set search_path='' as $$
declare v_user uuid:=app_private.require_operator(); begin
 insert into app.platform_audit(operator_user_id,operator,action,org_id,target_type,target_id,metadata)
 values(v_user,(select o.email from app.platform_operator o where o.user_id=v_user),p_action,p_org,p_target_type,p_target_id,coalesce(p_metadata,'{}'));
end$$;

-- One workspace's summary line, shared by the list and the detail.
create function app_private.admin_tenant_line(p_org uuid) returns jsonb language sql stable security definer set search_path='' as $$
 select jsonb_build_object(
  'id',o.id,'name',o.name,'businessType',o.business_type,'createdAt',o.created_at,
  'callsPausedAt',o.calls_suspended_at,
  'plan',p.plan_code,'pendingPlan',p.pending_plan_code,
  'period',(select jsonb_build_object('state',pp.state,'startsAt',pp.starts_at,'endsAt',pp.ends_at,'feeSen',pp.fee_sen,'graceUntil',pp.grace_until)
    from app.plan_period pp where pp.org_id=o.id and pp.starts_at<=now() order by pp.starts_at desc limit 1),
  'wallet',(select jsonb_build_object('balanceSen',(s.w->>'balanceSen')::bigint,'state',s.w->>'state') from (select app_private.wallet_snapshot(o.id) w) s),
  'numbers',coalesce((select jsonb_agg(n.e164 order by n.e164) from app.phone_number n where n.org_id=o.id and n.active),'[]'),
  'numberRequest',(select jsonb_build_object('id',r.id,'area',r.area,'createdAt',r.created_at)
    from app.phone_number_request r where r.org_id=o.id and r.state='open' limit 1),
  'members',(select count(*) from app.member m where m.org_id=o.id and m.active),
  'calls7d',(select count(*) from app.call c where c.org_id=o.id and c.started_at>=now()-interval '7 days'),
  'refused7d',(select count(*) from app.call c where c.org_id=o.id and c.state='refused' and c.started_at>=now()-interval '7 days'))
 from app.organization o left join app.org_plan p on p.org_id=o.id where o.id=p_org
$$;

create function app_private.admin_overview() returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_today timestamptz:=(date_trunc('day',now() at time zone 'Asia/Kuala_Lumpur')) at time zone 'Asia/Kuala_Lumpur'; begin
 perform app_private.require_operator();
 return jsonb_build_object(
  'workspaces',(select count(*) from app.organization),
  'paidPlans',(select count(*) from app.org_plan p where p.plan_code in('starter','growth')),
  'callsPaused',(select count(*) from app.organization o where o.calls_suspended_at is not null),
  'callsToday',(select count(*) from app.call c where c.started_at>=v_today),
  'refusedToday',(select count(*) from app.call c where c.state='refused' and c.started_at>=v_today),
  'openNumberRequests',(select count(*) from app.phone_number_request r where r.state='open'),
  'pendingBills',(select count(*) from app.call c where c.usage_state='pending')
   +(select count(*) from app.whatsapp_usage_window w where w.usage_state='pending'),
  'asOf',now());
end$$;

-- Workspaces, newest first, filtered by part of the name or the exact id.
create function app_private.admin_tenants(p_search text,p_limit integer) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_search text:=nullif(btrim(coalesce(p_search,'')),''); begin
 perform app_private.require_operator();
 if v_search is not null and length(v_search)>100 then raise exception 'INVALID_SEARCH'; end if;
 return coalesce((select jsonb_agg(app_private.admin_tenant_line(x.id) order by x.created_at desc,x.id)
  from (select o.id,o.created_at from app.organization o
   where v_search is null or o.name ilike '%'||replace(replace(replace(v_search,'\','\\'),'%','\%'),'_','\_')||'%'
    or o.id::text=lower(v_search)
   order by o.created_at desc,o.id limit least(greatest(coalesce(p_limit,50),1),200)) x),'[]');
end$$;

-- One workspace in detail. Opening it is audited.
create function app_private.admin_tenant(p_org uuid) returns jsonb language plpgsql security definer set search_path='' as $$
declare v jsonb; begin
 perform app_private.require_operator();
 v:=app_private.admin_tenant_line(p_org);
 if v is null then raise exception 'NOT_FOUND'; end if;
 perform app_private.platform_audit_write('admin.tenant.viewed',p_org,'organization',p_org,'{}');
 return v||jsonb_build_object(
  'owners',coalesce((select jsonb_agg(e.email order by e.email) from (select app_private.auth_user_email(m.user_id) email
    from app.member m where m.org_id=p_org and m.role='owner' and m.active) e where e.email is not null),'[]'),
  'ledger',coalesce((select jsonb_agg(jsonb_build_object('kind',l.kind,'amountSen',l.amount_sen,'reason',l.reason,'at',l.created_at) order by l.created_at desc)
    from (select l.kind,l.amount_sen,l.reason,l.created_at from app.wallet_ledger l where l.org_id=p_org order by l.created_at desc limit 10) l),'[]'),
  'refusals7d',coalesce((select jsonb_object_agg(x.refusal,x.n) from (select c.refusal,count(*) n from app.call c
    where c.org_id=p_org and c.state='refused' and c.started_at>=now()-interval '7 days' group by c.refusal) x),'{}'));
end$$;

create function app_private.admin_numbers() returns jsonb language plpgsql stable security definer set search_path='' as $$begin
 perform app_private.require_operator();
 return jsonb_build_object(
  'numbers',coalesce((select jsonb_agg(jsonb_build_object('id',n.id,'e164',n.e164,'label',n.label,'active',n.active,'createdAt',n.created_at,
     'orgId',n.org_id,'orgName',o.name) order by n.active desc,n.e164) from app.phone_number n join app.organization o on o.id=n.org_id),'[]'),
  'requests',coalesce((select jsonb_agg(jsonb_build_object('id',r.id,'orgId',r.org_id,'orgName',o.name,'area',r.area,'createdAt',r.created_at,
     'plan',p.plan_code) order by r.created_at)
    from app.phone_number_request r join app.organization o on o.id=r.org_id left join app.org_plan p on p.org_id=r.org_id where r.state='open'),'[]'));
end$$;

-- Abuse and health signals over the last p_days (1 to 30) days.
create function app_private.admin_signals(p_days integer) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_since timestamptz; begin
 perform app_private.require_operator();
 if p_days is null or p_days<1 or p_days>30 then raise exception 'INVALID_RANGE'; end if;
 v_since:=now()-make_interval(days=>p_days);
 return jsonb_build_object('days',p_days,
  'refusals',coalesce((select jsonb_agg(jsonb_build_object('reason',x.refusal,'count',x.n,'last24h',x.d) order by x.n desc,x.refusal)
    from (select c.refusal,count(*) n,count(*) filter(where c.started_at>=now()-interval '24 hours') d from app.call c
     where c.state='refused' and c.started_at>=v_since group by c.refusal) x),'[]'),
  'byWorkspace',coalesce((select jsonb_agg(jsonb_build_object('orgId',x.org_id,'orgName',o.name,'count',x.n,'reasons',x.r) order by x.n desc)
    from (select c.org_id,count(*) n,jsonb_agg(distinct c.refusal) r from app.call c
     where c.state='refused' and c.started_at>=v_since group by c.org_id order by count(*) desc limit 10) x
    join app.organization o on o.id=x.org_id),'[]'),
  'callerLimit',coalesce((select jsonb_agg(jsonb_build_object('orgId',x.org_id,'orgName',o.name,'caller',app_private.mask_e164(x.caller_e164),'count',x.n,'lastAt',x.l,'ref',x.ref) order by x.n desc)
    from (select c.org_id,c.caller_e164,count(*) n,max(c.started_at) l,(array_agg(c.id order by c.started_at desc))[1] ref from app.call c
     where c.refusal='CALLER_LIMIT' and c.started_at>=v_since group by c.org_id,c.caller_e164 order by count(*) desc limit 20) x
    join app.organization o on o.id=x.org_id),'[]'),
  'linesBusyByDay',coalesce((select jsonb_agg(jsonb_build_object('day',x.d,'count',x.n) order by x.d)
    from (select (c.started_at at time zone 'Asia/Kuala_Lumpur')::date d,count(*) n from app.call c
     where c.refusal='LINES_BUSY' and c.started_at>=v_since group by 1) x),'[]'),
  'pendingCallBills',(select count(*) from app.call c where c.usage_state='pending'),
  'pendingWhatsappBills',(select count(*) from app.whatsapp_usage_window w where w.usage_state='pending'),
  'billingCheckFailed',(select count(*) from app.call c where c.billing_check='BILLING_CHECK_FAILED' and c.started_at>=v_since),
  'noticesFailed',(select count(*) from app.billing_notice b where b.delivery_state='failed' and b.created_at>=v_since),
  'callsPaused',coalesce((select jsonb_agg(jsonb_build_object('orgId',o.id,'orgName',o.name,'since',o.calls_suspended_at) order by o.calls_suspended_at)
    from app.organization o where o.calls_suspended_at is not null),'[]'));
end$$;

-- One caller's full number, on an operator's request (owner, Q4, 2026-12-03).
-- Called with the id of a call refused for the hourly limit (the `ref` of a
-- callerLimit row), never with a number, so the number never sits in a URL.
-- Every reveal is audited; the audit holds the call id, never the number.
create function app_private.admin_unmask_caller(p_call uuid) returns jsonb language plpgsql volatile security definer set search_path='' as $$
declare v_org uuid; v_caller text; begin
 perform app_private.require_operator();
 select c.org_id,c.caller_e164 into v_org,v_caller from app.call c
  where c.id=p_call and c.refusal='CALLER_LIMIT' and c.caller_e164 is not null;
 if not found then raise exception 'NOT_FOUND'; end if;
 perform app_private.platform_audit_write('admin.signals.caller_unmasked',v_org,'call',p_call,'{}');
 return jsonb_build_object('caller',v_caller);
end$$;

-- Platform usage per Kuala Lumpur day over the last p_days (1 to 90) days.
create function app_private.admin_usage(p_days integer) returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_since timestamptz; begin
 perform app_private.require_operator();
 if p_days is null or p_days<1 or p_days>90 then raise exception 'INVALID_RANGE'; end if;
 v_since:=((date_trunc('day',now() at time zone 'Asia/Kuala_Lumpur')-make_interval(days=>p_days-1)) at time zone 'Asia/Kuala_Lumpur');
 return jsonb_build_object('days',p_days,
  'byDay',coalesce((select jsonb_agg(jsonb_build_object('day',d.day,
     'callsAnswered',coalesce(c.answered,0),'callsRefused',coalesce(c.refused,0),'billedSeconds',coalesce(c.seconds,0),
     'whatsappWindows',coalesce(w.n,0),'planFeesSen',coalesce(l.fees,0),'topupsSen',coalesce(l.topups,0)) order by d.day)
    from (select generate_series((v_since at time zone 'Asia/Kuala_Lumpur')::date,(now() at time zone 'Asia/Kuala_Lumpur')::date,interval '1 day')::date as day) d
    left join (select (x.started_at at time zone 'Asia/Kuala_Lumpur')::date as day,count(*) filter(where x.answered_at is not null) answered,
       count(*) filter(where x.state='refused') refused,sum(coalesce(x.billed_seconds,0)) seconds
      from app.call x where x.started_at>=v_since group by 1) c on c.day=d.day
    left join (select (x.starts_at at time zone 'Asia/Kuala_Lumpur')::date as day,count(*) n
      from app.whatsapp_usage_window x where x.starts_at>=v_since group by 1) w on w.day=d.day
    left join (select (x.created_at at time zone 'Asia/Kuala_Lumpur')::date as day,
       -sum(x.amount_sen) filter(where x.kind='plan_fee') fees,sum(x.amount_sen) filter(where x.kind='topup') topups
      from app.wallet_ledger x where x.created_at>=v_since and x.kind in('plan_fee','topup') group by 1) l on l.day=d.day),'[]'),
  'topWorkspaces',coalesce((select jsonb_agg(jsonb_build_object('orgId',x.org_id,'orgName',o.name,'billedSeconds',x.s,'calls',x.n) order by x.s desc)
    from (select c.org_id,sum(coalesce(c.billed_seconds,0)) s,count(*) n from app.call c
     where c.started_at>=v_since and c.answered_at is not null group by c.org_id order by 2 desc limit 10) x
    join app.organization o on o.id=x.org_id),'[]'));
end$$;

-- The platform audit, newest first, before a point in time.
create function app_private.admin_audit(p_before timestamptz,p_limit integer) returns jsonb language plpgsql stable security definer set search_path='' as $$begin
 perform app_private.require_operator();
 return coalesce((select jsonb_agg(jsonb_build_object('id',a.id,'at',a.at,'operator',a.operator,'action',a.action,
    'orgId',a.org_id,'orgName',o.name,'targetType',a.target_type,'targetId',a.target_id,'metadata',a.metadata) order by a.at desc,a.id desc)
  from (select * from app.platform_audit a where p_before is null or a.at<p_before order by a.at desc,a.id desc
   limit least(greatest(coalesce(p_limit,50),1),200)) a left join app.organization o on o.id=a.org_id),'[]');
end$$;

do $$declare f text; begin
 foreach f in array array[
  'app_private.operator_status()','app_private.require_operator()',
  'app_private.platform_audit_write(text,uuid,text,uuid,jsonb)','app_private.admin_tenant_line(uuid)',
  'app_private.admin_overview()','app_private.admin_tenants(text,integer)','app_private.admin_tenant(uuid)',
  'app_private.admin_numbers()','app_private.admin_signals(integer)','app_private.admin_usage(integer)',
  'app_private.admin_audit(timestamptz,integer)','app_private.admin_unmask_caller(uuid)'] loop
  execute format('alter function %s owner to jomcall_platform',f);
  execute format('revoke all on function %s from public',f);
 end loop;
end$$;
grant execute on function app_private.operator_status(),app_private.admin_overview(),app_private.admin_tenants(text,integer),
 app_private.admin_tenant(uuid),app_private.admin_numbers(),app_private.admin_signals(integer),app_private.admin_usage(integer),
 app_private.admin_audit(timestamptz,integer),app_private.admin_unmask_caller(uuid) to jomcall_app;
revoke create on schema app_private from jomcall_platform;
