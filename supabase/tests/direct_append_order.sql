-- Both web and iOS send an explicit null position to request an append.
begin;
create or replace function public.request_reminder_push(payload jsonb) returns bigint
language sql as $$ select 1::bigint $$;

insert into auth.users(id) values ('11111111-1111-4111-8111-111111111111'),
  ('22222222-2222-4222-8222-222222222222');
insert into public.reminders(user_id, text, sort_order)
values ('11111111-1111-4111-8111-111111111111', 'First', 8),
       ('11111111-1111-4111-8111-111111111111', 'Maximum', 2147483647),
       ('22222222-2222-4222-8222-222222222222', 'Other owner', 2147483647);

set local role authenticated;
select set_config('request.jwt.claim.sub', '11111111-1111-4111-8111-111111111111', true);

do $$
declare
  owner_id uuid := auth.uid();
  client text;
  appended integer;
begin
  foreach client in array array['web', 'ios'] loop
    -- Independently exercise each direct-create payload at the integer boundary.
    update public.reminders set sort_order = 2147483647 where text = 'Maximum';
    insert into public.reminders(user_id, text, sort_order)
    values (owner_id, client, null) returning sort_order into appended;
    assert appended = 2, 'Direct append must reclaim integer headroom';
    assert (select array_agg(text order by sort_order, created_at, id) =
      array['First', 'Maximum', client] from public.reminders where not is_done);
    delete from public.reminders where text = client;
  end loop;
  insert into public.reminders(user_id, text, sort_order)
  values (owner_id, 'Ordinary', null) returning sort_order into appended;
  assert appended = 2;
  -- Explicit positions and the existing hard capacity are unchanged.
  insert into public.reminders(user_id, text, sort_order)
    select owner_id, 'Fill ' || n, n from generate_series(3, 15) as n;
  update public.reminders set sort_order = 2147483647 where text = 'Maximum';
  begin
    insert into public.reminders(user_id, text, sort_order)
    values (owner_id, 'Over capacity', null);
    raise exception 'Full board accepted a direct addition';
  exception when sqlstate 'P0001' then
    if sqlerrm not like 'You can have at most 16 active reminders.%' then raise; end if;
  end;
  assert (select sort_order = 2147483647 from public.reminders where text = 'Maximum');
  assert (select sort_order = 15 from public.reminders where text = 'Fill 15');
end $$;
reset role;
do $$ begin
  assert (select sort_order = 2147483647 from public.reminders where text = 'Other owner');
end $$;
rollback;
