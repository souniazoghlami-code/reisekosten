begin;
update public.reisekosten_profiles set administrator = false
where email in ('sonia.zoghlami@lade-zeit.de', 'marvin.beccard@lade-zeit.de');

insert into public.reisekosten_profiles (email, name, administrator)
values ('reisekosten-admin@lade-zeit.de', 'Admin', true);

create or replace function public.reisekosten_before_signup(event jsonb) returns jsonb
language sql stable security definer set search_path = '' as $$
  select case when exists (
    select 1 from public.reisekosten_profiles
    where email = lower(event->'user'->>'email') and active and not administrator
  ) then '{}'::jsonb
  else '{"error":{"http_code":403,"message":"Dieses Firmenkonto ist nicht freigeschaltet."}}'::jsonb end
$$;

create or replace function public.reisekosten_email() returns text
language sql stable security definer set search_path = '' as $$
  select lower(u.email) from auth.users u
  where u.id = auth.uid() and u.email_confirmed_at is not null
    and lower(u.email) = lower(auth.jwt()->>'email')
    and (lower(u.email) <> 'reisekosten-admin@lade-zeit.de'
      or u.raw_app_meta_data->'reisekosten_shared_admin' = 'true'::jsonb)
$$;

create table public.reisekosten_admin_attempts (
  singleton boolean primary key check (singleton),
  window_start timestamptz not null,
  attempts integer not null
);
alter table public.reisekosten_admin_attempts enable row level security;
revoke all on public.reisekosten_admin_attempts from public, anon, authenticated;

create function public.reisekosten_allow_admin_attempt() returns boolean
language sql volatile security definer set search_path = '' as $$
  insert into public.reisekosten_admin_attempts as gate (singleton, window_start, attempts)
  values (true, statement_timestamp(), 1)
  on conflict (singleton) do update set
    window_start = case when gate.window_start <= statement_timestamp() - interval '5 minutes'
      then statement_timestamp() else gate.window_start end,
    attempts = case when gate.window_start <= statement_timestamp() - interval '5 minutes'
      then 1 else least(gate.attempts + 1, 11) end
  returning attempts <= 10
$$;
revoke execute on function public.reisekosten_allow_admin_attempt() from public, anon, authenticated;
grant execute on function public.reisekosten_allow_admin_attempt() to service_role;
commit;
