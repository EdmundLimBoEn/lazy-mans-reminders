#!/usr/bin/env bash
# Run only against fresh local Supabase containers.
set -euo pipefail
export LC_ALL=C
cd "$(dirname "$0")/.."

# Historical ordering is intentional: some fixtures assert transitional behavior.
historical=(
  supabase/migrations/202608060001_create_reminders.sql
  supabase/migrations/202608080001_completed_at_and_cleanup.sql
  supabase/migrations/202608060002_create_device_tokens.sql
  supabase/migrations/202608280001_live_activity_tokens.sql
  supabase/migrations/202609260001_live_activity_handoff.sql
  supabase/migrations/202610230001_live_activity_start_lease.sql
  supabase/tests/live_activity_start_lease.sql
  supabase/migrations/202610260001_device_delivery_slots.sql
  supabase/tests/device_delivery_slots.sql
  supabase/migrations/202608080002_lock_screen_prefs.sql
  supabase/migrations/202608260001_agent_tokens.sql
  supabase/migrations/20261008035839_revoke_anon_agent_token_rpcs.sql
  supabase/migrations/20261010040000_reorder_reminders.sql
  supabase/migrations/202610120001_routine_reminders.sql
  supabase/migrations/202610220001_routine_ownership_and_overflow.sql
  supabase/migrations/202610220002_reminder_text_and_token_lock.sql
  supabase/migrations/202610220003_reminder_quotas.sql
  supabase/migrations/202610250001_routine_owner_index.sql
  supabase/migrations/202610280002_write_budgets.sql
  supabase/migrations/202610280006_reminder_quota_capacity.sql
  supabase/migrations/202610280005_preserve_pending_routine_firings.sql
  supabase/migrations/202610280007_agent_append_order.sql
  supabase/tests/agent_append_order.sql
  supabase/tests/routine_owner_index.sql
  supabase/tests/reminder_text_and_token_lock.sql
  supabase/tests/routine_reminders.sql
  supabase/tests/reminder_quotas.sql
  supabase/tests/write_budgets.sql
  supabase/migrations/202610280003_budgeted_retention_cleanup.sql
  supabase/migrations/202610280001_reminder_push_replay.sql
  supabase/tests/reminder_push_replay.sql
  supabase/migrations/202610280004_normalize_legacy_reminder_text.sql
  supabase/tests/normalize_legacy_reminder_text.sql
  supabase/migrations/20261101000000_device_token_quota.sql
  supabase/tests/device_token_quota.sql
  supabase/migrations/20261101000100_agent_token_revocation_budget.sql
  supabase/tests/agent_token_revocation_budget.sql
  supabase/migrations/20261101000200_push_job_retention.sql
  supabase/migrations/20261118154021_materialize_push_retention_batch.sql
  supabase/tests/push_job_retention.sql
  supabase/migrations/20261101000500_indexable_push_dispatch.sql
  supabase/tests/indexable_push_dispatch.sql
  supabase/tests/reminder_push_replay.sql
  supabase/migrations/20261101000400_retention_skip_locked.sql
  supabase/migrations/20261109000200_revoke_anon_helper_execute.sql
  supabase/tests/anon_helper_execute.sql
  supabase/tests/write_budgets.sql
  supabase/migrations/202610280009_reopen_reminder_lock_order.sql
  supabase/migrations/20261101000300_reopen_reminder_noop.sql
  supabase/tests/reopen_noop_budget.sql
  supabase/migrations/20261102000100_live_activity_completion_lock.sql
  supabase/tests/live_activity_start_lease.sql
  supabase/tests/live_activity_completion_lock.sql
  supabase/migrations/20261109000100_scheduler_reminder_nowait.sql
  supabase/tests/routine_reminders.sql
  supabase/tests/reminder_quotas.sql
  supabase/migrations/20261109000300_revoke_anon_agent_token_clients.sql
  supabase/tests/agent_token_clients_grants.sql
  supabase/migrations/20261113000100_done_retention_3_days.sql
  supabase/tests/budgeted_retention_cleanup.sql
  supabase/tests/retention_skip_locked.sql
  supabase/tests/anon_helper_execute.sql
  supabase/tests/push_job_retention.sql
  supabase/migrations/20261113000200_usage_events.sql
  supabase/migrations/20261113000300_enable_usage_analytics.sql
  supabase/migrations/20261114000100_mcp_edit_usage.sql
  supabase/tests/usage_events.sql
  supabase/migrations/20261114000200_schedule_done_retention.sql
  supabase/tests/done_retention_schedule.sql
  supabase/migrations/20261114000200_schedule_done_retention.sql
  supabase/tests/done_retention_schedule.sql
  supabase/tests/budgeted_retention_cleanup.sql
  supabase/tests/retention_skip_locked.sql
  supabase/tests/agent_append_order.sql
)

latest=(
  supabase/tests/direct_append_order.sql
  supabase/tests/agent_token_last_use_budget.sql
  supabase/tests/reorder_reminders_budget.sql
  supabase/tests/activitykit_token_bounds.sql
  supabase/tests/device_deregistration_budget.sql
  supabase/tests/device_token_quota.sql
  supabase/tests/expired_reminder_push.sql
  supabase/tests/empty_push_dispatch.sql
  supabase/tests/agent_reminder_notification_status.sql
  supabase/tests/live_activity_handoff.sql
  supabase/tests/push_during_account_deletion.sql
  supabase/tests/push_during_device_deregistration.sql
  supabase/tests/push_replay_destination.sql
  supabase/tests/quota_ownership.sql
  supabase/tests/reminder_completion_timestamp.sql
  supabase/tests/retention_routine_lock_order.sql
  supabase/tests/update_reminder_push.sql
  supabase/tests/terminal_push_job_content.sql
  supabase/tests/reminder_push_replay.sql
  supabase/tests/push_job_retention.sql
)

# Every SQL fixture must have an explicit execution point.
diff -u <(find supabase/tests -type f -name '*.sql' | sort) \
  <(printf '%s\n' "${historical[@]}" "${latest[@]}" | grep '^supabase/tests/' | sort -u)
if [[ "${1:-}" == --discover ]]; then exit 0; fi

image="${DATABASE_TEST_IMAGE:-public.ecr.aws/supabase/postgres:17.6.1.143}"
container="routine-tests-$$"
trap 'docker rm -f "$container" >/dev/null 2>&1 || true' EXIT
start_database() {
  docker run -d --name "$container" --network none -e POSTGRES_PASSWORD=test-only "$image" \
    postgres -c shared_preload_libraries=pg_stat_statements,pg_cron,pg_net,pgsodium,supabase_vault -c cron.database_name=postgres \
    -c pgsodium.getkey_script=/usr/lib/postgresql/bin/pgsodium_getkey.sh \
    -c vault.getkey_script=/usr/lib/postgresql/bin/pgsodium_getkey.sh -c cron.launch_active_jobs=off
  local ready=false
  for attempt in $(seq 1 60); do
    if docker logs "$container" 2>&1 | grep -q 'PostgreSQL init process complete' &&
        docker exec "$container" pg_isready -U supabase_admin -d postgres; then
      ready=true
      break
    fi
    sleep 1
  done
  if [[ "$ready" != true ]]; then docker logs "$container"; exit 1; fi
  docker cp supabase "$container":/tmp/supabase
}
sql() {
  docker exec -i "$container" psql -X -U supabase_admin -d postgres -v ON_ERROR_STOP=1 "$@"
}
run_file() {
  echo "[$phase] $1"
  sql -f "/tmp/$1"
}
if [[ "${1:-}" != --latest ]]; then
  phase=historical
  start_database
  for file in "${historical[@]}"; do run_file "$file"; done
  sql -c "update public.usage_analytics_config set enabled = false where singleton;"
  # Exercise the initial write assertions with a deterministic minute rollover.
  sql \
    -v write_budget_rollover=1 -f /tmp/supabase/tests/write_budgets.sql

  # The historical dispatcher predates the submission-attempt fix. The terminal
  # trigger alone must not let its fixture pass on that schema.
  run_file supabase/migrations/20261201000100_drop_terminal_push_job_content.sql
  if output=$(sql -f /tmp/supabase/tests/terminal_push_job_content.sql 2>&1); then
    echo 'Terminal fixture accepted the historical dispatcher'
    exit 1
  fi
  grep -q 'failed_submission_preserves_pending_content_and_attempts' <<< "$output"
  echo '[historical] Terminal fixture rejected the old dispatcher'
  docker rm -f "$container"
fi
phase=latest
start_database
# The image initializes auth.users and auth.uid(), but not GoTrue sessions
# or auth.jwt(). Supply only the local schema and claim helper the mint uses.
sql <<'SQL'
create table if not exists auth.sessions (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  not_after timestamptz
);
do $$ begin
  if to_regprocedure('auth.jwt()') is null then
    create function auth.jwt() returns jsonb language sql stable as $jwt$
      select nullif(current_setting('request.jwt.claims', true), '')::jsonb
    $jwt$;
  end if;
end $$;
SQL
for file in supabase/migrations/*.sql; do run_file "$file"; done
for file in "${latest[@]}"; do run_file "$file"; done
# The enable migration leaves collection on. Same-user usage upserts would
# serialize mint_agent_token and hide a missing advisory lock in the
# negative control below. The usage tests already covered the on path.
sql \
  -c "update public.usage_analytics_config set enabled = false where singleton;"
# Verify the race against the current live-session mint function first.
sed -n '/^-- Two real sessions/,$p' supabase/tests/reminder_text_and_token_lock.sql | sql
run_file supabase/tests/live_activity_completion_lock.sql
# Negative controls run last because they deliberately break this disposable DB.
# The race test must reject a mint function without its advisory lock,
# even while write-budget triggers are installed.
sql <<'SQL'
do $$
declare
  definition text := pg_get_functiondef('public.mint_agent_token(text)'::regprocedure);
  lock_statement text := 'perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(uid::text, 0));';
begin
  assert strpos(definition, lock_statement) > 0, 'Mint lock mutation did not match';
  execute replace(definition, lock_statement, 'null;');
end $$;
SQL
if output=$(sed -n '/^-- Two real sessions/,$p' supabase/tests/reminder_text_and_token_lock.sql | \
  sql \
  2>&1); then
  echo 'Token race test accepted a missing advisory lock'
  exit 1
fi
echo "$output"
grep -q 'Concurrent mint bypassed the per-user lock' <<< "$output"
# Restoring the old device lock must reproduce the acknowledgement race.
sql <<'SQL'
do $$
declare
  definition text := pg_get_functiondef('public.complete_live_activity_start(text,uuid,text,timestamptz,boolean,uuid)'::regprocedure);
begin
  assert strpos(definition, 'for no key update') > 0, 'Completion lock mutation did not match';
  execute replace(definition, 'for no key update', 'for update');
end $$;
SQL
if output=$(sql \
  -f /tmp/supabase/tests/live_activity_completion_lock.sql \
  2>&1); then
  echo 'Acknowledgement race test accepted the incompatible device lock'
  exit 1
fi
echo "$output"
grep -Eq 'canceling statement due to lock timeout|deadlock detected' <<< "$output"
