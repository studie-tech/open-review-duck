-- A reviewer holds at most one active sign-off and one wait on any code,
-- which the unique review-key indexes enforce.
--
-- Every published snapshot has to name its units by version first. A
-- database that still holds published snapshots stored only as review_unit
-- rows (unitStorage below 2) stops here, before anything else, until the
-- release that runs the unit storage backfill has converted them. Retired
-- snapshots (version 0 or below) are left out: the backfill skips them, no
-- reader lists their units, and retention deletes them.
--
-- Where both unique indexes exist already, nothing below changes anything:
-- the catalog is checked first, because CREATE INDEX IF NOT EXISTS locks its
-- table before it finds the index, and DROP INDEX IF EXISTS takes no lock
-- when there is no index. Elsewhere, sign-offs and waits are locked against
-- writes, the copies that snapshots published with review_unit rows hold are
-- resolved to one per code when there are any, and the unique indexes are
-- built before the indexes they replace are dropped. It stops on an index a
-- failed concurrent build left invalid. A lock that is not granted within
-- ten seconds fails the migration rather than queueing every writer behind
-- it.
--
-- The review_unit, review_unit_dependency and review_concept_member tables
-- and the unitId columns that name review_unit rows are left in place: a
-- deployment running alongside this one may still write them. A later
-- migration drops them.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM "open_review_duck_review_snapshot"
    WHERE "unitStorage" < 2 AND version > 0
  ) THEN
    RAISE EXCEPTION 'This database still holds published review snapshots that were never copied to unit versions (open_review_duck_review_snapshot."unitStorage" < 2 and version > 0). Upgrade to the release after v0.5.0, which runs the unit storage backfill, let the backfill finish, and then upgrade to this release.';
  END IF;
END $$;
--> statement-breakpoint
SET LOCAL lock_timeout = '10s';
--> statement-breakpoint
-- Where copies exist, one active sign-off and one wait are kept on each
-- code, as follows.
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
-- A sign-off records the review event of its exact time, or, where no event
-- has that time, as for a copy whose time was cut to milliseconds, those of
-- its millisecond. A copy that records a review of its own, signed off at
-- another time or for another duration, takes that review back as
-- withdrawing it does: its review event is invalidated unless an active
-- sign-off still records it, the reviewer's experience loses what the event
-- earned, and the reviewer's statistics are marked for the next
-- reconciliation, which rebuilds the streaks and the latest review day.
DO $$
BEGIN
  IF to_regclass('sign_off_review_key_unique_idx') IS NOT NULL
    AND to_regclass('review_wait_review_key_unique_idx') IS NOT NULL THEN
    RETURN;
  END IF;
  -- No copy can be written between the check below and the unique indexes.
  LOCK TABLE "open_review_duck_sign_off", "open_review_duck_review_wait"
    IN SHARE ROW EXCLUSIVE MODE;
  IF NOT EXISTS (
    SELECT 1 FROM "open_review_duck_sign_off"
    WHERE "invalidatedAt" IS NULL
      AND "pullRequestId" IS NOT NULL AND "stableKey" IS NOT NULL
    GROUP BY "pullRequestId", "userId", "stableKey", "semanticHash"
    HAVING count(*) > 1
  ) AND NOT EXISTS (
    SELECT 1 FROM "open_review_duck_review_wait"
    WHERE "pullRequestId" IS NOT NULL AND "stableKey" IS NOT NULL
      AND "contentHash" IS NOT NULL
    GROUP BY "pullRequestId", "userId", "stableKey", "contentHash"
    HAVING count(*) > 1
  ) THEN
    RETURN;
  END IF;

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
  perform count(pg_advisory_xact_lock(hashtext('review-stats:' || "userId")))
  from (
    select distinct "userId"
    from sign_off_copies
    where rank > 1
    order by "userId"
  ) reviewers;

  -- The review event each sign-off of these reviewers records: the one of
  -- its exact time, or, where no event has that time, as for a copy whose
  -- time publication cut to milliseconds, those of its millisecond.
  create temporary table sign_off_review_events on commit drop as
  select sign_off.id as sign_off_id,
    sign_off."invalidatedAt" is null as active,
    event.id as event_id
  from open_review_duck_sign_off sign_off
  join open_review_duck_review_event event
    on event."userId" = sign_off."userId"
    and date_trunc('milliseconds', event."signedOffAt")
      = date_trunc('milliseconds', sign_off."signedOffAt")
    and event."semanticHash" = sign_off."semanticHash"
    and event."durationSeconds" = sign_off."durationSeconds"
  where sign_off."userId" in (
      select "userId" from sign_off_copies where rank > 1
    )
    and (
      event."signedOffAt" = sign_off."signedOffAt"
      or not exists (
        select 1
        from open_review_duck_review_event exact
        where exact."userId" = sign_off."userId"
          and exact."signedOffAt" = sign_off."signedOffAt"
          and exact."semanticHash" = sign_off."semanticHash"
          and exact."durationSeconds" = sign_off."durationSeconds"
      )
    );

  create temporary table withdrawn_review_events on commit drop as
  select distinct event.id, event."userId", event.experience
  from sign_off_copies copies
  join sign_off_review_events discarded on discarded.sign_off_id = copies.id
  join open_review_duck_review_event event on event.id = discarded.event_id
  where copies.rank > 1
    and event."invalidatedAt" is null
    and not event."carriedOver"
    and not exists (
      select 1
      from sign_off_review_events carried
      where carried.event_id = event.id and carried.active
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
END $$;
--> statement-breakpoint
DO $$
DECLARE
  valid boolean;
BEGIN
  SELECT index.indisvalid INTO valid
  FROM pg_index index
  WHERE index.indexrelid = to_regclass('sign_off_review_key_unique_idx');
  IF valid IS NULL THEN
    CREATE UNIQUE INDEX "sign_off_review_key_unique_idx" ON "open_review_duck_sign_off" USING btree ("pullRequestId","userId","stableKey","semanticHash") WHERE "open_review_duck_sign_off"."invalidatedAt" is null;
  ELSIF NOT valid THEN
    RAISE EXCEPTION 'sign_off_review_key_unique_idx is invalid; drop it with DROP INDEX CONCURRENTLY and run the migrations again';
  END IF;
END $$;
--> statement-breakpoint
DO $$
DECLARE
  valid boolean;
BEGIN
  SELECT index.indisvalid INTO valid
  FROM pg_index index
  WHERE index.indexrelid = to_regclass('review_wait_review_key_unique_idx');
  IF valid IS NULL THEN
    CREATE UNIQUE INDEX "review_wait_review_key_unique_idx" ON "open_review_duck_review_wait" USING btree ("pullRequestId","userId","stableKey","contentHash");
  ELSIF NOT valid THEN
    RAISE EXCEPTION 'review_wait_review_key_unique_idx is invalid; drop it with DROP INDEX CONCURRENTLY and run the migrations again';
  END IF;
END $$;
--> statement-breakpoint
DROP INDEX IF EXISTS "sign_off_review_key_idx";
--> statement-breakpoint
DROP INDEX IF EXISTS "review_wait_review_key_idx";
