import { Request, Response, NextFunction } from 'express';
import { sql } from '../lib/db.js';
import { generateId } from '../lib/utils.js';
import { z } from 'zod';
import {
    createCollectionSchema,
    updateCollectionSchema,
    addMovieSchema,
    addCollaboratorSchema,
    updateCollaboratorSchema,
    bulkOperationSchema
} from '../lib/validators.js';

import {
    CollectionCollaborator, 
    CollectionMovieEntry, 
    CollectionSummary, 
    CollectionRow
} from '../lib/types.js'; 
import {
    expireRecommendationCache,
    expireRecommendationCacheByCollection,
    warmPersonalizedRecommendationCache
} from '../services/recommendationService.js';
import { createNotification } from '../services/notificationService.js';
import { scheduleBackground } from '../lib/waitUntilHelper.js';
import { parseStoredMediaId, warmMediaMetadata } from '../services/mediaMetadataService.js';
import { checkCollectionOwnership } from '../middleware/collectionAuthMiddleware.js';
import {
    WATCHED_COLLECTION_NAME,
    NOT_INTERESTED_COLLECTION_NAME,
    getOrCreateSystemCollection,
    getWatchlist,
    clearWatchedMark,
} from '../lib/systemCollections.js';

// Bulk copy/move target meaning "the user's watchlist", which may not exist yet
const WATCHLIST_TARGET_ID = 'watchlist';

/** Notify the other members (owner and collaborators, not the actor) that a title was added. */
export const notifyCollectionItemAdded = async (params: {
    collectionId: string;
    collectionName: string;
    ownerId: string;
    actorId: string;
    movieId: string;
    mediaType?: 'movie' | 'tv';
    title?: string;
    posterPath?: string | null;
}) => {
    const { collectionId, collectionName, ownerId, actorId, movieId, mediaType, title, posterPath } = params;

    const collaborators = (await sql`
        SELECT cc.user_id FROM collection_collaborators cc
        WHERE cc.collection_id = ${collectionId}
    `) as Array<{ user_id: string }>;

    const recipientIds = [
        ...(ownerId && ownerId !== actorId ? [ownerId] : []),
        ...collaborators.map((c) => c.user_id).filter((uid) => uid !== actorId),
    ];

    if (recipientIds.length === 0) return;

    const notifPayload = {
        collection_id: collectionId,
        collection_name: collectionName,
        tmdb_id: movieId,
        media_type: mediaType || undefined,
        title: title || undefined,
        poster_path: posterPath || undefined,
    };

    scheduleBackground((async () => {
        for (const recipientId of recipientIds) {
            try {
                await createNotification({
                    recipientId,
                    senderId: actorId,
                    type: 'collection_item_added',
                    payload: notifPayload,
                });
            } catch (err) {
                console.error('[notifications] Failed to notify collection member:', err);
            }
        }
    })());
};

interface CollectionDetailsResponse {
    collection: CollectionSummary;
    movies: CollectionMovieEntry[];
    collaborators: CollectionCollaborator[];
}

//modify collectionSummary type
export const getUserCollections = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    if (!userId) {
        res.sendStatus(401);
        return;
    }
    try {
        // Get collections with preview movie IDs (up to 4 per collection)
        // Using a subquery approach to avoid DISTINCT issues with JSON
        // Also includes user's permission: 'owner', 'edit', or 'view'
        const collections = await sql`
            SELECT c.id, c.name, c.description, c.is_public, c.owner_id, c.created_at, c.updated_at,
                   (c.is_watchlist AND c.owner_id = ${userId}) as is_watchlist,
                   u.username as owner_username, COALESCE(u.image, u.avatar_url) as owner_avatar,
                   (
                       SELECT COALESCE(json_agg(movie_id), '[]'::json)
                       FROM (
                           SELECT movie_id
                           FROM collection_movies
                           WHERE collection_id = c.id
                           ORDER BY added_at DESC
                           LIMIT 4
                       ) sub
                   ) as preview_movie_ids,
                   CASE 
                       WHEN c.owner_id = ${userId} THEN 'owner'
                       ELSE (
                           SELECT cc.permission 
                           FROM collection_collaborators cc 
                           WHERE cc.collection_id = c.id AND cc.user_id = ${userId}
                       )
                   END as user_permission
            FROM collections c
            JOIN "user" u ON c.owner_id = u.id
            WHERE c.id IN (
                SELECT DISTINCT col.id
                FROM collections col
                LEFT JOIN collection_collaborators cc ON col.id = cc.collection_id
                WHERE (col.owner_id = ${userId} OR cc.user_id = ${userId})
                  AND (col.is_system = false OR col.is_system IS NULL)
            )
            ORDER BY c.updated_at DESC
        `;
        res.status(200).json({ collections: collections });
    } catch (error) {
        next(error);
    }
};

export const getCollectionById = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { collectionId } = req.params;
    try {
        const collectionResult = await sql`
            SELECT c.*, u.username as owner_username, COALESCE(u.image, u.avatar_url) as owner_avatar,
                   (
                       SELECT cc.permission
                       FROM collection_collaborators cc
                       WHERE cc.collection_id = c.id AND cc.user_id = ${userId ?? ''}
                       LIMIT 1
                   ) as collaborator_permission
            FROM collections c
            JOIN "user" u ON c.owner_id = u.id
            WHERE c.id = ${collectionId}
        `;

        if (collectionResult.length === 0) {
            res.status(404).json({ message: 'Collection not found' });
            return;
        }
        const collectionData = collectionResult[0];
        
        const collectionSummary: CollectionSummary = {
             id: collectionData.id,
             name: collectionData.name,
             description: collectionData.description,
             is_public: collectionData.is_public,
             owner_id: collectionData.owner_id,
             created_at: collectionData.created_at,
             updated_at: collectionData.updated_at,
             owner_username: collectionData.owner_username,
             owner_avatar: collectionData.owner_avatar,
             user_permission: !userId
                ? undefined
                : collectionData.owner_id === userId
                    ? 'owner'
                    : (collectionData.collaborator_permission as 'view' | 'edit' | null) ?? undefined,
             is_watchlist: Boolean(userId) && collectionData.owner_id === userId && Boolean(collectionData.is_watchlist),
        };

        const canViewMembers = collectionSummary.user_permission === 'owner' || collectionSummary.user_permission === 'edit' || collectionSummary.user_permission === 'view';

        const moviesResult = await sql`
            SELECT cm.movie_id, cm.is_movie, cm.added_at, cm.added_by_user_id, COALESCE(u.username, u.name) as added_by_username
            FROM collection_movies cm
            LEFT JOIN "user" u ON cm.added_by_user_id = u.id
            WHERE cm.collection_id = ${collectionId}
            ORDER BY cm.added_at DESC
        `;

        const collaboratorsResult = canViewMembers ? await sql`
            SELECT cc.user_id, cc.permission, COALESCE(u.username, u.name) as username, u.email, COALESCE(u.image, u.avatar_url) as avatar_url
            FROM collection_collaborators cc
            JOIN "user" u ON cc.user_id = u.id
            WHERE cc.collection_id = ${collectionId}
        ` : [];
        
        const responseData: CollectionDetailsResponse = {
             collection: collectionSummary,
             movies: (moviesResult as (CollectionMovieEntry & { added_by_username: string | null; added_by_user_id: string | null })[]).map(m => ({ movie_id: m.movie_id, added_at: m.added_at, added_by_username: canViewMembers ? m.added_by_username : null, added_by_user_id: m.added_by_user_id, is_movie: m.is_movie })), 
             collaborators: collaboratorsResult as CollectionCollaborator[]
        };

        res.status(200).json(responseData);
    } catch (error) {
        next(error);
    }
};

// Which of the user's collections contain a given media item, in one query.
// Covers the same collections as getUserCollections (owned or shared, excluding
// system collections), so the detail page doesn't need every collection's items.
export const getMediaCollectionMembership = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { mediaId } = req.params;
    if (!userId) {
        res.sendStatus(401);
        return;
    }
    try {
        const rows = await sql`
            SELECT c.id AS collection_id,
                   cm.id IS NOT NULL AS has_media,
                   cm.added_by_user_id
            FROM collections c
            LEFT JOIN collection_movies cm
                ON cm.collection_id = c.id AND cm.movie_id = ${mediaId}
            WHERE (
                    c.owner_id = ${userId}
                    OR EXISTS (
                        SELECT 1 FROM collection_collaborators cc
                        WHERE cc.collection_id = c.id AND cc.user_id = ${userId}
                    )
                )
              AND (c.is_system = false OR c.is_system IS NULL)
        ` as Array<{ collection_id: string; has_media: boolean; added_by_user_id: string | null }>;

        const membership: Record<string, { hasMedia: boolean; addedByUserId: string | null }> = {};
        for (const row of rows) {
            membership[row.collection_id] = {
                hasMedia: row.has_media,
                addedByUserId: row.added_by_user_id ?? null,
            };
        }

        // The user's own watchlist, internal (hidden above) or marked
        const watchlistRows = await sql`
            SELECT c.id AS collection_id,
                   cm.id IS NOT NULL AS has_media,
                   cm.added_by_user_id
            FROM collections c
            LEFT JOIN collection_movies cm
                ON cm.collection_id = c.id AND cm.movie_id = ${mediaId}
            WHERE c.owner_id = ${userId} AND c.is_watchlist = true
            LIMIT 1
        ` as Array<{ collection_id: string; has_media: boolean; added_by_user_id: string | null }>;

        const watchlist = watchlistRows.length > 0
            ? {
                collectionId: watchlistRows[0].collection_id,
                hasMedia: watchlistRows[0].has_media,
                addedByUserId: watchlistRows[0].added_by_user_id ?? null,
            }
            : null;

        res.status(200).json({ membership, watchlist });
    } catch (error) {
        next(error);
    }
};

export const createCollection = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    if (!userId) { 
        res.sendStatus(401);
        return;
     }
    try {
        const validation = createCollectionSchema.safeParse(req.body);
        if (!validation.success) {
            res.status(400).json({ message: 'Validation failed', errors: validation.error.issues });
            return;
        }
        const { name, description, is_public = false } = validation.data;
        const newCollectionId = generateId(21);
        const newShareableId = generateId(12);

        const result = await sql`
            INSERT INTO collections (id, name, description, is_public, owner_id, shareable_id)
            VALUES (${newCollectionId}, ${name}, ${description}, ${is_public}, ${userId}, ${newShareableId})
            RETURNING *
        `;

        res.status(201).json({ collection: result[0] as CollectionRow });
    } catch(error) {
        next(error);
    }
};

export const updateCollection = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { collectionId } = req.params;
    if (!userId) { 
        res.sendStatus(401);
        return;
     }
    try {
        const validation = updateCollectionSchema.safeParse(req.body);
        if (!validation.success) {
            res.status(400).json({ message: 'Validation failed', errors: validation.error.issues });
            return;
        }
        const { name, description, is_public } = validation.data;

        const hasName = Object.prototype.hasOwnProperty.call(validation.data, 'name');
        const hasDescription = Object.prototype.hasOwnProperty.call(validation.data, 'description');
        const hasIsPublic = Object.prototype.hasOwnProperty.call(validation.data, 'is_public');

        if (!hasName && !hasDescription && !hasIsPublic) {
             res.status(400).json({ message: 'No update data provided' });
             return;
        }

        const result = await sql`
            UPDATE collections
            SET
                updated_at = CURRENT_TIMESTAMP,
                name = CASE WHEN ${hasName} THEN ${name} ELSE name END,
                description = CASE WHEN ${hasDescription} THEN ${description} ELSE description END,
                is_public = CASE WHEN ${hasIsPublic} THEN ${is_public} ELSE is_public END
            WHERE id = ${collectionId}
              AND owner_id = ${userId}
              AND is_system = false
            RETURNING *
        `;

        if (result.length === 0) {
            res.status(404).json({ message: 'Collection not found or no changes made' });
            return;
        }

        res.status(200).json({ collection: result[0] as CollectionRow });
    } catch(error) {
        next(error);
    }
};

export const deleteCollection = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { collectionId } = req.params;
    if (!userId) { 
        res.sendStatus(401);
        return;
    }
    try {
        const affectedRecommendationUsersResult = await sql`
            SELECT DISTINCT user_id
            FROM user_recommendation_collections
            WHERE collection_id = ${collectionId}
        `;
        const affectedRecommendationUsers = (affectedRecommendationUsersResult as Array<{ user_id: string }>)
            .map((row) => row.user_id);

        const deleteResult = await sql`
            DELETE FROM collections
            WHERE id = ${collectionId} AND owner_id = ${userId} AND is_system = false
            RETURNING id
        `;

        if (deleteResult.length === 0) {
            const exists = await sql`SELECT 1 FROM collections WHERE id = ${collectionId}`;
            if (exists.length > 0) {
                res.status(403).json({ message: 'Forbidden: Only the owner can delete this collection' });
            } else {
                res.status(404).json({ message: 'Collection not found' });
            }
            return;
        }

        if (affectedRecommendationUsers.length > 0) {
            await Promise.all(
                affectedRecommendationUsers.map((affectedUserId) =>
                    expireRecommendationCache(affectedUserId)
                )
            );
        }

        res.status(204).send();
    } catch(error) {
        next(error);
    }
};

export const addMovieToCollection = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { collectionId } = req.params;
    if (!userId) {
        res.sendStatus(401);
        return;
    }
    try {
        // Check if user is owner or has edit permission
        const permissionCheck = await sql`
            SELECT
                CASE
                    WHEN c.owner_id = ${userId} THEN 'owner'
                    WHEN cc.permission = 'edit' THEN 'edit'
                    WHEN cc.permission = 'view' THEN 'view'
                    ELSE NULL
                END as role,
                c.name as collection_name,
                c.owner_id,
                c.is_watchlist
            FROM collections c
            LEFT JOIN collection_collaborators cc ON c.id = cc.collection_id AND cc.user_id = ${userId}
            WHERE c.id = ${collectionId}
        `;

        if (permissionCheck.length === 0) {
            res.status(404).json({ message: 'Collection not found' });
            return;
        }

        const role = permissionCheck[0].role;
        if (!role || role === 'view') {
            res.status(403).json({ message: 'You do not have permission to add items to this collection' });
            return;
        }

        const validation = addMovieSchema.safeParse(req.body);
        if (!validation.success) {
            res.status(400).json({ message: 'Validation failed', errors: validation.error.issues });
            return;
        }
        const { movieId, title, posterPath, mediaType } = validation.data;
        const newEntryId = generateId(21);

        try {
            const result = await sql`
                INSERT INTO collection_movies (id, collection_id, movie_id, added_by_user_id)
                VALUES (${newEntryId}, ${collectionId}, ${movieId}, ${userId})
                RETURNING id, movie_id, added_at
            `;

            await expireRecommendationCacheByCollection(collectionId);

            // The owner adding to their marked watchlist wants to watch it (again):
            // clear their Watched mark, as a watchlist add does. Collaborators' adds
            // leave everyone's Watched alone.
            let removedFromWatched = false;
            if (role === 'owner' && permissionCheck[0].is_watchlist) {
                removedFromWatched = await clearWatchedMark(userId, String(movieId));
                if (removedFromWatched) {
                    await expireRecommendationCache(userId);
                    warmPersonalizedRecommendationCache(userId);
                }
            }

            res.status(201).json({
                movieEntry: result[0] as {id: string, movie_id: number, added_at: string},
                removedFromWatched,
            });

            await notifyCollectionItemAdded({
                collectionId,
                collectionName: permissionCheck[0].collection_name,
                ownerId: permissionCheck[0].owner_id,
                actorId: userId,
                movieId: typeof movieId === 'string' ? movieId : String(movieId),
                mediaType,
                title,
                posterPath,
            });
        } catch (insertError: any) { // eslint-disable-line @typescript-eslint/no-explicit-any
            if (insertError.code === '23505') {
                res.status(409).json({ message: 'Movie already exists in this collection' });
            } else {
                next(insertError);
            }
        }
    } catch (error) {
        next(error);
    }
};

export const removeMovieFromCollection = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { collectionId, movieId } = req.params;
    if (!userId) { 
        res.sendStatus(401);
        return;
    }
    try {
        // Check user's role and get movie's added_by_user_id
        const permissionCheck = await sql`
            SELECT 
                CASE 
                    WHEN c.owner_id = ${userId} THEN 'owner'
                    WHEN cc.permission = 'edit' THEN 'edit'
                    WHEN cc.permission = 'view' THEN 'view'
                    ELSE NULL
                END as role,
                cm.added_by_user_id
            FROM collections c
            LEFT JOIN collection_collaborators cc ON c.id = cc.collection_id AND cc.user_id = ${userId}
            LEFT JOIN collection_movies cm ON c.id = cm.collection_id AND cm.movie_id = ${movieId}
            WHERE c.id = ${collectionId}
        `;

        if (permissionCheck.length === 0) {
            res.status(404).json({ message: 'Collection not found' });
            return;
        }

        const { role, added_by_user_id } = permissionCheck[0];
        
        if (!role || role === 'view') {
            res.status(403).json({ message: 'You do not have permission to remove items from this collection' });
            return;
        }

        // Edit role can only remove items they added, owner can remove any
        if (role === 'edit' && added_by_user_id !== userId) {
            res.status(403).json({ message: 'You can only remove items that you added' });
            return;
        }

        // movie_id can be a number (for movies) or string with 'tv' suffix (for TV shows)
        const deleteResult = await sql`
            DELETE FROM collection_movies
            WHERE collection_id = ${collectionId} AND movie_id = ${movieId}
            RETURNING id
        `;

        if (deleteResult.length === 0) {
            res.status(404).json({ message: 'Movie not found in this collection' });
            return;
        }

        await expireRecommendationCacheByCollection(collectionId);

        res.status(204).send();
    } catch (error) {
        next(error);
    }
};

// ============================================================================
// BULK ITEM ACTIONS (COPY / MOVE / REMOVE)
// ============================================================================

export const bulkItemAction = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { collectionId: sourceCollectionId } = req.params;
    if (!userId) {
        res.sendStatus(401);
        return;
    }
    try {
        const validation = bulkOperationSchema.safeParse(req.body);
        if (!validation.success) {
            res.status(400).json({ message: 'Validation failed', errors: validation.error.issues });
            return;
        }
        const { action, movieIds } = validation.data;
        let targetCollectionId = validation.data.targetCollectionId;

        if (action !== 'remove' && !targetCollectionId) {
            res.status(400).json({ message: 'Target collection ID is required for copy/move' });
            return;
        }

        // 'watchlist' targets the user's watchlist of either kind. Look it up without
        // creating it here; the internal one is only created once the source checks pass.
        // A marked collection targeted by its own id counts as the watchlist too.
        const existingWatchlist = action !== 'remove' ? await getWatchlist(userId) : null;
        const targetsWatchlistAlias = action !== 'remove' && targetCollectionId === WATCHLIST_TARGET_ID;
        const targetsWatchlist = targetsWatchlistAlias
            || (existingWatchlist !== null && targetCollectionId === existingWatchlist.id);
        if (targetsWatchlistAlias) {
            targetCollectionId = existingWatchlist?.id;
        }

        if (action !== 'remove' && sourceCollectionId === targetCollectionId) {
            res.status(400).json({ message: 'Source and target collections cannot be the same' });
            return;
        }

        // --- Check source collection permissions ---
        const sourceCheck = await sql`
            SELECT c.owner_id, c.is_public, c.name, c.is_system, c.is_watchlist,
                CASE
                    WHEN c.owner_id = ${userId} THEN 'owner'
                    WHEN cc.permission = 'edit' THEN 'edit'
                    WHEN cc.permission = 'view' THEN 'view'
                    ELSE NULL
                END as role
            FROM collections c
            LEFT JOIN collection_collaborators cc ON c.id = cc.collection_id AND cc.user_id = ${userId}
            WHERE c.id = ${sourceCollectionId}
        `;

        if (sourceCheck.length === 0) {
            res.status(404).json({ message: 'Source collection not found' });
            return;
        }

        const sourceRole = sourceCheck[0].role as 'owner' | 'edit' | 'view' | null;
        const sourceIsPublic = Boolean(sourceCheck[0].is_public);

        // The source is the user's own watchlist, internal or marked
        const sourceIsOwnWatchlist = Boolean(sourceCheck[0].is_watchlist) && sourceRole === 'owner';

        // System collections are managed only via their toggle endpoints, except the
        // user's internal watchlist, whose page offers copy, move and remove.
        if (sourceCheck[0].is_system && !sourceIsOwnWatchlist) {
            res.status(403).json({ message: 'Forbidden: System collections cannot be modified directly' });
            return;
        }

        if (action === 'move' || action === 'remove') {
            if (!sourceRole || sourceRole === 'view') {
                res.status(403).json({ message: `You need edit permission on the source collection to ${action} items` });
                return;
            }
        } else {
            if (!sourceRole && !sourceIsPublic) {
                res.status(403).json({ message: 'You do not have access to the source collection' });
                return;
            }
        }

        // --- Check target collection permissions (skip for remove) ---
        // The user's own watchlist needs no check: they own it, and the internal
        // one is the only system collection bulk actions may write to.
        if (targetsWatchlistAlias) {
            targetCollectionId = (await getWatchlist(userId, { create: true }))!.id;
            if (targetCollectionId === sourceCollectionId) {
                res.status(400).json({ message: 'Source and target collections cannot be the same' });
                return;
            }
        } else if (action !== 'remove' && targetCollectionId) {
            const targetCheck = await sql`
                SELECT c.owner_id, c.name, c.is_system,
                    CASE
                        WHEN c.owner_id = ${userId} THEN 'owner'
                        WHEN cc.permission = 'edit' THEN 'edit'
                        WHEN cc.permission = 'view' THEN 'view'
                        ELSE NULL
                    END as role
                FROM collections c
                LEFT JOIN collection_collaborators cc ON c.id = cc.collection_id AND cc.user_id = ${userId}
                WHERE c.id = ${targetCollectionId}
            `;

            if (targetCheck.length === 0) {
                res.status(404).json({ message: 'Target collection not found' });
                return;
            }

            if (targetCheck[0].is_system) {
                res.status(403).json({ message: 'Forbidden: System collections cannot be modified directly' });
                return;
            }

            const targetRole = targetCheck[0].role as 'owner' | 'edit' | 'view' | null;
            if (!targetRole || targetRole === 'view') {
                res.status(403).json({ message: 'You need edit permission on the target collection' });
                return;
            }
        }

        // --- Fetch matching items from source ---
        const sourceMovies = await sql`
            SELECT movie_id, is_movie, added_by_user_id
            FROM collection_movies
            WHERE collection_id = ${sourceCollectionId}
              AND movie_id = ANY(${movieIds}::text[])
        ` as Array<{ movie_id: string; is_movie: boolean | null; added_by_user_id: string | null }>;

        if (sourceMovies.length === 0) {
            res.status(404).json({ message: 'No matching items found in the source collection' });
            return;
        }

        // For move/remove by edit collaborator: only process items they added
        let moviesToProcess = sourceMovies;
        if ((action === 'move' || action === 'remove') && sourceRole === 'edit') {
            moviesToProcess = sourceMovies.filter((m) => m.added_by_user_id === userId);
        }

        if (moviesToProcess.length === 0) {
            res.status(403).json({ message: `You can only ${action} items that you added` });
            return;
        }

        // Titles the user already watched don't go into their watchlist, and stay in the source
        let skippedWatchedCount = 0;
        if (targetsWatchlist) {
            const watchedRows = await sql`
                SELECT cm.movie_id
                FROM collection_movies cm
                JOIN collections c ON cm.collection_id = c.id
                WHERE c.owner_id = ${userId}
                  AND c.is_system = true
                  AND c.name = ${WATCHED_COLLECTION_NAME}
                  AND cm.movie_id = ANY(${moviesToProcess.map((m) => m.movie_id)}::text[])
            ` as Array<{ movie_id: string }>;
            const watched = new Set(watchedRows.map((row) => row.movie_id));
            skippedWatchedCount = moviesToProcess.filter((m) => watched.has(m.movie_id)).length;
            moviesToProcess = moviesToProcess.filter((m) => !watched.has(m.movie_id));
        }

        // --- Insert into target (skip for remove) ---
        let addedCount = 0;
        let skippedCount = 0;

        if (action !== 'remove' && targetCollectionId && moviesToProcess.length > 0) {
            const ids = moviesToProcess.map(() => generateId(21));
            const targetMovieIds = moviesToProcess.map((m) => m.movie_id);
            const isMovies = moviesToProcess.map((m) => m.is_movie);

            const insertResult = await sql`
                INSERT INTO collection_movies (id, collection_id, movie_id, added_by_user_id, is_movie)
                SELECT id, ${targetCollectionId}, movie_id, ${userId}, is_movie
                FROM UNNEST(${ids}::text[], ${targetMovieIds}::text[], ${isMovies}::boolean[]) AS t(id, movie_id, is_movie)
                ON CONFLICT (collection_id, movie_id) DO NOTHING
                RETURNING movie_id
            ` as Array<{ movie_id: string }>;

            addedCount = insertResult.length;
            skippedCount = moviesToProcess.length - addedCount;
        }

        // --- Remove from source (for move and remove) ---
        let removedCount = 0;
        if ((action === 'move' || action === 'remove') && moviesToProcess.length > 0) {
            const deleteMovieIds = moviesToProcess.map((m) => m.movie_id);
            const deleteResult = await sql`
                DELETE FROM collection_movies
                WHERE collection_id = ${sourceCollectionId}
                  AND movie_id = ANY(${deleteMovieIds}::text[])
                RETURNING movie_id
            ` as Array<{ movie_id: string }>;
            removedCount = deleteResult.length;
        }

        // --- Expire recommendation caches ---
        await expireRecommendationCacheByCollection(sourceCollectionId);
        if (action !== 'remove' && targetCollectionId) {
            await expireRecommendationCacheByCollection(targetCollectionId);
        }
        if (targetsWatchlist || sourceIsOwnWatchlist) {
            // Watchlist items are excluded from the user's recommendations
            await expireRecommendationCache(userId);
        }

        res.status(200).json({
            action,
            addedCount,
            skippedCount,
            removedCount,
            skippedWatchedCount,
        });
    } catch (error) {
        next(error);
    }
};

export const addCollaborator = async (req: Request, res: Response, next: NextFunction) => {
    const inviterId = req.userId;
    const { collectionId } = req.params;
    if (!inviterId) { 
        res.sendStatus(401);
        return;
     }
    try {
        const validation = addCollaboratorSchema.safeParse(req.body);
        if (!validation.success) {
            res.status(400).json({ message: 'Validation failed', errors: validation.error.issues });
            return;
        }
        const { email, permission } = validation.data;

        // Defense in depth: only the collection owner may add collaborators.
        const ownership = await checkCollectionOwnership(inviterId, collectionId);
        if (!ownership.exists) {
            res.status(404).json({ message: 'Collection not found' });
            return;
        }
        if (!ownership.isOwner) {
            res.status(403).json({ message: 'Forbidden: Only the collection owner can manage collaborators' });
            return;
        }

        const userToInvite = await sql`SELECT id FROM "user" WHERE email = ${email}`;
        if (userToInvite.length === 0) {
            res.status(404).json({ message: `User with email ${email} not found` });
            return;
        }
        const inviteeId = (userToInvite[0] as {id: string}).id;

        const ownerCheck = await sql`SELECT 1 FROM collections WHERE id = ${collectionId} AND owner_id = ${inviteeId}`;
        if (ownerCheck.length > 0) {
             res.status(400).json({ message: 'Cannot add the collection owner as a collaborator' });
             return;
        }

        const newCollaboratorId = generateId(21);

        try {
            const insertResult = await sql`
                INSERT INTO collection_collaborators (id, collection_id, user_id, permission)
                VALUES (${newCollaboratorId}, ${collectionId}, ${inviteeId}, ${permission})
                RETURNING id, user_id, permission, added_at
            `;
            
            const collaboratorDetails = await sql`
                SELECT u.id as user_id, cc.permission, COALESCE(u.username, u.name) as username, u.email, COALESCE(u.image, u.avatar_url) as avatar_url
                FROM "user" u
                JOIN collection_collaborators cc ON u.id = cc.user_id
                WHERE cc.id = ${(insertResult[0] as {id: string}).id}
            `;

            res.status(201).json({ collaborator: collaboratorDetails[0] as CollectionCollaborator });
        } catch (insertError: any) { // eslint-disable-line @typescript-eslint/no-explicit-any
            if (insertError.code === '23505') {
                res.status(409).json({ message: 'User is already a collaborator on this collection' });
            } else {
                next(insertError);
            }
        }
    } catch(error) {
        next(error);
    }
};

export const updateCollaboratorPermission = async (req: Request, res: Response, next: NextFunction) => {
    const { collectionId, userId: collaboratorUserId } = req.params;
    const requesterId = req.userId;
    if (!requesterId) { 
        res.sendStatus(401);
        return;
     }
    try {
        const validation = updateCollaboratorSchema.safeParse(req.body);
        if (!validation.success) {
            res.status(400).json({ message: 'Validation failed', errors: validation.error.issues });
            return;
        }
        const { permission } = validation.data;

        // Defense in depth: only the collection owner may change collaborator roles.
        const ownership = await checkCollectionOwnership(requesterId, collectionId);
        if (!ownership.exists) {
            res.status(404).json({ message: 'Collection not found' });
            return;
        }
        if (!ownership.isOwner) {
            res.status(403).json({ message: 'Forbidden: Only the collection owner can manage collaborators' });
            return;
        }

        const result = await sql`
            UPDATE collection_collaborators
            SET permission = ${permission}
            WHERE collection_id = ${collectionId} AND user_id = ${collaboratorUserId}
            RETURNING id, user_id, permission
        `;

        if (result.length === 0) {
            res.status(404).json({ message: 'Collaborator not found on this collection' });
            return;
        }

        res.status(200).json({ collaborator: result[0] as {id: string, user_id: string, permission: string} });
    } catch(error) {
        next(error);
    }
};

export const removeCollaborator = async (req: Request, res: Response, next: NextFunction) => {
    const { collectionId, userId: collaboratorUserId } = req.params;
     const requesterId = req.userId;
    if (!requesterId) { 
        res.sendStatus(401);
        return;
    }
    try {
        // Defense in depth: the owner may remove anyone; a collaborator may remove
        // themselves (leave). Everyone else is forbidden.
        const isSelfLeave = requesterId === collaboratorUserId;
        const ownership = await checkCollectionOwnership(requesterId, collectionId);
        if (!ownership.exists) {
            res.status(404).json({ message: 'Collection not found' });
            return;
        }
        if (!ownership.isOwner && !isSelfLeave) {
            res.status(403).json({ message: 'Forbidden: Only the collection owner can manage collaborators' });
            return;
        }

        const deleteResult = await sql`
            DELETE FROM collection_collaborators
            WHERE collection_id = ${collectionId} AND user_id = ${collaboratorUserId}
            RETURNING id
        `;

        if (deleteResult.length === 0) {
            res.status(404).json({ message: 'Collaborator not found on this collection' });
            return;
        }

        res.status(204).send();
    } catch (error) {
        next(error);
    }
};

// ============================================================================
// WATCHED COLLECTION (System Collection)
// ============================================================================

const getSystemCollectionItemsByName = async (userId: string, collectionName: string) => {
    const result = await sql`
        SELECT cm.movie_id, cm.added_at
        FROM collection_movies cm
        JOIN collections c ON cm.collection_id = c.id
        WHERE c.owner_id = ${userId}
          AND c.is_system = true
          AND c.name = ${collectionName}
        ORDER BY cm.added_at DESC
    `;

    return result as { movie_id: string; added_at: string }[];
};

/**
 * Get the watched status for a specific media item
 */
export const getWatchedStatus = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { mediaId } = req.params;
    
    if (!userId) {
        res.sendStatus(401);
        return;
    }
    
    try {
        // Check if the media is in the user's watched collection
        const result = await sql`
            SELECT cm.id, cm.added_at
            FROM collection_movies cm
            JOIN collections c ON cm.collection_id = c.id
            WHERE c.owner_id = ${userId} 
              AND c.is_system = true 
              AND c.name = ${WATCHED_COLLECTION_NAME}
              AND cm.movie_id = ${mediaId}
            LIMIT 1
        `;
        
        res.status(200).json({ 
            isWatched: result.length > 0,
            watchedAt: result.length > 0 ? result[0].added_at : null
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Get watched status for multiple media items (batch)
 */
export const getWatchedStatusBatch = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { mediaIds } = req.body;
    
    if (!userId) {
        res.sendStatus(401);
        return;
    }
    
    if (!Array.isArray(mediaIds) || mediaIds.length === 0) {
        res.status(400).json({ message: 'mediaIds must be a non-empty array' });
        return;
    }
    
    try {
        const result = await sql`
            SELECT cm.movie_id, cm.added_at
            FROM collection_movies cm
            JOIN collections c ON cm.collection_id = c.id
            WHERE c.owner_id = ${userId} 
              AND c.is_system = true 
              AND c.name = ${WATCHED_COLLECTION_NAME}
              AND cm.movie_id = ANY(${mediaIds}::text[])
        `;
        
        // Create a map of mediaId -> watched info
        const watchedMap: Record<string, { isWatched: boolean; watchedAt: string | null }> = {};
        for (const mediaId of mediaIds) {
            const found = result.find((r) => r.movie_id === String(mediaId));
            watchedMap[mediaId] = {
                isWatched: !!found,
                watchedAt: found ? found.added_at : null
            };
        }
        
        res.status(200).json({ watchedStatus: watchedMap });
    } catch (error) {
        next(error);
    }
};

/**
 * Get all watched media entries for the authenticated user
 */
export const getWatchedItems = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;

    if (!userId) {
        res.sendStatus(401);
        return;
    }

    try {
        const items = await getSystemCollectionItemsByName(userId, WATCHED_COLLECTION_NAME);
        res.status(200).json({ items });
    } catch (error) {
        next(error);
    }
};

/**
 * Toggle watched status for a media item
 * Creates the watched collection if it doesn't exist
 */
export const toggleWatchedStatus = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { mediaId } = req.params;
    
    if (!userId) {
        res.sendStatus(401);
        return;
    }
    
    try {
        const collectionId = await getOrCreateSystemCollection(
            userId,
            WATCHED_COLLECTION_NAME,
            'System collection for watched items'
        );
        
        // Check if the media is already in the watched collection
        const existing = await sql`
            SELECT id FROM collection_movies 
            WHERE collection_id = ${collectionId} AND movie_id = ${mediaId}
            LIMIT 1
        `;
        
        if (existing.length > 0) {
            // Remove from watched
            await sql`
                DELETE FROM collection_movies 
                WHERE collection_id = ${collectionId} AND movie_id = ${mediaId}
            `;
            await expireRecommendationCache(userId);
            warmPersonalizedRecommendationCache(userId);
            res.status(200).json({ isWatched: false, removedFromWatchlist: false, message: 'Removed from watched' });
        } else {
            // Add to watched
            const newEntryId = generateId(21);
            await sql`
                INSERT INTO collection_movies (id, collection_id, movie_id, added_by_user_id)
                VALUES (${newEntryId}, ${collectionId}, ${mediaId}, ${userId})
                ON CONFLICT (collection_id, movie_id) DO NOTHING
            `;
            // A watched title is done with: take it off the user's own watchlist,
            // even when that watchlist is a collection shared with others
            const removedFromWatchlist = await sql`
                DELETE FROM collection_movies
                WHERE movie_id = ${mediaId}
                  AND collection_id IN (
                      SELECT id FROM collections
                      WHERE owner_id = ${userId} AND is_watchlist = true
                  )
                RETURNING id
            `;
            await expireRecommendationCache(userId);
            warmPersonalizedRecommendationCache(userId);
            // Cache TMDB metadata now so the stats page does not have to fetch it later
            const mediaRef = parseStoredMediaId(String(mediaId));
            if (mediaRef) scheduleBackground(warmMediaMetadata(mediaRef));
            res.status(200).json({
                isWatched: true,
                removedFromWatchlist: removedFromWatchlist.length > 0,
                message: 'Added to watched',
            });
        }
    } catch (error) {
        next(error);
    }
};

// ============================================================================
// NOT INTERESTED COLLECTION (System Collection)
// ============================================================================

/**
 * Get the not interested status for a specific media item
 */
export const getNotInterestedStatus = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { mediaId } = req.params;
    
    if (!userId) {
        res.sendStatus(401);
        return;
    }
    
    try {
        const result = await sql`
            SELECT cm.id, cm.added_at
            FROM collection_movies cm
            JOIN collections c ON cm.collection_id = c.id
            WHERE c.owner_id = ${userId} 
              AND c.is_system = true 
              AND c.name = ${NOT_INTERESTED_COLLECTION_NAME}
              AND cm.movie_id = ${mediaId}
            LIMIT 1
        `;
        
        res.status(200).json({ 
            isNotInterested: result.length > 0,
            notInterestedAt: result.length > 0 ? result[0].added_at : null
        });
    } catch (error) {
        next(error);
    }
};

/**
 * Get not interested status for multiple media items (batch)
 */
export const getNotInterestedStatusBatch = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { mediaIds } = req.body;
    
    if (!userId) {
        res.sendStatus(401);
        return;
    }
    
    if (!Array.isArray(mediaIds) || mediaIds.length === 0) {
        res.status(400).json({ message: 'mediaIds must be a non-empty array' });
        return;
    }
    
    try {
        const result = await sql`
            SELECT cm.movie_id, cm.added_at
            FROM collection_movies cm
            JOIN collections c ON cm.collection_id = c.id
            WHERE c.owner_id = ${userId} 
              AND c.is_system = true 
              AND c.name = ${NOT_INTERESTED_COLLECTION_NAME}
              AND cm.movie_id = ANY(${mediaIds}::text[])
        `;
        
        const notInterestedMap: Record<string, { isNotInterested: boolean; notInterestedAt: string | null }> = {};
        for (const mediaId of mediaIds) {
            const found = result.find((r) => r.movie_id === String(mediaId));
            notInterestedMap[mediaId] = {
                isNotInterested: !!found,
                notInterestedAt: found ? found.added_at : null
            };
        }
        
        res.status(200).json({ notInterestedStatus: notInterestedMap });
    } catch (error) {
        next(error);
    }
};

/**
 * Get all not interested media entries for the authenticated user
 */
export const getNotInterestedItems = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;

    if (!userId) {
        res.sendStatus(401);
        return;
    }

    try {
        const items = await getSystemCollectionItemsByName(userId, NOT_INTERESTED_COLLECTION_NAME);
        res.status(200).json({ items });
    } catch (error) {
        next(error);
    }
};

/**
 * Toggle not interested status for a media item
 * Creates the not interested collection if it doesn't exist
 */
export const toggleNotInterestedStatus = async (req: Request, res: Response, next: NextFunction) => {
    const userId = req.userId;
    const { mediaId } = req.params;
    
    if (!userId) {
        res.sendStatus(401);
        return;
    }
    
    try {
        const collectionId = await getOrCreateSystemCollection(
            userId,
            NOT_INTERESTED_COLLECTION_NAME,
            'System collection for not interested items'
        );
        
        const existing = await sql`
            SELECT id FROM collection_movies 
            WHERE collection_id = ${collectionId} AND movie_id = ${mediaId}
            LIMIT 1
        `;
        
        if (existing.length > 0) {
            await sql`
                DELETE FROM collection_movies 
                WHERE collection_id = ${collectionId} AND movie_id = ${mediaId}
            `;
            await expireRecommendationCache(userId);
            warmPersonalizedRecommendationCache(userId);
            res.status(200).json({ isNotInterested: false, message: 'Removed from not interested' });
        } else {
            const newEntryId = generateId(21);
            await sql`
                INSERT INTO collection_movies (id, collection_id, movie_id, added_by_user_id)
                VALUES (${newEntryId}, ${collectionId}, ${mediaId}, ${userId})
                ON CONFLICT (collection_id, movie_id) DO NOTHING
            `;
            await expireRecommendationCache(userId);
            warmPersonalizedRecommendationCache(userId);
            res.status(200).json({ isNotInterested: true, message: 'Added to not interested' });
        }
    } catch (error) {
        next(error);
    }
};
