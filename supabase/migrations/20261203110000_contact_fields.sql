-- Contact fields, owner-defined fields, duplicates, merge and unmerge
-- (design docs/superpowers/specs/2026-12-03-contact-fields-design.md).
--
-- Adds to app.contact: email, tags, lead status, source, custom values and
-- the merge link. A merged (absorbed) contact stays in the table, hidden from
-- the web role, so a merge can be undone; its phone is cleared so call and
-- WhatsApp lookups (which pick the oldest contact with the number) never land
-- on it. Those lookups are not changed.
--
-- PDPA: merge records, "not the same person" marks and absorbed contacts go
-- with the surviving contact on deletion (on delete cascade). Audit metadata
-- written by merge carries no personal data.
set local lock_timeout='5s';

-- Tags: lower case, trimmed, 1 to 32 characters, no separators.
create function app_private.contact_tags_ok(p text[])returns boolean language sql immutable set search_path='' as $$
 select cardinality(p)<=20 and coalesce((select bool_and(t~'^[^,;\r\n\t]{1,32}$' and t=lower(t) and t=btrim(t)) from unnest(p) t),true)
  and cardinality(p)=(select count(distinct t) from unnest(p) t)
$$;

alter table app.contact
 add column email text check(email is null or(length(email)<=254 and email~'^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$')),
 add column tags text[] not null default '{}' check(app_private.contact_tags_ok(tags)),
 add column lead_status text check(lead_status in('new','follow_up','booked','customer','not_interested')),
 add column source text check(source in('phone','whatsapp','walk_in','referral','social','website','import','other')),
 add column custom jsonb not null default '{}' check(jsonb_typeof(custom)='object' and octet_length(custom::text)<=8192),
 add column merged_into uuid,
 add column merged_at timestamptz,
 add constraint contact_merged_into foreign key(org_id,merged_into)references app.contact(org_id,id)on delete cascade,
 add constraint contact_merged_self check(merged_into is distinct from id),
 add constraint contact_merged_pair check((merged_into is null)=(merged_at is null));
create index contact_merged on app.contact(org_id,merged_into)where merged_into is not null;
create index contact_email on app.contact(org_id,lower(email))where email is not null;
create index contact_tags on app.contact using gin(tags);

-- The web role edits the new fields, never the merge link.
grant update(email,tags,lead_status,source,custom)on app.contact to jomcall_app;

-- Merged contacts are hidden from every member; insert and update cannot set
-- or reach them.
drop policy tenant_read on app.contact;
create policy tenant_read on app.contact for select to jomcall_app using(org_id=nullif(current_setting('app.org_id',true),'')::uuid and app_private.active_role(org_id)is not null and merged_into is null);
drop policy contact_insert on app.contact;
create policy contact_insert on app.contact for insert to jomcall_app with check(org_id=nullif(current_setting('app.org_id',true),'')::uuid and app_private.active_role(org_id)is not null and not deletion_pending and merged_into is null and merged_at is null);
drop policy contact_update on app.contact;
create policy contact_update on app.contact for update to jomcall_app using(org_id=nullif(current_setting('app.org_id',true),'')::uuid and app_private.active_role(org_id)is not null and merged_into is null)with check(org_id=nullif(current_setting('app.org_id',true),'')::uuid and app_private.active_role(org_id)is not null and not deletion_pending and merged_into is null);

-- Owner-defined fields: at most 10 active per workspace. Archived fields keep
-- their values (still exported) and can be restored. No delete, so a PDPA
-- export can always label a stored value.
create table app.contact_field(
 id uuid primary key default gen_random_uuid(),
 org_id uuid not null references app.organization(id)on delete cascade,
 label text not null check(length(label)between 1 and 40 and label=btrim(label)),
 kind text not null check(kind in('text','number','date','choice','yes_no')),
 options text[] not null default '{}' check(cardinality(options)<=20 and(kind='choice' or cardinality(options)=0)),
 position int not null default 0 check(position between 0 and 1000),
 archived boolean not null default false,
 revision int not null default 1,
 created_at timestamptz not null default now(),
 updated_at timestamptz not null default now(),
 unique(org_id,id));
create unique index contact_field_label on app.contact_field(org_id,lower(label))where not archived;
alter table app.contact_field enable row level security;
alter table app.contact_field force row level security;
create policy tenant_read on app.contact_field for select to jomcall_app using(org_id=nullif(current_setting('app.org_id',true),'')::uuid and app_private.active_role(org_id)is not null);
create policy manager_insert on app.contact_field for insert to jomcall_app with check(org_id=nullif(current_setting('app.org_id',true),'')::uuid and app_private.active_role(org_id)in('owner','admin'));
create policy manager_update on app.contact_field for update to jomcall_app using(org_id=nullif(current_setting('app.org_id',true),'')::uuid and app_private.active_role(org_id)in('owner','admin'))with check(org_id=nullif(current_setting('app.org_id',true),'')::uuid and app_private.active_role(org_id)in('owner','admin'));
grant select,insert on app.contact_field to jomcall_app;
grant update(label,options,position,archived,revision,updated_at)on app.contact_field to jomcall_app;

create function app_private.contact_field_limit()returns trigger language plpgsql security definer set search_path='' as $$begin
 if new.archived then return new;end if;
 perform pg_advisory_xact_lock(hashtextextended('contact_field:'||new.org_id::text,0));
 if(select count(*) from app.contact_field where org_id=new.org_id and not archived and id<>new.id)>=10 then raise exception 'FIELD_LIMIT';end if;
 return new;
end$$;
create trigger contact_field_limit before insert or update of archived on app.contact_field for each row execute function app_private.contact_field_limit();
grant create on schema app_private to jomcall_jobs;
alter function app_private.contact_field_limit()owner to jomcall_jobs;
revoke create on schema app_private from jomcall_jobs;
revoke all on function app_private.contact_field_limit()from public;

-- "Not the same person": a pair never suggested again. a < b.
create table app.contact_distinct(
 org_id uuid not null references app.organization(id)on delete cascade,
 a uuid not null,b uuid not null,
 actor_id uuid not null,
 created_at timestamptz not null default now(),
 primary key(org_id,a,b),
 check(a<b),
 foreign key(org_id,a)references app.contact(org_id,id)on delete cascade,
 foreign key(org_id,b)references app.contact(org_id,id)on delete cascade);
create index contact_distinct_b on app.contact_distinct(org_id,b);
alter table app.contact_distinct enable row level security;
alter table app.contact_distinct force row level security;
create policy tenant_read on app.contact_distinct for select to jomcall_app using(org_id=nullif(current_setting('app.org_id',true),'')::uuid and app_private.active_role(org_id)is not null);
create policy actor_insert on app.contact_distinct for insert to jomcall_app with check(org_id=nullif(current_setting('app.org_id',true),'')::uuid and actor_id=nullif(current_setting('app.user_id',true),'')::uuid and app_private.active_role(org_id)is not null);
create policy member_delete on app.contact_distinct for delete to jomcall_app using(org_id=nullif(current_setting('app.org_id',true),'')::uuid and app_private.active_role(org_id)is not null);
grant select,insert,delete on app.contact_distinct to jomcall_app;

-- One merge: which rows moved and which survivor fields were filled, so it
-- can be undone exactly. Holds the absorbed name and number, so it is deleted
-- with either contact.
create table app.contact_merge(
 id uuid primary key default gen_random_uuid(),
 org_id uuid not null references app.organization(id)on delete cascade,
 survivor_id uuid not null,
 absorbed_id uuid not null,
 absorbed_name text not null,
 absorbed_phone text,
 moved jsonb not null,
 filled jsonb not null,
 actor_id uuid not null,
 created_at timestamptz not null default now(),
 undone_at timestamptz,
 undone_by uuid,
 unique(org_id,id),
 check(survivor_id<>absorbed_id),
 foreign key(org_id,survivor_id)references app.contact(org_id,id)on delete cascade,
 foreign key(org_id,absorbed_id)references app.contact(org_id,id)on delete cascade);
create index contact_merge_survivor on app.contact_merge(org_id,survivor_id,created_at desc);
create index contact_merge_absorbed on app.contact_merge(org_id,absorbed_id);
alter table app.contact_merge enable row level security;
alter table app.contact_merge force row level security;
create policy tenant_read on app.contact_merge for select to jomcall_app using(org_id=nullif(current_setting('app.org_id',true),'')::uuid and app_private.active_role(org_id)is not null);
grant select(id,org_id,survivor_id,absorbed_id,absorbed_name,actor_id,created_at,undone_at,undone_by)on app.contact_merge to jomcall_app;

-- The tables whose rows follow a contact on merge. A guard test keeps this
-- list equal to every contact_id column (privacy_job never moves).
create function app_private.contact_merge_tables()returns text[] language sql immutable set search_path='' as $$
 select array['booking','call','consent_record','contact_note','conversation','follow_up','knowledge_gap_ask','test_session','whatsapp_usage_window']
$$;

create function app_private.contact_merge(p_survivor uuid,p_absorbed uuid,p_survivor_revision int,p_absorbed_revision int)returns jsonb language plpgsql security definer set search_path='' as $$
declare v_org uuid:=nullif(current_setting('app.org_id',true),'')::uuid;
 v_user uuid:=nullif(current_setting('app.user_id',true),'')::uuid;
 s app.contact;a app.contact;m app.contact_merge;
 v_moved jsonb:='{}';v_filled jsonb:='{}';v_ids uuid[];t text;
 v_tags text[];v_custom jsonb:='{}';k text;v_note text;
begin
 perform set_config('lock_timeout','3s',true);
 if v_org is null or v_user is null or coalesce(app_private.active_role(v_org),'')not in('owner','admin')then raise exception 'FORBIDDEN';end if;
 if p_survivor is null or p_absorbed is null or p_survivor=p_absorbed then raise exception 'INVALID_MERGE';end if;
 perform 1 from app.contact where org_id=v_org and id in(p_survivor,p_absorbed)order by id for update;
 select * into s from app.contact where org_id=v_org and id=p_survivor;
 select * into a from app.contact where org_id=v_org and id=p_absorbed;
 if s.id is null or a.id is null or s.merged_into is not null or a.merged_into is not null then raise exception 'NOT_FOUND';end if;
 if s.deletion_pending or a.deletion_pending then raise exception 'DELETION_PENDING';end if;
 if s.revision<>p_survivor_revision or a.revision<>p_absorbed_revision then raise exception 'CONFLICT';end if;
 if exists(select 1 from app.privacy_job where org_id=v_org and contact_id in(s.id,a.id)and state='pending')then raise exception 'PRIVACY_PENDING';end if;
 if exists(select 1 from app.call where org_id=v_org and contact_id in(s.id,a.id)and state='active')then raise exception 'CALL_ACTIVE';end if;

 foreach t in array app_private.contact_merge_tables() loop
  if t='whatsapp_usage_window' then
   with u as(update app.whatsapp_usage_window w set contact_id=s.id where w.org_id=v_org and w.contact_id=a.id
     and not exists(select 1 from app.whatsapp_usage_window x where x.org_id=v_org and x.channel_id=w.channel_id and x.contact_id=s.id and x.starts_at=w.starts_at)returning w.id)
    select coalesce(array_agg(id),'{}')into v_ids from u;
  else
   execute format('with u as(update app.%I set contact_id=$1 where org_id=$2 and contact_id=$3 returning id)select coalesce(array_agg(id),''{}'') from u',t)
    into v_ids using s.id,v_org,a.id;
  end if;
  if cardinality(v_ids)>0 then v_moved:=v_moved||jsonb_build_object(t,to_jsonb(v_ids));end if;
 end loop;

 if s.email is null and a.email is not null then s.email:=a.email;v_filled:=v_filled||jsonb_build_object('email',a.email);end if;
 if s.lead_status is null and a.lead_status is not null then s.lead_status:=a.lead_status;v_filled:=v_filled||jsonb_build_object('lead_status',a.lead_status);end if;
 if s.source is null and a.source is not null then s.source:=a.source;v_filled:=v_filled||jsonb_build_object('source',a.source);end if;
 select coalesce(array_agg(x order by o),'{}')into v_tags from(select x,o from unnest(a.tags)with ordinality u(x,o)where not x=any(s.tags))q;
 v_tags:=v_tags[1:greatest(0,20-cardinality(s.tags))];
 if cardinality(v_tags)>0 then s.tags:=s.tags||v_tags;v_filled:=v_filled||jsonb_build_object('tags',to_jsonb(v_tags));end if;
 for k in select jsonb_object_keys(a.custom) loop
  if not s.custom?k then v_custom:=v_custom||jsonb_build_object(k,a.custom->k);end if;
 end loop;
 if v_custom<>'{}' then s.custom:=s.custom||v_custom;v_filled:=v_filled||jsonb_build_object('custom',v_custom);end if;
 if s.phone_e164 is null and a.phone_e164 is not null then s.phone_e164:=a.phone_e164;v_filled:=v_filled||jsonb_build_object('phone',true);end if;
 if a.do_not_contact and not s.do_not_contact then s.do_not_contact:=true;v_filled:=v_filled||jsonb_build_object('do_not_contact',true);end if;

 update app.contact set phone_e164=null,merged_into=s.id,merged_at=now(),revision=revision+1,updated_at=now()where id=a.id;
 update app.contact set email=s.email,lead_status=s.lead_status,source=s.source,tags=s.tags,custom=s.custom,phone_e164=s.phone_e164,
  do_not_contact=s.do_not_contact,revision=revision+1,updated_at=now()where id=s.id returning * into s;
 v_note:='Merged with contact "'||a.name||'".';
 if v_filled?'do_not_contact' then v_note:=v_note||' Do not contact enabled: it was on for the merged contact.';end if;
 insert into app.contact_note(org_id,contact_id,text,actor_id)values(v_org,s.id,left(v_note,5000),v_user);
 insert into app.contact_merge(org_id,survivor_id,absorbed_id,absorbed_name,absorbed_phone,moved,filled,actor_id)
  values(v_org,s.id,a.id,a.name,a.phone_e164,v_moved,v_filled,v_user)returning * into m;
 return jsonb_build_object('mergeId',m.id,'survivorId',s.id,'revision',s.revision);
end$$;

create function app_private.contact_unmerge(p_merge uuid,p_survivor_revision int)returns jsonb language plpgsql security definer set search_path='' as $$
declare v_org uuid:=nullif(current_setting('app.org_id',true),'')::uuid;
 v_user uuid:=nullif(current_setting('app.user_id',true),'')::uuid;
 m app.contact_merge;s app.contact;a app.contact;t text;v_ids uuid[];k text;v_note text;v_tags text[];
begin
 perform set_config('lock_timeout','3s',true);
 if v_org is null or v_user is null or coalesce(app_private.active_role(v_org),'')not in('owner','admin')then raise exception 'FORBIDDEN';end if;
 select * into m from app.contact_merge where org_id=v_org and id=p_merge for update;
 if not found then raise exception 'NOT_FOUND';end if;
 if m.undone_at is not null then raise exception 'CONFLICT';end if;
 perform 1 from app.contact where org_id=v_org and id in(m.survivor_id,m.absorbed_id)order by id for update;
 select * into s from app.contact where org_id=v_org and id=m.survivor_id;
 select * into a from app.contact where org_id=v_org and id=m.absorbed_id;
 if s.id is null or a.id is null or s.merged_into is not null or a.merged_into is distinct from s.id then raise exception 'NOT_FOUND';end if;
 if s.deletion_pending then raise exception 'DELETION_PENDING';end if;
 if s.revision<>p_survivor_revision then raise exception 'CONFLICT';end if;
 if exists(select 1 from app.privacy_job where org_id=v_org and contact_id=s.id and state='pending')then raise exception 'PRIVACY_PENDING';end if;
 if exists(select 1 from app.call where org_id=v_org and contact_id=s.id and state='active')then raise exception 'CALL_ACTIVE';end if;
 if exists(select 1 from app.contact_merge where org_id=v_org and survivor_id=s.id and undone_at is null and(created_at,id)>(m.created_at,m.id))then raise exception 'MERGE_NOT_LATEST';end if;

 for t in select jsonb_object_keys(m.moved) loop
  if not t=any(app_private.contact_merge_tables())then raise exception 'INVALID_MERGE';end if;
  select coalesce(array_agg(x::uuid),'{}')into v_ids from jsonb_array_elements_text(m.moved->t)x;
  execute format('update app.%I set contact_id=$1 where org_id=$2 and contact_id=$3 and id=any($4)',t)using a.id,v_org,s.id,v_ids;
 end loop;

 if m.filled?'email' and s.email is not distinct from m.filled->>'email' then s.email:=null;end if;
 if m.filled?'lead_status' and s.lead_status is not distinct from m.filled->>'lead_status' then s.lead_status:=null;end if;
 if m.filled?'source' and s.source is not distinct from m.filled->>'source' then s.source:=null;end if;
 if m.filled?'tags' then
  select coalesce(array_agg(x order by o),'{}')into v_tags from unnest(s.tags)with ordinality u(x,o)
   where not x in(select jsonb_array_elements_text(m.filled->'tags'));
  s.tags:=v_tags;
 end if;
 if m.filled?'custom' then
  for k in select jsonb_object_keys(m.filled->'custom') loop
   if s.custom->k=m.filled->'custom'->k then s.custom:=s.custom-k;end if;
  end loop;
 end if;
 if m.filled?'phone' and s.phone_e164 is not distinct from m.absorbed_phone then s.phone_e164:=null;end if;

 update app.contact set email=s.email,lead_status=s.lead_status,source=s.source,tags=s.tags,custom=s.custom,phone_e164=s.phone_e164,
  revision=revision+1,updated_at=now()where id=s.id returning * into s;
 update app.contact set merged_into=null,merged_at=null,phone_e164=m.absorbed_phone,revision=revision+1,updated_at=now()where id=a.id;
 v_note:='Merge with contact "'||a.name||'" undone.';
 -- The stricter setting stays: a do-not-contact the merge turned on is not
 -- turned off by the undo.
 if m.filled?'do_not_contact' and s.do_not_contact then v_note:=v_note||' Do not contact stays on; turn it off if it applied only to the other contact.';end if;
 insert into app.contact_note(org_id,contact_id,text,actor_id)values(v_org,s.id,left(v_note,5000),v_user);
 update app.contact_merge set undone_at=now(),undone_by=v_user where id=m.id;
 return jsonb_build_object('mergeId',m.id,'survivorId',s.id,'absorbedId',a.id,'revision',s.revision);
end$$;

-- PDPA export of the contacts merged into one (recursively) and of its merge
-- records, for owners and admins. The web role cannot read merged contacts.
create function app_private.contact_merge_export(p_contact uuid)returns jsonb language plpgsql stable security definer set search_path='' as $$
declare v_org uuid:=nullif(current_setting('app.org_id',true),'')::uuid;r jsonb;begin
 if v_org is null or coalesce(app_private.active_role(v_org),'')not in('owner','admin')then raise exception 'FORBIDDEN';end if;
 with recursive tree as(
  select c.* from app.contact c where c.org_id=v_org and c.merged_into=p_contact
  union all select c.* from app.contact c join tree on c.org_id=v_org and c.merged_into=tree.id)
 select jsonb_build_object(
  'mergedContacts',coalesce((select jsonb_agg(to_jsonb(tree)order by created_at,id)from tree),'[]'),
  'merges',coalesce((select jsonb_agg(jsonb_build_object('id',m.id,'survivor_id',m.survivor_id,'absorbed_id',m.absorbed_id,'absorbed_name',m.absorbed_name,
    'absorbed_phone',m.absorbed_phone,'filled',m.filled,'created_at',m.created_at,'undone_at',m.undone_at)order by m.created_at,m.id)
   from app.contact_merge m where m.org_id=v_org and(m.survivor_id=p_contact or m.absorbed_id=p_contact or m.survivor_id in(select id from tree))),'[]'))
 into r;
 return r;
end$$;

grant select,update(contact_id)on app.booking,app.call,app.consent_record,app.contact_note,app.conversation,app.follow_up,app.knowledge_gap_ask,app.test_session,app.whatsapp_usage_window to jomcall_jobs;
grant select,update(phone_e164,email,lead_status,source,tags,custom,do_not_contact,merged_into,merged_at,revision,updated_at)on app.contact to jomcall_jobs;
grant insert on app.contact_note to jomcall_jobs;
grant select,insert,update(undone_at,undone_by)on app.contact_merge to jomcall_jobs;
grant select on app.privacy_job to jomcall_jobs;
grant create on schema app_private to jomcall_jobs;
alter function app_private.contact_merge(uuid,uuid,int,int)owner to jomcall_jobs;
alter function app_private.contact_unmerge(uuid,int)owner to jomcall_jobs;
alter function app_private.contact_merge_export(uuid)owner to jomcall_jobs;
revoke create on schema app_private from jomcall_jobs;
revoke all on function app_private.contact_merge(uuid,uuid,int,int),app_private.contact_unmerge(uuid,int),app_private.contact_merge_export(uuid)from public;
grant execute on function app_private.contact_merge(uuid,uuid,int,int),app_private.contact_unmerge(uuid,int),app_private.contact_merge_export(uuid)to jomcall_app;
grant select on app.contact_field to jomcall_jobs;
revoke all on function app_private.contact_merge_tables()from public;
grant execute on function app_private.contact_merge_tables()to jomcall_jobs;
-- contact_tags_ok stays executable by every role: it is a check constraint
-- that call and WhatsApp paths run when they create a contact.
