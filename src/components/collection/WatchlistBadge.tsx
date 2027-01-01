import { Bookmark } from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

// Pill shown next to a collection the owner marked as their watchlist.
// Same shape as the "Public" pill, with a filled bookmark so the two read apart.
export const WatchlistBadge = ({ className }: { className?: string }) => (
    <Badge
        variant="outline"
        className={cn(
            'gap-1 border-transparent bg-primary/15 px-2 py-0.5 text-[11px] font-medium uppercase tracking-wide text-primary',
            className,
        )}
    >
        <Bookmark className="h-3 w-3 fill-current" aria-hidden="true" />
        Watchlist
    </Badge>
);
