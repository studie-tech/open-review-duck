-- Resolves the copies of review state that snapshots published with
-- review_unit rows hold, gives review state its unique review-key indexes and
-- validates the review-key checks migration 0029 added.
--
-- A reviewer holds at most one active sign-off on any code, named by
-- (pullRequestId, userId, stableKey, semanticHash), and at most one wait,
-- named by (pullRequestId, userId, stableKey, contentHash), once snapshots
-- are published as versions alone (PUBLISHED_UNIT_STORAGE=3). Every snapshot
-- published with rows (unitStorage 2 or older) holds a copy of each review it
-- carried, so the tables hold several of each until step 2 resolves them.
--
-- When: only after every deployment publishes with PUBLISHED_UNIT_STORAGE=3,
-- and once step 0 shows that no synchronization or workflow of an earlier
-- deployment is still running: such a run publishes with rows and writes
-- copies, which a unique index refuses. Run step 2 at a quiet time: it holds
-- row locks on every copy it resolves, and a reviewer who signs off or starts
-- waiting meanwhile waits for it.
--
-- How: run each step on its own, in order, and read its output before the
-- next, in a client that stops at the first error, such as
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1
--
-- so that a check that raises stops the statements after it. Steps 3 and 4
-- use CREATE and DROP INDEX CONCURRENTLY, which cannot run inside a
-- transaction block, so run them with autocommit on (psql's default). Every
-- step can be run again. A concurrent build that fails leaves an INVALID
-- index, which IF NOT EXISTS would keep: step 4 stops on one, which is
-- dropped with DROP INDEX CONCURRENTLY before steps 2 to 4 are run again.
--
-- Rollback, back to publishing with rows (PUBLISHED_UNIT_STORAGE=2, or the
-- release before migration 0029):
--   1. If step 3 ran, even in part, drop the unique indexes, including an
--      invalid one a failed build left, which still refuses duplicates, and
--      recreate the indexes step 4 drops, before anything publishes with
--      rows again. Every statement is a no-op when there is nothing to do:
--        create index concurrently if not exists "sign_off_review_key_idx"
--          on open_review_duck_sign_off using btree
--          ("pullRequestId", "userId", "stableKey", "semanticHash")
--          where "invalidatedAt" is null;
--        create index concurrently if not exists "review_wait_review_key_idx"
--          on open_review_duck_review_wait using btree
--          ("pullRequestId", "userId", "stableKey", "contentHash");
--        drop index concurrently if exists "sign_off_review_key_unique_idx";
--        drop index concurrently if exists "review_wait_review_key_unique_idx";
--   2. Set PUBLISHED_UNIT_STORAGE=2 and redeploy, or deploy the earlier
--      release.
--   3. Wait until the step 0 queries, run with the rolled-back deployment's
--      id, show nothing of the deployment that published versions alone.
--   4. Run `node scripts/materialize-review-units.mjs --all` twice: the
--      second pass gives rows to snapshots published while the first ran.
--   5. Count what still names no row (query R below). That is review state
--      on code only retired or deleted snapshots held, and state retention
--      detached. A release that reads rows only does not see it: such sign-
--      offs and waits do not show, and a published comment without a row
--      loses its author in the comment ledger, so the provider's copy of it
--      reads as written by someone outside ReviewDuck.
--
-- R. Review state that names no review_unit row:
--   select 'active sign-offs' as subject, count(*) as rows
--   from open_review_duck_sign_off
--   where "unitId" is null and "invalidatedAt" is null
--   union all
--   select 'waits', count(*)
--   from open_review_duck_review_wait where "unitId" is null
--   union all
--   select 'comments', count(*)
--   from open_review_duck_review_comment where "unitId" is null;

-- 0. Drain check, read-only. Replace <new deployment id> with the id of the
-- deployment that serves requests now (VERCEL_DEPLOYMENT_ID). Every query
-- must return no rows before step 2 runs.
--
-- Workflow runs an earlier deployment still owns:
select kind, status, "deploymentId", count(*) as runs,
  min("createdAt") as oldest
from open_review_duck_workflow_run
where status in ('queued', 'running')
  and "deploymentId" is distinct from '<new deployment id>'
group by kind, status, "deploymentId";

-- Synchronizations still open, with the deployment that runs each:
select 'pull request' as subject, run.status, workflow."deploymentId",
  count(*) as runs, min(run."createdAt") as oldest
from open_review_duck_sync_run run
left join open_review_duck_workflow_run workflow
  on workflow.id = run."workflowRunId"
where run.status in ('queued', 'running')
  and workflow."deploymentId" is distinct from '<new deployment id>'
group by run.status, workflow."deploymentId"
union all
select 'repository branch', run.status, workflow."deploymentId", count(*),
  min(run."createdAt")
from open_review_duck_repository_branch_sync_run run
left join open_review_duck_workflow_run workflow
  on workflow.id = run."workflowRunId"
where run.status in ('queued', 'running')
  and workflow."deploymentId" is distinct from '<new deployment id>'
group by run.status, workflow."deploymentId";

-- Snapshots published with rows in the last hour; step 2 refuses to run
-- while there are any:
select "pullRequestId", version, "unitStorage", "createdAt"
from open_review_duck_review_snapshot
where version > 0
  and "unitStorage" < 3
  and "createdAt" > now() - interval '1 hour';

-- 1. Preview, read-only: what step 2 changes. Rows without a review key are
-- left as they are, and step 5 fails while any exist.
with newest as (
  select distinct on ("pullRequestId") id, "pullRequestId", "unitStorage"
  from open_review_duck_review_snapshot
  where version > 0
    and "pullRequestId" in (
      select "pullRequestId" from open_review_duck_review_wait
    )
  order by "pullRequestId", version desc
), stale_waits as (
  select wait.id
  from open_review_duck_review_wait wait
  join newest on newest."pullRequestId" = wait."pullRequestId"
  where wait."stableKey" is not null
    and wait."contentHash" is not null
    and not exists (
      select 1
      from open_review_duck_review_unit unit
      where newest."unitStorage" < 2
        and unit."snapshotId" = newest.id
        and unit."stableKey" = wait."stableKey"
        and unit."contentHash" = wait."contentHash"
    )
    and not exists (
      select 1
      from open_review_duck_review_unit_version version
      join open_review_duck_snapshot_file file
        on file."snapshotId" = newest.id
        and file.path = version.path
        and version.id = any(file."unitIds")
      where newest."unitStorage" >= 2
        and version."pullRequestId" = wait."pullRequestId"
        and version."stableKey" = wait."stableKey"
        and version."contentHash" = wait."contentHash"
    )
), active as (
  select sign_off.id, sign_off."userId", sign_off."unitId",
    sign_off."pullRequestId", sign_off."stableKey", sign_off."semanticHash",
    sign_off."signedOffAt", sign_off."durationSeconds",
    date_trunc('milliseconds', sign_off."signedOffAt") as reviewed_at,
    case when snapshot.version > 0 then snapshot.version end as version,
    exists (
      select 1
      from open_review_duck_review_event event
      where event."userId" = sign_off."userId"
        and event."signedOffAt" = sign_off."signedOffAt"
        and event."semanticHash" = sign_off."semanticHash"
        and event."durationSeconds" = sign_off."durationSeconds"
        and event."invalidatedAt" is null
    ) as recorded
  from open_review_duck_sign_off sign_off
  left join open_review_duck_review_unit unit on unit.id = sign_off."unitId"
  left join open_review_duck_review_snapshot snapshot
    on snapshot.id = unit."snapshotId"
  where sign_off."invalidatedAt" is null
    and sign_off."pullRequestId" is not null
    and sign_off."stableKey" is not null
), ranked as (
  select active.*,
    row_number() over (
      partition by "pullRequestId", "userId", "stableKey", "semanticHash"
      order by reviewed_at, recorded desc, "signedOffAt" desc,
        version desc nulls last, id
    ) as rank,
    first_value(case when version is not null then "unitId" end) over (
      partition by "pullRequestId", "userId", "stableKey", "semanticHash"
      order by version desc nulls last, id
    ) as newest_unit,
    count(*) over (
      partition by "pullRequestId", "userId", "stableKey", "semanticHash"
    ) as copies,
    count(*) over (
      partition by "pullRequestId", "userId", "stableKey", "semanticHash",
        reviewed_at, "durationSeconds"
    ) as same_review
  from active
), invalidated as (
  select * from ranked where rank > 1
), withdrawn_events as (
  select distinct event.id, event."userId", event.experience
  from invalidated sign_off
  join open_review_duck_review_event event
    on event."userId" = sign_off."userId"
    and date_trunc('milliseconds', event."signedOffAt") = sign_off.reviewed_at
    and event."semanticHash" = sign_off."semanticHash"
    and event."durationSeconds" = sign_off."durationSeconds"
  where event."invalidatedAt" is null
    and not event."carriedOver"
    and not exists (
      select 1
      from open_review_duck_sign_off carried
      where carried."userId" = event."userId"
        and date_trunc('milliseconds', carried."signedOffAt")
          = date_trunc('milliseconds', event."signedOffAt")
        and carried."semanticHash" = event."semanticHash"
        and carried."durationSeconds" = event."durationSeconds"
        and carried."invalidatedAt" is null
        and not exists (
          select 1 from invalidated where invalidated.id = carried.id
        )
    )
), wait_groups as (
  select count(*) as copies
  from open_review_duck_review_wait wait
  where wait."pullRequestId" is not null
    and wait."stableKey" is not null
    and wait."contentHash" is not null
    and wait.id not in (select id from stale_waits)
  group by wait."pullRequestId", wait."userId", wait."stableKey",
    wait."contentHash"
  having count(*) > 1
)
select 'active sign-offs' as subject, count(*) as rows
from open_review_duck_sign_off
where "invalidatedAt" is null
union all
select 'active sign-offs step 2 invalidates', count(*)
from invalidated
union all
select 'sign-off groups holding distinct reviews', count(*)
from ranked
where rank = 1 and same_review < copies
union all
select 'review events step 2 invalidates', count(*)
from withdrawn_events
union all
select 'experience those review events carried', coalesce(sum(experience), 0)
from withdrawn_events
union all
select 'reviewers whose statistics step 2 marks for recomputing',
  count(distinct "userId")
from withdrawn_events
union all
select 'sign-offs step 2 moves onto their newest row', count(*)
from ranked kept
where kept.rank = 1
  and kept.copies > 1
  and kept.newest_unit is not null
  and kept."unitId" is distinct from kept.newest_unit
  and not exists (
    select 1
    from open_review_duck_sign_off other
    where other."unitId" = kept.newest_unit
      and other."userId" = kept."userId"
      and other."invalidatedAt" is null
      and (other."pullRequestId", other."stableKey", other."semanticHash")
        is distinct from (kept."pullRequestId", kept."stableKey",
          kept."semanticHash")
  )
union all
select 'waits', count(*)
from open_review_duck_review_wait
union all
select 'waits step 2 deletes: code the newest snapshot no longer holds',
  count(*)
from stale_waits
union all
select 'waits step 2 deletes: copies', coalesce(sum(copies - 1), 0)
from wait_groups
union all
select 'waits step 2 merges copies into', count(*)
from wait_groups
union all
select 'sign-offs without a review key (step 2 skips them)', count(*)
from open_review_duck_sign_off
where "pullRequestId" is null or "stableKey" is null
union all
select 'waits without a review key (step 2 skips them)', count(*)
from open_review_duck_review_wait
where "pullRequestId" is null or "stableKey" is null or "contentHash" is null;

-- 2. Keep one active sign-off and one wait on each code.
--
-- Waits first: a wait ends when the code it watches changes, so a wait on
-- code the pull request's newest published snapshot no longer holds is
-- deleted, and code that returns later is not waited on again. Of the copies
-- of a wait, the one on the newest snapshot's row is kept, with the earliest
-- waiting time and every provider thread and observed comment of its copies,
-- which are then deleted.
--
-- Publication copies a sign-off with its time cut to whole milliseconds,
-- while the sign-off it copies and its review event keep microseconds, so
-- sign-off times are compared to the millisecond. Of the copies of a
-- sign-off, the earliest signed off is kept, which is the time the review
-- workspace shows; of copies of the same millisecond, the one whose review
-- event records it exactly, which is the original, then the one on the
-- newest snapshot. The others are invalidated, not deleted. The kept
-- sign-off then moves onto the row of its group on the newest snapshot that
-- is not retired, unless the reviewer holds another active sign-off there,
-- so a reader of that snapshot's rows still finds it.
--
-- A copy that records a review of its own, signed off at another millisecond
-- or for another duration, takes that review back as withdrawing it does:
-- its review event is invalidated unless an active sign-off of the same
-- millisecond still carries it, the reviewer's experience loses what the
-- event earned, and the reviewer's statistics are marked for the next
-- reconciliation, which rebuilds the streaks and the latest review day.
begin;

set local lock_timeout = '10s';

do $$
begin
  if exists (
    select 1
    from open_review_duck_review_snapshot
    where version > 0
      and "unitStorage" < 3
      and "createdAt" > now() - interval '1 hour'
  ) then
    raise exception 'A snapshot with unit rows was published within the hour; publish with PUBLISHED_UNIT_STORAGE=3 and wait for step 0 to show nothing';
  end if;
end $$;

delete from open_review_duck_review_wait wait
using (
  select distinct on ("pullRequestId") id, "pullRequestId", "unitStorage"
  from open_review_duck_review_snapshot
  where version > 0
    and "pullRequestId" in (
      select "pullRequestId" from open_review_duck_review_wait
    )
  order by "pullRequestId", version desc
) newest
where newest."pullRequestId" = wait."pullRequestId"
  and wait."stableKey" is not null
  and wait."contentHash" is not null
  and not exists (
    select 1
    from open_review_duck_review_unit unit
    where newest."unitStorage" < 2
      and unit."snapshotId" = newest.id
      and unit."stableKey" = wait."stableKey"
      and unit."contentHash" = wait."contentHash"
  )
  and not exists (
    select 1
    from open_review_duck_review_unit_version version
    join open_review_duck_snapshot_file file
      on file."snapshotId" = newest.id
      and file.path = version.path
      and version.id = any(file."unitIds")
    where newest."unitStorage" >= 2
      and version."pullRequestId" = wait."pullRequestId"
      and version."stableKey" = wait."stableKey"
      and version."contentHash" = wait."contentHash"
  );

create temporary table review_wait_copies on commit drop as
select id, kept, rank
from (
  select wait.id,
    first_value(wait.id) over code as kept,
    row_number() over code as rank,
    count(*) over (
      partition by wait."pullRequestId", wait."userId", wait."stableKey",
        wait."contentHash"
    ) as copies
  from open_review_duck_review_wait wait
  left join open_review_duck_review_unit unit on unit.id = wait."unitId"
  left join open_review_duck_review_snapshot snapshot
    on snapshot.id = unit."snapshotId"
  where wait."pullRequestId" is not null
    and wait."stableKey" is not null
    and wait."contentHash" is not null
  window code as (
    partition by wait."pullRequestId", wait."userId", wait."stableKey",
      wait."contentHash"
    order by snapshot.version desc nulls last, wait."createdAt", wait.id
  )
) ranked
where copies > 1;

create index on review_wait_copies (kept);
analyze review_wait_copies;

update open_review_duck_review_wait wait
set "waitingSince" = merged."waitingSince",
  "providerThreadIds" = merged."providerThreadIds",
  "observedCommentIds" = merged."observedCommentIds",
  "updatedAt" = now()
from (
  select copies.kept,
    min(copy."waitingSince") as "waitingSince",
    coalesce((
      select jsonb_agg(distinct thread order by thread)
      from review_wait_copies inner_copies
      join open_review_duck_review_wait inner_copy
        on inner_copy.id = inner_copies.id
      cross join lateral jsonb_array_elements_text(inner_copy."providerThreadIds") thread
      where inner_copies.kept = copies.kept
    ), '[]'::jsonb) as "providerThreadIds",
    coalesce((
      select jsonb_agg(distinct comment order by comment)
      from review_wait_copies inner_copies
      join open_review_duck_review_wait inner_copy
        on inner_copy.id = inner_copies.id
      cross join lateral jsonb_array_elements_text(inner_copy."observedCommentIds") comment
      where inner_copies.kept = copies.kept
    ), '[]'::jsonb) as "observedCommentIds"
  from review_wait_copies copies
  join open_review_duck_review_wait copy on copy.id = copies.id
  group by copies.kept
) merged
where wait.id = merged.kept;

delete from open_review_duck_review_wait wait
using review_wait_copies copies
where copies.id = wait.id and copies.rank > 1;

create temporary table sign_off_copies on commit drop as
select id, "userId", rank, newest_unit
from (
  select id, "userId",
    row_number() over (
      partition by "pullRequestId", "userId", "stableKey", "semanticHash"
      order by reviewed_at, recorded desc, "signedOffAt" desc,
        version desc nulls last, id
    ) as rank,
    first_value(case when version is not null then "unitId" end) over (
      partition by "pullRequestId", "userId", "stableKey", "semanticHash"
      order by version desc nulls last, id
    ) as newest_unit,
    count(*) over (
      partition by "pullRequestId", "userId", "stableKey", "semanticHash"
    ) as copies
  from (
    select sign_off.id, sign_off."userId", sign_off."unitId",
      sign_off."pullRequestId", sign_off."stableKey", sign_off."semanticHash",
      sign_off."signedOffAt",
      date_trunc('milliseconds', sign_off."signedOffAt") as reviewed_at,
      case when snapshot.version > 0 then snapshot.version end as version,
      exists (
        select 1
        from open_review_duck_review_event event
        where event."userId" = sign_off."userId"
          and event."signedOffAt" = sign_off."signedOffAt"
          and event."semanticHash" = sign_off."semanticHash"
          and event."durationSeconds" = sign_off."durationSeconds"
          and event."invalidatedAt" is null
      ) as recorded
    from open_review_duck_sign_off sign_off
    left join open_review_duck_review_unit unit on unit.id = sign_off."unitId"
    left join open_review_duck_review_snapshot snapshot
      on snapshot.id = unit."snapshotId"
    where sign_off."invalidatedAt" is null
      and sign_off."pullRequestId" is not null
      and sign_off."stableKey" is not null
  ) active
) ranked
where copies > 1;

analyze sign_off_copies;

update open_review_duck_sign_off sign_off
set "invalidatedAt" = now()
from sign_off_copies copies
where copies.id = sign_off.id and copies.rank > 1;

update open_review_duck_sign_off kept
set "unitId" = copies.newest_unit
from sign_off_copies copies
where copies.id = kept.id
  and copies.rank = 1
  and copies.newest_unit is not null
  and kept."unitId" is distinct from copies.newest_unit
  and not exists (
    select 1
    from open_review_duck_sign_off other
    where other."unitId" = copies.newest_unit
      and other."userId" = kept."userId"
      and other."invalidatedAt" is null
      and other.id <> kept.id
  );

-- Each reviewer's statistics lock, sorted, as a sign-off takes it last.
select count(pg_advisory_xact_lock(hashtext('review-stats:' || "userId")))
from (
  select distinct "userId"
  from sign_off_copies
  where rank > 1
  order by "userId"
) reviewers;

create temporary table withdrawn_review_events on commit drop as
select distinct event.id, event."userId", event.experience
from sign_off_copies copies
join open_review_duck_sign_off sign_off on sign_off.id = copies.id
join open_review_duck_review_event event
  on event."userId" = sign_off."userId"
  and date_trunc('milliseconds', event."signedOffAt")
    = date_trunc('milliseconds', sign_off."signedOffAt")
  and event."semanticHash" = sign_off."semanticHash"
  and event."durationSeconds" = sign_off."durationSeconds"
where copies.rank > 1
  and event."invalidatedAt" is null
  and not event."carriedOver"
  and not exists (
    select 1
    from open_review_duck_sign_off carried
    where carried."userId" = event."userId"
      and date_trunc('milliseconds', carried."signedOffAt")
        = date_trunc('milliseconds', event."signedOffAt")
      and carried."semanticHash" = event."semanticHash"
      and carried."durationSeconds" = event."durationSeconds"
      and carried."invalidatedAt" is null
  );

update open_review_duck_review_event event
set "invalidatedAt" = now()
from withdrawn_review_events withdrawn
where withdrawn.id = event.id;

update open_review_duck_user reviewer
set "experiencePoints" = greatest(reviewer."experiencePoints" - lost.experience, 0),
  "reviewStatsComputedAt" = null
from (
  select "userId", sum(experience) as experience
  from withdrawn_review_events
  group by "userId"
) lost
where reviewer.id = lost."userId";

commit;

-- 3. Build the unique indexes without blocking writers.
do $$
begin
  if exists (
    select 1
    from open_review_duck_review_snapshot
    where version > 0
      and "unitStorage" < 3
      and "createdAt" > now() - interval '1 hour'
  ) then
    raise exception 'A snapshot with unit rows was published within the hour; publish with PUBLISHED_UNIT_STORAGE=3 and run step 2 again';
  end if;
end $$;

create unique index concurrently if not exists "sign_off_review_key_unique_idx"
  on open_review_duck_sign_off using btree
  ("pullRequestId", "userId", "stableKey", "semanticHash")
  where "invalidatedAt" is null;

create unique index concurrently if not exists "review_wait_review_key_unique_idx"
  on open_review_duck_review_wait using btree
  ("pullRequestId", "userId", "stableKey", "contentHash");

-- 4. Drop the indexes the unique ones replace, once both unique indexes are
-- valid. A build that failed leaves an invalid index, which this refuses:
-- drop it with DROP INDEX CONCURRENTLY and run steps 2 and 3 again.
do $$
begin
  if (
    select count(*)
    from pg_index
    join pg_class index on index.oid = pg_index.indexrelid
    join pg_class tab on tab.oid = pg_index.indrelid
    where pg_index.indisvalid
      and (index.relname, tab.relname) in (
        ('sign_off_review_key_unique_idx', 'open_review_duck_sign_off'),
        ('review_wait_review_key_unique_idx', 'open_review_duck_review_wait')
      )
  ) <> 2 then
    raise exception 'A unique review-key index is missing or invalid; drop it with DROP INDEX CONCURRENTLY and run steps 2 and 3 again';
  end if;
end $$;

drop index concurrently if exists "sign_off_review_key_idx";

drop index concurrently if exists "review_wait_review_key_idx";

-- 5. Validate the review-key checks migration 0029 added NOT VALID. This
-- scans each table while holding a lock that lets reads and writes go on. It
-- fails while step 1 counts rows without a review key.
alter table open_review_duck_sign_off
  validate constraint "sign_off_review_key_check";

alter table open_review_duck_review_wait
  validate constraint "review_wait_review_key_check";
