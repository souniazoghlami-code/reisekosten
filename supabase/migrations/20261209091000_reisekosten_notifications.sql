begin;
create table public.reisekosten_mail (
  id bigint generated always as identity primary key,
  trip_id text not null,
  trip_revision integer not null,
  recipient text not null,
  created_at timestamptz not null default now(),
  next_attempt_at timestamptz not null default now(),
  delivered_at timestamptz,
  attempts integer not null default 0,
  unique (trip_id, trip_revision, recipient)
);

alter table public.reisekosten_mail enable row level security;
revoke all on public.reisekosten_mail from anon, authenticated;
grant select, update on public.reisekosten_mail to service_role;
create index reisekosten_mail_pending_idx on public.reisekosten_mail (next_attempt_at, id) where delivered_at is null;

create function public.reisekosten_queue_mail() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.data->>'status' is distinct from 'pending' and new.data->>'status' = 'pending'
      and new.employee_email is not null then
    insert into public.reisekosten_mail (trip_id, trip_revision, recipient)
    select new.id, new.revision, recipient
    from (values (new.employee_email), ('sonia.zoghlami@lade-zeit.de')) addresses(recipient)
    on conflict do nothing;
  end if;
  return new;
end;
$$;
revoke execute on function public.reisekosten_queue_mail() from public, anon, authenticated;
create trigger reisekosten_submission_confirmation after update of data on public.reisekosten_trips
for each row execute function public.reisekosten_queue_mail();

create function public.reisekosten_claim_mail() returns setof public.reisekosten_mail
language sql security definer set search_path = '' as $$
  update public.reisekosten_mail q set
    attempts = q.attempts + 1,
    next_attempt_at = now() + interval '15 minutes' * least(16, 1 + q.attempts)
  where id in (
    select id from public.reisekosten_mail
    where delivered_at is null and next_attempt_at <= now() and attempts < 8
    order by next_attempt_at, id
    limit 25 for update skip locked
  )
  returning q.*;
$$;
revoke execute on function public.reisekosten_claim_mail() from public, anon, authenticated;
grant execute on function public.reisekosten_claim_mail() to service_role;
commit;
