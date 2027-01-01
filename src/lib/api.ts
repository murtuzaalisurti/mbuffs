import dayjs from 'dayjs';
import { getSession } from './auth-client';
import {
    Movie, MovieDetails, SearchResults, User, AdminUsersResponse, AdminCuratedItem, AdminCuratedItemsResponse,
    HomepageCollageItem, HomepageCollageItemsResponse, HomepageCollageItemsPublicResponse,
    MbuffPicksResponse,
    CollectionSummary, CollectionDetails, CollectionCollaborator, UserCollectionsResponse,
    CreateCollectionInput, UpdateCollectionInput, AddMovieInput, AddCollaboratorInput,
    UpdateCollaboratorInput, AddMovieResponse, BulkOperationInput, BulkOperationResponse, MediaPageDetails,
    Genre, GenreListResponse, PersonCreditsResponse, SeasonDetails, TmdbCollectionDetails,
    UserPreferences, UpdateUserPreferencesInput,
    RecommendationsResponse, RecommendationCollectionsResponse, CategoryRecommendationsResponse,
    CombinedRatingsResponse, OmdbRatingsResponse,
    RecommendationCacheDebugResponse,
    RecommendationCacheDebugInvalidateMode,
    RecommendationCacheDebugInvalidateResponse,
    MultiSearchResults,
    ReviewSummaryResponse,
    PaginatedCommentsResponse,
    ReviewComment,
    NotificationsResponse,
    UnreadCountResponse,
    SuggestedUser,
    ShareMediaInput,
    UserStatsResponse,
    TasteProfileResponse,
    WatchProvider,
    WatchProvidersResult,
    CollectionMembershipMap,
    CollectionMembershipResponse,
    WatchlistResponse,
    MarkWatchlistResponse,
} from './types';

const _dayjs = dayjs();

// --- Backend API Configuration ---
const BACKEND_BASE_URL = import.meta.env.VITE_BACKEND_URL || 'http://localhost:5001';

const interleaveArrays = <T>(arr1: T[], arr2: T[]): T[] => {
    const maxLength = Math.max(arr1.length, arr2.length);
    const result: T[] = [];
    for (let i = 0; i < maxLength; i++) {
        // Add item from arr1 if it exists
        if (i < arr1.length) {
            result.push(arr1[i]);
        }
        // Add item from arr2 if it exists
        if (i < arr2.length) {
            result.push(arr2[i]);
        }
    }
    return result;
};

// Helper function for backend fetch requests
export const fetchBackend = async (endpoint: string, options: RequestInit = {}) => {
    const url = `${BACKEND_BASE_URL}/api${endpoint}`;

    const headers = new Headers(options.headers || {});
    // Only declare a JSON body when there is one: a Content-Type header makes a
    // cross-origin request "non-simple" and forces a CORS preflight, so bodiless
    // GETs would otherwise pay an extra round trip.
    if (options.body !== undefined && options.body !== null) {
        headers.set('Content-Type', 'application/json');
    }

    const requestOptions: RequestInit = {
        credentials: 'include', // Required for Better Auth cookies
        ...options,
        headers,
    };

    try {
        const response = await fetch(url, requestOptions);
        if (!response.ok) {
            let errorData = { message: `HTTP error ${response.status}` };
            try {
                const jsonError = await response.json();
                errorData = { ...errorData, ...jsonError };
            } catch (e) { /* Ignore JSON parsing error */ }

            console.error(`API Error (${response.status}) on ${endpoint}:`, errorData);

            // --- Removed automatic token clearing on 401 --- 
            // It's generally better to handle token expiry/invalidation 
            // within the useAuth hook based on the query status, or 
            // implement a proper token refresh strategy.
            // if (response.status === 401) {
            //     localStorage.removeItem(JWT_TOKEN_KEY);
            // }

            const error = new Error(errorData.message) as any; // eslint-disable-line
            error.status = response.status;
            error.data = errorData;
            throw error;
        }

        if (response.status === 204 || (response.headers.get('content-length') === '0' && options.method !== 'GET')) {
            return null;
        }
        return await response.json();
    } catch (error) {
        // Log network errors or other unexpected issues
        console.error(`Network or unexpected error on ${endpoint}:`, error);
        throw error; // Re-throw the error to be caught by the caller (e.g., React Query)
    }
};

// --- Auth API Functions ---
export const fetchCurrentUserApi = async (): Promise<{ user: User }> => {
    return fetchBackend('/auth/me');
};

export const fetchAdminUsersApi = async (): Promise<AdminUsersResponse> => {
    return fetchBackend('/admin/users');
};

export const suspendUserApi = async (userId: string, reason?: string): Promise<{ userId: string; suspendedAt: string; suspensionReason: string | null }> => {
    return fetchBackend(`/admin/users/${encodeURIComponent(userId)}/suspend`, {
        method: 'POST',
        body: JSON.stringify({ reason: reason || undefined }),
    });
};

export const unsuspendUserApi = async (userId: string): Promise<{ userId: string; suspendedAt: null; suspensionReason: null }> => {
    return fetchBackend(`/admin/users/${encodeURIComponent(userId)}/unsuspend`, { method: 'POST' });
};

export const deleteUserApi = async (userId: string): Promise<void> => {
    await fetchBackend(`/admin/users/${encodeURIComponent(userId)}`, { method: 'DELETE' });
};

export const fetchAdminCuratedItemsApi = async (): Promise<AdminCuratedItemsResponse> => {
    return fetchBackend('/admin/curated-items');
};

export const addAdminCuratedItemApi = async (data: {
    tmdb_id: string;
    media_type: 'movie' | 'tv';
    title: string;
    poster_path: string | null;
}): Promise<{ item: AdminCuratedItem }> => {
    return fetchBackend('/admin/curated-items', {
        method: 'POST',
        body: JSON.stringify(data),
    });
};

export const removeAdminCuratedItemApi = async (id: string): Promise<void> => {
    await fetchBackend(`/admin/curated-items/${id}`, { method: 'DELETE' });
};

// --- Homepage Collage Items API ---
export const fetchCollageItemsApi = async (): Promise<HomepageCollageItemsResponse> => {
    return fetchBackend('/admin/collage-items');
};

export const fetchCollageItemsPublicApi = async (): Promise<HomepageCollageItemsPublicResponse> => {
    return fetchBackend('/content/collage');
};

// --- mbuff picks (detail page sidebar) ---
export const fetchMbuffPicksApi = async (exclude?: {
    mediaType: 'movie' | 'tv';
    tmdbId: number | string;
}): Promise<MbuffPicksResponse> => {
    const params = new URLSearchParams();
    if (exclude) {
        params.set('exclude_tmdb_id', String(exclude.tmdbId));
        params.set('exclude_media_type', exclude.mediaType);
    }
    const qs = params.toString();
    return fetchBackend(`/content/mbuff-picks${qs ? `?${qs}` : ''}`);
};

export const addCollageItemApi = async (data: {
    tmdb_id: string;
    media_type: 'movie' | 'tv';
    title: string;
    poster_path: string | null;
}): Promise<{ item: HomepageCollageItem }> => {
    return fetchBackend('/admin/collage-items', {
        method: 'POST',
        body: JSON.stringify(data),
    });
};

export const removeCollageItemApi = async (id: string): Promise<void> => {
    await fetchBackend(`/admin/collage-items/${id}`, { method: 'DELETE' });
};

export const logoutUserApi = async (): Promise<void> => {
    try {
        await fetchBackend('/auth/logout', { method: 'POST' });
    } catch (error) {
        console.warn("Optional backend logout call failed:", error);
    }
};

// --- User Preferences API Functions ---
export const fetchUserPreferencesApi = async (): Promise<{ preferences: UserPreferences }> => {
    return fetchBackend('/user/preferences');
};

// Viewing stats; omit `year` for all time. The browser's zone decides which year/month a watch lands in.
export const fetchUserStatsApi = async (year: number | null): Promise<UserStatsResponse> => {
    const params = new URLSearchParams();
    if (year !== null) params.set('year', String(year));
    try {
        params.set('tz', Intl.DateTimeFormat().resolvedOptions().timeZone);
    } catch { /* server falls back to UTC */ }
    return fetchBackend(`/user/stats?${params.toString()}`);
};

// AI taste profile from the user's comments; may take a few seconds when it has to be (re)written
export const fetchTasteProfileApi = async (year: number | null): Promise<TasteProfileResponse> => {
    const params = new URLSearchParams();
    if (year !== null) params.set('year', String(year));
    try {
        params.set('tz', Intl.DateTimeFormat().resolvedOptions().timeZone);
    } catch { /* server falls back to UTC */ }
    return fetchBackend(`/user/stats/taste?${params.toString()}`);
};

export const updateTasteProfileApi = async (enabled: boolean): Promise<{ enabled: boolean }> => {
    return fetchBackend('/user/stats/taste', {
        method: 'PUT',
        body: JSON.stringify({ enabled }),
    });
};

export const updateUserPreferencesApi = async (data: UpdateUserPreferencesInput): Promise<{ preferences: UserPreferences }> => {
    const result = await fetchBackend('/user/preferences', {
        method: 'PUT',
        body: JSON.stringify(data),
    });

    // The backend reads show_adult_items from the session cookie cache, so
    // re-read the session from the database to apply the change immediately
    // instead of after the cache expires.
    if (data.show_adult_items !== undefined) {
        await getSession({ query: { disableCookieCache: true } }).catch((error) => {
            console.warn('Failed to refresh session after preference update', error);
        });
    }

    return result;
};

// Permanently deletes the signed-in user's account and all of their data.
export const deleteOwnAccountApi = async (confirmEmail: string): Promise<void> => {
    await fetchBackend('/user/account', {
        method: 'DELETE',
        body: JSON.stringify({ confirmEmail }),
    });
};

// --- Avatar API Functions ---
export const uploadAvatarApi = async (dataUrl: string): Promise<{ image: string }> => {
    return fetchBackend('/user/avatar', {
        method: 'POST',
        body: JSON.stringify({ dataUrl }),
    });
};

export const removeAvatarApi = async (): Promise<{ message: string }> => {
    return fetchBackend('/user/avatar', {
        method: 'DELETE',
    });
};

// --- Recommendation API Functions ---

export const fetchRecommendationsApi = async (limit: number = 20, page: number = 1): Promise<RecommendationsResponse> => {
    return fetchBackend(`/recommendations?limit=${limit}&page=${page}`);
};

export const fetchRecommendationCollectionsApi = async (): Promise<RecommendationCollectionsResponse> => {
    return fetchBackend('/recommendations/collections');
};

export const addRecommendationCollectionApi = async (collectionId: string): Promise<void> => {
    await fetchBackend('/recommendations/collections', {
        method: 'POST',
        body: JSON.stringify({ collection_id: collectionId }),
    });
};

export const removeRecommendationCollectionApi = async (collectionId: string): Promise<void> => {
    await fetchBackend(`/recommendations/collections/${collectionId}`, {
        method: 'DELETE',
    });
};

export const setRecommendationCollectionsApi = async (collectionIds: string[]): Promise<RecommendationCollectionsResponse> => {
    return fetchBackend('/recommendations/collections', {
        method: 'PUT',
        body: JSON.stringify({ collection_ids: collectionIds }),
    });
};

export const fetchCategoryRecommendationsApi = async (
    mediaType: 'movie' | 'tv' = 'movie',
    limit: number = 10
): Promise<CategoryRecommendationsResponse> => {
    return fetchBackend(`/recommendations/categories?mediaType=${mediaType}&limit=${limit}`);
};

export const fetchGenreRecommendationsApi = async (
    genreId: number,
    mediaType: 'movie' | 'tv' = 'movie',
    limit: number = 20,
    page: number = 1
): Promise<RecommendationsResponse> => {
    return fetchBackend(`/recommendations/genre/${genreId}?mediaType=${mediaType}&limit=${limit}&page=${page}`);
};

export const fetchTheatricalRecommendationsApi = async (
    limit: number = 20,
    page: number = 1,
    region?: string
): Promise<RecommendationsResponse> => {
    const params = new URLSearchParams({
        limit: String(limit),
        page: String(page),
    });
    if (region) {
        params.set('region', region);
    }

    return tagReReleases(await fetchBackend(`/recommendations/theatrical?${params.toString()}`));
};

export const fetchRecommendationCacheDebugApi = async (): Promise<RecommendationCacheDebugResponse> => {
    return fetchBackend('/recommendations/debug/cache');
};

export const invalidateRecommendationCacheDebugApi = async (
    mode: RecommendationCacheDebugInvalidateMode = 'soft',
    options?: { warm?: boolean }
): Promise<RecommendationCacheDebugInvalidateResponse> => {
    const payload: { mode: RecommendationCacheDebugInvalidateMode; warm?: boolean } = { mode };
    if (typeof options?.warm === 'boolean') {
        payload.warm = options.warm;
    }

    return fetchBackend('/recommendations/debug/cache/invalidate', {
        method: 'POST',
        body: JSON.stringify(payload),
    });
};

/**
 * Fire-and-forget request to warm the recommendation cache on the server.
 * Returns immediately (202) while the server generates cache entries in the background.
 */
export const warmRecommendationCacheApi = async (): Promise<void> => {
    await fetchBackend('/recommendations/warm', { method: 'POST' });
};

// --- Collection API Functions (No changes needed, use fetchBackend) ---
export const fetchUserCollectionsApi = async (): Promise<UserCollectionsResponse> => {
    return fetchBackend('/collections');
};

export type { CollectionMembershipMap };

// Which of the user's collections contain the media item (movie id, or "<id>tv"),
// plus whether it is in the user's watchlist.
export const fetchCollectionMembershipApi = async (mediaId: string): Promise<CollectionMembershipResponse> => {
    return fetchBackend(`/collections/membership/${encodeURIComponent(mediaId)}`);
};

// --- Watchlist API ---
export const fetchWatchlistApi = async (): Promise<WatchlistResponse> => {
    return fetchBackend('/collections/watchlist');
};

export const addToWatchlistApi = async (
    mediaId: string,
    meta: { title?: string; posterPath?: string | null; mediaType?: 'movie' | 'tv' } = {}
): Promise<{ added: boolean; collectionId: string; removedFromWatched?: boolean }> => {
    return fetchBackend(`/collections/watchlist/items/${encodeURIComponent(mediaId)}`, {
        method: 'POST',
        body: JSON.stringify(meta),
    });
};

export const removeFromWatchlistApi = async (mediaId: string): Promise<void> => {
    await fetchBackend(`/collections/watchlist/items/${encodeURIComponent(mediaId)}`, { method: 'DELETE' });
};

// Error thrown by markCollectionAsWatchlistApi when the internal watchlist has
// items and the caller has not confirmed the merge yet.
export class WatchlistMergeRequiredError extends Error {
    readonly status = 409;
    readonly itemCount: number;

    constructor(itemCount: number) {
        super('Watchlist merge requires confirmation');
        this.name = 'WatchlistMergeRequiredError';
        this.itemCount = itemCount;
    }
}

export const isWatchlistMergeRequiredError = (error: unknown): error is WatchlistMergeRequiredError =>
    error instanceof WatchlistMergeRequiredError;

// Other failures are thrown as fetchBackend errors with `status` and `data`
// (e.g. 409 { message } when another mark raced this one).
export const markCollectionAsWatchlistApi = async (collectionId: string, confirmMerge?: boolean): Promise<MarkWatchlistResponse> => {
    try {
        return await fetchBackend(`/collections/${collectionId}/watchlist`, {
            method: 'PUT',
            body: JSON.stringify(confirmMerge ? { confirmMerge: true } : {}),
        });
    } catch (error) {
        const apiError = error as { status?: number; data?: { requiresMerge?: boolean; itemCount?: number } };
        if (apiError?.status === 409 && apiError.data?.requiresMerge) {
            throw new WatchlistMergeRequiredError(apiError.data.itemCount ?? 0);
        }
        throw error;
    }
};

export const unmarkCollectionAsWatchlistApi = async (collectionId: string): Promise<{ collection: CollectionSummary }> => {
    return fetchBackend(`/collections/${collectionId}/watchlist`, { method: 'DELETE' });
};

export const fetchCollectionDetailsApi = async (collectionId: string): Promise<CollectionDetails> => {
    return fetchBackend(`/collections/${collectionId}`);
};

export const createCollectionApi = async (data: CreateCollectionInput): Promise<{ collection: CollectionSummary }> => {
    return fetchBackend('/collections', {
        method: 'POST',
        body: JSON.stringify(data),
    });
};

export const updateCollectionApi = async (collectionId: string, data: UpdateCollectionInput): Promise<{ collection: CollectionSummary }> => {
    return fetchBackend(`/collections/${collectionId}`, {
        method: 'PUT',
        body: JSON.stringify(data),
    });
};

export const deleteCollectionApi = async (collectionId: string): Promise<void> => {
    await fetchBackend(`/collections/${collectionId}`, { method: 'DELETE' });
};

// --- Collection Movies API (No changes needed) ---
export const addMovieToCollectionApi = async (collectionId: string, data: AddMovieInput): Promise<AddMovieResponse> => {
    return fetchBackend(`/collections/${collectionId}/movies`, {
        method: 'POST',
        body: JSON.stringify(data),
    });
};

export const removeMovieFromCollectionApi = async (collectionId: string, movieId: number | string): Promise<void> => {
    await fetchBackend(`/collections/${collectionId}/movies/${movieId}`, { method: 'DELETE' });
};

export const bulkItemActionApi = async (sourceCollectionId: string, data: BulkOperationInput): Promise<BulkOperationResponse> => {
    return fetchBackend(`/collections/${sourceCollectionId}/movies/bulk`, {
        method: 'POST',
        body: JSON.stringify(data),
    });
};

// --- Collection Collaborators API (No changes needed) ---
export const addCollaboratorApi = async (collectionId: string, data: AddCollaboratorInput): Promise<{ collaborator: CollectionCollaborator }> => {
    return fetchBackend(`/collections/${collectionId}/collaborators`, {
        method: 'POST',
        body: JSON.stringify(data),
    });
};

export const updateCollaboratorApi = async (collectionId: string, userId: string, data: UpdateCollaboratorInput): Promise<{ collaborator: CollectionCollaborator }> => {
    return fetchBackend(`/collections/${collectionId}/collaborators/${userId}`, {
        method: 'PUT',
        body: JSON.stringify(data),
    });
};

export const removeCollaboratorApi = async (collectionId: string, userId: string): Promise<void> => {
    await fetchBackend(`/collections/${collectionId}/collaborators/${userId}`, { method: 'DELETE' });
};

// --- Watched Status API ---
export interface WatchedStatusResponse {
    isWatched: boolean;
    watchedAt: string | null;
}

export interface ToggleWatchedResponse extends WatchedStatusResponse {
    // True when marking watched also removed the title from the user's watchlist
    removedFromWatchlist?: boolean;
}

export interface SystemCollectionItem {
    movie_id: string;
    added_at: string;
}

export interface SystemCollectionItemsResponse {
    items: SystemCollectionItem[];
}

export interface WatchedStatusBatchResponse {
    watchedStatus: Record<string, { isWatched: boolean; watchedAt: string | null }>;
}

export const fetchWatchedItemsApi = async (): Promise<SystemCollectionItemsResponse> => {
    return fetchBackend('/collections/watched/items');
};

export const getWatchedStatusApi = async (mediaId: string): Promise<WatchedStatusResponse> => {
    return fetchBackend(`/collections/watched/${mediaId}`);
};

export const getWatchedStatusBatchApi = async (mediaIds: string[]): Promise<WatchedStatusBatchResponse> => {
    return fetchBackend('/collections/watched/batch', {
        method: 'POST',
        body: JSON.stringify({ mediaIds }),
    });
};

export const toggleWatchedStatusApi = async (mediaId: string): Promise<ToggleWatchedResponse> => {
    return fetchBackend(`/collections/watched/${mediaId}/toggle`, {
        method: 'POST',
    });
};

// --- Not Interested Status API ---
export interface NotInterestedStatusResponse {
    isNotInterested: boolean;
    notInterestedAt: string | null;
}

export interface NotInterestedStatusBatchResponse {
    notInterestedStatus: Record<string, { isNotInterested: boolean; notInterestedAt: string | null }>;
}

export const fetchNotInterestedItemsApi = async (): Promise<SystemCollectionItemsResponse> => {
    return fetchBackend('/collections/not-interested/items');
};

export const getNotInterestedStatusApi = async (mediaId: string): Promise<NotInterestedStatusResponse> => {
    return fetchBackend(`/collections/not-interested/${mediaId}`);
};

export const getNotInterestedStatusBatchApi = async (mediaIds: string[]): Promise<NotInterestedStatusBatchResponse> => {
    return fetchBackend('/collections/not-interested/batch', {
        method: 'POST',
        body: JSON.stringify({ mediaIds }),
    });
};

export const toggleNotInterestedStatusApi = async (mediaId: string): Promise<NotInterestedStatusResponse> => {
    return fetchBackend(`/collections/not-interested/${mediaId}/toggle`, {
        method: 'POST',
    });
};

const IMAGE_BASE_URL = 'https://image.tmdb.org/t/p';

export const getImageUrl = (path: string | null | undefined, size = 'w500') => {
    if (!path) return '/placeholder.svg';
    return `${IMAGE_BASE_URL}/${size}${path}`;
};

// Poster widths TMDB serves, for responsive `srcSet`s. A w500 poster is ~2x the
// bytes of w342 and ~6x w185, so let the browser pick the smallest that fits.
const POSTER_WIDTHS = [185, 342, 500] as const;

export const getPosterSrcSet = (path: string | null | undefined): string | undefined => {
    if (!path) return undefined;
    return POSTER_WIDTHS.map((width) => `${IMAGE_BASE_URL}/w${width}${path} ${width}w`).join(', ');
};



const COUNTRY_CODE_PATTERN = /^[A-Z]{2}$/;

export interface Country {
    iso_3166_1: string;
    english_name: string;
}

export const fetchCountriesApi = async (): Promise<Country[]> => {
    const countries: Country[] = await fetchBackend(`/content`, {
        method: 'POST',
        body: JSON.stringify({ endpoint: `/configuration/countries` }),
    });
    return [...countries].sort((a, b) => a.english_name.localeCompare(b.english_name));
};

// Best-effort region from the browser locale (e.g. "en-IN" -> "IN").
const guessRegionFromLocale = (): string | null => {
    try {
        const region = new Intl.Locale(navigator.language).region;
        return region && COUNTRY_CODE_PATTERN.test(region) ? region : null;
    } catch {
        return null;
    }
};

// Resolves the visitor's country via our backend, which reads Vercel's edge
// geolocation header. Falls back to the browser locale (e.g. in local dev, where
// the header is absent), then to US. In dev, VITE_DEV_REGION skips detection.
export const fetchUserRegion = async (): Promise<string> => {
    const devRegion = import.meta.env.DEV ? import.meta.env.VITE_DEV_REGION?.toUpperCase() : undefined;
    if (devRegion && COUNTRY_CODE_PATTERN.test(devRegion)) {
        return devRegion;
    }
    try {
        const data: { country: string | null } = await fetchBackend('/region');
        if (data?.country && COUNTRY_CODE_PATTERN.test(data.country)) {
            return data.country;
        }
    } catch (e) {
        console.warn('Failed to fetch user region, falling back to locale', e);
    }
    return guessRegionFromLocale() ?? 'US';
};

const MOVIE_GENRES = '9648|27|53|12|28|878'; // Mystery, Horror, Thriller, Action, Comedy (Feel Good), Family (Feel Good)
const TV_GENRES = '9648|10759|10765|80|37|10764'; // Mystery, Action & Adventure, Comedy, Family, Sci-Fi & Fantasy

export const fetchRecentContentApi = async (page = 1, region = 'US', timezone: string): Promise<SearchResults> => {
    try {
        // Date range: 6 months in the past to now
        const maxDate = dayjs().format('YYYY-MM-DD');
        const minDate = dayjs().subtract(12, 'month').format('YYYY-MM-DD');

        // Movie and TV requests are independent, so run them concurrently.
        const [movieData, tvData] = await Promise.all([
            fetchBackend(`/content`, {
                method: 'POST',
                body: JSON.stringify({
                    endpoint: `/discover/movie`,
                    params: {
                        page: String(page),
                        region: region,
                        with_release_type: '2|3', // Theatrical releases
                        with_genres: MOVIE_GENRES,
                        // sort_by: 'vote_average.desc',
                        sort_by: 'revenue.desc', // Sort by revenue to surface more popular recent releases
                        'vote_count.gte': '2000',
                        'primary_release_date.gte': minDate,
                        'primary_release_date.lte': maxDate,
                        watch_region: region,
                        with_watch_providers: '8|119|350|2336|11' // Major streaming providers
                    }
                }),
            }),
            fetchBackend(`/content`, {
                method: 'POST',
                body: JSON.stringify({
                    endpoint: `/discover/tv`,
                    params: {
                        page: String(page),
                        timezone,
                        with_genres: TV_GENRES,
                        // sort_by: 'vote_average.desc',
                        sort_by: 'revenue.desc', // Sort by revenue to surface more popular recent releases
                        'vote_count.gte': '2000',
                        'air_date.gte': minDate,
                        'air_date.lte': maxDate,
                        watch_region: region,
                        with_watch_providers: '8|119|350|2336|11' // Major streaming providers
                    }
                }),
            }),
        ]);

        const movieResults = movieData?.results || [];
        const tvResults = tvData?.results || [];

        // Interleave results
        const combinedResults = interleaveArrays(movieResults, tvResults) as Movie[];

        return {
            page: movieData?.page || 1,
            results: combinedResults,
            total_pages: Math.max(movieData?.total_pages || 0, tvData?.total_pages || 0),
            total_results: (movieData?.total_results || 0) + (tvData?.total_results || 0)
        };
    } catch (error) {
        console.error("Failed to fetch upcoming content:", error);
        return { page: 0, results: [], total_pages: 0, total_results: 0 };
    }
};

export const fetchTrendingContentApi = async (page = 1): Promise<SearchResults> => {
    try {
        // Movie and TV requests are independent, so run them concurrently.
        const [movieData, tvData] = await Promise.all([
            fetchBackend(`/content`, {
                method: 'POST',
                body: JSON.stringify({
                    endpoint: `/trending/movie/week`,
                    params: {
                        page: String(page),
                    }
                }),
            }),
            fetchBackend(`/content`, {
                method: 'POST',
                body: JSON.stringify({
                    endpoint: `/trending/tv/week`,
                    params: {
                        page: String(page),
                    }
                }),
            }),
        ]);

        const movieResults = movieData?.results || [];
        const tvResults = tvData?.results || [];

        // Interleave results
        const combinedResults = interleaveArrays(movieResults, tvResults) as Movie[];

        return {
            page: movieData?.page || 1,
            results: combinedResults,
            total_pages: Math.max(movieData?.total_pages || 0, tvData?.total_pages || 0),
            total_results: (movieData?.total_results || 0) + (tvData?.total_results || 0)
        };
    } catch (error) {
        console.error("Failed to fetch trending content:", error);
        return { page: 0, results: [], total_pages: 0, total_results: 0 };
    }
};

// A film counts as a re-release when it is back in theatres more than a year
// after its original release (anniversary runs, restorations, re-screenings).
// The year of slack keeps festival-premiere-then-theatrical gaps from counting.
const isReRelease = (movie: Movie): boolean =>
    !!movie.release_date && dayjs(movie.release_date).isBefore(dayjs().subtract(1, 'year'));

const tagReReleases = <T extends { results: Movie[] }>(data: T): T => ({
    ...data,
    results: (data?.results ?? []).map((movie) => (isReRelease(movie) ? { ...movie, is_rerelease: true } : movie)),
});

export const fetchNowPlayingMoviesApi = async (page = 1, region?: string): Promise<SearchResults> => {
    try {
        const params: Record<string, string> = { page: String(page) };
        if (region) {
            params.region = region;
        }

        return tagReReleases(await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/movie/now_playing`,
                params
            }),
        }));
    } catch (error) {
        console.error("Failed to fetch now playing movies:", error);
        return { page: 0, results: [], total_pages: 0, total_results: 0 };
    }
};

// Discover-based now playing: the docs note /movie/now_playing is a discover
// call under the hood (with_release_type=2|3 + release_date.gte/lte), so use
// discover directly to control sorting. Most popular first, so zero-vote
// obscurities sink without a vote-count floor (a floor hides fresh regional
// releases that haven't collected TMDB votes yet).
export const fetchNowPlayingSortedApi = async (page = 1, region?: string): Promise<SearchResults> => {
    try {
        const params: Record<string, string> = {
            page: String(page),
            sort_by: 'popularity.desc',
            // Theatrical release types: 2 = limited, 3 = wide — excludes
            // streaming/digital-only titles
            with_release_type: '2|3',
            // Region-aware theatrical release dates (the docs' now_playing
            // equivalent uses release_date.* + with_release_type + region):
            // recently released, nothing dated in the future
            'release_date.lte': dayjs().format('YYYY-MM-DD'),
            'release_date.gte': dayjs().subtract(4, 'week').format('YYYY-MM-DD'),
        };
        if (region) {
            params.region = region;
            params.watch_region = region;
        }

        return tagReReleases(await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/discover/movie`,
                params
            }),
        }));
    } catch (error) {
        console.error("Failed to fetch now playing (sorted) movies:", error);
        return { page: 0, results: [], total_pages: 0, total_results: 0 };
    }
};

export const fetchOnTheAirTvShowsApi = async (page = 1, timezone?: string): Promise<SearchResults> => {
    try {
        const params: Record<string, string> = { page: String(page) };
        if (timezone) {
            params.timezone = timezone;
        }

        return await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/tv/on_the_air`,
                params
            }),
        });
    } catch (error) {
        console.error("Failed to fetch on the air TV shows:", error);
        return { page: 0, results: [], total_pages: 0, total_results: 0 };
    }
};

export const fetchNewOnPlatformApi = async (providerId: number, region = 'US', page = 1): Promise<SearchResults> => {
    try {
        const sortBy = 'primary_release_date.desc';
        // Ensure we don't show future releases
        const maxDate = dayjs().format('YYYY-MM-DD');

        return await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/discover/movie`,
                params: {
                    with_watch_providers: String(providerId),
                    watch_region: region,
                    sort_by: sortBy,
                    'primary_release_date.lte': maxDate,
                    'vote_count.gte': '0', // Allow new movies with few votes
                    page: String(page)
                }
            }),
        });
    } catch (error) {
        console.error(`Failed to fetch new on platform ${providerId}:`, error);
        return { page: 0, results: [], total_pages: 0, total_results: 0 };
    }
};

export const fetchPopularMoviesApi = async (pageToFetch: number = 1): Promise<SearchResults> => {
    const defaultResult: SearchResults = { page: 0, results: [], total_pages: 0, total_results: 0 };
    // Get the current date in the format YYYY-MM-DD
    const maxDate = _dayjs.format('YYYY-MM-DD');

    // Get the date one year in the past in the format YYYY-MM-DD
    const minDate = _dayjs.subtract(1, 'year').format('YYYY-MM-DD');

    const page = pageToFetch; // Default page number
    const sortBy = 'popularity.desc'; // Default sort order
    const includeVideo = false; // Default value for include_video
    const movieWatchProviders = '8|9|337|350|2|15'; // Default watch providers
    const tvWatchProviders = '8|9|337|350|2|15|2336'; // Default watch providers for TV shows
    const movieGenres = '28|12|16|80|53|878|9648|27'; // Default genres for movies
    const tvGenres = '10759|16|80|9648|10765'; // Default genres for TV shows
    const watchRegion = 'US'; // Default watch region

    try {
        // Movie and TV requests are independent, so run them concurrently.
        const [movieData, tvData] = await Promise.all([
            fetchBackend(`/content`, {
                method: 'POST',
                body: JSON.stringify({
                    endpoint: `/discover/movie?include_video=${includeVideo}&page=${page}&sort_by=${sortBy}&with_watch_providers=${movieWatchProviders}&with_genres=${movieGenres}&primary_release_date.gte=${minDate}&primary_release_date.lte=${maxDate}&watch_region=${watchRegion}`,
                }),
            }),
            fetchBackend(`/content`, {
                method: 'POST',
                body: JSON.stringify({
                    endpoint: `/discover/tv?include_video=${includeVideo}&page=${page}&sort_by=${sortBy}&with_watch_providers=${tvWatchProviders}&with_genres=${tvGenres}&first_air_date.gte=${minDate}&first_air_date.lte=${maxDate}&watch_region=${watchRegion}`,
                }),
            }),
        ]);

        // Get the results arrays, defaulting to empty arrays
        const movieResults = movieData?.results || [];
        const tvResults = tvData?.results || [];

        // Interleave the results for better relevance mixing
        const combinedResults = interleaveArrays(movieResults, tvResults) as Movie[];

        // If both searches failed or returned no results, return default
        if (combinedResults.length === 0 && !movieData && !tvData) {
            return defaultResult;
        }

        // Use movie data for primary pagination, sum total results
        const finalPage = movieData?.page ?? tvData?.page ?? 0;
        const finalTotalPages = Math.max(movieData?.total_pages ?? 0, tvData?.total_pages ?? 0); // Or use movieData's? Depends on desired UX
        const finalTotalResults = (movieData?.total_results ?? 0) + (tvData?.total_results ?? 0);

        return {
            page: finalPage,
            results: combinedResults,
            total_pages: finalTotalPages,
            total_results: finalTotalResults,
        };
    } catch (error) { console.error("Failed to fetch popular movies:", error); return defaultResult; }
};

export const fetchMovieDetailsApi = async (id: number): Promise<MovieDetails | null> => {
    try {
        return await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/movie/${id}`,
                params: {
                    append_to_response: 'watch/providers'
                }
            }),
        });
    }
    catch (error) {
        console.error(`Failed to fetch details for movie ${id}:`, error);
        return null;
    }
};

export const fetchTvDetailsApi = async (id: number): Promise<MovieDetails | null> => {
    try {
        return await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/tv/${id}`,
                params: {
                    append_to_response: 'watch/providers'
                }
            }),
        });
    }
    catch (error) {
        console.error(`Failed to fetch details for TV show ${id}:`, error);
        return null;
    }
};

export const fetchTvSeasonDetailsApi = async (tvId: number, seasonNumber: number): Promise<SeasonDetails | null> => {
    try {
        return await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/tv/${tvId}/season/${seasonNumber}`,
            }),
        });
    } catch (error) {
        console.error(`Failed to fetch season details for TV ${tvId} S${seasonNumber}:`, error);
        return null;
    }
};

export const fetchTmdbCollectionDetailsApi = async (collectionId: number): Promise<TmdbCollectionDetails | null> => {
    try {
        return await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/collection/${collectionId}`,
            }),
        });
    } catch (error) {
        console.error(`Failed to fetch TMDB collection details ${collectionId}:`, error);
        return null;
    }
};

// Details plus videos and credits in a single TMDB call (append_to_response),
// for the media detail page, instead of three separate requests.
export const fetchMediaPageDetailsApi = async (mediaType: 'movie' | 'tv', id: number): Promise<MediaPageDetails | null> => {
    try {
        return await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/${mediaType}/${id}`,
                params: {
                    append_to_response: 'watch/providers,videos,credits'
                }
            }),
        });
    } catch (error) {
        console.error(`Failed to fetch page details for ${mediaType} ${id}:`, error);
        return null;
    }
};

export const fetchPersonCreditsApi = async (personId: number): Promise<PersonCreditsResponse | null> => {
    try {
        return await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/person/${personId}/combined_credits`,
            }),
        });
    } catch (error) {
        console.error(`Failed to fetch credits for person ${personId}:`, error);
        return null;
    }
};

export const fetchPersonDetailsApi = async (personId: number): Promise<import('./types').PersonDetails | null> => {
    try {
        return await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/person/${personId}`,
            }),
        });
    } catch (error) {
        console.error(`Failed to fetch details for person ${personId}:`, error);
        return null;
    }
};

export const fetchPersonExternalIdsApi = async (personId: number): Promise<import('./types').PersonExternalIds | null> => {
    try {
        return await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/person/${personId}/external_ids`,
            }),
        });
    } catch (error) {
        console.error(`Failed to fetch external IDs for person ${personId}:`, error);
        return null;
    }
};

export const searchMoviesApi = async (query: string, page = 1): Promise<SearchResults> => {
    const defaultResult: SearchResults = { page: 0, results: [], total_pages: 0, total_results: 0 };
    if (!query) return defaultResult;
    try {
        // Movie and TV requests are independent, so run them concurrently.
        const [movieData, tvData] = await Promise.all([
            fetchBackend(`/content`, {
                method: 'POST',
                body: JSON.stringify({
                    endpoint: `/search/movie`,
                    params: {
                        query,
                        page: String(page)
                    },
                }),
            }),
            fetchBackend(`/content`, {
                method: 'POST',
                body: JSON.stringify({
                    endpoint: `/search/tv`,
                    params: {
                        query,
                        page: String(page)
                    },
                }),
            }),
        ]);

        // Get the results arrays, defaulting to empty arrays
        const movieResults = movieData?.results || [];
        const tvResults = tvData?.results || [];

        // Interleave the results for better relevance mixing
        const combinedResults = interleaveArrays(movieResults, tvResults) as Movie[];

        // If both searches failed or returned no results, return default
        if (combinedResults.length === 0 && !movieData && !tvData) {
            return defaultResult;
        }

        // Use movie data for primary pagination, sum total results
        const finalPage = movieData?.page ?? tvData?.page ?? 0;
        const finalTotalPages = Math.max(movieData?.total_pages ?? 0, tvData?.total_pages ?? 0); // Or use movieData's? Depends on desired UX
        const finalTotalResults = (movieData?.total_results ?? 0) + (tvData?.total_results ?? 0);

        return {
            page: finalPage,
            results: combinedResults,
            total_pages: finalTotalPages,
            total_results: finalTotalResults,
        };
    } catch (error) {
        console.error(`Failed to search movies for query "${query}":`, error);
        return defaultResult;
    }
};

export const searchMultiApi = async (query: string, page = 1): Promise<MultiSearchResults> => {
    const defaultResult: MultiSearchResults = { page: 0, results: [], total_pages: 0, total_results: 0 };
    if (!query) return defaultResult;
    try {
        return await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/search/multi`,
                params: {
                    query,
                    page: String(page)
                },
            }),
        });
    } catch (error) {
        console.error(`Failed to multi-search for query "${query}":`, error);
        return defaultResult;
    }
};

// --- Genre API Functions ---

export const fetchGenreListApi = async (mediaType: 'movie' | 'tv'): Promise<GenreListResponse> => {
    try {
        return await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/genre/${mediaType}/list`,
            }),
        });
    } catch (error) {
        console.error(`Failed to fetch ${mediaType} genres:`, error);
        return { genres: [] };
    }
};

export interface WatchProviderRegion {
    iso_3166_1: string;
    english_name: string;
}

export const fetchWatchProviderRegionsApi = async (): Promise<WatchProviderRegion[]> => {
    try {
        const data: { results?: WatchProviderRegion[] } = await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({ endpoint: `/watch/providers/regions` }),
        });
        return [...(data?.results ?? [])].sort((a, b) => a.english_name.localeCompare(b.english_name));
    } catch (error) {
        console.error('Failed to fetch watch provider regions:', error);
        return [];
    }
};

// Movie and TV provider lists for a region, merged, with each provider's
// display priority for that region (TMDB returns priorities for every country).
export const fetchWatchProvidersForRegionApi = async (region: string): Promise<WatchProvider[]> => {
    type RegionProvider = WatchProvider & { display_priorities?: Record<string, number> };
    const fetchList = (mediaType: 'movie' | 'tv'): Promise<{ results?: RegionProvider[] }> =>
        fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/watch/providers/${mediaType}`,
                params: { watch_region: region },
            }),
        });

    try {
        const [movieData, tvData] = await Promise.all([fetchList('movie'), fetchList('tv')]);
        const providers = new Map<number, WatchProvider>();
        for (const provider of [...(movieData?.results ?? []), ...(tvData?.results ?? [])]) {
            if (providers.has(provider.provider_id)) continue;
            providers.set(provider.provider_id, {
                provider_id: provider.provider_id,
                provider_name: provider.provider_name,
                logo_path: provider.logo_path,
                display_priority: provider.display_priorities?.[region] ?? provider.display_priority,
            });
        }
        return [...providers.values()].sort((a, b) => a.display_priority - b.display_priority);
    } catch (error) {
        console.error(`Failed to fetch watch providers for ${region}:`, error);
        return [];
    }
};

// Per-title providers for one region, keyed by id. Null marks a failed lookup.
export const fetchWatchProvidersBatchApi = async (
    mediaType: 'movie' | 'tv',
    ids: number[],
    region: string,
): Promise<Record<number, WatchProvidersResult | null>> => {
    if (ids.length === 0) return {};
    const query = new URLSearchParams({ region, items: ids.map((id) => `${mediaType}:${id}`).join(',') });
    const data: { results: Record<string, WatchProvidersResult | null> } = await fetchBackend(`/content/watch-providers?${query}`);
    return Object.fromEntries(ids.map((id) => [id, data.results[`${mediaType}:${id}`] ?? null]));
};

export const fetchMoviesByGenreApi = async (genreId: number, page = 1, extraParams: Record<string, string> = {}): Promise<SearchResults> => {
    const defaultResult: SearchResults = { page: 0, results: [], total_pages: 0, total_results: 0 };
    try {
        const today = dayjs().format('YYYY-MM-DD');
        return await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/discover/movie`,
                params: {
                    with_genres: String(genreId),
                    sort_by: 'primary_release_date.desc',
                    'primary_release_date.lte': today,
                    'vote_count.gte': '100',
                    'vote_average.gte': '5.5',
                    page: String(page),
                    ...extraParams,
                },
            }),
        });
    } catch (error) {
        console.error(`Failed to fetch movies for genre ${genreId}:`, error);
        return defaultResult;
    }
};

export const fetchTvByGenreApi = async (genreId: number, page = 1, extraParams: Record<string, string> = {}): Promise<SearchResults> => {
    const defaultResult: SearchResults = { page: 0, results: [], total_pages: 0, total_results: 0 };
    try {
        const today = dayjs().format('YYYY-MM-DD');
        return await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/discover/tv`,
                params: {
                    with_genres: String(genreId),
                    sort_by: 'first_air_date.desc',
                    'first_air_date.lte': today,
                    'vote_count.gte': '100',
                    'vote_average.gte': '5.5',
                    page: String(page),
                    ...extraParams,
                },
            }),
        });
    } catch (error) {
        console.error(`Failed to fetch TV shows for genre ${genreId}:`, error);
        return defaultResult;
    }
};

export const fetchStudioMoviesApi = async (companyIds: number[]): Promise<SearchResults> => {
    const defaultResult: SearchResults = { page: 0, results: [], total_pages: 0, total_results: 0 };
    try {
        return await fetchBackend(`/content`, {
            method: 'POST',
            body: JSON.stringify({
                endpoint: `/discover/movie`,
                params: {
                    with_companies: companyIds.join('|'),
                    sort_by: 'popularity.desc',
                },
            }),
        });
    } catch (error) {
        console.error(`Failed to fetch movies for studios ${companyIds}:`, error);
        return defaultResult;
    }
};

// --- Ratings & Parental Guidance API Functions ---

export const fetchCombinedRatingsApi = async (
    mediaType: 'movie' | 'tv',
    tmdbId: number | string,
    region = 'US'
): Promise<CombinedRatingsResponse | null> => {
    try {
        return await fetchBackend(`/ratings/${mediaType}/${tmdbId}?region=${region}`);
    } catch (error) {
        console.error(`Failed to fetch ratings for ${mediaType} ${tmdbId}:`, error);
        return null;
    }
};

export const fetchOmdbRatingsApi = async (
    mediaType: 'movie' | 'tv',
    tmdbId: number | string
): Promise<OmdbRatingsResponse | null> => {
    try {
        return await fetchBackend(`/omdb-ratings/${mediaType}/${tmdbId}`);
    } catch (error) {
        console.error(`Failed to fetch OMDB ratings for ${mediaType} ${tmdbId}:`, error);
        return null;
    }
};

export interface OmdbRatingsBatchResponse {
    ratings: Record<string, { imdbRating: number | null; rottenTomatoesRating?: number | null }>;
}

export const fetchOmdbRatingsBatchApi = async (
    items: Array<{ tmdbId: string; mediaType: string }>
): Promise<OmdbRatingsBatchResponse> => {
    try {
        return await fetchBackend('/omdb-ratings/batch', {
            method: 'POST',
            body: JSON.stringify({ items }),
        });
    } catch (error) {
        console.error('Failed to fetch OMDB ratings batch:', error);
        return { ratings: {} };
    }
};

// --- Reviews API Functions ---
// seasonNumber: optional season scope for TV shows (absent = show-level scope)
type ReviewScope = { seasonNumber?: number };

const appendSeasonScope = (path: string, scope?: ReviewScope): string => {
    if (scope?.seasonNumber === undefined) return path;
    const separator = path.includes('?') ? '&' : '?';
    return `${path}${separator}seasonNumber=${scope.seasonNumber}`;
};

export const fetchReviewSummaryApi = async (
    mediaType: 'movie' | 'tv',
    tmdbId: number,
    scope?: ReviewScope
): Promise<ReviewSummaryResponse> => {
    return fetchBackend(appendSeasonScope(`/reviews/${mediaType}/${tmdbId}/summary`, scope));
};

export const fetchCommentsApi = async (
    mediaType: 'movie' | 'tv',
    tmdbId: number,
    options: { cursor?: string; limit?: number; seasonNumber?: number } = {}
): Promise<PaginatedCommentsResponse> => {
    const params = new URLSearchParams();
    if (options.cursor) params.set('cursor', options.cursor);
    if (options.limit) params.set('limit', String(options.limit));
    if (options.seasonNumber !== undefined) params.set('seasonNumber', String(options.seasonNumber));

    const query = params.toString();
    const suffix = query ? `?${query}` : '';
    return fetchBackend(`/reviews/${mediaType}/${tmdbId}/comments${suffix}`);
};

export const upsertRatingApi = async (
    mediaType: 'movie' | 'tv',
    tmdbId: number,
    rating: number,
    scope?: ReviewScope
): Promise<{ rating: { rating: number }; summary: ReviewSummaryResponse }> => {
    return fetchBackend(appendSeasonScope(`/reviews/${mediaType}/${tmdbId}/rating`, scope), {
        method: 'PUT',
        body: JSON.stringify({ rating }),
    });
};

export const deleteRatingApi = async (
    mediaType: 'movie' | 'tv',
    tmdbId: number,
    scope?: ReviewScope
): Promise<{ summary: ReviewSummaryResponse }> => {
    return fetchBackend(appendSeasonScope(`/reviews/${mediaType}/${tmdbId}/rating`, scope), {
        method: 'DELETE',
    });
};

export const createCommentApi = async (
    mediaType: 'movie' | 'tv',
    tmdbId: number,
    comment: string,
    scope?: ReviewScope
): Promise<{ comment: ReviewComment }> => {
    return fetchBackend(appendSeasonScope(`/reviews/${mediaType}/${tmdbId}/comments`, scope), {
        method: 'POST',
        body: JSON.stringify({ comment }),
    });
};

export const updateCommentApi = async (
    commentId: string,
    comment: string
): Promise<{ comment: ReviewComment }> => {
    return fetchBackend(`/reviews/comments/${commentId}`, {
        method: 'PATCH',
        body: JSON.stringify({ comment }),
    });
};

export const createReplyApi = async (
    commentId: string,
    comment: string
): Promise<{ comment: ReviewComment }> => {
    return fetchBackend(`/reviews/comments/${commentId}/replies`, {
        method: 'POST',
        body: JSON.stringify({ comment }),
    });
};

export const likeCommentApi = async (
    commentId: string
): Promise<{ commentId: string; likesCount: number; likedByViewer: boolean }> => {
    return fetchBackend(`/reviews/comments/${commentId}/likes`, {
        method: 'PUT',
    });
};

export const unlikeCommentApi = async (
    commentId: string
): Promise<{ commentId: string; likesCount: number; likedByViewer: boolean }> => {
    return fetchBackend(`/reviews/comments/${commentId}/likes`, {
        method: 'DELETE',
    });
};

export const deleteCommentApi = async (
    commentId: string,
    reason?: string
): Promise<void> => {
    await fetchBackend(`/reviews/comments/${commentId}`, {
        method: 'DELETE',
        body: JSON.stringify(reason ? { reason } : {}),
    });
};

// --- Reddit Recommendations API Functions ---

export interface RedditRecommendation {
    id: string;
    title: string;
    tmdbId: string | null;
    mediaType: 'movie' | 'tv';
    subreddit: string;
    postId: string;
    postTitle: string;
    mentionCount: number;
    totalScore: number;
    sentiment: 'positive' | 'neutral' | 'negative' | null;
    genres: string[];
    scrapedAt: string;
    updatedAt: string;
}

export interface RedditRecommendationsResponse {
    success: boolean;
    count: number;
    recommendations: RedditRecommendation[];
}

export interface RedditGenresResponse {
    success: boolean;
    genres: { genre: string; count: number }[];
}

export interface RedditStatusResponse {
    success: boolean;
    status: {
        lastScrapedAt: string | null;
        totalRecommendations: number;
        needsScrape: boolean;
    };
}

export interface RedditScrapeResult {
    success: boolean;
    result?: {
        totalPostsScraped: number;
        totalMentionsFound: number;
        recommendationsMatched: number;
        recommendationsSaved: number;
    };
    message?: string;
    lastScrapedAt?: string;
    totalRecommendations?: number;
}

/**
 * Fetch Reddit-sourced movie recommendations
 */
export const fetchRedditRecommendationsApi = async (options: {
    genre?: string;
    minMentions?: number;
    sentiment?: 'positive' | 'neutral' | 'negative';
    limit?: number;
} = {}): Promise<RedditRecommendationsResponse> => {
    const params = new URLSearchParams();
    if (options.genre) params.append('genre', options.genre);
    if (options.minMentions) params.append('minMentions', options.minMentions.toString());
    if (options.sentiment) params.append('sentiment', options.sentiment);
    if (options.limit) params.append('limit', options.limit.toString());
    
    const queryString = params.toString();
    return fetchBackend(`/reddit/recommendations${queryString ? `?${queryString}` : ''}`);
};

/**
 * Fetch Reddit recommendations filtered by genre
 */
export const fetchRedditRecommendationsByGenreApi = async (
    genre: string,
    limit: number = 20
): Promise<RedditRecommendationsResponse & { genre: string }> => {
    return fetchBackend(`/reddit/recommendations/genre/${encodeURIComponent(genre)}?limit=${limit}`);
};

/**
 * Fetch available genres from Reddit recommendations
 */
export const fetchRedditGenresApi = async (): Promise<RedditGenresResponse> => {
    return fetchBackend('/reddit/genres');
};

/**
 * Fetch Reddit scraping status
 */
export const fetchRedditStatusApi = async (): Promise<RedditStatusResponse> => {
    return fetchBackend('/reddit/status');
};

/**
 * Trigger a Reddit scrape (requires authentication)
 */
export const triggerRedditScrapeApi = async (options: {
    subreddits?: string[];
    timeframe?: 'hour' | 'day' | 'week' | 'month' | 'year' | 'all';
    postsPerSubreddit?: number;
    genres?: string[];
    force?: boolean;
} = {}): Promise<RedditScrapeResult> => {
    return fetchBackend('/reddit/scrape', {
        method: 'POST',
        body: JSON.stringify(options),
    });
};

// --- Share API Functions ---

export const fetchSuggestedUsersApi = async (): Promise<{ users: SuggestedUser[] }> => {
    return fetchBackend('/share/suggested-users');
};

export const searchUsersApi = async (query: string): Promise<{ users: SuggestedUser[] }> => {
    return fetchBackend(`/share/search-users?q=${encodeURIComponent(query)}`);
};

export const shareMediaApi = async (data: ShareMediaInput): Promise<{ success: boolean }> => {
    return fetchBackend('/share', {
        method: 'POST',
        body: JSON.stringify(data),
    });
};

// --- Notification API Functions ---

export const fetchNotificationsApi = async (cursor?: string): Promise<NotificationsResponse> => {
    const params = cursor ? `?cursor=${cursor}` : '';
    return fetchBackend(`/notifications${params}`);
};

export const fetchUnreadCountApi = async (): Promise<UnreadCountResponse> => {
    return fetchBackend('/notifications/unread-count');
};

export const markNotificationReadApi = async (notificationId: string): Promise<void> => {
    await fetchBackend(`/notifications/${notificationId}/read`, { method: 'PATCH' });
};

export const markAllNotificationsReadApi = async (): Promise<void> => {
    await fetchBackend('/notifications/mark-all-read', { method: 'POST' });
};

export const deleteNotificationApi = async (notificationId: string): Promise<void> => {
    await fetchBackend(`/notifications/${notificationId}`, { method: 'DELETE' });
};

export const clearAllNotificationsApi = async (): Promise<void> => {
    await fetchBackend('/notifications/clear-all', { method: 'POST' });
};

export const fetchVapidPublicKeyApi = async (): Promise<{ key: string }> => {
    return fetchBackend('/notifications/vapid-public-key');
};

export const savePushSubscriptionApi = async (subscription: PushSubscription): Promise<void> => {
    const json = subscription.toJSON();
    await fetchBackend('/notifications/push-subscription', {
        method: 'POST',
        body: JSON.stringify({
            endpoint: json.endpoint,
            keys: {
                p256dh: json.keys?.p256dh,
                auth: json.keys?.auth,
            },
        }),
    });
};

export const deletePushSubscriptionApi = async (endpoint: string): Promise<void> => {
    await fetchBackend('/notifications/push-subscription', {
        method: 'DELETE',
        body: JSON.stringify({ endpoint }),
    });
};
