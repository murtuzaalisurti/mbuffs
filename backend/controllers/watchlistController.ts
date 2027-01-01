import { Request, Response, NextFunction } from 'express';
import { sql } from '../lib/db.js';
import { generateId } from '../lib/utils.js';
import { addToWatchlistSchema, markWatchlistSchema } from '../lib/validators.js';
import { clearWatchedMark, getWatchlist } from '../lib/systemCollections.js';
import { expireRecommendationCache, warmPersonalizedRecommendationCache } from '../services/recommendationService.js';
import { scheduleBackground } from '../lib/waitUntilHelper.js';
import { parseStoredMediaId, warmMediaMetadata } from '../services/mediaMetadataService.js';
import { notifyCollectionItemAdded } from './collectionController.js';

// Postgres unique_violation
const UNIQUE_VIOLATION = '23505';

// Watchlist items only change what is excluded, not the taste signal, so expiring is
// enough; the next recommendations request rebuilds. Warming on every save-menu
// toggle would start a full generation per click.
const refreshRecommendations = async (userId: string) => {
    await expireRecommendationCache(userId);
};

/**
 * GET /collections/watchlist
 * The user's watchlist (internal or marked) and its items. Null when there is none yet.
 */
export const getWatchlistHandler = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    if (!userId) {
        res.sendStatus(401);
        return;
    }

    try {
        const watchlist = await getWatchlist(userId);
        if (!watchlist) {
            res.status(200).json({ watchlist: null, items: [] });
            return;
        }

        const items = await sql`
            SELECT movie_id, added_at
            FROM collection_movies
            WHERE collection_id = ${watchlist.id}
            ORDER BY added_at DESC
        ` as Array<{ movie_id: string; added_at: string }>;

        res.status(200).json({ watchlist, items });
    } catch (error) {
        next(error);
    }
};

/**
 * POST /collections/watchlist/items/:mediaId
 * Adds a title, creating the internal watchlist if the user has none. Idempotent.
 * A title the user had marked watched loses that mark (removedFromWatched).
 */
export const addToWatchlist = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { mediaId } = req.params;
    if (!userId) {
        res.sendStatus(401);
        return;
    }

    const validation = addToWatchlistSchema.safeParse(req.body ?? {});
    if (!validation.success) {
        res.status(400).json({ message: 'Validation failed', errors: validation.error.issues });
        return;
    }
    const { title, posterPath, mediaType } = validation.data;

    try {
        const watchlist = (await getWatchlist(userId, { create: true }))!;

        const inserted = await sql`
            INSERT INTO collection_movies (id, collection_id, movie_id, added_by_user_id)
            VALUES (${generateId(21)}, ${watchlist.id}, ${mediaId}, ${userId})
            ON CONFLICT (collection_id, movie_id) DO NOTHING
            RETURNING id
        `;
        const added = inserted.length > 0;
        const removedFromWatched = await clearWatchedMark(userId, String(mediaId));

        if (removedFromWatched) {
            // Watched titles shape taste, so rebuild like the watched toggle does
            await expireRecommendationCache(userId);
            warmPersonalizedRecommendationCache(userId);
        } else if (added) {
            await refreshRecommendations(userId);
        }
        if (added) {
            const mediaRef = parseStoredMediaId(String(mediaId));
            if (mediaRef) scheduleBackground(warmMediaMetadata(mediaRef));
        }

        res.status(200).json({ added, collectionId: watchlist.id, removedFromWatched });

        // A marked collection may be shared; tell its collaborators like a normal add
        if (added && !watchlist.isInternal) {
            await notifyCollectionItemAdded({
                collectionId: watchlist.id,
                collectionName: watchlist.name,
                ownerId: userId,
                actorId: userId,
                movieId: String(mediaId),
                mediaType,
                title,
                posterPath,
            });
        }
    } catch (error) {
        next(error);
    }
};

/**
 * DELETE /collections/watchlist/items/:mediaId
 * Removes a title from the user's watchlist. Idempotent.
 */
export const removeFromWatchlist = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { mediaId } = req.params;
    if (!userId) {
        res.sendStatus(401);
        return;
    }

    try {
        const removed = await sql`
            DELETE FROM collection_movies
            WHERE movie_id = ${mediaId}
              AND collection_id IN (
                  SELECT id FROM collections
                  WHERE owner_id = ${userId} AND is_watchlist = true
              )
            RETURNING id
        `;

        if (removed.length > 0) {
            await refreshRecommendations(userId);
        }

        res.status(204).send();
    } catch (error) {
        next(error);
    }
};

type MarkResult =
    | { kind: 'ok'; collection: Record<string, unknown>; mergedCount: number }
    | { kind: 'requires-merge'; itemCount: number };

const markOnce = async (userId: string, targetId: string, confirmMerge: boolean): Promise<MarkResult> => {
    const internalRows = await sql`
        SELECT c.id, (SELECT COUNT(*)::int FROM collection_movies cm WHERE cm.collection_id = c.id) AS item_count
        FROM collections c
        WHERE c.owner_id = ${userId} AND c.is_system = true AND c.is_watchlist = true
        LIMIT 1
    ` as Array<{ id: string; item_count: number }>;

    const internal = internalRows[0];
    const itemCount = internal ? Number(internal.item_count) : 0;

    if (itemCount > 0 && !confirmMerge) {
        return { kind: 'requires-merge', itemCount };
    }

    // Order matters: the old watchlist must lose its flag (or be deleted) before the
    // target gains it, or the one-watchlist-per-user index rejects the update.
    const results = await sql.transaction((txn) => [
        ...(internal
            ? [
                txn`
                    INSERT INTO collection_movies (id, collection_id, movie_id, added_by_user_id, is_movie, added_at)
                    SELECT gen_random_uuid()::text, ${targetId}, movie_id, added_by_user_id, is_movie, added_at
                    FROM collection_movies
                    WHERE collection_id = ${internal.id}
                    ON CONFLICT (collection_id, movie_id)
                    DO UPDATE SET added_at = LEAST(collection_movies.added_at, EXCLUDED.added_at)
                `,
                txn`
                    DELETE FROM collections
                    WHERE id = ${internal.id} AND owner_id = ${userId}
                      AND is_system = true AND is_watchlist = true
                `,
            ]
            : []),
        txn`
            UPDATE collections SET is_watchlist = false
            WHERE owner_id = ${userId} AND is_watchlist = true AND id <> ${targetId}
        `,
        txn`
            UPDATE collections
            SET is_watchlist = true, updated_at = CURRENT_TIMESTAMP
            WHERE id = ${targetId} AND owner_id = ${userId} AND is_system = false
            RETURNING *
        `,
    ]);

    const updated = results[results.length - 1] as Array<Record<string, unknown>>;
    return { kind: 'ok', collection: updated[0], mergedCount: itemCount };
};

/**
 * PUT /collections/:collectionId/watchlist
 * Makes an owned collection the user's watchlist. If the internal watchlist has items,
 * the caller must confirm merging them in (409 requiresMerge otherwise).
 * Ownership and non-system checks run in requireCollectionOwner.
 */
export const markAsWatchlist = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { collectionId } = req.params;
    if (!userId) {
        res.sendStatus(401);
        return;
    }

    const validation = markWatchlistSchema.safeParse(req.body ?? {});
    if (!validation.success) {
        res.status(400).json({ message: 'Validation failed', errors: validation.error.issues });
        return;
    }
    const confirmMerge = validation.data.confirmMerge === true;

    try {
        const current = await getWatchlist(userId);
        if (current?.id === collectionId) {
            const rows = await sql`SELECT * FROM collections WHERE id = ${collectionId}`;
            res.status(200).json({ collection: rows[0], mergedCount: 0 });
            return;
        }

        let result: MarkResult | null = null;
        // A concurrent mark can win the one-watchlist slot between our read and write;
        // retry once against the new state.
        for (let attempt = 0; attempt < 2 && !result; attempt++) {
            try {
                result = await markOnce(userId, collectionId, confirmMerge);
            } catch (error) {
                const code = (error as { code?: string }).code;
                if (code !== UNIQUE_VIOLATION) throw error;
            }
        }

        if (!result) {
            res.status(409).json({ message: 'Watchlist changed, try again' });
            return;
        }

        if (result.kind === 'requires-merge') {
            res.status(409).json({ requiresMerge: true, itemCount: result.itemCount });
            return;
        }

        await refreshRecommendations(userId);
        res.status(200).json({ collection: result.collection, mergedCount: result.mergedCount });
    } catch (error) {
        next(error);
    }
};

/**
 * DELETE /collections/:collectionId/watchlist
 * Turns a marked collection back into a normal one. Its items stay.
 */
export const unmarkAsWatchlist = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { collectionId } = req.params;
    if (!userId) {
        res.sendStatus(401);
        return;
    }

    try {
        const rows = await sql`
            UPDATE collections
            SET is_watchlist = false, updated_at = CURRENT_TIMESTAMP
            WHERE id = ${collectionId} AND owner_id = ${userId} AND is_watchlist = true
            RETURNING *
        `;

        if (rows.length === 0) {
            res.status(400).json({ message: 'This collection is not your watchlist' });
            return;
        }

        await refreshRecommendations(userId);
        res.status(200).json({ collection: rows[0] });
    } catch (error) {
        next(error);
    }
};
