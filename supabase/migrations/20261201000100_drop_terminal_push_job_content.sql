begin;

create function public.drop_terminal_push_job_content() returns trigger
language plpgsql set search_path = '' as $$
begin
  new.payload := '{}'::jsonb;
  new.outcomes := '{}'::jsonb;
  return new;
end;
$$;

revoke all on function public.drop_terminal_push_job_content() from public, anon, authenticated;

create trigger drop_terminal_push_job_content
before insert or update of status, payload, outcomes on public.reminder_push_jobs
for each row
when (new.status in ('complete', 'exhausted'))
execute function public.drop_terminal_push_job_content();

commit;
