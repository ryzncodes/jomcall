-- Retention for unanswered-question asks, and a tunable catalogue score floor
-- (knowledge core design section 12; backlog group A item 6, 2026-12-03).
--
-- 1. app.knowledge_setting: one service-wide row an operator changes with SQL
--    (as app.setup_read_limit): the catalogue score floor (was 0.3 in code),
--    how long gap asks are kept, and how long lookup scores are kept.
-- 2. app.catalogue_lookup_stat: one row per catalogue lookup with the best
--    score found (also below the floor) and how many rows were returned. No
--    query text, no caller, no contact: only the organization and numbers.
-- 3. app_private.knowledge_lookup reads the floor and records the score.
--    Browser test turns are counted too (the function does not know the
--    channel).
-- 4. app_private.knowledge_retention(): the agent process calls it once an
--    hour. Gap asks older than gap_ask_days are deleted (their question text
--    with them); a gap whose last ask goes is deleted by the existing
--    knowledge_gap_orphan trigger, resolved ones included. An answer saved
--    from a gap is a fact of its own and stays.
-- 5. app_private.catalogue_score_report(days): for the operator, run in the
--    SQL editor; no application role may call it.
-- Re-runnable.

create table if not exists app.knowledge_setting(
 one boolean primary key default true check(one),
 catalogue_floor real not null default 0.3 check(catalogue_floor between 0.05 and 0.95),
 gap_ask_days integer not null default 180 check(gap_ask_days between 30 and 730),
 lookup_stat_days integer not null default 90 check(lookup_stat_days between 7 and 365),
 updated_at timestamptz not null default now());
insert into app.knowledge_setting(one) values(true) on conflict do nothing;
alter table app.knowledge_setting enable row level security;
alter table app.knowledge_setting force row level security;
grant select on app.knowledge_setting to jomcall_agent_jobs;

create table if not exists app.catalogue_lookup_stat(
 id bigint generated always as identity primary key,
 org_id uuid not null references app.organization(id) on delete cascade,
 looked_at timestamptz not null default now(),
 top_score real not null check(top_score between 0 and 1),
 floor real not null,
 returned smallint not null check(returned between 0 and 5));
create index if not exists catalogue_lookup_stat_at on app.catalogue_lookup_stat(looked_at);
create index if not exists catalogue_lookup_stat_org on app.catalogue_lookup_stat(org_id);
alter table app.catalogue_lookup_stat enable row level security;
alter table app.catalogue_lookup_stat force row level security;
grant select, insert, delete on app.catalogue_lookup_stat to jomcall_agent_jobs;

create or replace function app_private.knowledge_lookup(p_org uuid,p_set uuid,p_action text,p_data jsonb)returns jsonb language plpgsql security definer set search_path='' as $$
declare v_code text;v_item text;v_fits text;r jsonb;v_floor real;v_top float8;v_n int;
begin
 if p_action='catalogue' then
  if p_set is null then return '[]';end if;
  v_code=upper(regexp_replace(left(coalesce(p_data->>'code',''),80),'[^[:alnum:]]','','g'));
  v_item=lower(left(coalesce(p_data->>'item',''),200));
  v_fits=lower(left(coalesce(p_data->>'fits',''),200));
  if v_code='' and btrim(v_item)='' and btrim(v_fits)='' then raise exception 'INVALID_TOOL';end if;
  v_floor=coalesce((select s.catalogue_floor from app.knowledge_setting s),0.3);
  with y as(
    select c.ordinal,c.item,c.aliases,c.price_sen,c.stock_note,c.attributes,c.updated_at,
     case when v_code<>'' and v_code=any(c.lookup_keys) then 'code'
          when v_code<>'' and exists(select 1 from unnest(c.lookup_keys)k where extensions.similarity(v_code,k)>=0.5) then 'code'
          else 'trigram' end as match,
     round(greatest(
      case when v_code<>'' and v_code=any(c.lookup_keys) then 1.0 else 0 end,
      case when v_code<>'' then coalesce((select max(extensions.similarity(v_code,k))from unnest(c.lookup_keys)k),0)*0.9 else 0 end,
      case when btrim(v_item)<>'' or btrim(v_fits)<>'' then
       (case when btrim(v_item)<>'' then extensions.word_similarity(v_item,c.search_text) else 0 end+
        case when btrim(v_fits)<>'' then extensions.word_similarity(v_fits,c.search_text) else 0 end)/
       ((btrim(v_item)<>'')::int+(btrim(v_fits)<>'')::int)
      else 0 end)::numeric,3)::float8 as score
    from app.catalogue_set_row c where c.org_id=p_org and c.set_id=p_set),
   x as(select y.* from y where y.score>=v_floor order by y.score desc,y.ordinal limit 5)
  select coalesce((select jsonb_agg(to_jsonb(x) order by x.score desc,x.ordinal) from x),'[]'),
   coalesce((select max(y.score) from y),0),(select count(*) from x)
   into r,v_top,v_n;
  insert into app.catalogue_lookup_stat(org_id,top_score,floor,returned)values(p_org,least(greatest(v_top,0),1),v_floor,v_n);
  return r;
 elsif p_action='units' then
  if coalesce(p_data->>'model','')!~'^[a-z0-9.:/_-]{1,80}$' or jsonb_typeof(p_data->'hashes')<>'array' or jsonb_array_length(p_data->'hashes')>2000 then raise exception 'INVALID_TOOL';end if;
  select coalesce(jsonb_agg(to_jsonb(x) order by x.score desc),'[]') into r from(
   select u.hash,u.source,u.title,u.text,round((1-(u.embedding OPERATOR(extensions.<=>) (p_data->>'vector')::extensions.vector(768)))::numeric,3)::float8 as score
   from app.knowledge_unit u
   where u.org_id=p_org and u.embedding_model=p_data->>'model'
    and(u.hash in(select jsonb_array_elements_text(p_data->'hashes'))
     or u.hash in(select c.unit_hash from app.catalogue_set_row c where c.org_id=p_org and c.set_id=p_set))
   order by u.embedding OPERATOR(extensions.<=>) (p_data->>'vector')::extensions.vector(768) limit 5)x;
  return r;
 end if;
 raise exception 'INVALID_AGENT_OPERATION';
end$$;

-- At most 2,000 asks and 20,000 scores per call; the next hour takes the rest.
create or replace function app_private.knowledge_retention()returns jsonb language plpgsql security definer set search_path='' as $$
declare s app.knowledge_setting;v_asks int;v_stats int;
begin
 select * into s from app.knowledge_setting;
 if not found then return jsonb_build_object('asks',0,'stats',0);end if;
 with x as(select a.id from app.knowledge_gap_ask a where a.asked_at<now()-make_interval(days=>s.gap_ask_days) order by a.asked_at limit 2000)
 delete from app.knowledge_gap_ask a using x where a.id=x.id;
 get diagnostics v_asks=row_count;
 with x as(select t.id from app.catalogue_lookup_stat t where t.looked_at<now()-make_interval(days=>s.lookup_stat_days) order by t.looked_at limit 20000)
 delete from app.catalogue_lookup_stat t using x where t.id=x.id;
 get diagnostics v_stats=row_count;
 return jsonb_build_object('asks',v_asks,'stats',v_stats);
end$$;

-- Operator only: how lookups scored over the last p_days days, in steps of
-- 0.05, with how many returned something. A floor is too high when many
-- lookups score just under it and staff later add the item they asked for;
-- too low when lookups just over it return the wrong item.
create or replace function app_private.catalogue_score_report(p_days int default 30)
returns table(score_from real,score_to real,lookups bigint,returned_any bigint,organizations bigint)
language sql stable security definer set search_path='' as $$
 select (floor(t.top_score*20)/20)::real,((floor(t.top_score*20)+1)/20)::real,count(*),count(*) filter(where t.returned>0),count(distinct t.org_id)
 from app.catalogue_lookup_stat t where t.looked_at>=now()-make_interval(days=>greatest(1,least(p_days,365)))
 group by 1,2 order by 1
$$;

grant create on schema app_private to jomcall_agent_jobs;
alter function app_private.knowledge_lookup(uuid,uuid,text,jsonb) owner to jomcall_agent_jobs;
alter function app_private.knowledge_retention() owner to jomcall_agent_jobs;
alter function app_private.catalogue_score_report(int) owner to jomcall_agent_jobs;
revoke create on schema app_private from jomcall_agent_jobs;
revoke all on function app_private.knowledge_lookup(uuid,uuid,text,jsonb) from public;
revoke all on function app_private.knowledge_retention() from public;
revoke all on function app_private.catalogue_score_report(int) from public;
grant execute on function app_private.knowledge_retention() to jomcall_agent;
