begin;
alter table public.reisekosten_mail add column summary jsonb;

create function public.reisekosten_queue_monthly_mail(first_month date) returns integer
language plpgsql security definer set search_path = '' as $$
declare
  end_day date := date_trunc('month', now() at time zone 'Europe/Berlin')::date;
  month_day date := (end_day - interval '1 month')::date;
  queued_count integer;
begin
  if first_month is null or first_month > month_day then return 0; end if;
  with submissions as (
    select t.employee_email, t.id, t.data,
      case when pg_input_is_valid(t.data->>'submittedAt', 'timestamp with time zone')
        then (t.data->>'submittedAt')::timestamptz end as submitted
    from public.reisekosten_trips t
    where not t.deleted and t.employee_email is not null
  ), month_trips as (
    select s.employee_email, s.id, s.submitted,
      left(coalesce(s.data->>'destination', 'Reise'), 140) as destination,
      s.data->>'status' as status,
      coalesce((select sum(round((item->>'amount')::numeric, 2))
        from jsonb_array_elements(coalesce(s.data->'perDiemDays', '[]')) item
        where jsonb_typeof(item->'amount') = 'number'), 0) +
      coalesce((select sum(round((item->>'amount')::numeric, 2))
        from jsonb_array_elements(coalesce(s.data->'expenses', '[]')) item
        where jsonb_typeof(item->'amount') = 'number'), 0) as amount
    from submissions s
    where s.submitted >= (month_day::timestamp at time zone 'Europe/Berlin')
      and s.submitted < (end_day::timestamp at time zone 'Europe/Berlin')
  )
  insert into public.reisekosten_mail (trip_id, trip_revision, recipient, summary)
  select 'monthly:' || to_char(month_day, 'YYYY-MM'), 0, p.email,
    jsonb_build_object('month', to_char(month_day, 'YYYY-MM'),
      'total', coalesce(sum(t.amount), 0),
      'trips', coalesce(jsonb_agg(jsonb_build_object('destination', t.destination, 'status', t.status,
        'amount', t.amount, 'date', (t.submitted at time zone 'Europe/Berlin')::date)
        order by t.submitted, t.id) filter (where t.id is not null), '[]'::jsonb))
  from public.reisekosten_profiles p
  left join month_trips t on t.employee_email = p.email
  where p.active and not p.administrator and p.email <> 'reisekosten-admin@lade-zeit.de'
    and exists (select 1 from auth.users u where lower(u.email) = p.email and u.email_confirmed_at is not null)
  group by p.email
  on conflict (trip_id, trip_revision, recipient) do nothing;
  get diagnostics queued_count = row_count;
  return queued_count;
end;
$$;
revoke execute on function public.reisekosten_queue_monthly_mail(date) from public, anon, authenticated;
grant execute on function public.reisekosten_queue_monthly_mail(date) to service_role;
commit;
