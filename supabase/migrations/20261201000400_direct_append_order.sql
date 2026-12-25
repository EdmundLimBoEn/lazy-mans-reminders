-- An explicit null requests a server-assigned append without changing legacy
-- callers that supply a position (including agent and routine inserts).
create function public.assign_direct_append_order() returns trigger
language plpgsql security invoker set search_path = '' as $$
declare
  next_order integer;
begin
  if new.sort_order is not null or new.is_done then
    return new;
  end if;

  -- The quota trigger runs first and holds the same owner lock as reorder.
  select greatest(-1, max(sort_order)) into next_order
  from public.reminders where user_id = new.user_id;

  if next_order = 2147483647 then
    -- Preserve active board order and leave completed history untouched.
    with ranked as (
      select id, (row_number() over (order by sort_order, created_at, id) - 1)::integer as position
      from public.reminders where user_id = new.user_id and not is_done
    )
    update public.reminders as reminder
    set sort_order = ranked.position
    from ranked
    where reminder.id = ranked.id and reminder.sort_order is distinct from ranked.position;

    select count(*) into next_order
    from public.reminders where user_id = new.user_id and not is_done;
  else
    next_order := next_order + 1;
  end if;

  new.sort_order := next_order;
  return new;
end;
$$;

revoke all on function public.assign_direct_append_order() from public, anon, authenticated;
create trigger reminders_normalize_append_order
  before insert on public.reminders
  for each row execute function public.assign_direct_append_order();
