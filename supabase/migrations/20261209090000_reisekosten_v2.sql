begin;

create table public.reisekosten_profiles (
  email text primary key check (email = lower(email) and email ~ '^[^@[:space:]]+@lade-zeit[.]de$'),
  name text not null check (length(btrim(name)) between 1 and 120),
  administrator boolean not null default false,
  active boolean not null default true
);
insert into public.reisekosten_profiles (email, name, administrator) values
  ('sonia.zoghlami@lade-zeit.de', 'Sonia Zoghlami', true),
  ('marvin.beccard@lade-zeit.de', 'Marvin Beccard', true),
  ('bastian.goerdes@lade-zeit.de', 'Bastian Gördes', false);

create function public.reisekosten_email() returns text
language sql stable security definer set search_path = '' as $$
  select lower(u.email) from auth.users u
  where u.id = auth.uid() and u.email_confirmed_at is not null
    and lower(u.email) = lower(auth.jwt()->>'email')
$$;

create function public.reisekosten_before_signup(event jsonb) returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when exists (
    select 1 from public.reisekosten_profiles
    where email = lower(event->'user'->>'email') and active
  ) then '{}'::jsonb
  else '{"error":{"http_code":403,"message":"Dieses Firmenkonto ist nicht freigeschaltet."}}'::jsonb end
$$;
revoke execute on function public.reisekosten_before_signup(jsonb) from public, anon, authenticated;
grant execute on function public.reisekosten_before_signup(jsonb) to supabase_auth_admin;

create function public.reisekosten_admin() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.reisekosten_profiles
    where email = public.reisekosten_email() and active and administrator)
$$;

create function public.reisekosten_active() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.reisekosten_profiles
    where email = public.reisekosten_email() and active)
$$;

create table public.reisekosten_trips (
  id text primary key,
  employee_email text,
  revision integer not null default 1,
  data jsonb not null,
  deleted boolean not null default false,
  check (id = data->>'id')
);
create index reisekosten_trips_email on public.reisekosten_trips(employee_email);

alter table public.reisekosten_profiles enable row level security;
alter table public.reisekosten_trips enable row level security;
revoke all on public.reisekosten_profiles, public.reisekosten_trips from anon, authenticated;
grant select on public.reisekosten_profiles, public.reisekosten_trips to authenticated;

create policy "Profiles for self and administrators" on public.reisekosten_profiles
for select to authenticated using (public.reisekosten_admin() or (active and email = public.reisekosten_email()));

create policy "Trips for owner and administrators" on public.reisekosten_trips
for select to authenticated using (
  not deleted and (public.reisekosten_admin() or
  (public.reisekosten_active() and employee_email = public.reisekosten_email()))
);

create function public.reisekosten_add_employee(employee_email text, employee_name text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if not public.reisekosten_admin() then raise exception 'Administrator required'; end if;
  insert into public.reisekosten_profiles (email, name)
  values (lower(btrim(employee_email)), btrim(employee_name));
end;
$$;

create function public.reisekosten_save(changes jsonb) returns void
language plpgsql security definer set search_path = '' as $$
declare
  change jsonb;
  next_data jsonb;
  old_row public.reisekosten_trips%rowtype;
  actor public.reisekosten_profiles%rowtype;
  trip_id text;
  next_status text;
  old_status text;
begin
  select * into actor from public.reisekosten_profiles
    where email = public.reisekosten_email() and active;
  if not found then raise exception 'Account is not enabled'; end if;
  if jsonb_typeof(changes) <> 'array' or jsonb_array_length(changes) > 500 then
    raise exception 'Invalid changes';
  end if;
  for change in select value from jsonb_array_elements(changes) order by value->>'id' loop
    trip_id := change->>'id';
    select * into old_row from public.reisekosten_trips where id = trip_id for update;
    if found and (old_row.deleted or (not actor.administrator and old_row.employee_email is distinct from actor.email)) then
      raise exception 'Trip is unavailable';
    end if;
    if old_row.revision is distinct from (change->>'revision')::integer then
      raise exception 'The trip has changed. Reload and retry.' using errcode = '40001';
    end if;
    next_data := change->'data';
    old_status := old_row.data->>'status';
    if next_data is null or next_data = 'null'::jsonb then
      if old_row.id is null or not (
        (old_row.employee_email = actor.email and old_status in ('draft', 'rejected')) or
        (actor.administrator and lower(concat_ws(' ', old_row.data->>'employee', old_row.data->>'destination', old_row.data->>'purpose')) like '%test%')
      ) then raise exception 'Trip cannot be deleted'; end if;
      update public.reisekosten_trips set deleted = true, revision = revision + 1 where id = trip_id;
      continue;
    end if;
    next_status := next_data->>'status';
    if jsonb_typeof(next_data) <> 'object' or next_status is null or
      next_status not in ('draft', 'pending', 'rejected', 'approved') then
      raise exception 'Invalid trip data';
    end if;
    if exists (
      select 1 from jsonb_array_elements(coalesce(next_data->'expenses','[]'::jsonb)) e
      where (e->>'hasReceipt')::boolean is true and not exists (
        select 1 from jsonb_array_elements(coalesce(old_row.data->'expenses','[]'::jsonb)) prior
        where prior->>'id' = e->>'id'
          and prior->>'receiptPath' is not distinct from e->>'receiptPath'
          and (prior->>'hasReceipt')::boolean is true
      ) and not exists (
        select 1 from storage.objects o where bucket_id = 'reisekosten-belege'
          and o.name = e->>'receiptPath' and (storage.foldername(o.name))[1] = auth.uid()::text
      )
    ) then raise exception 'Receipt is unavailable'; end if;
    if old_row.id is null then
      if next_status <> 'draft' then raise exception 'New trips must be drafts'; end if;
      next_data := (next_data - array['reviewHistory','reviewedAt','reviewedBy','payrollStatus','payrollMonth','payrollSubmittedAt','payrollStatusChangedAt']) ||
        jsonb_build_object('id', trip_id, 'employee', actor.name, 'employeeEmail', actor.email);
      insert into public.reisekosten_trips (id, employee_email, data)
      values (trip_id, actor.email, next_data);
    else
      if not actor.administrator then
        if next_data - 'employeeFeedbackSeen' = old_row.data - 'employeeFeedbackSeen' then
          null;
        elsif old_status not in ('draft','rejected') or
          (next_status <> old_status and next_status <> 'pending') or
          next_data - array['destination','purpose','startDate','startTime','endDate','endTime','perDiemDays','expenses','status','submittedAt','employeeConfirmedAt','employeeConfirmedBy','adminNote']
          <> old_row.data - array['destination','purpose','startDate','startTime','endDate','endTime','perDiemDays','expenses','status','submittedAt','employeeConfirmedAt','employeeConfirmedBy','adminNote'] then
          raise exception 'Trip cannot be modified';
        end if;
      end if;
      next_data := next_data || jsonb_build_object('id', trip_id, 'employee', old_row.data->'employee', 'employeeEmail', old_row.data->'employeeEmail');
      update public.reisekosten_trips set data = next_data, revision = revision + 1 where id = trip_id;
    end if;
  end loop;
end;
$$;

revoke execute on function public.reisekosten_email(), public.reisekosten_admin(), public.reisekosten_active(),
  public.reisekosten_save(jsonb), public.reisekosten_add_employee(text, text) from public, anon;
grant execute on function public.reisekosten_email(), public.reisekosten_admin(), public.reisekosten_active(),
  public.reisekosten_save(jsonb), public.reisekosten_add_employee(text, text) to authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('reisekosten-belege', 'reisekosten-belege', false, 20971520, array['image/jpeg', 'application/pdf']);

create policy "V2 receipt upload by owner" on storage.objects for insert to authenticated
with check (bucket_id = 'reisekosten-belege' and public.reisekosten_active()
  and (storage.foldername(name))[1] = (select auth.uid()::text));

create policy "V2 receipt read by owner or administrator" on storage.objects for select to authenticated
using (bucket_id = 'reisekosten-belege' and (public.reisekosten_admin() or
  (public.reisekosten_active() and (storage.foldername(name))[1] = (select auth.uid()::text))));

commit;
