import { sql } from './db.js';
import { generateId } from './utils.js';

export const WATCHED_COLLECTION_NAME = '__watched__';
export const NOT_INTERESTED_COLLECTION_NAME = '__not_interested__';
export const WATCHLIST_COLLECTION_NAME = '__watchlist__';

/**
 * Returns the id of the user's system collection with this name, creating it if needed.
 * The unique index on (owner_id, name) for system collections makes concurrent calls
 * converge on one row: the losing insert does nothing and the select finds the winner.
 */
export async function getOrCreateSystemCollection(
    userId: string,
    name: string,
    description: string
): Promise<string> {
    await sql`
        INSERT INTO collections (id, name, description, owner_id, is_system)
        VALUES (${generateId(21)}, ${name}, ${description}, ${userId}, true)
        ON CONFLICT DO NOTHING
    `;

    const rows = await sql`
        SELECT id FROM collections
        WHERE owner_id = ${userId} AND is_system = true AND name = ${name}
        LIMIT 1
    ` as Array<{ id: string }>;

    if (rows.length === 0) {
        throw new Error(`Failed to get or create system collection ${name}`);
    }
    return rows[0].id;
}

export type WatchlistRef = {
    id: string;
    name: string;
    isInternal: boolean;
    isPublic: boolean;
};

type WatchlistRow = { id: string; name: string; is_system: boolean; is_public: boolean | null };

const toWatchlistRef = (row: WatchlistRow): WatchlistRef => ({
    id: row.id,
    name: row.name,
    isInternal: Boolean(row.is_system),
    isPublic: Boolean(row.is_public),
});

const selectWatchlist = async (userId: string): Promise<WatchlistRef | null> => {
    const rows = await sql`
        SELECT id, name, is_system, is_public FROM collections
        WHERE owner_id = ${userId} AND is_watchlist = true
        LIMIT 1
    ` as WatchlistRow[];
    return rows.length > 0 ? toWatchlistRef(rows[0]) : null;
};

/**
 * The user's watchlist, either the internal one or a collection they marked.
 * With create, makes the internal watchlist when the user has none. The insert has no
 * conflict target, so it does nothing if a marked collection already holds the one
 * watchlist slot, and the select returns that collection.
 */
export async function getWatchlist(
    userId: string,
    opts: { create?: boolean } = {}
): Promise<WatchlistRef | null> {
    const existing = await selectWatchlist(userId);
    if (existing || !opts.create) return existing;

    await sql`
        INSERT INTO collections (id, name, description, owner_id, is_system, is_watchlist)
        VALUES (${generateId(21)}, ${WATCHLIST_COLLECTION_NAME}, 'System collection for watchlist items', ${userId}, true, true)
        ON CONFLICT DO NOTHING
    `;

    const created = await selectWatchlist(userId);
    if (!created) {
        throw new Error('Failed to get or create watchlist');
    }
    return created;
}

/**
 * Removes a title from the user's own Watched collection. Putting a title on
 * your watchlist means you want to watch it (again), so it stops counting as
 * watched; this mirrors marking a title watched taking it off the watchlist.
 * Returns true when a watched mark was removed.
 */
export async function clearWatchedMark(userId: string, mediaId: string): Promise<boolean> {
    const removed = await sql`
        DELETE FROM collection_movies
        WHERE movie_id = ${mediaId}
          AND collection_id IN (
              SELECT id FROM collections
              WHERE owner_id = ${userId} AND is_system = true AND name = ${WATCHED_COLLECTION_NAME}
          )
        RETURNING id
    `;
    return removed.length > 0;
}
