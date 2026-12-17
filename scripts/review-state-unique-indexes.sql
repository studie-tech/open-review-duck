-- Gives a database that already holds review state the unique review-key
-- indexes of migration 0029, and validates its review-key checks.
--
-- A reviewer holds at most one active sign-off on any code, named by
-- (pullRequestId, userId, stableKey, semanticHash), and at most one wait,
-- named by (pullRequestId, userId, stableKey, contentHash). Snapshots stored
-- with review_unit rows hold a copy of a review on each snapshot that shares
-- the code, so a table may hold several of each until they are resolved here.
--
-- Run it after the release with migration 0029 serves every request and no
-- synchronization started by an earlier release is still running, since such
-- a synchronization writes those copies. Run the steps in order, one at a
-- time: CREATE INDEX CONCURRENTLY cannot run inside a transaction block.
--
--   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f scripts/review-state-unique-indexes.sql
--
-- Every step can be run again. A concurrent build that fails leaves an
-- INVALID index, which IF NOT EXISTS would keep: step 4 stops on one, which is
-- dropped with DROP INDEX CONCURRENTLY before steps 2 to 4 are run again.

-- 1. Preview, read-only: what step 2 changes.
select 'active sign-offs' as subject, count(*) as rows
from open_review_duck_sign_off
where "invalidatedAt" is null
union all
select 'active sign-offs step 2 invalidates', coalesce(sum(copies - 1), 0)
from (
  select count(*) as copies
  from open_review_duck_sign_off
  where "invalidatedAt" is null
  group by "pullRequestId", "userId", "stableKey", "semanticHash"
  having count(*) > 1
) duplicated
union all
select 'waits', count(*)
from open_review_duck_review_wait
union all
select 'waits step 2 deletes', coalesce(sum(copies - 1), 0)
from (
  select count(*) as copies
  from open_review_duck_review_wait
  group by "pullRequestId", "userId", "stableKey", "contentHash"
  having count(*) > 1
) duplicated
union all
select 'sign-offs without a review key', count(*)
from open_review_duck_sign_off
where "pullRequestId" is null or "stableKey" is null
union all
select 'waits without a review key', count(*)
from open_review_duck_review_wait
where "pullRequestId" is null or "stableKey" is null or "contentHash" is null;

-- 2. Keep one active sign-off and one wait on each code.
--
-- The sign-off kept is the earliest signed off, which is the time the review
-- workspace shows, and of copies signed off at the same time the one on the
-- newest snapshot, which a snapshot read from its rows finds. The others are
-- invalidated, not deleted, and review events and experience stay as they
-- are: the kept sign-off still carries the review they record.
--
-- The wait kept is the one on the newest snapshot. It takes the earliest
-- waiting time and every provider thread and observed comment of its copies,
-- which are then deleted.
begin;

with ranked as (
  select sign_off.id,
    row_number() over (
      partition by sign_off."pullRequestId", sign_off."userId",
        sign_off."stableKey", sign_off."semanticHash"
      order by sign_off."signedOffAt", snapshot.version desc nulls first,
        sign_off.id
    ) as rank
  from open_review_duck_sign_off sign_off
  left join open_review_duck_review_unit unit on unit.id = sign_off."unitId"
  left join open_review_duck_review_snapshot snapshot
    on snapshot.id = unit."snapshotId"
  where sign_off."invalidatedAt" is null
)
update open_review_duck_sign_off sign_off
set "invalidatedAt" = now()
from ranked
where ranked.id = sign_off.id and ranked.rank > 1;

create temporary table review_wait_copies on commit drop as
select wait.id,
  first_value(wait.id) over code as kept,
  row_number() over code as rank
from open_review_duck_review_wait wait
left join open_review_duck_review_unit unit on unit.id = wait."unitId"
left join open_review_duck_review_snapshot snapshot
  on snapshot.id = unit."snapshotId"
where exists (
  select 1
  from open_review_duck_review_wait other
  where other.id <> wait.id
    and other."pullRequestId" = wait."pullRequestId"
    and other."userId" = wait."userId"
    and other."stableKey" = wait."stableKey"
    and other."contentHash" = wait."contentHash"
)
window code as (
  partition by wait."pullRequestId", wait."userId", wait."stableKey",
    wait."contentHash"
  order by snapshot.version desc nulls first, wait."createdAt", wait.id
);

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

commit;

-- 3. Build the unique indexes without blocking writers.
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
-- scans each table while holding a lock that lets reads and writes go on.
alter table open_review_duck_sign_off
  validate constraint "sign_off_review_key_check";

alter table open_review_duck_review_wait
  validate constraint "review_wait_review_key_check";
