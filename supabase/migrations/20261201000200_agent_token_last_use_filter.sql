-- The service-role PATCH filters on last_used_at to coalesce bookkeeping.
grant select (last_used_at) on public.agent_tokens to service_role;
