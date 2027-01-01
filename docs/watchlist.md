# Watchlist: implementation plan

## 1. Decisions

| # | Decision |
|---|---|
| D1 | Each user has at most one watchlist. The database enforces this with a partial unique index. |
| D2 | The **internal watchlist** is created on the first add and named "Watchlist". It is hidden from the Collections page and reached from `/watchlist`. |
| D3 | An owner can mark a collection they own as their watchlist. A **marked collection** stays on the Collections page under its original name with a "Watchlist" badge, and keeps its sharing. |
| D4 | Marking a collection while the internal watchlist has items requires merge confirmation. On confirm, the items move over and the internal watchlist is deleted. There is no other option; cancel changes nothing. An empty internal watchlist is deleted silently. |
| D5 | When a merge finds the same title in both collections, one entry is kept with the earliest `added_at`. |
| D6 | Unmarking makes the collection a normal collection again. The next add creates a fresh internal watchlist. |
| D7 | When the owner marks a title Watched, it is removed from the owner's watchlist, even if the watchlist is shared. Collaborators' Watched marks do nothing to it. |
| D8 | Watchlist items are excluded from recommendations. A marked collection that is a recommendation source stays a source. The mark dialog warns about this. |
| D9 | Bulk copy/move can target the watchlist, which is created lazily. Titles the user has already watched are skipped and counted. Marking never deletes existing titles. |
| D10 | Adding a single title to your own watchlist (save menu, the watchlist page's Add dialog, or the owner adding to a marked watchlist) is allowed even if it is watched, and clears the owner's Watched mark: saving it means you want to watch it again. This mirrors D7, so a title is never both watched and on your watchlist. A collaborator's add changes nobody's Watched mark. Bulk move/copy still skips watched titles (D9), so a mass action never silently unmarks many. |
| D11 | The movie page gets no separate button. The watchlist is a row at the top of the "Save to collection" menu. |
| D12 | The race that can create duplicate `__watched__` / `__not_interested__` collections is fixed in this change. |
| — | Deferred: prompting users who already own a collection whose name looks like a watchlist. |

## 2. Data model

| Kind | `is_system` | `is_watchlist` | `name` | Shown on Collections page |
|---|---|---|---|---|
| Internal watchlist | true | true | `__watchlist__` | no, but a pinned "Watchlist" row links to `/watchlist` |
| Marked collection | false | true | user's name | yes, first, with badge |

Reusing `is_system` for the internal watchlist means existing filters already hide it. They also
protect it from direct edit, delete and sharing, and keep its items out of recommendations.

### Pre-deploy check (production, read-only)

```sql
SELECT owner_id, name, COUNT(*) FROM collections
WHERE is_system GROUP BY 1, 2 HAVING COUNT(*) > 1;
```

### `backend/db/migrations/0032_add_watchlist.sql`

`migrate.mjs` splits statements on a trailing `;`, so each statement ends on its own line.

```sql
-- Migration: Watchlist + one-per-user system collections
-- Description: Merges duplicate system collections created by the old get-or-create race,
--   then adds unique indexes so each user has one collection per system name and at most
--   one watchlist. Adds collections.is_watchlist.

-- 1. Copy items from duplicate system collections into the oldest one (the keeper),
--    keeping the earliest added_at per title.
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

-- 2. Delete the duplicates (collection_movies cascade).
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
```

### `backend/db/schema.ts`
- Add `isWatchlist: boolean("is_watchlist").default(false).notNull()` to `collections`.
- Add both partial unique indexes with `uniqueIndex(...).on(...).where(sql\`...\`)`.

## 3. Backend

### 3.1 New module `backend/lib/systemCollections.ts`

This is the single home for names and for the race-safe get-or-create helpers. It replaces the copies
in `collectionController.ts:815-816`, `statsController.ts:10` and `recommendationService.ts:302`.

```ts
export const WATCHED_COLLECTION_NAME = '__watched__';
export const NOT_INTERESTED_COLLECTION_NAME = '__not_interested__';
export const WATCHLIST_COLLECTION_NAME = '__watchlist__';

/** INSERT ... ON CONFLICT DO NOTHING, then SELECT. Safe under concurrent calls. */
export async function getOrCreateSystemCollection(
    userId: string, name: string, description: string
): Promise<string>;

export type WatchlistRef = { id: string; name: string; isInternal: boolean; isPublic: boolean };

/** The user's watchlist of either kind. With create=true, creates the internal one if none exists. */
export async function getWatchlist(userId: string, opts?: { create?: boolean }): Promise<WatchlistRef | null>;
```

`getWatchlist({ create: true })` uses this SQL:
```sql
INSERT INTO collections (id, name, description, owner_id, is_system, is_watchlist)
VALUES ($id, '__watchlist__', 'System collection for watchlist items', $userId, true, true)
ON CONFLICT DO NOTHING;   -- no conflict target: either partial index may fire

SELECT id, name, is_system, is_public FROM collections
WHERE owner_id = $userId AND is_watchlist = true LIMIT 1;
```
If a marked collection exists, the insert hits `collections_one_watchlist_per_owner`, and the
`SELECT` returns the marked collection.

Switch `toggleWatchedStatus` and `toggleNotInterestedStatus` to `getOrCreateSystemCollection`.

### 3.2 Watchlist controller: `backend/controllers/watchlistController.ts`

| Handler | Route | Request | Response |
|---|---|---|---|
| `getWatchlistHandler` | `GET /collections/watchlist` | none | `200 { watchlist: WatchlistRef \| null, items: { movie_id, added_at }[] }` |
| `addToWatchlist` | `POST /collections/watchlist/items/:mediaId` | `{ title?, posterPath?, mediaType? }` | `200 { added: boolean, collectionId }` (`added=false` if already present) |
| `removeFromWatchlist` | `DELETE /collections/watchlist/items/:mediaId` | none | `204` (also when not present) |
| `markAsWatchlist` | `PUT /collections/:collectionId/watchlist` | `{ confirmMerge?: boolean }` | `200 { collection, mergedCount }` · `409 { requiresMerge: true, itemCount }` · `403` · `404` |
| `unmarkAsWatchlist` | `DELETE /collections/:collectionId/watchlist` | none | `200 { collection }` · `400` if not the watchlist |

All handlers use `requireAuth`. Mark and unmark also use `requireCollectionOwner(...)`, which already
rejects `is_system` collections.

**Route order:** register `GET /watchlist` and `/watchlist/items/...` **before** `GET /:collectionId`
(`collectionRoutes.ts:41`). Otherwise `/watchlist` matches as a collection ID.

**Add and remove:**
- Both only expire the recommendation cache; they do not warm it. Watchlist items change
  exclusions, not taste, and warming on every save-menu click would start a full generation
  each time. The frontend warms once per burst when recommendations are on.
- Add schedules `warmMediaMetadata`.
- Add writes `added_by_user_id = userId`.

**Mark:**
1. Reject with 403 if the target is not owned by the user or is `is_system`. Return `200 { mergedCount: 0 }` if it is already the watchlist.
2. Look up the internal watchlist (`is_system AND is_watchlist`) and its item count.
3. If `count > 0 && !confirmMerge`, return `409 { requiresMerge: true, itemCount: count }`.
4. Run `sql.transaction([...])` with these statements, in this order so the unique index is never violated mid-way:
   ```sql
   INSERT INTO collection_movies (id, collection_id, movie_id, added_by_user_id, is_movie, added_at)
   SELECT gen_random_uuid()::text, $target, movie_id, added_by_user_id, is_movie, added_at
   FROM collection_movies WHERE collection_id = $internal
   ON CONFLICT (collection_id, movie_id)
   DO UPDATE SET added_at = LEAST(collection_movies.added_at, EXCLUDED.added_at);

   DELETE FROM collections WHERE id = $internal AND owner_id = $userId AND is_system AND is_watchlist;

   UPDATE collections SET is_watchlist = false
   WHERE owner_id = $userId AND is_watchlist AND id <> $target;

   UPDATE collections SET is_watchlist = true, updated_at = CURRENT_TIMESTAMP
   WHERE id = $target AND owner_id = $userId AND is_system = false
   RETURNING *;
   ```
   Skip the first two statements when there is no internal watchlist.
5. On unique violation `23505` (a concurrent mark committed first), retry once from step 2. If it fails again, return `409 { message: 'Watchlist changed, try again' }`.
6. Expire the recommendation cache.

Items added to the internal watchlist between steps 2 and 4 are still merged, because the copy reads
them at transaction time.

**Unmark:** `UPDATE collections SET is_watchlist = false WHERE id = $id AND owner_id = $userId AND is_watchlist RETURNING *`, then expire the recommendation cache.

### 3.3 Changes to existing code

| File / function | Change |
|---|---|
| `validators.ts` | Add `markWatchlistSchema = z.object({ confirmMerge: z.boolean().optional() })`. Add `addToWatchlistSchema`, the same as `addMovieSchema` without `movieId`. |
| `lib/types.ts` (backend) | Add `is_watchlist` to `CollectionRow` / `CollectionSummary`. |
| `getUserCollections` | Select `c.is_watchlist`. The existing `is_system` filter still hides the internal watchlist. |
| `getCollectionById` | Return `is_watchlist` in `collectionSummary`. |
| `getMediaCollectionMembership` | Response becomes `{ membership, watchlist: { collectionId, hasMedia, addedByUserId } \| null }`. It comes from the user's own `is_watchlist` row, so it covers the internal watchlist too. |
| `toggleWatchedStatus` | On the add branch, also run `DELETE FROM collection_movies WHERE movie_id = $mediaId AND collection_id IN (SELECT id FROM collections WHERE owner_id = $userId AND is_watchlist)`. Return `removedFromWatchlist: boolean`. |
| `bulkItemAction` | Accept `targetCollectionId === 'watchlist'` and resolve it with `getWatchlist(userId, { create: true })`. Allow an `is_system` target only when it is the user's internal watchlist. If the target is a watchlist (the alias, or a marked collection by its own id), drop titles in the user's `__watched__` before inserting and return `skippedWatchedCount`. |
| `recommendationService.ts:2187-2198` (source token) | Add `OR c.is_watchlist = true` so watchlist edits change the token. |
| `recommendationService.ts:2278-2287`, `:2299-2305` (exclusions) | Add `OR c.is_watchlist = true`. |
| `statsController.ts` | Import the name from `systemCollections.ts`. No logic change. |
| `RECOMMENDATION_SYSTEM.md` | Document watchlist exclusion. |

## 4. Frontend

### 4.1 Data layer
- `src/lib/types.ts`: add `is_watchlist?: boolean` to `CollectionSummary`. Add `WatchlistRef`,
  `WatchlistResponse` and `WatchlistMembership`. Update the membership response type.
- `src/lib/api.ts`: add `fetchWatchlistApi`, `addToWatchlistApi(mediaId, meta)`,
  `removeFromWatchlistApi(mediaId)`, `markCollectionAsWatchlistApi(id, confirmMerge?)` (a 409 surfaces
  as a typed error) and `unmarkCollectionAsWatchlistApi(id)`.
- Query keys: `['watchlist']`. After watchlist changes, invalidate it together with `['collections']`
  and `['collections', 'movie-status', id]`.

### 4.2 Save menu: `src/components/collection/SaveToCollectionPopover.tsx` (new)
- Pull the duplicated popover out of `MovieDetail.tsx` (mobile `:882-971`, desktop around `:1527`).
  The debounce logic (`:363-470`) moves into a `useCollectionToggles(mediaId, meta)` hook.
- The top row is the watchlist:
  - label: the marked collection's name plus a "Watchlist" badge, or "Watchlist" when internal or
    not yet created;
  - the checkbox reflects `membership.watchlist?.hasMedia`;
  - the row is always enabled for the owner.
- Below is the normal list, with the marked collection filtered out (`!c.is_watchlist || c.user_permission !== 'owner'`).
- The watchlist row joins the same debounced ops map under the key `'watchlist'`, and calls
  `addToWatchlistApi` / `removeFromWatchlistApi`.
- The bookmark icon is filled when the title is in any collection or the watchlist.

### 4.3 Watched toggle
- In `MovieDetail.tsx:500` and `MovieCard.tsx:118`, on success when `removedFromWatchlist` is true:
  invalidate `['watchlist']` and the movie-status query, and show the toast "Removed from watchlist".

### 4.4 `/watchlist` page
- In `src/App.tsx`, add a lazy route `/watchlist` pointing to `src/pages/Watchlist.tsx`.
- `Watchlist.tsx`:
  - for a marked collection, `<Navigate to={/collection/:id} replace />`;
  - for an internal watchlist or none yet, render `InternalWatchlist`, laid out like a
    collection page: Movies/TV tabs, the streaming filter, a "⋯" menu with Add items and
    Select, bulk Copy/Move/Remove, and Copy/Move/Remove on each card;
  - watchlist-specific: no owner, members, sharing, edit or "Mark as watchlist"; adds go
    through `addToWatchlistApi` (clearing the Watched mark, D10); the Move/Copy picker
    leaves the watchlist out; the remove confirmation says "your watchlist";
  - when empty, an "Add items" button opens the search dialog.
- Bulk actions use `POST /:internalId/movies/bulk`. The bulk endpoint allows the owner's
  own internal watchlist as a source; other system collections stay refused (403).
- In `BottomNav.tsx:213`, add `/watchlist` to `PROFILE_TAB_PATHS`.

### 4.5 Entry points
- `Navbar.tsx`: a bookmark icon button before `<NotificationBell />` (`:183`), shown when logged in,
  `hidden md:inline-flex`, linking to `/watchlist`.
- `BottomNav.tsx`: a "Watchlist" item in the profile popover, between Profile and Admin.
- `Profile.tsx:905`: a "Watchlist" row with its count in the "marked" card, above Watched Items.

### 4.6 Mark and unmark UI (owner only, not shown on system collections)
- Logic and the confirm dialog live in `useWatchlistMarking` (`src/hooks/useWatchlistMarking.tsx`).
  Both places below use it, so the flows match.
- The "⋯" menu on the collection page (`CollectionDetail.tsx`) and on each row of the Collections page
  (`Collections.tsx`) has "Mark as watchlist", or "Unmark watchlist" when it is already the watchlist.
- The Collections page pins the built-in watchlist as the first row (poster collage and title count,
  or an empty hint). Once a collection is marked, that collection moves to the top instead, with a
  tinted row and the badge.
- Mark flow:
  1. Call `markCollectionAsWatchlistApi(id)`.
  2. On 409 `requiresMerge`, open a confirm dialog: "Your current watchlist has N titles. They move
     into this collection and the old watchlist is removed." The buttons are "Merge and mark" and
     Cancel. The dialog stays open with a spinner while the request runs.
  3. If the collection is in the recommendation sources (`fetchRecommendationCollectionsApi`), the
     same dialog adds a note that its titles still shape taste but won't be recommended. With no merge
     needed, the warning appears in a simple confirm instead.
  4. Confirm calls the API again with `confirmMerge: true`.
- Show a "Watchlist" badge in the detail header and on Collections page rows (`Collections.tsx`). The badge has a filled bookmark icon so it reads
  apart from the "Public" pill.

### 4.7 `CollectionPickerDialog.tsx`
- Pin a watchlist row at the top:
  - show the marked collection with its badge if one exists; otherwise a virtual "Watchlist" row
    with `id = 'watchlist'`;
  - hide it when the source is the watchlist.
- Remove the marked collection from the list below so it doesn't appear twice.
- The bulk result toast adds "skipped N already watched" when `skippedWatchedCount > 0`.

## 5. Tests

### 5.1 Integration: `backend/tests/watchlist.integration.test.ts`
Follow the setup in `collections.bulk.integration.test.ts`.

1. Concurrent `POST /watchlist/items/:id` ×5 on a fresh user: exactly one `is_watchlist` row.
2. Concurrent watched toggles ×5 on different titles: exactly one `__watched__` row. Same for not interested.
3. Add twice: `added=false` the second time, one row. Remove a missing title returns 204.
4. Mark when the internal watchlist is empty: 200, internal deleted, target flagged.
5. Mark when the internal watchlist has 3 items, without confirmation: 409 `{ itemCount: 3 }` and nothing changes.
6. Mark with `confirmMerge`: items merged, an overlapping title keeps the earliest `added_at`, internal deleted.
7. Mark B after A is marked: A unflagged, B flagged, A keeps its items.
8. Two concurrent marks (A and B): exactly one flagged row, both responses 200 or 409.
9. Mark by a collaborator or stranger returns 403. Mark on `__watched__` returns 403.
10. Unmark: flag cleared. Next add creates a new internal watchlist.
11. Owner marks a title watched: it is removed from the marked shared watchlist. A collaborator marking it watched leaves it in place.
12. Bulk move to `'watchlist'` with 4 titles, 1 already watched: internal created, 3 added, `skippedWatchedCount=1`, source loses only the 3.
12a. Adding a watched title to the watchlist returns `removedFromWatched: true` and clears the Watched mark; marking it watched again takes it back off. The owner's add to a marked watchlist through `POST /:id/movies` does the same; a collaborator's add and an add to a normal collection do not.
13. Membership returns `watchlist.hasMedia` for both kinds.
14. `GET /collections`: internal hidden, marked collection present with `is_watchlist=true`.
15. `GET /collections/watchlist` before `/:collectionId`: returns watchlist data, not a 404.

### 5.2 Migration dedupe: `backend/tests/systemCollectionDedupe.integration.test.ts`
- Seed two `__watched__` rows for one user with overlapping items, then run the dedupe SQL from the
  migration file. Expect one row, the union of items, and the earliest `added_at` kept.
- Drop and recreate the index inside the test so the duplicate seed is possible.

### 5.3 Recommendations
- A unit or integration check that `getUserSystemExcludedMovieIds` includes items from a marked
  watchlist.

### 5.4 Frontend
- Vitest for `useCollectionToggles`: watchlist and collection ops batch into one flush; add → remove
  → add within one burst is a no-op.

## 6. Steps and verification

Each step ends with its check passing before the next starts.

| Step | Work | Check |
|---|---|---|
| 1 | Migration 0032, `schema.ts`, `systemCollections.ts`; switch watched and not interested to the race-safe helper | `npm run test:integration` in `backend/` (existing suites + 5.1 #2 + 5.2) |
| 2 | `watchlistController.ts`, routes, validators | 5.1 #1, #3–10, #15 |
| 3 | Existing endpoint changes (membership, watched toggle, bulk, list/detail) | 5.1 #11–14 |
| 4 | Recommendation exclusions and doc | 5.3; existing recommendation tests |
| 5 | Frontend data layer + `SaveToCollectionPopover` + `useCollectionToggles` | `npm run build` (tsc + eslint + vite), 5.4 |
| 6 | `/watchlist` page, entry points, badges | `npm run build`; manual check below |
| 7 | Mark/unmark UI, merge dialog, picker | `npm run build`; manual check below |

**Manual check** (desktop and mobile widths):
- Add a title from the save menu; the internal watchlist is created and shown at `/watchlist`.
- Mark a shared collection as the watchlist; the merge dialog shows the right count; the Collections
  page shows the badge; the save menu shows it once at the top.
- Mark the title Watched; it disappears from the watchlist.
- Select all in a collection, Move, then Watchlist; the toast reports skipped watched titles.
- Unmark; the collection stays and `/watchlist` is empty.
- On the Collections page: the pinned Watchlist row opens `/watchlist`. Mark and unmark a collection
  from its row's "⋯" menu; the row spinner shows, the marked row moves to the top and the pinned row
  goes away. Try it on a collection that feeds recommendations to see the warning.

**After deploy:**
```sql
SELECT owner_id, COUNT(*) FROM collections WHERE is_watchlist GROUP BY 1 HAVING COUNT(*) > 1;  -- expect 0
SELECT owner_id, name, COUNT(*) FROM collections WHERE is_system GROUP BY 1, 2 HAVING COUNT(*) > 1;  -- expect 0
```
