import { Navigate, useNavigationType } from "react-router-dom";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Bookmark, CheckSquare, Copy, FolderInput, MoreHorizontal, Plus, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Navbar } from "@/components/Navbar";
import { MovieCard } from "@/components/MovieCard";
import { StreamingFilter } from "@/components/StreamingFilter";
import { AddMediaDialog } from "@/components/collection/AddMediaDialog";
import { BulkActionBar } from "@/components/collection/BulkActionBar";
import { CollectionPickerDialog } from "@/components/collection/CollectionPickerDialog";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
  addToWatchlistApi,
  bulkItemActionApi,
  fetchMovieDetailsApi,
  fetchTvDetailsApi,
  fetchUserPreferencesApi,
  fetchWatchlistApi,
  removeFromWatchlistApi,
} from "@/lib/api";
import type { BulkOperationResponse, MovieDetails, UserPreferences, WatchlistResponse } from "@/lib/types";
import { getPreferencesQueryKey } from "@/lib/recommendationQueries";
import { countTitlesByBrand, matchesStreamingSelection } from "@/lib/streamingProviders";
import { refreshWatchedQueries } from "@/lib/watchedQueries";
import { useAuth } from "@/hooks/useAuth";
import { useWatchedStatus } from "@/hooks/useWatchedStatus";
import { useNotInterestedStatus } from "@/hooks/useNotInterestedStatus";
import { useStreamingFilter } from "@/hooks/useStreamingFilter";
import { getMembershipQueryKey } from "@/hooks/useCollectionToggles";
import { useWarmRecommendations } from "@/App";

const ITEMS_PER_PAGE = 30;
const SCROLL_STATE_KEY = "system-collection-scroll-watchlist";
const WATCHLIST_QUERY_KEY = ["watchlist"];

type ApiError = Error & { data?: { message?: string } };
type MediaType = "all" | "movie" | "tv";

const isTv = (media: MovieDetails) => "first_air_date" in media && media.first_air_date !== undefined;
const isMovie = (media: MovieDetails) => "release_date" in media && media.release_date !== undefined;

// Card menu items on this page sit inside a link, so they stop the click from navigating
const cardItem = (onSelect: () => void) => ({
  className: "cursor-pointer rounded-lg px-3 py-2.5 text-sm font-medium",
  onClick: (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    onSelect();
  },
});

/**
 * The built-in watchlist, laid out like a collection page: type tabs, the
 * streaming filter, a "⋯" menu with Add and Select, bulk copy/move/remove and
 * per-card actions. What differs from a collection: no owner, members,
 * sharing or "Mark as watchlist"; adds clear the Watched mark; and the
 * watchlist is left out of its own Move/Copy picker.
 */
function InternalWatchlist() {
  const { user } = useAuth();
  const navType = useNavigationType();
  const queryClient = useQueryClient();
  const { warmRecommendations } = useWarmRecommendations();

  const [mediaTypeFilter, setMediaTypeFilter] = useState<MediaType>("all");
  const [isAddOpen, setIsAddOpen] = useState(false);
  const [isSelectMode, setIsSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [pickerState, setPickerState] = useState<{ action: "copy" | "move"; movieIds: string[] } | null>(null);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [visibleItemsCount, setVisibleItemsCount] = useState(() => {
    if (navType === "POP") {
      const saved = sessionStorage.getItem(SCROLL_STATE_KEY);
      if (saved) return Math.max(Number(saved), ITEMS_PER_PAGE);
    }
    return ITEMS_PER_PAGE;
  });

  const { data: preferencesData } = useQuery<{ preferences: UserPreferences }, Error>({
    queryKey: getPreferencesQueryKey(user?.id),
    queryFn: fetchUserPreferencesApi,
    enabled: !!user,
    staleTime: 1000 * 60 * 5,
  });
  const recommendationsEnabled = preferencesData?.preferences?.recommendations_enabled ?? false;

  // Shared with the /watchlist redirect check, the Save menus and the Collections page
  const { data: watchlistData, isLoading: isLoadingItems } = useQuery<WatchlistResponse>({
    queryKey: WATCHLIST_QUERY_KEY,
    queryFn: fetchWatchlistApi,
    enabled: !!user,
    staleTime: 1000 * 60 * 2,
  });
  const watchlistId = watchlistData?.watchlist?.id ?? null;
  const entries = useMemo(() => watchlistData?.items ?? [], [watchlistData?.items]);
  const mediaIds = useMemo(() => entries.map((entry) => String(entry.movie_id)), [entries]);

  const { watchedMap } = useWatchedStatus(mediaIds);
  const { notInterestedMap } = useNotInterestedStatus(recommendationsEnabled ? mediaIds : []);

  const { data: detailsMap, isLoading: isLoadingDetails } = useQuery<Record<string, MovieDetails | null>, Error>({
    queryKey: ["system-items", "watchlist", "details", ...mediaIds],
    queryFn: async () => {
      const results = await Promise.all(
        mediaIds.map((id) =>
          id.includes("tv") ? fetchTvDetailsApi(parseInt(id.replace("tv", ""), 10)) : fetchMovieDetailsApi(Number(id)),
        ),
      );
      return Object.fromEntries(mediaIds.map((id, index) => [id, results[index]]));
    },
    enabled: mediaIds.length > 0,
    staleTime: 1000 * 60 * 60,
    // Adds and removes change the key; keep the grid instead of flashing skeletons
    placeholderData: keepPreviousData,
  });

  const isLoading = isLoadingItems || isLoadingDetails;

  // --- Filtering ---
  const typeFilteredEntries = useMemo(
    () =>
      entries.filter((entry) => {
        const media = detailsMap?.[String(entry.movie_id)];
        if (!media) return false;
        if (mediaTypeFilter === "movie") return isMovie(media);
        if (mediaTypeFilter === "tv") return isTv(media);
        return true;
      }),
    [entries, detailsMap, mediaTypeFilter],
  );

  const streamingFilter = useStreamingFilter();
  const { region: streamingRegion, selection: streamingSelection } = streamingFilter;
  const getRegionProviders = useCallback(
    (entry: (typeof entries)[number]) =>
      streamingRegion ? detailsMap?.[String(entry.movie_id)]?.["watch/providers"]?.results?.[streamingRegion] : undefined,
    [detailsMap, streamingRegion],
  );
  const streamingCounts = useMemo(
    () => countTitlesByBrand(typeFilteredEntries.map(getRegionProviders)),
    [typeFilteredEntries, getRegionProviders],
  );
  const filteredEntries = useMemo(
    () => typeFilteredEntries.filter((entry) => matchesStreamingSelection(getRegionProviders(entry), streamingSelection)),
    [typeFilteredEntries, getRegionProviders, streamingSelection],
  );

  const resetVisibleItems = useCallback(() => {
    setVisibleItemsCount(ITEMS_PER_PAGE);
    setIsLoadingMore(false);
  }, []);

  // --- Infinite scroll ---
  const visibleEntries = useMemo(() => filteredEntries.slice(0, visibleItemsCount), [filteredEntries, visibleItemsCount]);
  const hasMoreItems = filteredEntries.length > visibleItemsCount;
  const observerRef = useRef<IntersectionObserver | null>(null);
  const loadMoreRef = useCallback(
    (node: HTMLDivElement | null) => {
      if (isLoadingMore) return;
      observerRef.current?.disconnect();
      observerRef.current = new IntersectionObserver(
        (observed) => {
          if (observed[0].isIntersecting && hasMoreItems) {
            setIsLoadingMore(true);
            setTimeout(() => {
              setVisibleItemsCount((prev) => prev + ITEMS_PER_PAGE);
              setIsLoadingMore(false);
            }, 250);
          }
        },
        { rootMargin: "200px" },
      );
      if (node) observerRef.current.observe(node);
    },
    [isLoadingMore, hasMoreItems],
  );
  useEffect(() => {
    sessionStorage.setItem(SCROLL_STATE_KEY, String(visibleItemsCount));
  }, [visibleItemsCount]);
  useEffect(() => () => observerRef.current?.disconnect(), []);

  // --- Shared refresh after the watchlist changes ---
  const afterWatchlistChange = useCallback(
    (changedIds: string[]) => {
      queryClient.invalidateQueries({ queryKey: WATCHLIST_QUERY_KEY });
      queryClient.invalidateQueries({ queryKey: ["collections"] });
      changedIds.forEach((id) => queryClient.invalidateQueries({ queryKey: getMembershipQueryKey(id) }));
      // Watchlist titles are excluded from recommendations
      if (recommendationsEnabled) warmRecommendations();
    },
    [queryClient, recommendationsEnabled, warmRecommendations],
  );

  // Take titles off the list at once; the caller restores them on failure
  const removeOptimistically = async (ids: string[]) => {
    await queryClient.cancelQueries({ queryKey: WATCHLIST_QUERY_KEY });
    const previous = queryClient.getQueryData<WatchlistResponse>(WATCHLIST_QUERY_KEY);
    if (previous) {
      const gone = new Set(ids);
      queryClient.setQueryData<WatchlistResponse>(WATCHLIST_QUERY_KEY, {
        ...previous,
        items: previous.items.filter((item) => !gone.has(String(item.movie_id))),
      });
    }
    return { previous };
  };

  // --- Add ---
  const addMutation = useMutation<
    { removedFromWatched?: boolean },
    Error,
    { mediaId: string; title: string; posterPath: string | null; mediaType: "movie" | "tv" },
    { previous?: WatchlistResponse }
  >({
    mutationFn: ({ mediaId, title, posterPath, mediaType }) => addToWatchlistApi(mediaId, { title, posterPath, mediaType }),
    onMutate: async ({ mediaId }) => {
      await queryClient.cancelQueries({ queryKey: WATCHLIST_QUERY_KEY });
      const previous = queryClient.getQueryData<WatchlistResponse>(WATCHLIST_QUERY_KEY);
      if (previous && !previous.items.some((item) => String(item.movie_id) === mediaId)) {
        queryClient.setQueryData<WatchlistResponse>(WATCHLIST_QUERY_KEY, {
          ...previous,
          items: [{ movie_id: mediaId, added_at: new Date().toISOString() }, ...previous.items],
        });
      }
      return { previous };
    },
    onSuccess: (data, { mediaId, title }) => {
      const name = title ? `"${title}"` : "Title";
      if (data.removedFromWatched) {
        // Saving a watched title means watching it again, so it is no longer watched
        refreshWatchedQueries(queryClient, mediaId);
        toast.success(`${name} added to your watchlist and unmarked as watched`);
      } else {
        toast.success(`${name} added to your watchlist`);
      }
    },
    onError: (_error, _variables, context) => {
      if (context?.previous) queryClient.setQueryData(WATCHLIST_QUERY_KEY, context.previous);
      toast.error("Failed to add to watchlist");
    },
    onSettled: (_data, _error, { mediaId }) => afterWatchlistChange([mediaId]),
  });

  // --- Remove one ---
  const removeMutation = useMutation<void, Error, string, { previous?: WatchlistResponse }>({
    mutationFn: (mediaId) => removeFromWatchlistApi(mediaId),
    onMutate: (mediaId) => removeOptimistically([mediaId]),
    onSuccess: () => toast.success("Removed from watchlist"),
    onError: (_error, _mediaId, context) => {
      if (context?.previous) queryClient.setQueryData(WATCHLIST_QUERY_KEY, context.previous);
      toast.error("Failed to remove from watchlist");
    },
    onSettled: (_data, _error, mediaId) => afterWatchlistChange([mediaId]),
  });

  // --- Selection ---
  const exitSelectMode = useCallback(() => {
    setIsSelectMode(false);
    setSelectedIds(new Set());
  }, []);
  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  const handleLongPress = useCallback((id: string) => {
    setIsSelectMode(true);
    setSelectedIds((prev) => new Set(prev).add(id));
  }, []);
  const isAllSelected = filteredEntries.length > 0 && filteredEntries.every((entry) => selectedIds.has(String(entry.movie_id)));

  // --- Bulk copy / move / remove ---
  const bulkMutation = useMutation<
    BulkOperationResponse,
    ApiError,
    { action: "copy" | "move" | "remove"; movieIds: string[]; targetCollectionId?: string },
    { previous?: WatchlistResponse }
  >({
    mutationFn: ({ action, movieIds, targetCollectionId }) =>
      bulkItemActionApi(watchlistId!, { action, movieIds, targetCollectionId }),
    onMutate: ({ action, movieIds }) => (action === "copy" ? Promise.resolve({}) : removeOptimistically(movieIds)),
    onSuccess: (data, { action, targetCollectionId }) => {
      const count = action === "remove" ? data.removedCount : data.addedCount;
      const verb = action === "copy" ? "Copied" : action === "move" ? "Moved" : "Removed";
      let message = `${verb} ${count} ${count === 1 ? "item" : "items"}`;
      if (action !== "remove" && data.skippedCount > 0) message += ` · ${data.skippedCount} already there`;
      toast.success(message);
      if (targetCollectionId) queryClient.invalidateQueries({ queryKey: ["collection", targetCollectionId] });
      setPickerState(null);
      exitSelectMode();
    },
    onError: (error, _variables, context) => {
      if (context?.previous) queryClient.setQueryData(WATCHLIST_QUERY_KEY, context.previous);
      toast.error(error?.data?.message || error.message || "Operation failed");
    },
    onSettled: (_data, _error, { movieIds }) => afterWatchlistChange(movieIds),
  });

  const handleBulkAction = (action: "copy" | "move" | "remove") => {
    const movieIds = Array.from(selectedIds);
    if (!watchlistId || movieIds.length === 0) return;
    if (action === "remove") bulkMutation.mutate({ action, movieIds });
    // Defer so the triggering menu closes before the dialog opens
    else setTimeout(() => setPickerState({ action, movieIds }), 0);
  };

  const openSinglePicker = (action: "copy" | "move", id: string) => {
    setTimeout(() => setPickerState({ action, movieIds: [id] }), 0);
  };

  const hasItems = !isLoading && entries.length > 0;
  const isFilteredOut = filteredEntries.length === 0 && (streamingFilter.isActive || mediaTypeFilter !== "all");

  return (
    <>
      <Navbar />
      <Dialog open={isAddOpen} onOpenChange={setIsAddOpen}>
        <main className="container py-6 sm:py-10 max-w-6xl mx-auto">
          <div className="mb-8">
            <h1 className="text-3xl sm:text-4xl font-semibold tracking-tight mb-6 leading-tight">Watchlist</h1>

            {hasItems && (
              <>
                <div className="flex items-center gap-2">
                  <Tabs
                    value={mediaTypeFilter}
                    onValueChange={(value) => {
                      setMediaTypeFilter(value as MediaType);
                      resetVisibleItems();
                    }}
                    className="min-w-0"
                  >
                    <TabsList className="h-9">
                      <TabsTrigger value="all" className="text-xs px-2.5 sm:px-3">All</TabsTrigger>
                      <TabsTrigger value="movie" className="text-xs px-2.5 sm:px-3">Movies</TabsTrigger>
                      <TabsTrigger value="tv" className="text-xs px-2.5 sm:px-3">TV</TabsTrigger>
                    </TabsList>
                  </Tabs>
                  <div className="ml-auto flex shrink-0 items-center gap-2">
                    <StreamingFilter filter={streamingFilter} counts={streamingCounts} onChange={resetVisibleItems} />
                    {!isSelectMode && (
                      // Non-modal, so opening the Add dialog from an item doesn't leave the page inert
                      <DropdownMenu modal={false}>
                        <DropdownMenuTrigger asChild>
                          <Button variant="outline" size="sm" className="h-9 w-9 px-0 has-[>svg]:px-0" aria-label="Watchlist options">
                            <MoreHorizontal className="h-4 w-4" />
                          </Button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="end" className="w-44">
                          <DropdownMenuItem className="cursor-pointer" onSelect={() => setIsAddOpen(true)}>
                            <Plus className="mr-2 h-4 w-4" />
                            Add items
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            className="cursor-pointer"
                            disabled={filteredEntries.length === 0}
                            onSelect={() => setIsSelectMode(true)}
                          >
                            <CheckSquare className="mr-2 h-4 w-4" />
                            Select
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </div>
                </div>
                <p className="mt-3 text-sm text-muted-foreground">
                  {filteredEntries.length} {filteredEntries.length === 1 ? "item" : "items"}
                </p>
              </>
            )}
          </div>

          {isLoading ? (
            <div className="poster-grid">
              {Array.from({ length: isLoadingItems ? 12 : Math.max(entries.length, 1) }).map((_, i) => (
                <Skeleton key={i} className="aspect-[2/3] rounded-xl" />
              ))}
            </div>
          ) : visibleEntries.length > 0 ? (
            <>
              <div className="poster-grid animate-stagger">
                {visibleEntries.map((entry) => {
                  const id = String(entry.movie_id);
                  const media = detailsMap?.[id];
                  if (!media) return <Skeleton key={id} className="aspect-[2/3] rounded-xl" />;
                  return (
                    <MovieCard
                      key={id}
                      movie={media}
                      isWatched={watchedMap[id] ?? false}
                      isNotInterested={notInterestedMap[id] ?? false}
                      showNotInterested={recommendationsEnabled}
                      selectionMode={isSelectMode}
                      isSelected={selectedIds.has(id)}
                      onToggleSelect={toggleSelect}
                      onLongPress={handleLongPress}
                      additionalMenuItems={
                        isSelectMode ? undefined : (
                          <>
                            <DropdownMenuItem {...cardItem(() => openSinglePicker("copy", id))}>
                              <Copy className="mr-2 h-4 w-4" />
                              Copy
                            </DropdownMenuItem>
                            <DropdownMenuItem {...cardItem(() => openSinglePicker("move", id))}>
                              <FolderInput className="mr-2 h-4 w-4" />
                              Move
                            </DropdownMenuItem>
                            <DropdownMenuItem
                              {...cardItem(() => removeMutation.mutate(id))}
                              className="cursor-pointer rounded-lg px-3 py-2.5 text-sm font-medium text-destructive focus:bg-destructive/10 focus:text-destructive data-[highlighted]:bg-destructive/10 data-[highlighted]:text-destructive"
                            >
                              <Trash2 className="mr-2 h-4 w-4" />
                              Remove
                            </DropdownMenuItem>
                          </>
                        )
                      }
                    />
                  );
                })}
                {isLoadingMore &&
                  Array.from({ length: 6 }).map((_, i) => <Skeleton key={`more-${i}`} className="aspect-[2/3] rounded-xl" />)}
              </div>
              <div ref={loadMoreRef} />
            </>
          ) : isFilteredOut ? (
            <div className="text-center py-20">
              <h3 className="text-lg font-medium mb-1">
                {streamingFilter.isActive && typeFilteredEntries.length > 0
                  ? "Nothing on the selected services"
                  : `No ${mediaTypeFilter === "movie" ? "movies" : "TV shows"}`}
              </h3>
              <p className="text-muted-foreground">Try a different filter.</p>
            </div>
          ) : (
            <div className="flex flex-col items-center text-center py-20">
              <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-primary/10">
                <Bookmark className="h-6 w-6 text-primary" />
              </div>
              <h2 className="text-lg font-medium mb-1">Nothing saved yet</h2>
              <p className="text-muted-foreground text-sm max-w-sm mb-6">
                Add items here, or tap Save on any movie or show.
              </p>
              <Button className="gap-2" onClick={() => setIsAddOpen(true)}>
                <Plus className="h-4 w-4" />
                Add items
              </Button>
            </div>
          )}
        </main>

        <AddMediaDialog
          title="Add to Watchlist"
          existingMovieIds={mediaIds}
          onAddMovie={(mediaId, title, posterPath, mediaType) =>
            // The mutation reports its own errors; this only ends the row spinner
            addMutation.mutateAsync({ mediaId, title, posterPath, mediaType }).catch(() => undefined)
          }
        />
      </Dialog>

      {isSelectMode && (
        <BulkActionBar
          selectedCount={selectedIds.size}
          isAllSelected={isAllSelected}
          canEdit
          isProcessing={bulkMutation.isPending}
          onSelectAll={() => setSelectedIds(new Set(filteredEntries.map((entry) => String(entry.movie_id))))}
          onClearSelection={() => setSelectedIds(new Set())}
          onExit={exitSelectMode}
          onRequestAction={handleBulkAction}
          sourceLabel="your watchlist"
        />
      )}

      {watchlistId && (
        <CollectionPickerDialog
          open={pickerState !== null}
          onOpenChange={(open) => { if (!open) setPickerState(null); }}
          action={pickerState?.action ?? "copy"}
          itemCount={pickerState?.movieIds.length ?? 0}
          sourceCollectionId={watchlistId}
          isProcessing={bulkMutation.isPending}
          onConfirm={(targetCollectionId) => {
            if (!pickerState) return;
            bulkMutation.mutate({ action: pickerState.action, movieIds: pickerState.movieIds, targetCollectionId });
          }}
        />
      )}
    </>
  );
}

export default function Watchlist() {
  const { user } = useAuth();
  const { data } = useQuery({
    queryKey: WATCHLIST_QUERY_KEY,
    queryFn: fetchWatchlistApi,
    enabled: !!user,
    staleTime: 1000 * 60 * 2,
  });

  // A marked collection is a normal collection page with sharing and editing.
  if (data?.watchlist && !data.watchlist.isInternal) {
    return <Navigate to={`/collection/${data.watchlist.id}`} replace />;
  }

  return <InternalWatchlist />;
}
