begin;

create function public.add_agent_reminder_with_notification(p_user_id uuid, p_text text)
returns table (
  id uuid,
  user_id uuid,
  text text,
  sort_order integer,
  is_done boolean,
  created_at timestamptz,
  completed_at timestamptz,
  capacity_maximum integer,
  active_count integer,
  notification_queued boolean
)
language plpgsql security invoker set search_path = '' as $$
declare
  added record;
begin
  select * into strict added from public.add_agent_reminder(p_user_id, p_text);
  -- Check inside the insert transaction, before delivery can clear the job payload.
  return query select added.id, added.user_id, added.text, added.sort_order,
    added.is_done, added.created_at, added.completed_at, added.capacity_maximum,
    added.active_count, exists (
      select 1 from public.reminder_push_jobs j
      where j.user_id = added.user_id
        and j.payload->>'type' = 'INSERT'
        and j.payload->'record'->>'id' = added.id::text
    );
end;
$$;

revoke all on function public.add_agent_reminder_with_notification(uuid, text) from public, anon, authenticated;
grant execute on function public.add_agent_reminder_with_notification(uuid, text) to service_role;

commit;
