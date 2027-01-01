import type { QueryClient } from '@tanstack/react-query';

// Refresh everything that shows whether a title is watched. Used when the
// server clears a Watched mark as a side effect, e.g. adding a watched title
// to the watchlist.
export const refreshWatchedQueries = (queryClient: QueryClient, mediaId: string) => {
    queryClient.invalidateQueries({ queryKey: ['watched', mediaId] });
    queryClient.invalidateQueries({ queryKey: ['watchedBatch'] });
    queryClient.invalidateQueries({ queryKey: ['collections', 'watched', 'items'] });
    queryClient.invalidateQueries({ queryKey: ['user', 'stats'] });
};
