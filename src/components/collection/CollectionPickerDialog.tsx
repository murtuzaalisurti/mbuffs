import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { fetchUserCollectionsApi, fetchWatchlistApi } from '@/lib/api';
import { CollectionSummary } from '@/lib/types';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter, DialogClose } from '@/components/ui/dialog';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import { Loader2, Check, FolderPlus } from 'lucide-react';
import { cn } from '@/lib/utils';
import { CollectionPreview } from '@/components/collection/CollectionPreview';
import { WatchlistBadge } from '@/components/collection/WatchlistBadge';

// Target id understood by the bulk endpoint for the user's internal watchlist,
// which is created on first use.
const WATCHLIST_TARGET_ID = 'watchlist';

interface CollectionPickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  action: 'copy' | 'move';
  itemCount: number;
  sourceCollectionId: string;
  isProcessing: boolean;
  onConfirm: (targetCollectionId: string) => void;
}

export const CollectionPickerDialog: React.FC<CollectionPickerDialogProps> = ({
  open,
  onOpenChange,
  action,
  itemCount,
  sourceCollectionId,
  isProcessing,
  onConfirm,
}) => {
  const [selectedTarget, setSelectedTarget] = useState<string | null>(null);

  // Callers clear their picker state as it closes; keep showing the last action and
  // count during the close animation instead of "Copy 0 items".
  const [shown, setShown] = useState({ action, itemCount });
  if (open && (shown.action !== action || shown.itemCount !== itemCount)) {
    setShown({ action, itemCount });
  }
  const { action: shownAction, itemCount: shownCount } = shown;

  // Reset the picked target as the dialog closes so it opens fresh next time
  const handleOpenChange = (next: boolean) => {
    if (!next) setSelectedTarget(null);
    onOpenChange(next);
  };

  const { data: collectionsData, isLoading } = useQuery<{ collections: CollectionSummary[] }, Error>({
    queryKey: ['collections'],
    queryFn: fetchUserCollectionsApi,
    enabled: open,
    staleTime: 1000 * 60 * 2,
  });

  const { data: watchlistData, isLoading: isLoadingWatchlist } = useQuery({
    queryKey: ['watchlist'],
    queryFn: fetchWatchlistApi,
    enabled: open,
    staleTime: 1000 * 60 * 2,
  });

  const markedWatchlist = collectionsData?.collections.find(
    (c) => c.is_watchlist && c.user_permission === 'owner'
  );
  const isSourceWatchlist =
    watchlistData?.watchlist?.id === sourceCollectionId || markedWatchlist?.id === sourceCollectionId;
  const showWatchlistRow = !isSourceWatchlist;
  const watchlistTargetId = markedWatchlist?.id ?? WATCHLIST_TARGET_ID;
  const watchlistPreviewIds = markedWatchlist
    ? markedWatchlist.preview_movie_ids
    : watchlistData?.items.slice(0, 4).map((item) => item.movie_id);

  // The marked watchlist is pinned above, so it is left out of this list.
  const eligibleCollections = (collectionsData?.collections ?? []).filter(
    (c) =>
      c.id !== sourceCollectionId &&
      c.id !== markedWatchlist?.id &&
      (c.user_permission === 'owner' || c.user_permission === 'edit')
  );
  const hasTargets = showWatchlistRow || eligibleCollections.length > 0;

  const itemLabel = `${shownCount} ${shownCount === 1 ? 'item' : 'items'}`;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="w-[90%] sm:max-w-[420px] gap-4">
        <DialogHeader>
          <DialogTitle>{shownAction === 'move' ? 'Move' : 'Copy'} {itemLabel}</DialogTitle>
          <DialogDescription>
            {shownAction === 'move'
              ? 'Pick a collection. Items are removed from here.'
              : 'Pick a collection. Duplicates are skipped.'}
          </DialogDescription>
        </DialogHeader>

        {/* Fixed-height body prevents layout shift between loading / empty / list */}
        <div className="flex min-h-[220px] flex-col">
          {isLoading || isLoadingWatchlist ? (
            <div className="space-y-1">
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} className="flex items-center gap-3 p-2">
                  <Skeleton className="h-12 w-12 rounded-lg" />
                  <div className="flex-1 space-y-2">
                    <Skeleton className="h-3.5 w-1/2 rounded" />
                    <Skeleton className="h-3 w-1/4 rounded" />
                  </div>
                </div>
              ))}
            </div>
          ) : !hasTargets ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center">
              <div className="flex h-12 w-12 items-center justify-center rounded-full bg-muted/60">
                <FolderPlus className="h-5 w-5 text-muted-foreground" />
              </div>
              <p className="max-w-[260px] text-sm text-muted-foreground">
                No other collection you can edit. Create one first.
              </p>
            </div>
          ) : (
            <ScrollArea className="-mx-1 max-h-[320px] px-1">
              <div className="space-y-1">
                {showWatchlistRow && (
                  <PickerRow
                    isSelected={selectedTarget === watchlistTargetId}
                    onSelect={() => setSelectedTarget(watchlistTargetId)}
                    previewIds={watchlistPreviewIds}
                    title={
                      markedWatchlist ? (
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="truncate">{markedWatchlist.name}</span>
                          <WatchlistBadge className="px-1.5 text-[10px]" />
                        </span>
                      ) : (
                        'Watchlist'
                      )
                    }
                    subtitle={
                      markedWatchlist
                        ? `Owner · ${markedWatchlist.is_public ? 'Public' : 'Private'}`
                        : 'Already watched titles are skipped'
                    }
                  />
                )}
                {eligibleCollections.map((collection) => {
                  return (
                    <PickerRow
                      key={collection.id}
                      isSelected={selectedTarget === collection.id}
                      onSelect={() => setSelectedTarget(collection.id)}
                      previewIds={collection.preview_movie_ids}
                      title={collection.name}
                      subtitle={`${collection.user_permission === 'owner' ? 'Owner' : 'Editor'} · ${collection.is_public ? 'Public' : 'Private'}`}
                    />
                  );
                })}
              </div>
            </ScrollArea>
          )}
        </div>

        <DialogFooter>
          <DialogClose asChild>
            <Button variant="secondary" className="border border-border/70">Cancel</Button>
          </DialogClose>
          <Button
            disabled={!selectedTarget || isProcessing}
            onClick={() => selectedTarget && onConfirm(selectedTarget)}
          >
            {isProcessing && <Loader2 className="mr-2 h-4 w-4 animate-spin" />}
            {shownAction === 'move' ? 'Move' : 'Copy'}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

interface PickerRowProps {
  isSelected: boolean;
  onSelect: () => void;
  previewIds: (number | string)[] | undefined;
  title: React.ReactNode;
  subtitle: string;
}

const PickerRow = ({ isSelected, onSelect, previewIds, title, subtitle }: PickerRowProps) => (
  <button
    type="button"
    aria-pressed={isSelected}
    className={cn(
      'flex w-full items-center gap-3 rounded-xl p-2 text-left transition-colors',
      'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
      isSelected ? 'bg-primary/10' : 'hover:bg-muted/60'
    )}
    onClick={onSelect}
  >
    <CollectionPreview movieIds={previewIds} className="h-12 w-12" />
    <div className="min-w-0 flex-1">
      <div className="truncate text-sm font-medium">{title}</div>
      <p className="truncate text-xs text-muted-foreground">{subtitle}</p>
    </div>
    <div
      className={cn(
        'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 transition-colors',
        isSelected
          ? 'border-primary bg-primary text-primary-foreground'
          : 'border-muted-foreground/30'
      )}
    >
      {isSelected && <Check className="h-3 w-3" strokeWidth={3} />}
    </div>
  </button>
);
