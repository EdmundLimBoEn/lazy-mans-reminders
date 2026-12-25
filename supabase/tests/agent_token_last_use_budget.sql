-- Disposable database only; fixtures roll back.
begin;
insert into auth.users(id) values ('11111111-1111-4111-8111-111111111111');
insert into public.agent_tokens(id, user_id, name, token_hash) values
  ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', '11111111-1111-4111-8111-111111111111', 'Touch fixture', 'touch-fixture');
update public.user_write_budgets set writes = 598, window_started_at = now() + interval '1 hour';

-- Apply the same predicate as the MCP service-role PATCH.
set local role service_role;
do $$
declare
  touched_at timestamptz := now();
begin
  for i in 1..10 loop
    update public.agent_tokens set last_used_at = touched_at
    where id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
      and revoked_at is null
      and (last_used_at is null or last_used_at <= touched_at - interval '1 minute');
    assert found = (i = 1), 'Only the first touch should update the row';
  end loop;
  touched_at := touched_at + interval '1 minute';
  update public.agent_tokens set last_used_at = touched_at
  where id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    and revoked_at is null
    and (last_used_at is null or last_used_at <= touched_at - interval '1 minute');
  assert found, 'A touch at the interval boundary should update again';
end $$;
reset role;
do $$ begin
  assert (select writes = 600 from public.user_write_budgets),
    'Ten immediate touches and one later touch must spend exactly two writes';
end $$;
rollback;
