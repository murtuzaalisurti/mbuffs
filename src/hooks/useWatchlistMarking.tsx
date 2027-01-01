import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bookmark, Loader2 } from 'lucide-react';
import { toast } from 'sonner';
import {
    fetchRecommendationCollectionsApi,
    fetchUserPreferencesApi,
    isWatchlistMergeRequiredError,
    markCollectionAsWatchlistApi,
    unmarkCollectionAsWatchlistApi,
} from '@/lib/api';
import type { CollectionSummary, MarkWatchlistResponse, RecommendationCollectionsResponse, UserPreferences } from '@/lib/types';
import { getPreferencesQueryKey } from '@/lib/recommendationQueries';
import { useWarmRecommendations } from '@/App';
import { useAuth } from '@/hooks/useAuth';
import {
    AlertDialog,
    AlertDialogCancel,
    AlertDialogContent,
    AlertDialogDescription,
    AlertDialogFooter,
    AlertDialogHeader,
    AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Button } from '@/components/ui/button';

const RECOMMENDATION_COLLECTIONS_QUERY_KEY = ['recommendations', 'collections'];

type ApiError = Error & { data?: { message?: string } };

interface TargetCollection {
    id: string;
    name: string;
}

// Confirmation before marking a collection as the watchlist. mergeCount is set
// when the server asked to confirm moving the built-in watchlist's titles.
interface ConfirmState {
    collection: TargetCollection;
    mergeCount: number | null;
    warnRecommendations: boolean;
}

const pluralTitles = (count: number) => `${count} ${count === 1 ? 'title' : 'titles'}`;

/**
 * Mark and unmark a collection as the user's watchlist, with the merge and
 * recommendations confirmations. Shared by the Collections list and the
 * collection page. Render `confirmDialog` once in the caller.
 */
export function useWatchlistMarking() {
    const queryClient = useQueryClient();
    const { user } = useAuth();
    const { warmRecommendations } = useWarmRecommendations();
    const [confirm, setConfirm] = useState<ConfirmState | null>(null);

    const { data: preferencesData } = useQuery<{ preferences: UserPreferences }, Error>({
        queryKey: getPreferencesQueryKey(user?.id),
        queryFn: fetchUserPreferencesApi,
        enabled: !!user,
        staleTime: 1000 * 60 * 5,
    });
    const recommendationsEnabled = preferencesData?.preferences?.recommendations_enabled ?? false;

    const invalidate = (collectionId: string) => {
        queryClient.invalidateQueries({ queryKey: ['collections'] });
        queryClient.invalidateQueries({ queryKey: ['collection', collectionId] });
        queryClient.invalidateQueries({ queryKey: ['watchlist'] });
        // Watchlist titles are excluded from recommendations
        if (recommendationsEnabled) warmRecommendations();
    };

    const markMutation = useMutation<
        MarkWatchlistResponse,
        ApiError,
        { collection: TargetCollection; confirmMerge: boolean; warnRecommendations: boolean }
    >({
        mutationFn: ({ collection, confirmMerge }) => markCollectionAsWatchlistApi(collection.id, confirmMerge),
        onSuccess: (data, { collection }) => {
            const moved = data.mergedCount > 0 ? ` · ${pluralTitles(data.mergedCount)} moved in` : '';
            toast.success(`"${collection.name}" is now your watchlist${moved}`);
            setConfirm(null);
            invalidate(collection.id);
        },
        onError: (error, { collection, warnRecommendations }) => {
            if (isWatchlistMergeRequiredError(error)) {
                setConfirm({ collection, mergeCount: error.itemCount, warnRecommendations });
                return;
            }
            toast.error(error?.data?.message || error.message || 'Failed to mark as watchlist');
        },
    });

    const unmarkMutation = useMutation<{ collection: CollectionSummary }, ApiError, TargetCollection>({
        mutationFn: (collection) => unmarkCollectionAsWatchlistApi(collection.id),
        onSuccess: (_data, collection) => {
            toast.success(`"${collection.name}" is no longer your watchlist`);
            invalidate(collection.id);
        },
        onError: (error) => {
            toast.error(error?.data?.message || error.message || 'Failed to unmark watchlist');
        },
    });

    const mark = async (collection: TargetCollection) => {
        // Warn first when this collection feeds recommendations, since its
        // titles will be excluded from them once it is the watchlist.
        const recommendationCollections = await queryClient.fetchQuery<RecommendationCollectionsResponse>({
            queryKey: RECOMMENDATION_COLLECTIONS_QUERY_KEY,
            queryFn: fetchRecommendationCollectionsApi,
            staleTime: 1000 * 60 * 5,
        }).catch(() => null);
        const isRecommendationSource = !!recommendationCollections?.collections.some(({ id }) => id === collection.id);

        if (isRecommendationSource) {
            setConfirm({ collection, mergeCount: null, warnRecommendations: true });
            return;
        }
        markMutation.mutate({ collection, confirmMerge: false, warnRecommendations: false });
    };

    const unmark = (collection: TargetCollection) => unmarkMutation.mutate(collection);

    const handleConfirm = () => {
        if (!confirm) return;
        markMutation.mutate({
            collection: confirm.collection,
            // Without a merge count this is the recommendations warning; the
            // server may still ask for a merge confirmation afterwards.
            confirmMerge: confirm.mergeCount !== null,
            warnRecommendations: confirm.warnRecommendations,
        });
    };

    // Id of the collection a mark or unmark is running for, for row spinners
    const pendingId = markMutation.isPending
        ? markMutation.variables?.collection.id ?? null
        : unmarkMutation.isPending
            ? unmarkMutation.variables?.id ?? null
            : null;

    const isMerge = confirm?.mergeCount != null;

    const confirmDialog = (
        <AlertDialog
            open={confirm !== null}
            onOpenChange={(open) => { if (!open && !markMutation.isPending) setConfirm(null); }}
        >
            <AlertDialogContent className="w-[90%] sm:max-w-md">
                <AlertDialogHeader>
                    <div className="mb-1 flex h-10 w-10 items-center justify-center rounded-full bg-primary/10 max-sm:mx-auto">
                        <Bookmark className="h-5 w-5 text-primary" />
                    </div>
                    <AlertDialogTitle>
                        {isMerge ? 'Merge your watchlist?' : 'Make this your watchlist?'}
                    </AlertDialogTitle>
                    <AlertDialogDescription asChild>
                        <div className="space-y-3">
                            <p>
                                '<span className="font-medium text-foreground">{confirm?.collection.name}</span>' becomes
                                your watchlist. It keeps its name and sharing.
                            </p>
                            {isMerge && (
                                <p className="rounded-lg border border-border/70 bg-muted/40 p-3">
                                    Your current watchlist has {pluralTitles(confirm!.mergeCount!)}. They move into
                                    this collection and the old watchlist is removed.
                                </p>
                            )}
                            {confirm?.warnRecommendations && (
                                <p className="rounded-lg border border-border/70 bg-muted/40 p-3">
                                    This collection feeds your recommendations. Its titles still shape your taste,
                                    but won't be recommended to you.
                                </p>
                            )}
                        </div>
                    </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                    <AlertDialogCancel disabled={markMutation.isPending}>Cancel</AlertDialogCancel>
                    {/* Plain button, not AlertDialogAction, so the dialog stays open while the request runs */}
                    <Button onClick={handleConfirm} disabled={markMutation.isPending}>
                        {markMutation.isPending && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
                        {isMerge ? 'Merge and mark' : 'Mark as watchlist'}
                    </Button>
                </AlertDialogFooter>
            </AlertDialogContent>
        </AlertDialog>
    );

    return { mark, unmark, pendingId, confirmDialog };
}
