-- Disposable database only. Transport is replaced transactionally; no HTTP calls.
begin;
create or replace function public.post_reminder_push(payload jsonb) returns bigint
language plpgsql as $$ begin raise exception 'fixture transport outage'; end $$;

do $$
declare
  owner_id uuid := gen_random_uuid();
  device text := repeat('a', 64);
  event jsonb := '{"type":"INSERT","record":{"text":"Reminder fixture"}}';
  progress jsonb := '{"start:fixture":{"result":"sent","start":{"previousToken":"fixture-activity-token","startedAt":"2026-12-01T00:00:00Z","replacing":true}}}';
  completed_id uuid;
  exhausted_id uuid;
  pending_id uuid;
  retry_id uuid;
begin
  insert into auth.users(id) values (owner_id);
  insert into public.device_tokens(token, user_id) values (device, owner_id);

  insert into public.reminder_push_jobs(user_id, device_token, payload, outcomes, alert_sent, attempts)
    values (owner_id, device, event, progress, true, 1) returning id into completed_id;
  insert into public.reminder_push_jobs(user_id, device_token, payload, outcomes, attempts)
    values (owner_id, device, event, progress, 12) returning id into exhausted_id;
  insert into public.reminder_push_jobs(user_id, device_token, payload, next_attempt_at)
    values (owner_id, device, event, now() + interval '1 hour') returning id into pending_id;

  update public.reminder_push_jobs set outcomes = progress, attempts = 2 where id = pending_id;
  assert exists (select 1 from public.reminder_push_jobs where id = pending_id
    and status = 'pending' and payload = event and outcomes = progress and attempts = 2),
    'pending_job_preserves_content_on_progress_update';

  update public.reminder_push_jobs set status = 'complete' where id = completed_id;
  assert exists (select 1 from public.reminder_push_jobs where id = completed_id
    and status = 'complete' and payload = '{}' and outcomes = '{}'
    and alert_sent and attempts = 1 and user_id = owner_id and device_token = device),
    'completed_job_drops_content_and_preserves_metadata';

  insert into public.reminder_push_jobs(user_id, device_token, payload, outcomes, attempts)
    values (owner_id, device, event, progress, 11) returning id into retry_id;
  perform public.dispatch_reminder_push_jobs();
  assert exists (select 1 from public.reminder_push_jobs where id = retry_id
    and status = 'pending' and payload = event and outcomes = progress and attempts = 11
    and next_attempt_at >= now() + interval '2 minutes'),
    'failed_submission_preserves_pending_content_and_attempts';
  assert exists (select 1 from public.reminder_push_jobs where id = exhausted_id
    and status = 'exhausted' and payload = '{}' and outcomes = '{}' and attempts = 12),
    'exhausted_job_drops_content_on_dispatch';

  assert exists (select 1 from public.reminder_push_jobs where id = pending_id
    and status = 'pending' and payload = event and outcomes = progress and attempts = 2),
    'pending_job_preserves_content_after_other_jobs_finish';

  insert into public.reminder_push_jobs(user_id, device_token, payload, outcomes, status)
    values (owner_id, device, event, progress, 'complete') returning id into completed_id;
  assert exists (select 1 from public.reminder_push_jobs where id = completed_id
    and payload = '{}' and outcomes = '{}'),
    'terminal_insert_drops_content';

  update public.reminder_push_jobs set payload = event, outcomes = progress where id = completed_id;
  assert exists (select 1 from public.reminder_push_jobs where id = completed_id
    and payload = '{}' and outcomes = '{}'),
    'terminal_update_cannot_restore_content';
end;
$$;
rollback;
