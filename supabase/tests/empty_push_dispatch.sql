-- Disposable database only. Record dispatcher calls instead of submitting jobs.
begin;
create temp table dispatch_calls (called boolean not null);
create or replace function public.dispatch_reminder_push_jobs() returns void
language sql as $$ insert into pg_temp.dispatch_calls values (true) $$;

do $$
declare
  owner_id uuid := gen_random_uuid();
  reminder_id uuid;
begin
  insert into auth.users(id) values (owner_id);
  insert into public.reminders(user_id, text) values (owner_id, 'Original')
    returning id into reminder_id;
  update public.reminders set text = 'Edited without device' where id = reminder_id;
  assert (select count(*) = 0 from pg_temp.dispatch_calls),
    'No jobs queued must mean no dispatcher call';

  insert into public.device_tokens(user_id, token) values (owner_id, repeat('a', 64));
  update public.reminders set text = 'Edited with device' where id = reminder_id;
  assert (select count(*) = 1 from public.reminder_push_jobs where user_id = owner_id),
    'Edit with a device must queue a job';
  assert (select count(*) = 1 from pg_temp.dispatch_calls),
    'Queued jobs must still trigger immediate dispatch';
end $$;
rollback;
