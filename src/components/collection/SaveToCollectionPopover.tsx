import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Bookmark, Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Checkbox } from '@/components/ui/checkbox';
import { Button } from '@/components/ui/button';
import { WatchlistBadge } from '@/components/collection/WatchlistBadge';
import type { CollectionSummary } from '@/lib/types';
import type { CollectionToggles } from '@/hooks/useCollectionToggles';

interface SaveToCollectionPopoverProps {
    // The trigger button; rendered through PopoverTrigger asChild
    children: ReactNode;
    align?: 'start' | 'center' | 'end';
    open?: boolean;
    onOpenChange?: (open: boolean) => void;
    isLoggedIn: boolean;
    currentUserId: string | null | undefined;
    collections: CollectionSummary[] | undefined;
    isLoadingCollections: boolean;
    toggles: CollectionToggles;
}

interface RowProps {
    checked: boolean;
    disabled: boolean;
    onToggle: () => void;
    children: ReactNode;
    className?: string;
    // Replaces the round checkbox when the row has its own state icon.
    indicator?: ReactNode;
}

const SaveRow = ({ checked, disabled, onToggle, children, className, indicator }: RowProps) => (
    <div
        className={cn(
            'flex items-center gap-3 px-3 py-2.5 rounded-md transition-all group',
            disabled ? 'opacity-50 cursor-not-allowed' : 'hover:bg-accent/50 cursor-pointer',
            className,
        )}
        onClick={() => !disabled && onToggle()}
    >
        {indicator ?? (
            <Checkbox
                checked={checked}
                disabled={disabled}
                onCheckedChange={() => !disabled && onToggle()}
                className={`pointer-events-none rounded-full w-5 h-5 border-muted-foreground/30 data-[state=checked]:bg-primary data-[state=checked]:border-primary transition-all ${
                    disabled ? '' : 'group-hover:border-muted-foreground/50'
                }`}
            />
        )}
        <span className={`text-sm truncate flex-1 transition-colors ${
            checked
                ? 'text-foreground font-medium'
                : disabled
                    ? 'text-muted-foreground'
                    : 'text-muted-foreground group-hover:text-foreground'
        }`}>
            {children}
        </span>
    </div>
);

export const SaveToCollectionPopover = ({
    children,
    align = 'start',
    open,
    onOpenChange,
    isLoggedIn,
    currentUserId,
    collections,
    isLoadingCollections,
    toggles,
}: SaveToCollectionPopoverProps) => {
    const location = useLocation();

    const markedWatchlist = collections?.find((c) => c.is_watchlist && c.user_permission === 'owner');
    const otherCollections = (collections ?? []).filter((c) => !c.is_watchlist || c.user_permission !== 'owner');
    const isInWatchlist = toggles.watchlist?.hasMedia ?? false;

    return (
        <Popover open={open} onOpenChange={onOpenChange}>
            <PopoverTrigger asChild>{children}</PopoverTrigger>
            <PopoverContent className="w-72 p-0 border-border bg-popover shadow-xl shadow-black/40" align={align}>
                <div className="px-4 py-3 border-b border-border">
                    <p className="text-sm font-semibold text-foreground">
                        Save to collection
                    </p>
                </div>
                <div className="p-1.5 max-h-[300px] overflow-y-auto custom-scrollbar">
                    {!isLoggedIn ? (
                        <div className="py-6 px-4 text-center space-y-3">
                            <p className="text-sm text-muted-foreground">
                                Sign in to save this to your collections
                            </p>
                            <Button asChild size="sm" className="w-full">
                                <Link to="/login" state={{ from: location, message: 'Sign in to save this title to your collections.' }}>
                                    Sign in
                                </Link>
                            </Button>
                        </div>
                    ) : isLoadingCollections || toggles.isLoading ? (
                        <div className="flex items-center justify-center py-6">
                            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
                        </div>
                    ) : (
                        <>
                            <SaveRow
                                checked={isInWatchlist}
                                disabled={false}
                                onToggle={() => toggles.toggleWatchlist(isInWatchlist)}
                                className="bg-muted/40 hover:bg-muted/70"
                                indicator={
                                    <span
                                        role="checkbox"
                                        aria-checked={isInWatchlist}
                                        aria-label="In watchlist"
                                        className="flex h-5 w-5 shrink-0 items-center justify-center"
                                    >
                                        <Bookmark
                                            aria-hidden
                                            className={cn(
                                                'h-[18px] w-[18px] transition-colors',
                                                isInWatchlist
                                                    ? 'fill-primary text-primary'
                                                    : 'text-muted-foreground/60 group-hover:text-foreground',
                                            )}
                                        />
                                    </span>
                                }
                            >
                                <span className="flex items-center gap-2 min-w-0">
                                    <span className="truncate">{markedWatchlist ? markedWatchlist.name : 'Watchlist'}</span>
                                    {markedWatchlist && <WatchlistBadge className="px-1.5 text-[10px]" />}
                                </span>
                            </SaveRow>

                            {otherCollections.length > 0 && (
                                <div className="mt-1.5 border-t border-border/60 px-3 pb-1 pt-2.5">
                                    <p className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground/70">
                                        Collections
                                    </p>
                                </div>
                            )}

                            {otherCollections.length === 0 ? (
                                <div className="py-4 px-4 text-center border-t border-border/60 mt-1.5">
                                    <p className="text-sm text-muted-foreground">
                                        No collections yet
                                    </p>
                                    <Button variant="link" size="sm" className="mt-1 h-auto p-0 text-primary" asChild>
                                        <a href="/collections">Create one</a>
                                    </Button>
                                </div>
                            ) : (
                                otherCollections.map((collection) => {
                                    const status = toggles.membership?.[collection.id];
                                    const isInCollection = status?.hasMedia ?? false;
                                    const addedByUserId = status?.addedByUserId;

                                    const isOwner = collection.user_permission === 'owner';
                                    const isEditPermission = collection.user_permission === 'edit';
                                    const isViewOnly = collection.user_permission === 'view';

                                    const canAdd = isOwner || isEditPermission;
                                    const canRemove = isOwner || (isEditPermission && addedByUserId === currentUserId);
                                    const canToggle = isInCollection ? canRemove : canAdd;

                                    return (
                                        <SaveRow
                                            key={collection.id}
                                            checked={isInCollection}
                                            disabled={!canToggle}
                                            onToggle={() => toggles.toggleCollection(collection.id, isInCollection)}
                                        >
                                            {collection.name}
                                            {isViewOnly && <span className="text-xs ml-1">(view only)</span>}
                                        </SaveRow>
                                    );
                                })
                            )}
                        </>
                    )}
                </div>
            </PopoverContent>
        </Popover>
    );
};
