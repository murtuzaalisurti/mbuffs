-- Migration: Watchlist and one-per-user system collections
-- Description: The old get-or-create for system collections (__watched__, __not_interested__)
--   could race and create duplicates. This merges any duplicates into the oldest one, then adds
--   unique indexes so each user has one collection per system name and at most one watchlist.
--   Adds collections.is_watchlist: true for the internal watchlist (is_system) and for a user
--   collection the owner marked as their watchlist.

-- 1. Copy items from duplicate system collections into the oldest one, keeping the earliest added_at.
WITH ranked AS (
    SELECT id,
           FIRST_VALUE(id) OVER (PARTITION BY owner_id, name ORDER BY created_at ASC NULLS LAST, id) AS keeper_id
    FROM collections
    WHERE is_system = true
),
dupe_items AS (
    SELECT DISTINCT ON (r.keeper_id, cm.movie_id)
           r.keeper_id, cm.movie_id, cm.added_by_user_id, cm.is_movie, cm.added_at
    FROM collection_movies cm
    JOIN ranked r ON cm.collection_id = r.id
    WHERE r.id <> r.keeper_id
    ORDER BY r.keeper_id, cm.movie_id, cm.added_at ASC NULLS LAST
)
INSERT INTO collection_movies (id, collection_id, movie_id, added_by_user_id, is_movie, added_at)
SELECT gen_random_uuid()::text, keeper_id, movie_id, added_by_user_id, is_movie, added_at
FROM dupe_items
ON CONFLICT (collection_id, movie_id)
DO UPDATE SET added_at = LEAST(collection_movies.added_at, EXCLUDED.added_at);

-- 2. Delete the duplicates (their collection_movies rows cascade).
DELETE FROM collections c
USING (
    SELECT id, ROW_NUMBER() OVER (PARTITION BY owner_id, name ORDER BY created_at ASC NULLS LAST, id) AS rn
    FROM collections
    WHERE is_system = true
) d
WHERE c.id = d.id AND d.rn > 1;

-- 3. One system collection per name per user.
CREATE UNIQUE INDEX IF NOT EXISTS collections_system_name_per_owner
    ON collections (owner_id, name) WHERE is_system = true;

-- 4. Watchlist flag, at most one per user.
ALTER TABLE collections ADD COLUMN IF NOT EXISTS is_watchlist boolean DEFAULT false NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS collections_one_watchlist_per_owner
    ON collections (owner_id) WHERE is_watchlist = true;
