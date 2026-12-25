-- Disposable database only; fixture changes roll back.
begin;
insert into auth.users(id) values ('11111111-1111-4111-8111-111111111111');
insert into public.reminders(id, user_id, text, sort_order) values
  ('11111111-1111-4111-8111-111111111112', '11111111-1111-4111-8111-111111111111', 'First', 0),
  ('11111111-1111-4111-8111-111111111113', '11111111-1111-4111-8111-111111111111', 'Second', 1),
  ('11111111-1111-4111-8111-111111111114', '11111111-1111-4111-8111-111111111111', 'Third', 2);
update public.user_write_budgets set writes = 100, window_started_at = statement_timestamp() + interval '1 hour'
where user_id = '11111111-1111-4111-8111-111111111111';
set local request.jwt.claim.sub = '11111111-1111-4111-8111-111111111111';
do $$
declare
  requested uuid[] := array['11111111-1111-4111-8111-111111111113', '11111111-1111-4111-8111-111111111112', '11111111-1111-4111-8111-111111111114']::uuid[];
  returned uuid[];
  before_writes integer;
  after_writes integer;
begin
  for attempt in 1..2 loop
    select writes into strict before_writes from public.user_write_budgets
      where user_id = auth.uid();
    set local role authenticated;
    select array_agg(id order by sort_order) into returned from public.reorder_reminders(requested);
    assert returned = requested, 'Swap and replay must return the requested order';
    assert (select array_agg(id order by sort_order) from public.reminders where user_id = auth.uid()) = requested;
    reset role;
    select writes into strict after_writes from public.user_write_budgets
      where user_id = auth.uid();
    assert after_writes - before_writes = case when attempt = 1 then 2 else 0 end,
      format('Reorder attempt %s spent %s writes (expected %s)', attempt,
        after_writes - before_writes, case when attempt = 1 then 2 else 0 end);
  end loop;
end $$;
rollback;
