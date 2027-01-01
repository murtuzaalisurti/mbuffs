import { useState } from 'react';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Check, Loader2, Plus, Search as SearchIcon } from 'lucide-react';
import { getImageUrl, searchMoviesApi } from '@/lib/api';
import type { SearchResults } from '@/lib/types';
import { useDebounce } from '@/hooks/use-debounce';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';

// Search-and-add dialog content. Render inside a <Dialog>. Used by the
// collection page and the watchlist page.
interface AddMediaDialogProps {
    existingMovieIds: string[];
    /** Dialog heading. Defaults to "Add to Collection". */
    title?: string;
    onAddMovie: (movieId: string, title: string, posterPath: string | null, mediaType: 'movie' | 'tv') => Promise<unknown>;
}

export const AddMediaDialog = ({ existingMovieIds, onAddMovie, title = "Add to Collection" }: AddMediaDialogProps) => {
    const [searchTerm, setSearchTerm] = useState("");
    const debouncedSearchTerm = useDebounce(searchTerm, 500);
    const [pendingMovieIds, setPendingMovieIds] = useState<Set<string>>(new Set());

    const {
        data: searchResultsData,
        fetchNextPage,
        hasNextPage,
        isFetching,
        isFetchingNextPage,
        isLoading: isLoadingSearch,
        isError: isSearchError,
        error: searchError
    } = useInfiniteQuery<SearchResults, Error>({
        queryKey: ['movies', 'search', debouncedSearchTerm],
        queryFn: ({ pageParam = 1 }) => searchMoviesApi(debouncedSearchTerm, pageParam as number),
        getNextPageParam: (lastPage) => {
            if (lastPage.page < lastPage.total_pages) { return lastPage.page + 1; }
            return undefined;
        },
        enabled: !!debouncedSearchTerm,
        initialPageParam: 1,
    });

    const handleAddClick = async (movieId: string, title: string, posterPath: string | null, mediaType: 'movie' | 'tv') => {
        setPendingMovieIds((prev) => new Set(prev).add(movieId));
        try {
            await onAddMovie(movieId, title, posterPath, mediaType);
        } finally {
            setPendingMovieIds((prev) => {
                const next = new Set(prev);
                next.delete(movieId);
                return next;
            });
        }
    };

    const movies = searchResultsData?.pages.flatMap(page => page.results) ?? [];

    return (
        <DialogContent className="w-[90%] sm:max-w-[550px]">
            <DialogHeader>
                <DialogTitle>{title}</DialogTitle>
                <DialogDescription>Search for movies and TV shows.</DialogDescription>
            </DialogHeader>
            
            <div className="relative my-2">
                <SearchIcon className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                <Input 
                    type="text" 
                    placeholder="Search..." 
                    className="pl-9 pr-9" 
                    value={searchTerm} 
                    onChange={(e) => setSearchTerm(e.target.value)} 
                />
                {isFetching && !isFetchingNextPage ? (
                    <Loader2 className="absolute right-3 top-1/2 -translate-y-1/2 h-4 w-4 animate-spin text-muted-foreground" />
                ) : searchTerm && (
                    <button 
                        type="button"
                        onClick={() => setSearchTerm("")}
                        className="absolute right-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground hover:text-foreground"
                    >
                        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className="h-4 w-4">
                            <line x1="18" y1="6" x2="6" y2="18"></line>
                            <line x1="6" y1="6" x2="18" y2="18"></line>
                        </svg>
                    </button>
                )}
            </div>
            
            <div className="h-[350px] overflow-y-auto">
                <div className="space-y-1 pr-2">
                    {isLoadingSearch && debouncedSearchTerm && (
                        <div className="text-center py-8">
                            <Loader2 className="h-6 w-6 animate-spin mx-auto text-muted-foreground" />
                        </div>
                    )}
                    {isSearchError && (
                        <div className="text-destructive text-center py-8">Error: {searchError?.message}</div>
                    )}
                    {!debouncedSearchTerm && (
                        <div className="text-muted-foreground text-center py-8">Start typing to search...</div>
                    )}
                    {debouncedSearchTerm && !isLoadingSearch && !isSearchError && movies.length === 0 && (
                        <div className="text-muted-foreground text-center py-8">No results for "{debouncedSearchTerm}"</div>
                    )}
                    
                    {movies.map((movie, i) => {
                        const movieId = Object.keys(movie).includes('first_air_date') ? (String(movie.id) + 'tv') : String(movie.id);
                        const alreadyAdded = existingMovieIds.includes(movieId);
                        const isPendingForItem = pendingMovieIds.has(movieId);
                        
                        return (
                            <div 
                                key={movie.id + i} 
                                className="flex items-center gap-3 p-2 rounded-lg hover:bg-muted/50 transition-colors overflow-hidden"
                            >
                                <img 
                                    src={getImageUrl(movie.poster_path, 'w92')} 
                                    alt={movie.name || movie.title} 
                                    className="h-14 w-auto rounded-md aspect-[2/3] object-cover bg-muted shrink-0" 
                                    onError={(e) => { (e.target as HTMLImageElement).src = '/placeholder.svg'; }} 
                                />
                                <div className="flex-1 min-w-0 overflow-hidden">
                                    <p className="font-medium truncate">{movie.name || movie.title}</p>
                                    <p className="text-sm text-muted-foreground">
                                        {(movie.first_air_date || movie.release_date)?.substring(0, 4)}
                                    </p>
                                </div>
                                <Button 
                                    size="icon" 
                                    variant={alreadyAdded ? "secondary" : "default"} 
                                    onClick={() => handleAddClick(movieId as string, movie.name || movie.title || '', movie.poster_path || null, movieId.endsWith('tv') ? 'tv' : 'movie')} 
                                    disabled={alreadyAdded || isPendingForItem}
                                    className="shrink-0 h-8 w-8"
                                >
                                    {alreadyAdded ? (
                                        <Check className="h-4 w-4" />
                                    ) : isPendingForItem ? (
                                        <Loader2 className="h-4 w-4 animate-spin" />
                                    ) : (
                                        <Plus className="h-4 w-4" />
                                    )}
                                </Button>
                            </div>
                        );
                    })}
                    
                    {hasNextPage && (
                        <div className="pt-2">
                            <Button 
                                variant="ghost" 
                                className="w-full" 
                                onClick={() => fetchNextPage()} 
                                disabled={isFetchingNextPage}
                            >
                                {isFetchingNextPage ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null} 
                                Load More
                            </Button>
                        </div>
                    )}
                </div>
            </div>
            
            <DialogFooter>
                <DialogClose asChild>
                    <Button variant="secondary" className="border border-border/70">Done</Button>
                </DialogClose>
            </DialogFooter>
        </DialogContent>
    );
};
