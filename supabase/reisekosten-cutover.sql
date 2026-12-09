-- Run after verifying the backup, provisioning administrators and testing the preview.
-- Coordinate the switchover so the legacy client is no longer in use.
begin;
lock table public.kv_store in access exclusive mode;

insert into public.reisekosten_trips (id, employee_email, data)
select t->>'id',
  case when lower(btrim(t->>'employeeEmail')) ~ '^[^@[:space:]]+@lade-zeit[.]de$'
    then lower(btrim(t->>'employeeEmail')) end,
  t
from public.kv_store k cross join lateral jsonb_array_elements(k.value::jsonb) t
where k.key = 'trips-all';

revoke all on public.kv_store from anon, authenticated;
drop policy if exists "Erlaube Lesen und Schreiben für alle" on public.kv_store;
drop policy if exists "Belege hochladen 1lnm9mj_0" on storage.objects;
drop policy if exists "Belege anzeigen 1lnm9mj_0" on storage.objects;

create policy "Legacy receipts for matched trip owner and administrators" on storage.objects
for select to authenticated using (bucket_id = 'receipts' and (
  public.reisekosten_admin() or exists (
    select 1 from public.reisekosten_trips t
    cross join lateral jsonb_array_elements(t.data->'expenses') e
    where t.employee_email = public.reisekosten_email()
      and name = coalesce(e->>'receiptPath', (e->>'id') || '.jpg')
  )
));
commit;
