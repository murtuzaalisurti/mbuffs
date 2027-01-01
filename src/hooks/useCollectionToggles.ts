import { useEffect, useState } from 'react';
import { useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import {
    addMovieToCollectionApi,
    addToWatchlistApi,
    fetchCollectionMembershipApi,
    fetchRecommendationCollectionsApi,
    removeFromWatchlistApi,
    removeMovieFromCollectionApi,
} from '@/lib/api';
import type { CollectionMembershipResponse, RecommendationCollectionsResponse } from '@/lib/types';
import { RECOMMENDATION_TOGGLE_DEBOUNCE_MS } from '@/lib/recommendationQueries';
import {
    createToggleBatcher,
    planToggleOps,
    WATCHLIST_TOGGLE_KEY,
    type ToggleBatcher,
    type ToggleOperation,
} from '@/lib/collectionToggleBatch';
import { useWarmRecommendations } from '@/App';
import { refreshWatchedQueries } from '@/lib/watchedQueries';

const RECOMMENDATION_COLLECTIONS_QUERY_KEY = ['recommendations', 'collections'];

export const getMembershipQueryKey = (mediaId: string | undefined) => ['collections', 'movie-status', mediaId];

export interface CollectionToggleMeta {
    title?: string;
    posterPath?: string | null;
    mediaType?: 'movie' | 'tv';
}

interface UseCollectionTogglesOptions {
    // Media id as stored in collections: "<tmdbId>" for movies, "<tmdbId>tv" for shows
    mediaId: string | undefined;
    meta: CollectionToggleMeta;
    enabled: boolean;
    userId: string | null | undefined;
    recommendationsEnabled: boolean;
}

// Captured at the start of each burst, so a flush uses the title it started on
interface BurstContext {
    mediaId: string | undefined;
    meta: CollectionToggleMeta;
    userId: string | null;
    recommendationsEnabled: boolean;
    warmRecommendations: () => void;
    // Server state before the burst, used to skip no-op writes
    original: CollectionMembershipResponse | null;
}

const emptyMembership = (): CollectionMembershipResponse => ({ membership: {}, watchlist: null });

const setEntry = (
    queryClient: QueryClient,
    mediaId: string | undefined,
    key: string,
    hasMedia: boolean,
    addedByUserId: string | null,
) => {
    queryClient.setQueryData<CollectionMembershipResponse>(getMembershipQueryKey(mediaId), (old) => {
        const base = old ?? emptyMembership();
        if (key === WATCHLIST_TOGGLE_KEY) {
            return {
                ...base,
                watchlist: {
                    collectionId: base.watchlist?.collectionId ?? '',
                    hasMedia,
                    addedByUserId,
                },
            };
        }
        return {
            ...base,
            membership: { ...base.membership, [key]: { hasMedia, addedByUserId } },
        };
    });
};

const runFlush = async (
    queryClient: QueryClient,
    batcher: ToggleBatcher<BurstContext>,
    ops: Map<string, ToggleOperation>,
    ctx: BurstContext,
) => {
    const { mediaId, meta, userId } = ctx;
    if (!mediaId) return;

    const successfulCollectionIds = new Set<string>();
    let watchlistChanged = false;

    const tasks = planToggleOps(ops, ctx.original).map(({ key, operation }) => {
        if (key === WATCHLIST_TOGGLE_KEY) {
            if (operation === 'add') {
                return addToWatchlistApi(mediaId, meta)
                    .then(({ collectionId, removedFromWatched }) => {
                        watchlistChanged = true;
                        if (removedFromWatched) {
                            refreshWatchedQueries(queryClient, mediaId);
                            toast.success('Added to watchlist and unmarked as watched');
                        }
                        queryClient.setQueryData<CollectionMembershipResponse>(getMembershipQueryKey(mediaId), (old) =>
                            old?.watchlist ? { ...old, watchlist: { ...old.watchlist, collectionId } } : old
                        );
                        queryClient.invalidateQueries({ queryKey: ['collection', collectionId] });
                    })
                    .catch(() => {
                        setEntry(queryClient, mediaId, key, false, null);
                        toast.error('Failed to add to watchlist');
                    });
            }
            return removeFromWatchlistApi(mediaId)
                .then(() => {
                    watchlistChanged = true;
                    const collectionId = ctx.original?.watchlist?.collectionId;
                    if (collectionId) {
                        queryClient.invalidateQueries({ queryKey: ['collection', collectionId] });
                    }
                })
                .catch(() => {
                    setEntry(queryClient, mediaId, key, true, ctx.original?.watchlist?.addedByUserId ?? userId);
                    toast.error('Failed to remove from watchlist');
                });
        }

        if (operation === 'add') {
            return addMovieToCollectionApi(key, { movieId: mediaId as unknown as number, ...meta })
                .then(({ removedFromWatched }) => {
                    successfulCollectionIds.add(key);
                    if (removedFromWatched) {
                        refreshWatchedQueries(queryClient, mediaId);
                        toast.success('Added to watchlist and unmarked as watched');
                    }
                    queryClient.invalidateQueries({ queryKey: ['collection', key] });
                })
                .catch((error: Error & { data?: { message?: string } }) => {
                    setEntry(queryClient, mediaId, key, false, null);
                    if (error?.data?.message?.includes('already exists')) {
                        toast.error('Already in this collection');
                    } else {
                        toast.error('Failed to add to collection');
                    }
                });
        }
        return removeMovieFromCollectionApi(key, mediaId)
            .then(() => {
                successfulCollectionIds.add(key);
                queryClient.invalidateQueries({ queryKey: ['collection', key] });
            })
            .catch(() => {
                setEntry(queryClient, mediaId, key, true, userId);
                toast.error('Failed to remove from collection');
            });
    });

    await Promise.allSettled(tasks);

    if (watchlistChanged) {
        queryClient.invalidateQueries({ queryKey: ['watchlist'] });
        // Refresh the server view (e.g. the new internal watchlist id) unless
        // another burst has already started changing it optimistically.
        if (!batcher.hasPending()) {
            queryClient.invalidateQueries({ queryKey: getMembershipQueryKey(mediaId) });
        }
    }

    if (!ctx.recommendationsEnabled) return;

    // Watchlist titles are excluded from recommendations, so any watchlist
    // change affects them.
    if (watchlistChanged) {
        ctx.warmRecommendations();
        return;
    }

    if (successfulCollectionIds.size > 0) {
        const recommendationCollections = await queryClient.fetchQuery<RecommendationCollectionsResponse>({
            queryKey: RECOMMENDATION_COLLECTIONS_QUERY_KEY,
            queryFn: fetchRecommendationCollectionsApi,
            staleTime: 1000 * 60 * 5,
        }).catch(() => null);

        const changedRecommendationSource = recommendationCollections?.collections.some(({ id }) =>
            successfulCollectionIds.has(id)
        );

        if (changedRecommendationSource) {
            ctx.warmRecommendations();
        }
    }
};

/**
 * Membership of one title across the user's collections and watchlist, with
 * debounced toggles. Rapid toggles (e.g. adding a title to several
 * collections in a row) are batched into one set of API calls so the backend
 * expires the recommendation cache once per burst. The UI updates
 * optimistically; the network writes are deferred.
 */
export function useCollectionToggles({ mediaId, meta, enabled, userId, recommendationsEnabled }: UseCollectionTogglesOptions) {
    const queryClient = useQueryClient();
    const { warmRecommendations } = useWarmRecommendations();
    const queryKey = getMembershipQueryKey(mediaId);

    const { data, isLoading } = useQuery({
        queryKey,
        queryFn: () => fetchCollectionMembershipApi(mediaId!),
        enabled: enabled && !!mediaId,
    });

    const [batcher] = useState(() => {
        const created: ToggleBatcher<BurstContext> = createToggleBatcher<BurstContext>({
            delayMs: RECOMMENDATION_TOGGLE_DEBOUNCE_MS,
            onFlush: (ops, ctx) => {
                void runFlush(queryClient, created, ops, ctx);
            },
        });
        return created;
    });

    // Flush a pending burst on unmount or when the title changes so changes
    // are not silently dropped. The burst keeps the media id it started with.
    useEffect(() => {
        return () => batcher.flushNow();
    }, [mediaId, batcher]);

    const toggle = (key: string, isCurrentlyIn: boolean) => {
        if (!mediaId) return;
        const operation: ToggleOperation = isCurrentlyIn ? 'remove' : 'add';
        batcher.queue(key, operation, () => ({
            mediaId,
            meta,
            userId: userId ?? null,
            recommendationsEnabled,
            warmRecommendations,
            original: queryClient.getQueryData<CollectionMembershipResponse>(queryKey) ?? null,
        }));
        queryClient.cancelQueries({ queryKey });
        setEntry(queryClient, mediaId, key, operation === 'add', operation === 'add' ? (userId ?? null) : null);
    };

    const membership = data?.membership;
    const watchlist = data?.watchlist ?? null;
    const isSaved = Boolean(watchlist?.hasMedia)
        || (membership ? Object.values(membership).some((status) => status.hasMedia) : false);

    return {
        membership,
        watchlist,
        isLoading,
        isSaved,
        toggleCollection: (collectionId: string, isCurrentlyIn: boolean) => toggle(collectionId, isCurrentlyIn),
        toggleWatchlist: (isCurrentlyIn: boolean) => toggle(WATCHLIST_TOGGLE_KEY, isCurrentlyIn),
    };
}

export type CollectionToggles = ReturnType<typeof useCollectionToggles>;
