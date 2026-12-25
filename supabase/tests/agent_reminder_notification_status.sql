begin;
create or replace function public.dispatch_reminder_push_jobs() returns void
language plpgsql as $$ begin end; $$;

do $$
declare
  owner_id uuid := gen_random_uuid();
  added record;
begin
  insert into auth.users(id) values (owner_id);
  select * into strict added from public.add_agent_reminder_with_notification(owner_id, 'No devices');
  assert not added.notification_queued, 'No-device insert must not claim a queued notification';
  assert not exists (select 1 from public.reminder_push_jobs where user_id = owner_id);

  insert into public.device_tokens(user_id, token) values (owner_id, repeat('a', 64));
  select * into strict added from public.add_agent_reminder_with_notification(owner_id, 'With device');
  assert added.notification_queued, 'Insert with a device must report a queued notification';
  assert (select count(*) = 1 from public.reminder_push_jobs where user_id = owner_id);
  assert not has_function_privilege('anon', 'public.add_agent_reminder_with_notification(uuid,text)', 'EXECUTE');
  assert not has_function_privilege('authenticated', 'public.add_agent_reminder_with_notification(uuid,text)', 'EXECUTE');
  assert has_function_privilege('service_role', 'public.add_agent_reminder_with_notification(uuid,text)', 'EXECUTE');
end $$;
rollback;
