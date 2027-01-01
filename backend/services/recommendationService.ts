import { sql } from '../lib/db.js';
import { scheduleBackground } from '../lib/waitUntilHelper.js';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { getRedditRecommendations, getRedditPrimaryCandidates, type RedditPrimaryCandidate } from './redditService.js';
import { getImdbRatingsBatch } from './omdbService.js';
import { WATCHED_COLLECTION_NAME } from '../lib/systemCollections.js';

const TMDB_API_KEY = process.env.TMDB_API_KEY;
const TMDB_BASE_URL = process.env.TMDB_BASE_URL;

// Per-request context: carries the caller's `show_adult_items` preference through
// the deep call tree so `fetchTMDB` can enforce `include_adult` without
// threading a boolean through every internal helper.
interface RecommendationContext {
    includeAdult: boolean;
}
const recommendationContext = new AsyncLocalStorage<RecommendationContext>();

async function resolveShowAdultItems(userId: string): Promise<boolean> {
    try {
        const result = await sql`SELECT show_adult_items FROM "user" WHERE id = ${userId}`;
        if (result.length === 0) return false;
        return result[0].show_adult_items ?? false;
    } catch (error) {
        console.error('[recommendationService] failed to resolve show_adult_items:', error);
        return false;
    }
}

async function withRecommendationContext<T>(userId: string, fn: () => Promise<T>): Promise<T> {
    const includeAdult = await resolveShowAdultItems(userId);
    console.log(`[adult-filter] recommendation run user=${userId} includeAdult=${includeAdult}`);
    return recommendationContext.run({ includeAdult }, fn);
}

const getIncludeAdult = (): boolean => recommendationContext.getStore()?.includeAdult ?? false;

interface CollectionMovie {
    movie_id: string;
    is_movie: boolean;
}

interface TMDBMovie {
    id: number;
    media_type?: 'movie' | 'tv' | 'person';
    title?: string;
    name?: string;
    poster_path: string | null;
    release_date?: string;
    first_air_date?: string;
    vote_average: number;
    vote_count?: number;
    popularity?: number;
    overview: string;
    backdrop_path: string | null;
    genre_ids?: number[];
    imdb_rating?: number | null;
    explainability?: RecommendationExplainability;
}

interface RecommendationExplainability {
    reason_codes: string[];
    source_appearances: number;
    matched_genres: number[];
    because_you_liked?: string[];
    retrieval_channels?: RetrievalChannel[];
    reddit_mentions?: number; // Number of Reddit mentions
    reddit_sentiment?: 'positive' | 'neutral' | 'negative'; // Reddit sentiment
    stage_scores?: {
        retrieval: number;
        ranking: number;
        rerank: number;
        bandit: number;
        final: number;
        ctr: number;
        cvr: number;
        engagement: number;
        uncertainty: number;
    };
    score_breakdown: {
        base: number;
        popularity: number;
        genre: number;
        source_boost: number;
        director_boost: number;
        writer_boost: number;
        actor_boost: number;
        primary_boost: number;
        reddit_boost: number;
        admin_curated_boost?: number;
        novelty_boost?: number;
        freshness_boost?: number;
        diversity_boost?: number;
        bandit_boost?: number;
        total: number;
    };
}

type RetrievalChannel =
    | 'tmdb_graph'
    | 'director_discover'
    | 'writer_discover'
    | 'actor_discover'
    | 'discover_supplement'
    | 'trending_explore'
    | 'cold_start_seed'
    | 'reddit_signal'
    | 'reddit_primary'
    | 'admin_curated';

interface RecommendationCandidate {
    item: TMDBMovie;
    score: number;
    sources: number;
}

interface UserEngagementSignals {
    watchedCount: number;
    explorationRate: number;
}

interface TMDBRecommendationsResponse {
    page: number;
    results: TMDBMovie[];
    total_pages: number;
    total_results: number;
}

interface TMDBDetailsResponse {
    id: number;
    title?: string;
    name?: string;
    genres: { id: number; name: string }[];
    keywords?: { keywords?: { id: number; name: string }[]; results?: { id: number; name: string }[] };
}

interface TMDBCrewMember {
    id: number;
    name: string;
    job: string;
    department: string;
    profile_path: string | null;
}

interface TMDBCastMember {
    id: number;
    name: string;
    character: string;
    order: number; // Billing order (0 = lead)
    profile_path: string | null;
}

interface TMDBCreditsResponse {
    id: number;
    cast: TMDBCastMember[];
    crew: TMDBCrewMember[];
}

interface TMDBDiscoverResponse {
    page: number;
    results: TMDBMovie[];
    total_pages: number;
    total_results: number;
}

interface TMDBTrendingResponse {
    page: number;
    results: TMDBMovie[];
    total_pages: number;
    total_results: number;
}

interface DirectorInfo {
    id: number;
    name: string;
    count: number; // How many times this director appears in source collections
}

interface WriterInfo {
    id: number;
    name: string;
    count: number; // How many times this writer appears in source collections
}

interface ActorInfo {
    id: number;
    name: string;
    count: number; // How many times this actor appears in source collections
}

interface RecommendationResult {
    results: TMDBMovie[];
    sourceCollections: { id: string; name: string }[];
    totalSourceItems: number;
    page: number;
    total_pages: number;
    total_results: number;
}

interface Genre {
    id: number;
    name: string;
}

interface CategoryRecommendation {
    genre: Genre;
    results: TMDBMovie[];
    total_results: number;
}

interface CategoryRecommendationsResult {
    categories: CategoryRecommendation[];
    mediaType: 'movie' | 'tv';
    sourceCollections: { id: string; name: string }[];
    totalSourceItems: number;
}

interface RecommendationPool {
    candidates: RecommendationCandidate[];
    sourceCollections: { id: string; name: string }[];
    totalSourceItems: number;
    genreScores: Record<number, number>;
}

type RecommendationCacheEndpoint = 'for_you' | 'for_you_pool' | 'categories' | 'genre' | 'theatrical' | 'exclusions';
type RecommendationCacheSlot = 'active' | 'staging';

interface RecommendationCacheDebugEntry {
    cache_key: string;
    slot: RecommendationCacheSlot;
    endpoint: string;
    cache_version: string;
    expires_at: string;
    generation_started_at: string | null;
    created_at: string;
    updated_at: string;
    payload_size: number;
}

interface RecommendationCacheRow {
    payload_json: unknown;
    expires_at: string;
    generation_started_at: string | null;
}

const RECOMMENDATION_CACHE_VERSION = 'v10';
const RECOMMENDATION_CACHE_TTL_MINUTES = 30;
const RECOMMENDATION_CACHE_STAGING_RETENTION_MINUTES = 60 * 2;
// Paged endpoints (genre/theatrical) are swept this long after expiry. The shared
// for_you_pool row is kept indefinitely: it is one row per user (bounded) and the
// stale-serve fast path that makes the app feel instant for returning users.
const RECOMMENDATION_CACHE_PAGED_RETENTION_MINUTES = 60 * 24 * 15;
const RECOMMENDATION_CACHE_CLEANUP_INTERVAL_MS = 1000 * 60 * 15;
const RECOMMENDATION_WARM_CATEGORY_OVERVIEW_LIMIT = 50;
const RECOMMENDATION_CACHE_GENERATION_HEARTBEAT_MS = 30 * 1000;
// A generation lock whose timestamp is older than this is considered abandoned
// (the holder heartbeats every RECOMMENDATION_CACHE_GENERATION_HEARTBEAT_MS, so
// this tolerates several missed beats before letting another worker steal it).
const RECOMMENDATION_CACHE_GENERATION_STEAL_SECONDS = 120;
const RECOMMENDATION_CACHE_CLAIM_WINDOW_MS = 2000;
const RECOMMENDATION_CACHE_WAIT_AFTER_LOCK_MS = 1500;
const RECOMMENDATION_CACHE_PENDING_POLL_INTERVAL_MS = 500;
const RECOMMENDATION_CACHE_MAX_PENDING_WAIT_MS = 120000;
const RECOMMENDATION_PRESENTATION_SHUFFLE_WINDOW_MS = 60 * 1000;
const RECOMMENDATION_CACHE_ACTIVE_SLOT: RecommendationCacheSlot = 'active';
const RECOMMENDATION_CACHE_STAGING_SLOT: RecommendationCacheSlot = 'staging';
const RECOMMENDATION_SLOW_THRESHOLD_MS = 2000;
let lastRecommendationCacheCleanupAt = 0;
let recommendationCacheCleanupPromise: Promise<void> | null = null;

const shouldLogRecommendationTiming = (durationMs: number): boolean =>
    process.env.NODE_ENV !== 'production' || durationMs >= RECOMMENDATION_SLOW_THRESHOLD_MS;

const logRecommendationTiming = (
    message: string,
    startedAt: bigint,
    meta: Record<string, unknown> = {}
): void => {
    const durationMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;
    if (!shouldLogRecommendationTiming(durationMs)) {
        return;
    }

    console.info(`[recommendation] ${message}`, {
        ...meta,
        durationMs: Number(durationMs.toFixed(1)),
    });
};

// Reddit boost configuration
const REDDIT_BOOST_ENABLED = true;
const REDDIT_BOOST_MULTIPLIER = 30; // Points per mention
const REDDIT_POSITIVE_SENTIMENT_BONUS = 20;
const MIN_THEATRICAL_TMDB_PAGES_TO_FETCH = 3;
const MAX_THEATRICAL_TMDB_PAGES_TO_FETCH = 12;

// Admin curated items boost configuration (matches Reddit boost priority)
const ADMIN_CURATED_BOOST_ENABLED = true;
const ADMIN_CURATED_BASE_BOOST = 200;
const ADMIN_CURATED_GENRE_MATCH_MULTIPLIER = 30;


/**
 * Fetch Reddit recommendations and create a lookup map by TMDB ID
 * Returns a map where key is tmdbId and value contains mention info
 * 
 * Note: Reddit data is scraped at build time (see scripts/scrapeReddit.mjs)
 * This function simply loads the pre-scraped data from the database.
 */
async function getRedditBoostMap(): Promise<Map<string, { mentions: number; sentiment: string | null; totalScore: number }>> {
    const boostMap = new Map<string, { mentions: number; sentiment: string | null; totalScore: number }>();
    
    if (!REDDIT_BOOST_ENABLED) {
        return boostMap;
    }

    try {
        const redditRecs = await getRedditRecommendations({
            minMentions: 1,
            limit: 5000,
            onlyWithTmdb: true,
        });

        for (const rec of redditRecs) {
            if (rec.tmdbId) {
                boostMap.set(rec.tmdbId, {
                    mentions: rec.mentionCount,
                    sentiment: rec.sentiment,
                    totalScore: rec.totalScore,
                });
            }
        }

        console.log(`Loaded ${boostMap.size} Reddit recommendations for boosting`);
    } catch (error) {
        console.error('Error loading Reddit recommendations for boosting:', error);
    }

    return boostMap;
}

interface AdminCuratedEntry {
    tmdbId: string;
    mediaType: string;
    title: string;
    posterPath: string | null;
}

async function getAdminCuratedItemsMap(): Promise<Map<string, AdminCuratedEntry>> {
    const curatedMap = new Map<string, AdminCuratedEntry>();
    if (!ADMIN_CURATED_BOOST_ENABLED) return curatedMap;

    try {
        const items = await sql`
            SELECT tmdb_id, media_type, title, poster_path
            FROM admin_curated_items
        `;
        for (const item of items as Array<{ tmdb_id: string; media_type: string; title: string; poster_path: string | null }>) {
            curatedMap.set(item.tmdb_id, {
                tmdbId: item.tmdb_id,
                mediaType: item.media_type,
                title: item.title,
                posterPath: item.poster_path,
            });
        }
        if (curatedMap.size > 0) {
            console.log(`[Admin Curated] Loaded ${curatedMap.size} admin curated items for boosting`);
        }
    } catch (error) {
        console.error('[Admin Curated] Error loading admin curated items:', error);
    }

    return curatedMap;
}

/**
 * Calculate Reddit boost score for a given TMDB ID
 */
function calculateRedditBoost(
    tmdbId: string,
    redditBoostMap: Map<string, { mentions: number; sentiment: string | null; totalScore: number }>
): { boost: number; mentions: number; sentiment: string | null } {
    const redditData = redditBoostMap.get(tmdbId);
    
    if (!redditData) {
        return { boost: 0, mentions: 0, sentiment: null };
    }

    let boost = redditData.mentions * REDDIT_BOOST_MULTIPLIER;
    
    // Extra boost for positive sentiment
    if (redditData.sentiment === 'positive') {
        boost += REDDIT_POSITIVE_SENTIMENT_BONUS;
    }
    
    // Cap boost at a reasonable max to avoid overwhelming other signals
    boost = Math.min(boost, 200);

    return {
        boost,
        mentions: redditData.mentions,
        sentiment: redditData.sentiment,
    };
}

/**
 * Apply Reddit boosts to a list of recommendation candidates
 */
function applyRedditBoosts(
    candidates: RecommendationCandidate[],
    redditBoostMap: Map<string, { mentions: number; sentiment: string | null; totalScore: number }>
): RecommendationCandidate[] {
    return candidates.map(candidate => {
        const tmdbId = candidate.item.id.toString();
        const { boost, mentions, sentiment } = calculateRedditBoost(tmdbId, redditBoostMap);

        if (boost > 0) {
            const explainability = candidate.item.explainability;
            if (explainability) {
                explainability.reddit_mentions = mentions;
                explainability.reddit_sentiment = sentiment as 'positive' | 'neutral' | 'negative' | undefined;
                explainability.score_breakdown.reddit_boost = boost;
                explainability.score_breakdown.total += boost;
                explainability.retrieval_channels = addRetrievalChannel(
                    explainability.retrieval_channels,
                    'reddit_signal'
                );
                
                // Add reason code if not already present
                if (!explainability.reason_codes.includes('reddit_popular')) {
                    explainability.reason_codes.push('reddit_popular');
                }
            }
            
            return {
                ...candidate,
                score: candidate.score + boost,
            };
        }
        
        return candidate;
    });
}

function selectTopKByScore(candidates: RecommendationCandidate[], k: number): RecommendationCandidate[] {
    if (k <= 0 || candidates.length === 0) {
        return [];
    }

    if (k >= candidates.length) {
        return [...candidates].sort((a, b) => b.score - a.score);
    }

    const heap: RecommendationCandidate[] = [];

    const swap = (i: number, j: number): void => {
        const temp = heap[i];
        heap[i] = heap[j];
        heap[j] = temp;
    };

    const bubbleUp = (index: number): void => {
        let current = index;

        while (current > 0) {
            const parent = Math.floor((current - 1) / 2);
            if (heap[parent].score <= heap[current].score) {
                break;
            }
            swap(parent, current);
            current = parent;
        }
    };

    const bubbleDown = (index: number): void => {
        let current = index;

        while (true) {
            const left = current * 2 + 1;
            const right = current * 2 + 2;
            let smallest = current;

            if (left < heap.length && heap[left].score < heap[smallest].score) {
                smallest = left;
            }

            if (right < heap.length && heap[right].score < heap[smallest].score) {
                smallest = right;
            }

            if (smallest === current) {
                break;
            }

            swap(current, smallest);
            current = smallest;
        }
    };

    for (const candidate of candidates) {
        if (heap.length < k) {
            heap.push(candidate);
            bubbleUp(heap.length - 1);
            continue;
        }

        if (candidate.score <= heap[0].score) {
            continue;
        }

        heap[0] = candidate;
        bubbleDown(0);
    }

    return heap.sort((a, b) => b.score - a.score);
}

function paginateTopCandidates(
    candidates: RecommendationCandidate[],
    page: number,
    limit: number
): RecommendationCandidate[] {
    if (limit <= 0 || page <= 0 || candidates.length === 0) {
        return [];
    }

    const startIndex = (page - 1) * limit;
    const endIndex = page * limit;

    if (startIndex >= candidates.length) {
        return [];
    }

    const topWindow = selectTopKByScore(candidates, Math.min(endIndex, candidates.length));
    return topWindow.slice(startIndex, startIndex + limit);
}

function addReasonCode(codes: string[], code: string): string[] {
    if (codes.includes(code)) {
        return codes;
    }

    return [...codes, code];
}

function addBecauseYouLiked(items: string[], value: string): string[] {
    if (!value || items.includes(value)) {
        return items;
    }

    return [...items, value].slice(0, 2);
}

function formatSourceLabel(label: string, isMovie: boolean): string {
    const suffix = isMovie ? 'movie' : 'tv show';
    return `${label} (${suffix})`;
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), max);
}

function safeNumber(value: number | undefined | null): number {
    if (typeof value !== 'number' || Number.isNaN(value)) {
        return 0;
    }

    return value;
}

function logNormalize(value: number | undefined, maxReference: number): number {
    if (!value || value <= 0 || maxReference <= 0) {
        return 0;
    }

    return clamp(Math.log1p(value) / Math.log1p(maxReference), 0, 1);
}

function hashToUnitInterval(seed: string): number {
    const hashPrefix = createHash('sha256').update(seed).digest('hex').slice(0, 8);
    const parsed = Number.parseInt(hashPrefix, 16);

    if (Number.isNaN(parsed)) {
        return 0;
    }

    return parsed / 0xffffffff;
}

function deterministicSample<T>(
    values: T[],
    sampleSize: number,
    seed: string,
    keyFn: (value: T) => string
): T[] {
    if (sampleSize <= 0 || values.length === 0) {
        return [];
    }

    if (values.length <= sampleSize) {
        return [...values];
    }

    return [...values]
        .sort((a, b) => {
            const scoreA = hashToUnitInterval(`${seed}:${keyFn(a)}`);
            const scoreB = hashToUnitInterval(`${seed}:${keyFn(b)}`);

            if (scoreA === scoreB) {
                return keyFn(a).localeCompare(keyFn(b));
            }

            return scoreA - scoreB;
        })
        .slice(0, sampleSize);
}

function getReleaseYear(item: TMDBMovie): number | null {
    const rawDate = item.release_date || item.first_air_date;
    if (!rawDate) {
        return null;
    }

    const parsedYear = Number.parseInt(rawDate.slice(0, 4), 10);
    return Number.isNaN(parsedYear) ? null : parsedYear;
}

function getFreshnessScore(item: TMDBMovie): number {
    const releaseYear = getReleaseYear(item);
    if (!releaseYear) {
        return 0.35;
    }

    const currentYear = new Date().getUTCFullYear();
    const age = Math.max(currentYear - releaseYear, 0);

    if (age <= 1) {
        return 1;
    }

    if (age <= 3) {
        return 0.85;
    }

    if (age <= 8) {
        return 0.6;
    }

    if (age <= 15) {
        return 0.35;
    }

    return 0.2;
}

function getCandidateKey(candidate: RecommendationCandidate): string {
    const isTv = candidate.item.media_type === 'tv' || (!!candidate.item.first_air_date && !candidate.item.release_date);
    return isTv ? `${candidate.item.id}tv` : `${candidate.item.id}`;
}

function getPrimaryGenre(item: TMDBMovie): number | null {
    if (!item.genre_ids || item.genre_ids.length === 0) {
        return null;
    }

    return item.genre_ids[0] ?? null;
}

function getItemMediaType(item: TMDBMovie): 'movie' | 'tv' {
    const isTv = item.media_type === 'tv' || (!!item.first_air_date && !item.release_date);
    return isTv ? 'tv' : 'movie';
}

async function getGenreNameMap(mediaType: 'movie' | 'tv'): Promise<Map<number, string>> {
    const response = await fetchTMDB<{ genres: Genre[] }>(`/genre/${mediaType}/list`);
    return new Map((response?.genres || []).map((genre) => [genre.id, genre.name]));
}

function addRetrievalChannel(channels: RetrievalChannel[] | undefined, channel: RetrievalChannel): RetrievalChannel[] {
    if (!channels) {
        return [channel];
    }

    if (channels.includes(channel)) {
        return channels;
    }

    return [...channels, channel];
}

function inferRetrievalChannels(reasonCodes: string[]): RetrievalChannel[] {
    const channels: RetrievalChannel[] = [];

    for (const reason of reasonCodes) {
        if (reason === 'tmdb_recommendation_or_similar') {
            channels.push('tmdb_graph');
        } else if (reason === 'director_affinity') {
            channels.push('director_discover');
        } else if (reason === 'writer_affinity') {
            channels.push('writer_discover');
        } else if (reason === 'actor_affinity') {
            channels.push('actor_discover');
        } else if (reason === 'discover_supplement') {
            channels.push('discover_supplement');
        } else if (reason === 'cold_start_trending') {
            channels.push('trending_explore');
        } else if (reason === 'cold_start_seeded') {
            channels.push('cold_start_seed');
        } else if (reason === 'reddit_popular') {
            channels.push('reddit_signal');
        }
    }

    if (channels.length === 0) {
        channels.push('tmdb_graph');
    }

    return Array.from(new Set(channels));
}

function getCandidateArm(candidate: RecommendationCandidate): RetrievalChannel {
    const reasonCodes = candidate.item.explainability?.reason_codes || [];
    const channels = inferRetrievalChannels(reasonCodes);

    return channels[0] ?? 'tmdb_graph';
}

function computeUncertaintyScore(candidate: RecommendationCandidate): number {
    const voteCountNorm = logNormalize(candidate.item.vote_count, 12000);
    const popularityNorm = logNormalize(candidate.item.popularity, 600);
    const sourceNorm = clamp(candidate.sources / 5, 0, 1);

    return clamp((1 - voteCountNorm) * 0.45 + (1 - popularityNorm) * 0.35 + (1 - sourceNorm) * 0.2, 0, 1);
}

function paginateOrderedCandidates(
    candidates: RecommendationCandidate[],
    page: number,
    limit: number
): RecommendationCandidate[] {
    if (limit <= 0 || page <= 0 || candidates.length === 0) {
        return [];
    }

    const startIndex = (page - 1) * limit;
    if (startIndex >= candidates.length) {
        return [];
    }

    return candidates.slice(startIndex, startIndex + limit);
}

function buildStringToken(values: string[]): string {
    if (values.length === 0) {
        return 'empty';
    }

    const normalized = Array.from(new Set(values)).sort();
    return createHash('sha256').update(normalized.join('|')).digest('hex').slice(0, 20);
}

function buildCollectionMovieToken(items: CollectionMovie[]): string {
    return buildStringToken(items.map((item) => item.movie_id));
}

function getRecommendationJitterEpoch(): number {
    return Math.floor(Date.now() / (RECOMMENDATION_CACHE_TTL_MINUTES * 60 * 1000));
}

function getRecommendationPresentationShuffleEpoch(): number {
    return Math.floor(Date.now() / RECOMMENDATION_PRESENTATION_SHUFFLE_WINDOW_MS);
}

function applyProfileJitter(
    candidates: RecommendationCandidate[],
    profileToken: string,
    magnitude: number = 4
): RecommendationCandidate[] {
    if (candidates.length <= 1 || magnitude <= 0) {
        return candidates;
    }

    return candidates
        .map((candidate) => {
            const key = getCandidateKey(candidate);
            const jitterBase = (hashToUnitInterval(`${profileToken}:${key}`) - 0.5) * 2;
            const uncertainty = computeUncertaintyScore(candidate);
            const jitter = jitterBase * magnitude * (0.35 + uncertainty * 0.65);
            const updatedScore = candidate.score + jitter;

            const explainability = candidate.item.explainability;
            if (explainability) {
                explainability.reason_codes = addReasonCode(explainability.reason_codes, 'profile_shuffle');
                explainability.score_breakdown.total = updatedScore;
                const stageScores = explainability.stage_scores;
                if (stageScores) {
                    stageScores.final = updatedScore;
                }
            }

            return {
                ...candidate,
                score: updatedScore
            };
        })
        .sort((a, b) => b.score - a.score);
}

function applyPresentationShuffle(
    candidates: RecommendationCandidate[],
    profileToken: string,
    magnitude: number = 45
): RecommendationCandidate[] {
    if (candidates.length <= 1 || magnitude <= 0) {
        return candidates;
    }

    return candidates
        .map((candidate) => {
            const key = getCandidateKey(candidate);
            const jitterBase = (hashToUnitInterval(`${profileToken}:${key}`) - 0.5) * 2;
            const uncertainty = computeUncertaintyScore(candidate);
            const jitter = jitterBase * magnitude * (0.75 + uncertainty * 0.25);

            return {
                ...candidate,
                score: candidate.score + jitter
            };
        })
        .sort((a, b) => b.score - a.score);
}

function applyMultiObjectiveRanking(
    candidates: RecommendationCandidate[],
    genreScores: Map<number, number>,
    engagementSignals: UserEngagementSignals
): RecommendationCandidate[] {
    if (candidates.length === 0) {
        return [];
    }

    const sortedGenreScores = Array.from(genreScores.values()).sort((a, b) => b - a);
    const maxGenreAffinity = sortedGenreScores.slice(0, 3).reduce((sum, value) => sum + value, 0) || 1;
    const maxRetrievalScore = candidates.reduce((max, candidate) => Math.max(max, candidate.score), 1);

    const longTermWeight = engagementSignals.watchedCount >= 30 ? 0.3 : 0.24;
    const cvrWeight = 0.35;
    const ctrWeight = clamp(1 - longTermWeight - cvrWeight, 0.2, 0.5);
    const weightSum = ctrWeight + cvrWeight + longTermWeight;

    const ranked = candidates.map((candidate) => {
        const explainability = candidate.item.explainability;
        const scoreBreakdown = explainability?.score_breakdown;

        const retrievalNorm = clamp(candidate.score / maxRetrievalScore, 0, 1);
        const effectiveRating = candidate.item.imdb_rating ?? candidate.item.vote_average;
        const ratingNorm = clamp(safeNumber(effectiveRating) / 10, 0, 1);
        const popularityNorm = logNormalize(candidate.item.popularity, 600);
        const voteCountNorm = logNormalize(candidate.item.vote_count, 12000);
        const sourceNorm = clamp(candidate.sources / 5, 0, 1);
        // NOTE: Divisor kept at 100 intentionally - movies reach max CTR influence at boost=100.
        // To scale proportionally with the 200 cap, change to `/200`.
        const redditNorm = clamp(safeNumber(scoreBreakdown?.reddit_boost) / 100, 0, 1);

        const genreAffinityRaw = (candidate.item.genre_ids || []).reduce((sum, genreId) => {
            return sum + (genreScores.get(genreId) || 0);
        }, 0);
        const genreAffinityNorm = clamp(genreAffinityRaw / maxGenreAffinity, 0, 1);

        const creativeAffinityNorm = clamp(
            (safeNumber(scoreBreakdown?.director_boost) + safeNumber(scoreBreakdown?.writer_boost)) / 32,
            0,
            1
        );
        const actorAffinityNorm = clamp(safeNumber(scoreBreakdown?.actor_boost) / 20, 0, 1);
        const freshnessScore = getFreshnessScore(candidate.item);
        const noveltyScore = clamp(1 - (sourceNorm * 0.5 + popularityNorm * 0.35 + voteCountNorm * 0.15), 0, 1);

        const ctrScore = clamp(
            popularityNorm * 0.35 +
                voteCountNorm * 0.25 +
                sourceNorm * 0.2 +
                redditNorm * 0.2,
            0,
            1
        );

        const cvrScore = clamp(
            genreAffinityNorm * 0.4 +
                creativeAffinityNorm * 0.3 +
                actorAffinityNorm * 0.15 +
                ratingNorm * 0.15,
            0,
            1
        );

        const longTermEngagementScore = clamp(
            freshnessScore * 0.45 +
                noveltyScore * 0.35 +
                ratingNorm * 0.2,
            0,
            1
        );

        const objectiveScore = (
            ctrWeight * ctrScore +
            cvrWeight * cvrScore +
            longTermWeight * longTermEngagementScore
        ) / weightSum;

        const rankingScore = retrievalNorm * 45 + objectiveScore * 165;

        if (explainability) {
            explainability.retrieval_channels = Array.from(
                new Set([
                    ...(explainability.retrieval_channels || []),
                    ...inferRetrievalChannels(explainability.reason_codes)
                ])
            );
            explainability.score_breakdown.novelty_boost = noveltyScore * 20;
            explainability.score_breakdown.freshness_boost = freshnessScore * 20;
            explainability.score_breakdown.total = rankingScore;
            explainability.stage_scores = {
                retrieval: retrievalNorm,
                ranking: objectiveScore,
                rerank: objectiveScore,
                bandit: 0,
                final: objectiveScore,
                ctr: ctrScore,
                cvr: cvrScore,
                engagement: longTermEngagementScore,
                uncertainty: computeUncertaintyScore(candidate)
            };

            if (ctrScore >= 0.72) {
                explainability.reason_codes = addReasonCode(explainability.reason_codes, 'high_ctr_signal');
            }
            if (cvrScore >= 0.72) {
                explainability.reason_codes = addReasonCode(explainability.reason_codes, 'high_cvr_signal');
            }
            if (longTermEngagementScore >= 0.72) {
                explainability.reason_codes = addReasonCode(
                    explainability.reason_codes,
                    'long_term_engagement_signal'
                );
            }
        }

        return {
            ...candidate,
            score: rankingScore
        };
    });

    return ranked.sort((a, b) => b.score - a.score);
}

function computeCandidateSimilarity(a: RecommendationCandidate, b: RecommendationCandidate): number {
    const aGenres = new Set(a.item.genre_ids || []);
    const bGenres = new Set(b.item.genre_ids || []);
    const unionSize = new Set([...(a.item.genre_ids || []), ...(b.item.genre_ids || [])]).size;

    let intersectionSize = 0;
    for (const genreId of aGenres) {
        if (bGenres.has(genreId)) {
            intersectionSize += 1;
        }
    }

    const genreSimilarity = unionSize > 0 ? intersectionSize / unionSize : 0;

    const releaseYearA = getReleaseYear(a.item);
    const releaseYearB = getReleaseYear(b.item);
    const yearSimilarity = releaseYearA && releaseYearB
        ? clamp(1 - Math.abs(releaseYearA - releaseYearB) / 20, 0, 1)
        : 0;

    const popularityA = safeNumber(a.item.popularity);
    const popularityB = safeNumber(b.item.popularity);
    const popularitySimilarity = clamp(1 - Math.abs(popularityA - popularityB) / 250, 0, 1);

    return genreSimilarity * 0.6 + yearSimilarity * 0.25 + popularitySimilarity * 0.15;
}

function rerankCandidatesWithConstraints(candidates: RecommendationCandidate[]): RecommendationCandidate[] {
    if (candidates.length <= 1) {
        return candidates;
    }

    const remaining = [...candidates].sort((a, b) => b.score - a.score);
    const reranked: RecommendationCandidate[] = [];
    const primaryGenreCounts = new Map<number, number>();

    // Each candidate's highest similarity to anything already picked. Updated once per
    // pick against the newly selected item only, which gives the same value as
    // re-scanning every picked item, but in O(n^2) instead of O(n^3). With pools of
    // ~800 candidates the full re-scan took tens of seconds of blocking CPU.
    const maxSimilarityToPicked = new Map<RecommendationCandidate, number>();

    while (remaining.length > 0) {
        let bestIndex = 0;
        let bestScore = Number.NEGATIVE_INFINITY;
        let bestFreshnessBoost = 0;
        let bestNoveltyBoost = 0;
        let bestDiversityPenalty = 0;

        for (let i = 0; i < remaining.length; i += 1) {
            const candidate = remaining[i];
            const explainability = candidate.item.explainability;
            const noveltyBoost = safeNumber(explainability?.score_breakdown.novelty_boost) * 0.35;
            const freshnessBoost = getFreshnessScore(candidate.item) * 9;

            let diversityPenalty = 0;
            if (reranked.length > 0) {
                diversityPenalty += (maxSimilarityToPicked.get(candidate) ?? 0) * 28;
            }

            const primaryGenre = getPrimaryGenre(candidate.item);
            const genreCount = primaryGenre ? (primaryGenreCounts.get(primaryGenre) || 0) : 0;
            if (primaryGenre && reranked.length < 18 && genreCount >= 3) {
                diversityPenalty += 18;
            }

            if ((candidate.item.vote_average || 0) < 6 && (candidate.item.vote_count || 0) < 120) {
                diversityPenalty += 10;
            }

            const rerankScore = candidate.score + noveltyBoost + freshnessBoost - diversityPenalty;

            if (rerankScore > bestScore) {
                bestScore = rerankScore;
                bestIndex = i;
                bestFreshnessBoost = freshnessBoost;
                bestNoveltyBoost = noveltyBoost;
                bestDiversityPenalty = diversityPenalty;
            }
        }

        const [selected] = remaining.splice(bestIndex, 1);
        for (const candidate of remaining) {
            const similarity = computeCandidateSimilarity(candidate, selected);
            if (similarity > (maxSimilarityToPicked.get(candidate) ?? 0)) {
                maxSimilarityToPicked.set(candidate, similarity);
            }
        }
        const explainability = selected.item.explainability;
        if (explainability) {
            explainability.score_breakdown.freshness_boost = safeNumber(explainability.score_breakdown.freshness_boost) + bestFreshnessBoost;
            explainability.score_breakdown.novelty_boost = safeNumber(explainability.score_breakdown.novelty_boost) + bestNoveltyBoost;
            explainability.score_breakdown.diversity_boost = -bestDiversityPenalty;
            explainability.score_breakdown.total = bestScore;

            const stageScores = explainability.stage_scores || {
                retrieval: 0,
                ranking: 0,
                rerank: 0,
                bandit: 0,
                final: 0,
                ctr: 0,
                cvr: 0,
                engagement: 0,
                uncertainty: computeUncertaintyScore(selected)
            };
            stageScores.rerank = bestScore;
            stageScores.final = bestScore;
            explainability.stage_scores = stageScores;

            if (bestFreshnessBoost >= 6) {
                explainability.reason_codes = addReasonCode(explainability.reason_codes, 'freshness_rerank');
            }
            if (bestNoveltyBoost >= 5) {
                explainability.reason_codes = addReasonCode(explainability.reason_codes, 'novelty_rerank');
            }
            if (bestDiversityPenalty >= 12) {
                explainability.reason_codes = addReasonCode(explainability.reason_codes, 'diversity_guardrail');
            }
        }

        const primaryGenre = getPrimaryGenre(selected.item);
        if (primaryGenre) {
            primaryGenreCounts.set(primaryGenre, (primaryGenreCounts.get(primaryGenre) || 0) + 1);
        }

        reranked.push({
            ...selected,
            score: bestScore
        });
    }

    return reranked;
}

function applyContextualBanditPolicy(
    candidates: RecommendationCandidate[],
    engagementSignals: UserEngagementSignals,
    page: number,
    limit: number,
    seed: string
): RecommendationCandidate[] {
    if (candidates.length === 0 || limit <= 0) {
        return candidates;
    }

    const adjustedExplorationRate = page > 2
        ? clamp(engagementSignals.explorationRate - 0.04, 0.05, 0.18)
        : engagementSignals.explorationRate;

    const explorationSlots = Math.min(
        Math.max(1, Math.round(limit * adjustedExplorationRate)),
        Math.max(1, Math.floor(limit / 2))
    );

    if (candidates.length <= limit + 1 || explorationSlots <= 0) {
        return candidates;
    }

    const windowSize = Math.min(candidates.length, Math.max(page * limit + limit * 2, limit * 4));
    const baseWindow = candidates.slice(0, windowSize);
    const explorePool = baseWindow.slice(Math.min(limit, baseWindow.length));

    if (explorePool.length === 0) {
        return candidates;
    }

    const armStats = new Map<RetrievalChannel, { count: number; scoreSum: number }>();
    for (const candidate of baseWindow) {
        const arm = getCandidateArm(candidate);
        const rankingScore = clamp(
            safeNumber(candidate.item.explainability?.stage_scores?.ranking),
            0,
            1
        );

        const stat = armStats.get(arm);
        if (stat) {
            stat.count += 1;
            stat.scoreSum += rankingScore;
        } else {
            armStats.set(arm, { count: 1, scoreSum: rankingScore });
        }
    }

    const scoredPool = explorePool
        .map((candidate) => {
            const arm = getCandidateArm(candidate);
            const armStat = armStats.get(arm);
            const armMean = armStat ? armStat.scoreSum / armStat.count : 0.5;
            const armUcb = armStat
                ? Math.sqrt(Math.log(baseWindow.length + 1) / (armStat.count + 1))
                : 0.25;
            const uncertainty = computeUncertaintyScore(candidate);
            const exploratoryArmBonus = arm === 'trending_explore' || arm === 'discover_supplement' ? 0.05 : 0;
            const stableJitter = hashToUnitInterval(`${seed}:${getCandidateKey(candidate)}`) * 0.004;

            const banditScore = armMean + uncertainty * 0.35 + armUcb * 0.2 + exploratoryArmBonus + stableJitter;
            return {
                candidate,
                banditScore,
                uncertainty
            };
        })
        .sort((a, b) => b.banditScore - a.banditScore)
        .slice(0, explorationSlots);

    if (scoredPool.length === 0) {
        return candidates;
    }

    const promotedKeys = new Set(scoredPool.map((entry) => getCandidateKey(entry.candidate)));
    const exploitationWindow = baseWindow.filter((candidate) => !promotedKeys.has(getCandidateKey(candidate)));
    const interleavedWindow = [...exploitationWindow];

    scoredPool.forEach((entry, index) => {
        const candidate = entry.candidate;
        const explainability = candidate.item.explainability;
        const banditBoost = 8 + entry.uncertainty * 10;

        if (explainability) {
            explainability.reason_codes = addReasonCode(explainability.reason_codes, 'bandit_exploration');
            explainability.retrieval_channels = addRetrievalChannel(
                explainability.retrieval_channels,
                getCandidateArm(candidate)
            );
            explainability.score_breakdown.bandit_boost = banditBoost;
            explainability.score_breakdown.total = safeNumber(explainability.score_breakdown.total) + banditBoost;

            const stageScores = explainability.stage_scores || {
                retrieval: 0,
                ranking: 0,
                rerank: 0,
                bandit: 0,
                final: 0,
                ctr: 0,
                cvr: 0,
                engagement: 0,
                uncertainty: entry.uncertainty
            };
            stageScores.bandit = banditBoost;
            stageScores.final = safeNumber(stageScores.final) + banditBoost;
            stageScores.uncertainty = entry.uncertainty;
            explainability.stage_scores = stageScores;
        }

        candidate.score += banditBoost;

        const insertionIndex = Math.min(2 + index * 4, interleavedWindow.length);
        interleavedWindow.splice(insertionIndex, 0, candidate);
    });

    const remainingCandidates = candidates.slice(windowSize);
    return [...interleavedWindow, ...remainingCandidates];
}

function buildRecommendationCacheKey(
    endpoint: RecommendationCacheEndpoint,
    params: Record<string, string | number>
): string {
    const serialized = JSON.stringify({ endpoint, params, version: RECOMMENDATION_CACHE_VERSION });
    return createHash('sha256').update(serialized).digest('hex');
}

async function parseCachePayload<T>(payload: unknown): Promise<T | null> {
    if (typeof payload === 'string') {
        try {
            return JSON.parse(payload) as T;
        } catch {
            return null;
        }
    }

    if (payload && typeof payload === 'object') {
        return payload as T;
    }

    return null;
}

function waitForRecommendationCache(ms: number): Promise<void> {
    return new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
}

async function getRecommendationCacheSlotRow(
    userId: string,
    cacheKey: string,
    slot: RecommendationCacheSlot
): Promise<RecommendationCacheRow | null> {
    const rows = await sql`
        SELECT payload_json, expires_at, generation_started_at
        FROM recommendation_cache
        WHERE user_id = ${userId}
          AND cache_key = ${cacheKey}
          AND slot = ${slot}
        LIMIT 1
    `;

    return (rows[0] as RecommendationCacheRow | undefined) ?? null;
}

function isRecommendationCacheRowFresh(row: RecommendationCacheRow): boolean {
    return new Date(row.expires_at).getTime() > Date.now();
}

function isRecommendationGenerationLockActive(generationStartedAt: string | null): boolean {
    if (!generationStartedAt) {
        return false;
    }

    const ageMs = Date.now() - new Date(generationStartedAt).getTime();
    return ageMs >= 0 && ageMs < RECOMMENDATION_CACHE_GENERATION_STEAL_SECONDS * 1000;
}

// Returns the claimed `generation_started_at` token on success, or null if the
// slot is already locked by another in-flight generation. The token identifies
// *this* claim so that releaseGeneration only clears our own lock and never
// another generation's (important once concurrent generations are allowed).
async function tryClaimGeneration(
    userId: string,
    cacheKey: string,
    slot: RecommendationCacheSlot
): Promise<string | null> {
    const claimedRows = await sql`
        INSERT INTO recommendation_cache (
            id,
            user_id,
            cache_key,
            slot,
            payload_json,
            cache_version,
            expires_at,
            generation_started_at,
            created_at,
            updated_at
        )
        VALUES (
            gen_random_uuid()::text,
            ${userId},
            ${cacheKey},
            ${slot},
            'null',
            ${RECOMMENDATION_CACHE_VERSION},
            NOW() - INTERVAL '1 second',
            NOW(),
            NOW(),
            NOW()
        )
        ON CONFLICT (user_id, cache_key, slot)
        DO UPDATE SET
            generation_started_at = NOW(),
            updated_at = NOW()
        WHERE recommendation_cache.generation_started_at IS NULL
           OR recommendation_cache.generation_started_at < NOW() - (${RECOMMENDATION_CACHE_GENERATION_STEAL_SECONDS} * INTERVAL '1 second')
        RETURNING generation_started_at
    `;

    const generationStartedAt = (claimedRows[0] as { generation_started_at: string } | undefined)?.generation_started_at;
    if (!generationStartedAt) {
        return null;
    }

    // If the claim we just wrote already looks older than the claim window (clock
    // skew or scheduling delay), don't trust it. Release the lock we just set so
    // the slot isn't stranded until the 10-minute timeout, then report no claim.
    if (Date.now() - new Date(generationStartedAt).getTime() > RECOMMENDATION_CACHE_CLAIM_WINDOW_MS) {
        await releaseGeneration(userId, cacheKey, slot, generationStartedAt).catch((error) => {
            console.error("Error releasing out-of-window recommendation generation lock:", error);
        });
        return null;
    }

    return generationStartedAt;
}

async function releaseGeneration(
    userId: string,
    cacheKey: string,
    slot: RecommendationCacheSlot,
    generationStartedAt: string
): Promise<void> {
    await sql`
        UPDATE recommendation_cache
        SET generation_started_at = NULL,
            updated_at = NOW()
        WHERE user_id = ${userId}
          AND cache_key = ${cacheKey}
          AND slot = ${slot}
          AND generation_started_at = ${generationStartedAt}
    `;
}

// Refreshes a held generation lock so other workers can tell the holder is alive.
// Token-guarded: only succeeds while `claimToken` is still the current lock value,
// so a stale heartbeat can never refresh a lock that was stolen by someone else.
// Returns the new lock timestamp (the token to use for release), or null if the
// lock was stolen/lost and generation should be considered abandoned.
async function heartbeatGeneration(
    userId: string,
    cacheKey: string,
    slot: RecommendationCacheSlot,
    claimToken: string
): Promise<string | null> {
    const rows = await sql`
        UPDATE recommendation_cache
        SET generation_started_at = NOW()
        WHERE user_id = ${userId}
          AND cache_key = ${cacheKey}
          AND slot = ${slot}
          AND generation_started_at = ${claimToken}
        RETURNING generation_started_at
    `;

    return (rows[0] as { generation_started_at: string } | undefined)?.generation_started_at ?? null;
}

// Runs heartbeatGeneration on an interval for the duration of a generation.
// Tracks the latest token so releaseGeneration uses the newest lock value even
// if a heartbeat lands between generation completing and the release call.
function startGenerationHeartbeat(
    userId: string,
    cacheKey: string,
    slot: RecommendationCacheSlot,
    claimTokenRef: { current: string }
): ReturnType<typeof setInterval> {
    return setInterval(() => {
        heartbeatGeneration(userId, cacheKey, slot, claimTokenRef.current)
            .then((latestToken) => {
                if (latestToken) {
                    claimTokenRef.current = latestToken;
                }
            })
            .catch((error) => {
                console.error("Error heartbeating recommendation generation lock:", error);
            });
    }, RECOMMENDATION_CACHE_GENERATION_HEARTBEAT_MS);
}

function cleanupRecommendationCacheInBackground(): void {
    const now = Date.now();
    if (
        recommendationCacheCleanupPromise ||
        now - lastRecommendationCacheCleanupAt < RECOMMENDATION_CACHE_CLEANUP_INTERVAL_MS
    ) {
        return;
    }

    lastRecommendationCacheCleanupAt = now;
    const cleanupPromise = sql`
        DELETE FROM recommendation_cache
        WHERE cache_version <> ${RECOMMENDATION_CACHE_VERSION}
           OR (
                slot = ${RECOMMENDATION_CACHE_STAGING_SLOT}
                AND updated_at < NOW() - (${RECOMMENDATION_CACHE_STAGING_RETENTION_MINUTES} * INTERVAL '1 minute')
            )
           OR (
                slot = ${RECOMMENDATION_CACHE_ACTIVE_SLOT}
                AND endpoint <> 'for_you_pool'
                AND expires_at < NOW() - (${RECOMMENDATION_CACHE_PAGED_RETENTION_MINUTES} * INTERVAL '1 minute')
            )
    `.then(() => undefined)
        .catch((error) => {
            console.error("Error cleaning recommendation cache:", error);
        })
        .finally(() => {
            recommendationCacheCleanupPromise = null;
        });

    recommendationCacheCleanupPromise = cleanupPromise;
    scheduleBackground(cleanupPromise);
}

async function writeCacheSlot<T>(
    userId: string,
    cacheKey: string,
    slot: RecommendationCacheSlot,
    result: T,
    endpoint: RecommendationCacheEndpoint
): Promise<void> {
    cleanupRecommendationCacheInBackground();

    await sql`
        INSERT INTO recommendation_cache (
            id,
            user_id,
            cache_key,
            slot,
            endpoint,
            payload_json,
            cache_version,
            expires_at,
            generation_started_at,
            created_at,
            updated_at
        )
        VALUES (
            gen_random_uuid()::text,
            ${userId},
            ${cacheKey},
            ${slot},
            ${endpoint},
            ${JSON.stringify(result)},
            ${RECOMMENDATION_CACHE_VERSION},
            NOW() + (${RECOMMENDATION_CACHE_TTL_MINUTES} * INTERVAL '1 minute'),
            NULL,
            NOW(),
            NOW()
        )
        ON CONFLICT (user_id, cache_key, slot)
        DO UPDATE SET
            endpoint = EXCLUDED.endpoint,
            payload_json = EXCLUDED.payload_json,
            cache_version = EXCLUDED.cache_version,
            expires_at = EXCLUDED.expires_at,
            generation_started_at = NULL,
            updated_at = NOW()
    `;
}

async function writeActiveCache<T>(
    userId: string,
    cacheKey: string,
    result: T,
    endpoint: RecommendationCacheEndpoint
): Promise<void> {
    await writeCacheSlot(userId, cacheKey, RECOMMENDATION_CACHE_ACTIVE_SLOT, result, endpoint);
}

async function tryPromoteStaging<T>(userId: string, cacheKey: string, endpoint: RecommendationCacheEndpoint): Promise<T | null> {
    const promotedRows = await sql`
        WITH eligible_staging AS (
            SELECT id, user_id, cache_key, endpoint, payload_json, cache_version, expires_at
            FROM recommendation_cache
            WHERE user_id = ${userId}
              AND cache_key = ${cacheKey}
              AND slot = ${RECOMMENDATION_CACHE_STAGING_SLOT}
              AND expires_at > NOW()
              AND payload_json IS NOT NULL
              AND payload_json <> ''
              AND payload_json <> 'null'
            ORDER BY updated_at DESC
            LIMIT 1
        ),
        upsert_active AS (
            INSERT INTO recommendation_cache (
                id,
                user_id,
                cache_key,
                slot,
                endpoint,
                payload_json,
                cache_version,
                expires_at,
                generation_started_at,
                created_at,
                updated_at
            )
            SELECT
                gen_random_uuid()::text,
                user_id,
                cache_key,
                ${RECOMMENDATION_CACHE_ACTIVE_SLOT},
                endpoint,
                payload_json,
                cache_version,
                expires_at,
                NULL,
                NOW(),
                NOW()
            FROM eligible_staging
            ON CONFLICT (user_id, cache_key, slot)
            DO UPDATE SET
                endpoint = EXCLUDED.endpoint,
                payload_json = EXCLUDED.payload_json,
                cache_version = EXCLUDED.cache_version,
                expires_at = EXCLUDED.expires_at,
                generation_started_at = NULL,
                updated_at = NOW()
            WHERE recommendation_cache.slot = ${RECOMMENDATION_CACHE_ACTIVE_SLOT}
            RETURNING payload_json
        ),
        delete_promoted_staging AS (
            DELETE FROM recommendation_cache
            WHERE id IN (SELECT id FROM eligible_staging)
              AND EXISTS (SELECT 1 FROM upsert_active)
        )
        SELECT payload_json FROM upsert_active
    `;

    const promotedPayload = (promotedRows[0] as { payload_json: unknown } | undefined)?.payload_json;
    if (typeof promotedPayload === 'undefined') {
        return null;
    }

    return parseCachePayload<T>(promotedPayload);
}

type StagingGenerationOutcome = 'written' | 'skipped-stale' | 'not-claimed' | 'failed';

async function generateAndWriteStaging<T>(
    userId: string,
    cacheKey: string,
    generator: () => Promise<T>,
    shouldPersistResult: (() => Promise<boolean>) | undefined,
    endpoint: RecommendationCacheEndpoint
): Promise<StagingGenerationOutcome> {
    const stagingClaimToken = await tryClaimGeneration(userId, cacheKey, RECOMMENDATION_CACHE_STAGING_SLOT);
    if (!stagingClaimToken) {
        return 'not-claimed';
    }

    const claimTokenRef = { current: stagingClaimToken };
    const heartbeat = startGenerationHeartbeat(userId, cacheKey, RECOMMENDATION_CACHE_STAGING_SLOT, claimTokenRef);

    let outcome: StagingGenerationOutcome = 'failed';

    try {
        const freshResult = await generator();
        if (!shouldPersistResult || await shouldPersistResult()) {
            await writeCacheSlot(userId, cacheKey, RECOMMENDATION_CACHE_STAGING_SLOT, freshResult, endpoint);
            outcome = 'written';
        } else {
            console.log(`[recommendation-sources] skipped stale staging write user=${userId}`);
            outcome = 'skipped-stale';
        }
    } catch (error) {
        console.error("Error generating recommendation staging cache:", error);
        outcome = 'failed';
    } finally {
        clearInterval(heartbeat);
        await releaseGeneration(userId, cacheKey, RECOMMENDATION_CACHE_STAGING_SLOT, claimTokenRef.current)
            .catch((error) => {
                console.error("Error releasing recommendation staging generation lock:", error);
            });
    }

    return outcome;
}

// Bounds the self-heal retries so a continuous stream of input changes can't spin
// background generations forever. Each retry waits for a full (multi-second)
// generation, so this is already naturally rate-limited; the cap is a safety net.
const RECOMMENDATION_STALE_REFRESH_MAX_RETRIES = 3;

async function refreshStaleActiveCacheInBackground<T>(
    userId: string,
    cacheKey: string,
    generator: () => Promise<T>,
    shouldPersistResult: (() => Promise<boolean>) | undefined,
    endpoint: RecommendationCacheEndpoint,
    retryCount: number = 0
): Promise<void> {
    try {
        const promotedExisting = await tryPromoteStaging<unknown>(userId, cacheKey, endpoint);
        if (promotedExisting) {
            return;
        }

        const outcome = await generateAndWriteStaging(userId, cacheKey, generator, shouldPersistResult, endpoint);

        if (outcome === 'written') {
            await tryPromoteStaging<unknown>(userId, cacheKey, endpoint);
            return;
        }

        // The inputs changed while this generation was running, so its result was
        // discarded. Schedule one more refresh (bounded) so the *latest* inputs get
        // generated in the background instead of waiting for the next read. We rely
        // on the lock to keep this single-flight: if another generation is already
        // running for the new inputs, this retry simply no-ops at the claim step.
        if (outcome === 'skipped-stale' && retryCount < RECOMMENDATION_STALE_REFRESH_MAX_RETRIES) {
            console.log(`[recommendation-sources] re-generating after stale skip user=${userId} attempt=${retryCount + 1}`);
            scheduleBackground(
                refreshStaleActiveCacheInBackground(userId, cacheKey, generator, shouldPersistResult, endpoint, retryCount + 1)
            );
        }
    } catch (error) {
        console.error("Error refreshing stale recommendation cache:", error);
    }
}

async function getCachedRecommendationResult<T>(
    userId: string,
    endpoint: RecommendationCacheEndpoint,
    params: Record<string, string | number>,
    generator: () => Promise<T>,
    shouldPersistResult?: () => Promise<boolean>
): Promise<T> {
    const startedAt = process.hrtime.bigint();
    cleanupRecommendationCacheInBackground();

    const cacheKey = buildRecommendationCacheKey(endpoint, params);
    const activeRow = await getRecommendationCacheSlotRow(userId, cacheKey, RECOMMENDATION_CACHE_ACTIVE_SLOT);
    const activePayload = activeRow ? await parseCachePayload<T>(activeRow.payload_json) : null;
    const activeFresh = activeRow ? isRecommendationCacheRowFresh(activeRow) : false;

    if (activePayload && activeFresh) {
        logRecommendationTiming('cache hit', startedAt, { endpoint, cacheKey });
        return activePayload;
    }

    if (activePayload) {
        scheduleBackground(refreshStaleActiveCacheInBackground(userId, cacheKey, generator, shouldPersistResult, endpoint));
        logRecommendationTiming('stale cache hit', startedAt, { endpoint, cacheKey });
        return activePayload;
    }

    const activeClaimToken = await tryClaimGeneration(userId, cacheKey, RECOMMENDATION_CACHE_ACTIVE_SLOT);
    if (activeClaimToken) {
        const claimTokenRef = { current: activeClaimToken };
        const heartbeat = startGenerationHeartbeat(userId, cacheKey, RECOMMENDATION_CACHE_ACTIVE_SLOT, claimTokenRef);
        try {
            const freshResult = await generator();
            if (!shouldPersistResult || await shouldPersistResult()) {
                await writeActiveCache(userId, cacheKey, freshResult, endpoint);
                logRecommendationTiming('generated active cache', startedAt, { endpoint, cacheKey });
            } else {
                logRecommendationTiming('skipped stale active cache write', startedAt, { endpoint, cacheKey });
            }
            return freshResult;
        } catch (error) {
            const fallbackRow = await getRecommendationCacheSlotRow(userId, cacheKey, RECOMMENDATION_CACHE_ACTIVE_SLOT);
            const fallbackPayload = fallbackRow ? await parseCachePayload<T>(fallbackRow.payload_json) : null;
            if (fallbackPayload) {
                logRecommendationTiming('fallback cache hit after generation error', startedAt, { endpoint, cacheKey });
                return fallbackPayload;
            }
            throw error;
        } finally {
            clearInterval(heartbeat);
            await releaseGeneration(userId, cacheKey, RECOMMENDATION_CACHE_ACTIVE_SLOT, claimTokenRef.current)
                .catch((error) => {
                    console.error("Error releasing recommendation active generation lock:", error);
                });
        }
    }

    await waitForRecommendationCache(RECOMMENDATION_CACHE_WAIT_AFTER_LOCK_MS);

    let delayedRow = await getRecommendationCacheSlotRow(userId, cacheKey, RECOMMENDATION_CACHE_ACTIVE_SLOT);
    let delayedPayload = delayedRow ? await parseCachePayload<T>(delayedRow.payload_json) : null;
    if (delayedPayload) {
        logRecommendationTiming('cache hit after lock wait', startedAt, { endpoint, cacheKey });
        return delayedPayload;
    }

    const promotedFromStaging = await tryPromoteStaging<T>(userId, cacheKey, endpoint);
    if (promotedFromStaging) {
        logRecommendationTiming('promoted staging cache', startedAt, { endpoint, cacheKey });
        return promotedFromStaging;
    }

    if (delayedRow && isRecommendationGenerationLockActive(delayedRow.generation_started_at)) {
        const waitUntil = Date.now() + RECOMMENDATION_CACHE_MAX_PENDING_WAIT_MS;

        while (Date.now() < waitUntil) {
            await waitForRecommendationCache(RECOMMENDATION_CACHE_PENDING_POLL_INTERVAL_MS);

            delayedRow = await getRecommendationCacheSlotRow(userId, cacheKey, RECOMMENDATION_CACHE_ACTIVE_SLOT);
            delayedPayload = delayedRow ? await parseCachePayload<T>(delayedRow.payload_json) : null;
            if (delayedPayload) {
                logRecommendationTiming('cache hit during pending wait', startedAt, { endpoint, cacheKey });
                return delayedPayload;
            }

            const promotedDuringWait = await tryPromoteStaging<T>(userId, cacheKey, endpoint);
            if (promotedDuringWait) {
                logRecommendationTiming('promoted staging cache during pending wait', startedAt, { endpoint, cacheKey });
                return promotedDuringWait;
            }

            if (!delayedRow || !isRecommendationGenerationLockActive(delayedRow.generation_started_at)) {
                break;
            }
        }

        if (delayedRow && isRecommendationGenerationLockActive(delayedRow.generation_started_at)) {
            logRecommendationTiming('generation still pending after wait', startedAt, { endpoint, cacheKey });
            throw new Error(`Recommendation cache generation still pending for ${endpoint}`);
        }
    }

    const freshResult = await generator();
    if (!shouldPersistResult || await shouldPersistResult()) {
        await writeActiveCache(userId, cacheKey, freshResult, endpoint);
        logRecommendationTiming('generated cache without claim', startedAt, { endpoint, cacheKey });
    } else {
        logRecommendationTiming('skipped stale cache write without claim', startedAt, { endpoint, cacheKey });
    }
    return freshResult;
}

export async function invalidateRecommendationCache(userId: string): Promise<void> {
    await sql`
        DELETE FROM recommendation_cache
        WHERE user_id = ${userId}
    `;
}

export async function expireRecommendationCache(userId: string): Promise<void> {
    await sql`
        UPDATE recommendation_cache
        SET expires_at = NOW() - INTERVAL '1 second',
            updated_at = NOW()
        WHERE user_id = ${userId}
          AND slot = ${RECOMMENDATION_CACHE_ACTIVE_SLOT}
    `;

    // Only drop staging rows that are NOT mid-generation. Deleting an actively
    // locked staging row would (a) waste the in-flight generation's work and
    // (b) let a duplicate generation start immediately. The epoch guard already
    // prevents a stale in-flight result from being persisted, so it is safe to
    // leave the locked row in place and let it finish (or self-heal).
    await sql`
        DELETE FROM recommendation_cache
        WHERE user_id = ${userId}
          AND slot = ${RECOMMENDATION_CACHE_STAGING_SLOT}
          AND (
            generation_started_at IS NULL
            OR generation_started_at < NOW() - (${RECOMMENDATION_CACHE_GENERATION_STEAL_SECONDS} * INTERVAL '1 second')
          )
    `;
}

export async function invalidateRecommendationCacheByCollection(collectionId: string): Promise<void> {
    await sql`
        DELETE FROM recommendation_cache rc
        USING user_recommendation_collections urc
        WHERE rc.user_id = urc.user_id
        AND urc.collection_id = ${collectionId}
    `;
}

export async function expireRecommendationCacheByCollection(collectionId: string): Promise<void> {
    await sql`
        UPDATE recommendation_cache rc
        SET expires_at = NOW() - INTERVAL '1 second',
            updated_at = NOW()
        FROM user_recommendation_collections urc
        WHERE rc.user_id = urc.user_id
        AND urc.collection_id = ${collectionId}
        AND rc.slot = ${RECOMMENDATION_CACHE_ACTIVE_SLOT}
    `;

    // See expireRecommendationCache: leave actively-locked staging rows alone.
    await sql`
        DELETE FROM recommendation_cache rc
        USING user_recommendation_collections urc
        WHERE rc.user_id = urc.user_id
          AND urc.collection_id = ${collectionId}
          AND rc.slot = ${RECOMMENDATION_CACHE_STAGING_SLOT}
          AND (
            rc.generation_started_at IS NULL
            OR rc.generation_started_at < NOW() - (${RECOMMENDATION_CACHE_GENERATION_STEAL_SECONDS} * INTERVAL '1 second')
          )
    `;
}

export function warmPersonalizedRecommendationCache(userId: string): void {
    scheduleBackground(
        (async () => {
            await getOrGenerateRecommendationPoolCached(userId);

            const results = await Promise.allSettled([
                generateCategoryRecommendationsCached(
                    userId,
                    'movie',
                    RECOMMENDATION_WARM_CATEGORY_OVERVIEW_LIMIT,
                ),
                generateCategoryRecommendationsCached(
                    userId,
                    'tv',
                    RECOMMENDATION_WARM_CATEGORY_OVERVIEW_LIMIT,
                ),
                generatePersonalizedTheatricalReleasesCached(userId, 60, 1),
                generatePersonalizedTheatricalReleasesCached(userId, 60, 2),
            ]);

            const rejected = results.filter((result) => result.status === 'rejected');
            if (rejected.length > 0) {
                console.error(`Error warming personalized recommendation cache: ${rejected.length} background task(s) failed`);
            }
        })()
    );
}

export async function getRecommendationCacheDebug(userId: string): Promise<{
    total: number;
    fresh: number;
    expired: number;
    entries: RecommendationCacheDebugEntry[];
}> {
    const entriesResult = await sql`
        SELECT
            cache_key,
            slot,
            endpoint,
            cache_version,
            expires_at,
            generation_started_at,
            created_at,
            updated_at,
            length(payload_json) AS payload_size
        FROM recommendation_cache
        WHERE user_id = ${userId}
        ORDER BY updated_at DESC
    `;

    const entries = (entriesResult as Array<{
        cache_key: string;
        slot: RecommendationCacheSlot;
        endpoint: string;
        cache_version: string;
        expires_at: string;
        generation_started_at: string | null;
        created_at: string;
        updated_at: string;
        payload_size: number | string;
    }>).map((entry) => ({
        ...entry,
        payload_size: Number(entry.payload_size)
    }));

    const now = new Date();
    let fresh = 0;
    let expired = 0;

    for (const entry of entries) {
        if (new Date(entry.expires_at) > now) {
            fresh += 1;
        } else {
            expired += 1;
        }
    }

    return {
        total: entries.length,
        fresh,
        expired,
        entries
    };
}

/**
 * Fetch TMDB API data
 */
async function fetchTMDB<T>(endpoint: string, params: Record<string, string> = {}): Promise<T | null> {
    if (!TMDB_API_KEY) {
        console.error("TMDB API key is missing");
        return null;
    }

    const includeAdult = getIncludeAdult();

    const url = new URL(`${TMDB_BASE_URL}${endpoint}`);
    url.searchParams.append('api_key', TMDB_API_KEY);
    url.searchParams.append('language', 'en-US');
    Object.entries(params).forEach(([key, value]) => {
        if (key === 'include_adult') return;
        url.searchParams.append(key, value);
    });
    url.searchParams.set('include_adult', includeAdult ? 'true' : 'false');

    try {
        const response = await fetch(url.toString());
        if (!response.ok) {
            console.error(`TMDB API Error (${response.status}) on ${endpoint}`);
            return null;
        }
        const data = await response.json() as T;
        if (!includeAdult && data && typeof data === 'object') {
            const obj = data as Record<string, unknown>;
            const results = obj.results;
            if (Array.isArray(results)) {
                const before = results.length;
                const kept = results.filter(
                    (item) => !(item && typeof item === 'object' && (item as { adult?: boolean }).adult === true)
                );
                obj.results = kept;
                const removed = before - kept.length;
                if (removed > 0) {
                    console.log(`[adult-filter] service endpoint=${endpoint} includeAdult=false dropped=${removed}/${before} results`);
                }
            } else if ((obj as { adult?: boolean }).adult === true) {
                // Single-item detail response for an adult-flagged title → treat as missing.
                console.log(`[adult-filter] service endpoint=${endpoint} includeAdult=false dropped single adult detail`);
                return null;
            }
        }
        return data;
    } catch (error) {
        console.error(`TMDB Network error on ${endpoint}:`, error);
        return null;
    }
}

/**
 * Get recommendations from TMDB for a specific movie/TV show
 */
async function getRecommendationsForItem(movieId: number, isMovie: boolean): Promise<TMDBMovie[]> {
    const mediaType = isMovie ? 'movie' : 'tv';
    const response = await fetchTMDB<TMDBRecommendationsResponse>(
        `/${mediaType}/${movieId}/recommendations`
    );
    return response?.results || [];
}

/**
 * Get similar content from TMDB for a specific movie/TV show
 */
async function getSimilarForItem(movieId: number, isMovie: boolean): Promise<TMDBMovie[]> {
    const mediaType = isMovie ? 'movie' : 'tv';
    const response = await fetchTMDB<TMDBRecommendationsResponse>(
        `/${mediaType}/${movieId}/similar`
    );
    return response?.results || [];
}

/**
 * Get details including genres for a movie/TV show
 */
async function getItemDetails(movieId: number, isMovie: boolean): Promise<TMDBDetailsResponse | null> {
    const mediaType = isMovie ? 'movie' : 'tv';
    const response = await fetchTMDB<TMDBDetailsResponse>(
        `/${mediaType}/${movieId}`,
        { append_to_response: 'keywords' }
    );
    return response;
}

/**
 * Get credits (including directors) for a movie/TV show
 */
async function getItemCredits(movieId: number, isMovie: boolean): Promise<TMDBCreditsResponse | null> {
    const mediaType = isMovie ? 'movie' : 'tv';
    const response = await fetchTMDB<TMDBCreditsResponse>(
        `/${mediaType}/${movieId}/credits`
    );
    return response;
}

/**
 * Extract directors from credits response
 * For movies: crew members with job "Director"
 * For TV shows: crew members with job "Director" or department "Directing"
 */
function extractDirectors(credits: TMDBCreditsResponse | null, isMovie: boolean): TMDBCrewMember[] {
    if (!credits?.crew) return [];
    
    if (isMovie) {
        return credits.crew.filter(member => member.job === 'Director');
    } else {
        // For TV shows, include showrunners and main directors
        return credits.crew.filter(member => 
            member.job === 'Director' || 
            member.department === 'Directing'
        );
    }
}

/**
 * Extract writers from credits response.
 * For TV shows, include writing department credits because job names vary more widely.
 */
function extractWriters(credits: TMDBCreditsResponse | null, isMovie: boolean): TMDBCrewMember[] {
    if (!credits?.crew) return [];

    if (isMovie) {
        return credits.crew.filter(member =>
            member.job === 'Writer' ||
            member.job === 'Screenplay' ||
            member.job === 'Story'
        );
    }

    return credits.crew.filter(member =>
        member.department === 'Writing' ||
        member.job === 'Writer' ||
        member.job === 'Screenplay' ||
        member.job === 'Story'
    );
}

/**
 * Extract top cast from credits response
 * Returns lead actors (top 3 billed) from the cast
 */
function extractTopCast(credits: TMDBCreditsResponse | null): TMDBCastMember[] {
    if (!credits?.cast) return [];
    
    // Get top 3 billed actors (leads)
    return credits.cast
        .sort((a, b) => a.order - b.order)
        .slice(0, 3);
}

/**
 * Discover movies/TV shows by a specific director using TMDB discover API
 * Filters by user's preferred genres to show most relevant works
 * Returns high-rated works by the director in the specified genres
 */
async function discoverByDirector(
    directorId: number, 
    isMovie: boolean, 
    preferredGenreIds: number[] = []
): Promise<TMDBMovie[]> {
    const mediaType = isMovie ? 'movie' : 'tv';
    
    const params: Record<string, string> = {
        with_crew: directorId.toString(),
        sort_by: 'vote_average.desc',
        'vote_count.gte': '100', // Only include well-rated works
        page: '1'
    };
    
    // Filter by preferred genres if available (use OR logic with pipe separator)
    if (preferredGenreIds.length > 0) {
        params.with_genres = preferredGenreIds.join('|');
    }
    
    const response = await fetchTMDB<TMDBDiscoverResponse>(
        `/discover/${mediaType}`,
        params
    );
    return response?.results || [];
}

async function discoverByWriter(
    writerId: number,
    isMovie: boolean,
    preferredGenreIds: number[] = []
): Promise<TMDBMovie[]> {
    const mediaType = isMovie ? 'movie' : 'tv';

    const params: Record<string, string> = {
        with_crew: writerId.toString(),
        sort_by: 'vote_average.desc',
        'vote_count.gte': '100',
        page: '1'
    };

    if (preferredGenreIds.length > 0) {
        params.with_genres = preferredGenreIds.join('|');
    }

    const response = await fetchTMDB<TMDBDiscoverResponse>(
        `/discover/${mediaType}`,
        params
    );
    return response?.results || [];
}

/**
 * Discover movies/TV shows by a specific actor using TMDB discover API
 * Filters by user's preferred genres to show most relevant works
 * Returns popular, high-rated works featuring the actor
 */
async function discoverByActor(
    actorId: number, 
    isMovie: boolean, 
    preferredGenreIds: number[] = []
): Promise<TMDBMovie[]> {
    const mediaType = isMovie ? 'movie' : 'tv';
    
    const params: Record<string, string> = {
        with_cast: actorId.toString(),
        sort_by: 'popularity.desc', // Popular works for actors
        'vote_count.gte': '100',
        page: '1'
    };
    
    // Filter by preferred genres if available
    if (preferredGenreIds.length > 0) {
        params.with_genres = preferredGenreIds.join('|');
    }
    
    const response = await fetchTMDB<TMDBDiscoverResponse>(
        `/discover/${mediaType}`,
        params
    );
    return response?.results || [];
}

/**
 * Parse movie ID from collection_movies format
 * Movies are stored as numeric IDs, TV shows as "12345tv"
 */
function parseMovieId(movieIdStr: string): { id: number; isMovie: boolean } {
    if (movieIdStr.endsWith('tv')) {
        return {
            id: parseInt(movieIdStr.slice(0, -2), 10),
            isMovie: false
        };
    }
    return {
        id: parseInt(movieIdStr, 10),
        isMovie: true
    };
}

/**
 * Get user's recommendation source collections
 */
async function getUserRecommendationCollections(userId: string): Promise<{ id: string; name: string }[]> {
    const result = await sql`
        SELECT c.id, c.name
        FROM user_recommendation_collections urc
        JOIN collections c ON urc.collection_id = c.id
        WHERE urc.user_id = ${userId}
        ORDER BY urc.added_at DESC
    `;
    return result as { id: string; name: string }[];
}

/**
 * Epoch token for the inputs that drive a user's recommendation pool.
 *
 * A pool generation can take several seconds (it is TMDB-bound). If the user
 * mutates any of these inputs while a generation is in flight, the result is
 * computed against an older input set. We capture this token at the moment
 * generation starts and re-check it right before persisting: if it changed, the
 * result is stale and must NOT be written to the cache, or a slow generation for
 * an old input set could overwrite a newer one and pin stale recommendations for
 * the full cache TTL.
 *
 * The token covers every user-driven trigger that changes pool inputs:
 *   - add/remove/replace a source collection      -> source id set changes
 *   - add/remove a movie inside a source           -> item set changes
 *   - mark watched / not-interested (system lists)  -> item set changes
 * (Adult-filter changes are handled separately via a hard cache invalidation.)
 */
async function getRecommendationInputToken(userId: string): Promise<string> {
    const sources = await getUserRecommendationCollections(userId);
    const sourceCollectionIds = sources.map((source) => source.id);

    const itemRows = await sql`
        SELECT cm.movie_id
        FROM collection_movies cm
        JOIN user_recommendation_collections urc ON cm.collection_id = urc.collection_id
        WHERE urc.user_id = ${userId}
        UNION
        SELECT cm.movie_id
        FROM collection_movies cm
        JOIN collections c ON cm.collection_id = c.id
        WHERE c.owner_id = ${userId}
          AND (c.is_system = true OR c.is_watchlist = true)
    `;
    const itemIds = (itemRows as { movie_id: string }[]).map((row) => row.movie_id);

    return buildStringToken([
        `sources:${buildStringToken(sourceCollectionIds)}`,
        `items:${buildStringToken(itemIds)}`,
    ]);
}

/**
 * Get all movies from user's recommendation source collections
 */
async function getMoviesFromRecommendationCollections(userId: string): Promise<CollectionMovie[]> {
    const result = await sql`
        SELECT DISTINCT cm.movie_id, cm.is_movie
        FROM collection_movies cm
        JOIN user_recommendation_collections urc ON cm.collection_id = urc.collection_id
        WHERE urc.user_id = ${userId}
    `;
    return result as CollectionMovie[];
}

async function getWatchedSeedMovies(userId: string, limit: number): Promise<CollectionMovie[]> {
    const rows = await sql`
        SELECT cm.movie_id
        FROM collection_movies cm
        JOIN collections c ON cm.collection_id = c.id
        WHERE c.owner_id = ${userId}
          AND c.is_system = true
          AND c.name = ${WATCHED_COLLECTION_NAME}
        ORDER BY cm.added_at DESC
        LIMIT ${limit}
    `;

    return (rows as Array<{ movie_id: string }>).map((row) => {
        const parsed = parseMovieId(row.movie_id);
        return {
            movie_id: row.movie_id,
            is_movie: parsed.isMovie
        };
    });
}

async function getUserEngagementSignals(userId: string): Promise<UserEngagementSignals> {
    const rows = await sql`
        SELECT COUNT(*)::int AS item_count
        FROM collection_movies cm
        JOIN collections c ON cm.collection_id = c.id
        WHERE c.owner_id = ${userId}
          AND c.is_system = true
          AND c.name = ${WATCHED_COLLECTION_NAME}
    `;

    const watchedCount = Number((rows[0] as { item_count: number | string })?.item_count) || 0;

    const lowSignalBoost = watchedCount < 8 ? 0.08 : watchedCount < 20 ? 0.04 : 0;
    const explorationRate = clamp(0.1 + lowSignalBoost, 0.08, 0.24);

    return {
        watchedCount,
        explorationRate
    };
}

function buildCollectionSnapshotToken(collectionIds: string[]): string {
    const normalized = [...collectionIds].sort();
    return createHash('sha256').update(normalized.join(',')).digest('hex');
}

async function getUserExcludedMovieIdsSnapshot(
    userId: string,
    sourceCollectionIds: string[]
): Promise<Set<string>> {
    const sourceCollectionsToken = buildCollectionSnapshotToken(sourceCollectionIds);

    const snapshot = await getCachedRecommendationResult<{ movieIds: string[] }>(
        userId,
        'exclusions',
        { sourceCollectionsToken },
        async () => {
            const result = await sql`
                SELECT DISTINCT cm.movie_id
                FROM collection_movies cm
                JOIN collections c ON cm.collection_id = c.id
                WHERE c.owner_id = ${userId}
                AND (
                    c.id::text = ANY(${sourceCollectionIds}::text[])
                    OR c.is_system = true
                    OR c.is_watchlist = true
                )
            `;

            return {
                movieIds: (result as { movie_id: string }[]).map((row) => row.movie_id)
            };
        }
    );

    return new Set(snapshot.movieIds);
}

async function getUserSystemExcludedMovieIds(userId: string): Promise<Set<string>> {
    const result = await sql`
        SELECT DISTINCT cm.movie_id
        FROM collection_movies cm
        JOIN collections c ON cm.collection_id = c.id
        WHERE c.owner_id = ${userId}
        AND (c.is_system = true OR c.is_watchlist = true)
    `;

    return new Set((result as { movie_id: string }[]).map((row) => row.movie_id));
}

function getTrendingKey(item: TMDBMovie): string | null {
    if (item.media_type === 'person') {
        return null;
    }

    const isTv = item.media_type === 'tv' || (!!item.first_air_date && !item.release_date);
    return isTv ? `${item.id}tv` : `${item.id}`;
}

async function generateColdStartRecommendations(
    userId: string,
    limit: number,
    page: number,
    sourceCollections: { id: string; name: string }[]
): Promise<RecommendationResult> {
    const excludedMovieIds = await getUserSystemExcludedMovieIds(userId);
    const engagementSignals = await getUserEngagementSignals(userId);
    const jitterEpoch = getRecommendationJitterEpoch();
    const excludedToken = buildStringToken(Array.from(excludedMovieIds));
    const coldStartProfileTokenBase = buildStringToken([
        excludedToken,
        `${engagementSignals.watchedCount}`
    ]);
    const genreScores: Map<number, number> = new Map();
    const allRecommendations: Map<string, RecommendationCandidate> = new Map();

    const watchedSeedItems = await getWatchedSeedMovies(userId, 8);
    const sampledSeeds = deterministicSample(
        watchedSeedItems,
        Math.min(watchedSeedItems.length, 6),
        `${userId}:cold-start-seeds:${page}:${coldStartProfileTokenBase}`,
        (item) => item.movie_id
    );

    if (sampledSeeds.length > 0) {
        const seedResults = await Promise.all(
            sampledSeeds.map(async (seed) => {
                const { id, isMovie } = parseMovieId(seed.movie_id);
                const [details, recommendations, similar] = await Promise.all([
                    getItemDetails(id, isMovie),
                    getRecommendationsForItem(id, isMovie),
                    getSimilarForItem(id, isMovie)
                ]);

                if (details?.genres) {
                    for (const genre of details.genres) {
                        genreScores.set(genre.id, (genreScores.get(genre.id) || 0) + 1);
                    }
                }

                const sourceLabel = formatSourceLabel(details?.title || details?.name || `${id}`, isMovie);

                return {
                    isMovie,
                    sourceLabel,
                    candidates: [...recommendations, ...similar]
                };
            })
        );

        for (const seedResult of seedResults) {
            for (const item of seedResult.candidates) {
                const key = seedResult.isMovie ? `${item.id}` : `${item.id}tv`;
                if (excludedMovieIds.has(key)) {
                    continue;
                }

                let genreMatchScore = 0;
                if (item.genre_ids) {
                    for (const genreId of item.genre_ids) {
                        genreMatchScore += genreScores.get(genreId) || 0;
                    }
                }

                const matchedGenres = (item.genre_ids || []).filter((genreId) => (genreScores.get(genreId) || 0) > 0);
                const baseScore = (item.vote_average || 0) * 10;
                const popularityScore = Math.min((item.popularity || 0) / 10, 45);
                const genreBoost = genreMatchScore * 5;
                const combinedScore = baseScore + popularityScore + genreBoost;

                const existing = allRecommendations.get(key);
                if (existing) {
                    existing.sources += 1;
                    const sourceBoost = existing.sources * 15;
                    existing.score = Math.max(existing.score, combinedScore) + sourceBoost;
                    const explainability = existing.item.explainability;
                    if (explainability) {
                        explainability.reason_codes = addReasonCode(explainability.reason_codes, 'cold_start_seeded');
                        explainability.source_appearances = existing.sources;
                        explainability.matched_genres = matchedGenres;
                        explainability.because_you_liked = addBecauseYouLiked(
                            explainability.because_you_liked || [],
                            seedResult.sourceLabel
                        );
                        explainability.score_breakdown.base = baseScore;
                        explainability.score_breakdown.popularity = popularityScore;
                        explainability.score_breakdown.genre = genreBoost;
                        explainability.score_breakdown.source_boost = sourceBoost;
                        explainability.score_breakdown.total = existing.score;
                    }
                } else {
                    allRecommendations.set(key, {
                        item: {
                            ...item,
                            explainability: {
                                reason_codes: ['cold_start_seeded', 'tmdb_recommendation_or_similar'],
                                source_appearances: 1,
                                matched_genres: matchedGenres,
                                because_you_liked: [seedResult.sourceLabel],
                                retrieval_channels: ['cold_start_seed', 'tmdb_graph'],
                                score_breakdown: {
                                    base: baseScore,
                                    popularity: popularityScore,
                                    genre: genreBoost,
                                    source_boost: 0,
                                    director_boost: 0,
                                    writer_boost: 0,
                                    actor_boost: 0,
                                    primary_boost: 0,
                                    reddit_boost: 0,
                                    total: combinedScore
                                }
                            }
                        },
                        score: combinedScore,
                        sources: 1
                    });
                }
            }
        }
    }

    const tmdbPagesToFetch = Math.min(Math.max(page + 1, 2), 6);
    const pageResults = await Promise.all(
        Array.from({ length: tmdbPagesToFetch }, (_, i) => i + 1).map(async (tmdbPage) => {
            const response = await fetchTMDB<TMDBTrendingResponse>('/trending/all/week', {
                page: tmdbPage.toString()
            });

            return {
                results: response?.results || [],
                total_pages: response?.total_pages || 0,
                total_results: response?.total_results || 0
            };
        })
    );

    const trendingItems = pageResults.flatMap((result) => result.results);
    const tmdbTotalPages = pageResults[0]?.total_pages || 0;
    const seenTrendingIds = new Set<string>();

    for (const item of trendingItems) {
        const key = getTrendingKey(item);
        if (!key || excludedMovieIds.has(key) || seenTrendingIds.has(key)) {
            continue;
        }

        seenTrendingIds.add(key);

        let genreMatchScore = 0;
        if (item.genre_ids) {
            for (const genreId of item.genre_ids) {
                genreMatchScore += genreScores.get(genreId) || 0;
            }
        }

        const matchedGenres = (item.genre_ids || []).filter((genreId) => (genreScores.get(genreId) || 0) > 0);
        const baseScore = (item.vote_average || 0) * 10;
        const popularityScore = Math.min((item.popularity || 0) / 10, 35);
        const voteCountScore = Math.min((item.vote_count || 0) / 220, 18);
        const genreBoost = genreMatchScore * 4;
        const totalScore = baseScore + popularityScore + voteCountScore + genreBoost;

        if (allRecommendations.has(key)) {
            const existing = allRecommendations.get(key);
            if (existing?.item.explainability) {
                existing.item.explainability.reason_codes = addReasonCode(
                    existing.item.explainability.reason_codes,
                    'cold_start_trending'
                );
                existing.item.explainability.retrieval_channels = addRetrievalChannel(
                    existing.item.explainability.retrieval_channels,
                    'trending_explore'
                );
            }
            continue;
        }

        allRecommendations.set(key, {
            item: {
                ...item,
                explainability: {
                    reason_codes: sampledSeeds.length > 0
                        ? ['cold_start_seeded', 'cold_start_trending']
                        : ['cold_start_trending'],
                    source_appearances: 0,
                    matched_genres: matchedGenres,
                    because_you_liked: [],
                    retrieval_channels: sampledSeeds.length > 0
                        ? ['cold_start_seed', 'trending_explore']
                        : ['trending_explore'],
                    score_breakdown: {
                        base: baseScore,
                        popularity: popularityScore + voteCountScore,
                        genre: genreBoost,
                        source_boost: 0,
                        director_boost: 0,
                        writer_boost: 0,
                        actor_boost: 0,
                        primary_boost: 0,
                        reddit_boost: 0,
                        total: totalScore
                    }
                }
            },
            score: totalScore,
            sources: 0
        });
    }

    // Inject admin-curated candidates so brand-new users (no sources, no watched)
    // still surface hand-picked titles instead of pure trending.
    const adminCuratedMap = await getAdminCuratedItemsMap();
    let adminCuratedInjected = 0;

    for (const [curatedTmdbId, curatedItem] of adminCuratedMap.entries()) {
        const isMovie = curatedItem.mediaType === 'movie';
        const key = isMovie ? curatedTmdbId : `${curatedTmdbId}tv`;

        if (excludedMovieIds.has(key)) continue;

        if (allRecommendations.has(key)) {
            const existing = allRecommendations.get(key)!;
            const explainability = existing.item.explainability;
            if (explainability) {
                explainability.retrieval_channels = addRetrievalChannel(
                    explainability.retrieval_channels,
                    'admin_curated'
                );
                explainability.reason_codes = addReasonCode(
                    explainability.reason_codes,
                    'admin_curated'
                );
                const genreMatchCount = (existing.item.genre_ids || []).filter(
                    (gid) => (genreScores.get(gid) || 0) > 0
                ).length;
                const adminBoost = ADMIN_CURATED_BASE_BOOST + genreMatchCount * ADMIN_CURATED_GENRE_MATCH_MULTIPLIER;
                explainability.score_breakdown.admin_curated_boost = adminBoost;
                explainability.score_breakdown.total += adminBoost;
                existing.score += adminBoost;
            }
            adminCuratedInjected++;
        } else {
            const mediaType = isMovie ? 'movie' : 'tv';
            const details = await fetchTMDB<TMDBDetailsResponse>(
                `/${mediaType}/${curatedTmdbId}`,
                { append_to_response: 'keywords' }
            );
            if (!details) continue;

            const genreIds = details.genres?.map((g) => g.id) || [];
            const matchedGenres = genreIds.filter((gid) => (genreScores.get(gid) || 0) > 0);
            const adminBoost = ADMIN_CURATED_BASE_BOOST + matchedGenres.length * ADMIN_CURATED_GENRE_MATCH_MULTIPLIER;
            const baseScore = ((details as unknown as TMDBMovie).vote_average || 0) * 10;
            const popularityScore = Math.min(((details as unknown as TMDBMovie).popularity || 0) / 10, 50);
            const totalScore = baseScore + popularityScore + adminBoost;

            allRecommendations.set(key, {
                item: {
                    id: Number(curatedTmdbId),
                    media_type: mediaType,
                    title: isMovie ? curatedItem.title : undefined,
                    name: !isMovie ? curatedItem.title : undefined,
                    poster_path: curatedItem.posterPath,
                    release_date: (details as unknown as TMDBMovie).release_date,
                    first_air_date: (details as unknown as TMDBMovie).first_air_date,
                    vote_average: (details as unknown as TMDBMovie).vote_average || 0,
                    vote_count: (details as unknown as TMDBMovie).vote_count,
                    popularity: (details as unknown as TMDBMovie).popularity,
                    overview: (details as unknown as TMDBMovie).overview || '',
                    backdrop_path: (details as unknown as TMDBMovie).backdrop_path,
                    genre_ids: genreIds,
                    explainability: {
                        reason_codes: matchedGenres.length > 0
                            ? ['admin_curated', 'genre_match']
                            : ['admin_curated'],
                        source_appearances: 1,
                        matched_genres: matchedGenres,
                        retrieval_channels: ['admin_curated'],
                        score_breakdown: {
                            base: baseScore,
                            popularity: popularityScore,
                            genre: 0,
                            source_boost: 0,
                            director_boost: 0,
                            writer_boost: 0,
                            actor_boost: 0,
                            primary_boost: 0,
                            reddit_boost: 0,
                            admin_curated_boost: adminBoost,
                            total: totalScore,
                        },
                    },
                } as TMDBMovie,
                score: totalScore,
                sources: 1,
            });
            adminCuratedInjected++;
        }
    }

    if (adminCuratedInjected > 0) {
        console.log(`[Admin Curated] Cold start: injected/boosted ${adminCuratedInjected} items (total pool: ${allRecommendations.size})`);
    }

    const redditBoostMap = await getRedditBoostMap();
    const withRedditBoost = applyRedditBoosts(Array.from(allRecommendations.values()), redditBoostMap);
    const ranked = applyMultiObjectiveRanking(withRedditBoost, genreScores, engagementSignals);
    const reranked = rerankCandidatesWithConstraints(ranked);
    const coldStartProfileToken = buildStringToken([
        coldStartProfileTokenBase,
        buildCollectionMovieToken(sampledSeeds),
        `epoch:${jitterEpoch}`
    ]);
    const banditOrdered = applyContextualBanditPolicy(
        reranked,
        engagementSignals,
        page,
        limit,
        `${userId}:cold-start:${page}:${limit}:${coldStartProfileToken}`
    );
    const shuffledCandidates = applyProfileJitter(
        banditOrdered,
        `${userId}:cold-start:${coldStartProfileToken}`,
        4
    );

    // Pin admin-curated items to the top for cold-start users so hand-picked
    // titles dominate over trending. Relative order within each group is
    // preserved (both already sorted by score from the ranking pipeline).
    const curatedPinned = shuffledCandidates.filter(
        (c) => c.item.explainability?.retrieval_channels?.includes('admin_curated')
    );
    const nonCurated = shuffledCandidates.filter(
        (c) => !c.item.explainability?.retrieval_channels?.includes('admin_curated')
    );
    const finalOrdered = [...curatedPinned, ...nonCurated];

    const totalResults = finalOrdered.length;
    const totalPages = tmdbTotalPages > 0
        ? Math.min(Math.ceil(totalResults / limit), tmdbTotalPages)
        : Math.ceil(totalResults / limit);
    const paginatedResults = paginateOrderedCandidates(finalOrdered, page, limit).map((result) => result.item);

    return {
        results: paginatedResults,
        sourceCollections,
        totalSourceItems: sampledSeeds.length,
        page,
        total_pages: totalPages,
        total_results: totalResults
    };
}

/**
 * Build the shared, fully-ranked recommendation pool for For You and Categories
 * 
 * Strategy:
 * 1. Retrieve candidates from TMDB graph edges (recommendations/similar) and creator affinity expansions
 * 2. Build user/context profile from genres, creators, and engagement feedback
 * 3. Rank with a multi-objective scorer (CTR proxy, CVR proxy, long-term engagement)
 * 4. Re-rank with diversity/novelty/freshness/business constraints
 * 5. Apply contextual-bandit exploration to avoid local optima
 * 6. Filter out items already in user's collections and return the full ranked pool
 */
async function generateRecommendationPool(
    userId: string
): Promise<RecommendationPool> {
    const emptyPool: RecommendationPool = {
        candidates: [],
        sourceCollections: [],
        totalSourceItems: 0,
        genreScores: {}
    };

    // Check if user has recommendations enabled
    const userResult = await sql`
        SELECT recommendations_enabled FROM "user" WHERE id = ${userId}
    `;
    
    if (userResult.length === 0 || !userResult[0].recommendations_enabled) {
        return emptyPool;
    }
    
    const engagementSignals = await getUserEngagementSignals(userId);

    // Get source collections
    let sourceCollections = await getUserRecommendationCollections(userId);
    let sourceMovies: CollectionMovie[] = [];
    let usingWatchedSeedFallback = false;

    if (sourceCollections.length > 0) {
        sourceMovies = await getMoviesFromRecommendationCollections(userId);
    }

    if (sourceCollections.length === 0 || sourceMovies.length === 0) {
        const watchedSeedMovies = await getWatchedSeedMovies(userId, 12);
        if (watchedSeedMovies.length > 0) {
            sourceMovies = watchedSeedMovies;
            usingWatchedSeedFallback = true;
            if (sourceCollections.length === 0) {
                sourceCollections = [{ id: WATCHED_COLLECTION_NAME, name: 'Watched history' }];
            }
        } else {
            const coldStartRecommendations = await generateColdStartRecommendations(userId, 500, 1, sourceCollections);
            return {
                candidates: coldStartRecommendations.results.map((item) => ({ item, score: 0, sources: 0 })),
                sourceCollections: coldStartRecommendations.sourceCollections,
                totalSourceItems: coldStartRecommendations.totalSourceItems,
                genreScores: {}
            };
        }
    }
    
    const sourceCollectionIds = sourceCollections.map(c => c.id);
    const existingMovieIds = await getUserExcludedMovieIdsSnapshot(userId, sourceCollectionIds);
    const jitterEpoch = getRecommendationJitterEpoch();
    const sourceCollectionsToken = buildStringToken(sourceCollectionIds);
    const sourceMoviesToken = buildCollectionMovieToken(sourceMovies);
    const exclusionsToken = buildStringToken(Array.from(existingMovieIds));
    const recommendationProfileToken = buildStringToken([
        sourceCollectionsToken,
        sourceMoviesToken,
        exclusionsToken,
        `${engagementSignals.watchedCount}`,
        `epoch:${jitterEpoch}`
    ]);
    
    // Build genre, director, writer, and actor preference profiles
    const genreScores: Map<number, number> = new Map();
    const directorScores: Map<number, DirectorInfo> = new Map();
    const writerScores: Map<number, WriterInfo> = new Map();
    const actorScores: Map<number, ActorInfo> = new Map();
    const allRecommendations: Map<string, RecommendationCandidate> = new Map();
    
    // Sample a subset of source movies to avoid rate limiting (max 20 for API calls)
    const sampleSize = Math.min(sourceMovies.length, 20);
    const sampledMovies = deterministicSample(
        sourceMovies,
        sampleSize,
        `${userId}:for-you-pool:${recommendationProfileToken}`,
        (movie) => movie.movie_id
    );
    
    // Fetch details, credits, and recommendations for each sampled source item
    const fetchPromises = sampledMovies.map(async (movie) => {
        const { id, isMovie } = parseMovieId(movie.movie_id);
        
        // Get details for genre profiling and credits for director profiling
        const [details, credits, recommendations, similar] = await Promise.all([
            getItemDetails(id, isMovie),
            getItemCredits(id, isMovie),
            getRecommendationsForItem(id, isMovie),
            getSimilarForItem(id, isMovie)
        ]);
        
        // Build genre profile
        if (details?.genres) {
            details.genres.forEach(genre => {
                genreScores.set(genre.id, (genreScores.get(genre.id) || 0) + 1);
            });
        }
        
        // Build director profile
        const directors = extractDirectors(credits, isMovie);
        directors.forEach(director => {
            const existing = directorScores.get(director.id);
            if (existing) {
                existing.count += 1;
            } else {
                directorScores.set(director.id, {
                    id: director.id,
                    name: director.name,
                    count: 1
                });
            }
        });

        // Build writer profile
        const writers = extractWriters(credits, isMovie);
        writers.forEach(writer => {
            const existing = writerScores.get(writer.id);
            if (existing) {
                existing.count += 1;
            } else {
                writerScores.set(writer.id, {
                    id: writer.id,
                    name: writer.name,
                    count: 1
                });
            }
        });
        
        // Build actor profile (top billed cast)
        const topCast = extractTopCast(credits);
        topCast.forEach(actor => {
            const existing = actorScores.get(actor.id);
            if (existing) {
                existing.count += 1;
            } else {
                actorScores.set(actor.id, {
                    id: actor.id,
                    name: actor.name,
                    count: 1
                });
            }
        });
        
        const rawSourceLabel = details?.title || details?.name || `${id}`;
        const sourceLabel = formatSourceLabel(rawSourceLabel, isMovie);

        return { isMovie, recommendations, similar, sourceLabel };
    });
    
    const results = await Promise.all(fetchPromises);
    
    // Process all recommendations from TMDB recommendations/similar
    results.forEach(({ isMovie, recommendations, similar, sourceLabel }) => {
        const allItems = [...recommendations, ...similar];
        
        allItems.forEach(item => {
            // Create a unique key for deduplication
            const key = isMovie ? `${item.id}` : `${item.id}tv`;
            
            // Skip items already in user's collections
            if (existingMovieIds.has(key)) return;
            
            // Calculate genre match score
            let genreMatchScore = 0;
            if (item.genre_ids) {
                item.genre_ids.forEach(genreId => {
                    genreMatchScore += genreScores.get(genreId) || 0;
                });
            }
            
            const matchedGenres = (item.genre_ids || []).filter((genreId) => (genreScores.get(genreId) || 0) > 0);

            // Calculate combined score
            const baseScore = (item.vote_average || 0) * 10;
            const popularityScore = Math.min((item.popularity || 0) / 10, 50);
            const genreBoost = genreMatchScore * 5;
            const combinedScore = baseScore + popularityScore + genreBoost;
            
                const existing = allRecommendations.get(key);
                if (existing) {
                    // Item appeared from multiple sources - boost its score
                    existing.sources += 1;
                    const sourceBoost = existing.sources * 20;
                    existing.score = combinedScore + sourceBoost;
                    const explainability = existing.item.explainability;
                    if (explainability) {
                        if (usingWatchedSeedFallback) {
                            explainability.reason_codes = addReasonCode(explainability.reason_codes, 'cold_start_seeded');
                        }
                        explainability.source_appearances = existing.sources;
                        explainability.matched_genres = matchedGenres;
                        explainability.because_you_liked = addBecauseYouLiked(
                            explainability.because_you_liked || [],
                            sourceLabel
                        );
                        explainability.retrieval_channels = addRetrievalChannel(
                            explainability.retrieval_channels,
                            'tmdb_graph'
                        );
                        explainability.score_breakdown.base = baseScore;
                        explainability.score_breakdown.popularity = popularityScore;
                        explainability.score_breakdown.genre = genreBoost;
                        explainability.score_breakdown.source_boost = sourceBoost;
                        explainability.score_breakdown.total = existing.score;
                }
            } else {
                allRecommendations.set(key, {
                    item: {
                        ...item,
                        explainability: {
                            reason_codes: matchedGenres.length > 0
                                ? ['tmdb_recommendation_or_similar', 'genre_match']
                                : ['tmdb_recommendation_or_similar'],
                            source_appearances: 1,
                            matched_genres: matchedGenres,
                            because_you_liked: [sourceLabel],
                            retrieval_channels: usingWatchedSeedFallback
                                ? ['tmdb_graph', 'cold_start_seed']
                                : ['tmdb_graph'],
                            score_breakdown: {
                                base: baseScore,
                                popularity: popularityScore,
                                genre: genreBoost,
                                source_boost: 0,
                                director_boost: 0,
                                writer_boost: 0,
                                actor_boost: 0,
                                primary_boost: 0,
                                reddit_boost: 0,
                                total: combinedScore
                            }
                        }
                    },
                    score: combinedScore,
                    sources: 1
                });

                if (usingWatchedSeedFallback) {
                    const created = allRecommendations.get(key);
                    const explainability = created?.item.explainability;
                    if (explainability) {
                        explainability.reason_codes = addReasonCode(explainability.reason_codes, 'cold_start_seeded');
                    }
                }
            }
        });
    });
    
    // Get top directors/writers - keep it minimal (only top 2 with multiple appearances)
    const topDirectors = Array.from(directorScores.values())
        .filter(d => d.count >= 2) // Only directors appearing in 2+ source items
        .sort((a, b) => b.count - a.count)
        .slice(0, 2); // Limit to top 2 directors
    
    // Get top preferred genres (sorted by score, take top genres for filtering)
    const topGenreIds = Array.from(genreScores.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3) // Top 3 genres only for tighter filtering
        .map(([genreId]) => genreId);
    
    // Fetch a small number of best works from top directors, filtered by preferred genres
    const directorWorkPromises = topDirectors.map(async (director) => {
        // Fetch only movies by this director (skip TV to reduce volume)
        const movieWorks = await discoverByDirector(director.id, true, topGenreIds);
        
        return {
            director,
            // Limit to top 3 works per director
            movieWorks: movieWorks.slice(0, 3)
        };
    });
    
    const directorResults = await Promise.all(directorWorkPromises);
    
    // Process director-based recommendations (supplementary, not primary)
    // Only add a few best works from favorite directors that match user's genres
    directorResults.forEach(({ director, movieWorks }) => {
        movieWorks.forEach(item => {
            const key = `${item.id}`;
            
            // Skip items already in user's collections
            if (existingMovieIds.has(key)) return;
            
            // Calculate genre match score
            let genreMatchScore = 0;
            if (item.genre_ids) {
                item.genre_ids.forEach(genreId => {
                    genreMatchScore += genreScores.get(genreId) || 0;
                });
            }
            
            // Skip director works that don't match any preferred genres
            if (genreMatchScore === 0) return;
            
            // Genre match is primary, small director boost
            const genreWeight = genreMatchScore * 5;
            const directorBoost = director.count * 5;
            const baseScore = (item.vote_average || 0) * 10;
            const popularityScore = Math.min((item.popularity || 0) / 10, 20);
            const combinedScore = baseScore + popularityScore + genreWeight + directorBoost;
            const matchedGenres = (item.genre_ids || []).filter((genreId) => (genreScores.get(genreId) || 0) > 0);
            
            const existing = allRecommendations.get(key);
            if (existing) {
                // If already recommended via similar/recommendations, give small boost
                existing.sources += 1;
                existing.score = Math.max(existing.score, combinedScore) + 10;
                const explainability = existing.item.explainability;
                if (explainability) {
                    explainability.reason_codes = addReasonCode(explainability.reason_codes, 'director_affinity');
                    if (usingWatchedSeedFallback) {
                        explainability.reason_codes = addReasonCode(explainability.reason_codes, 'cold_start_seeded');
                    }
                    explainability.source_appearances = existing.sources;
                    explainability.matched_genres = matchedGenres;
                    explainability.retrieval_channels = addRetrievalChannel(
                        explainability.retrieval_channels,
                        'director_discover'
                    );
                    explainability.score_breakdown.base = baseScore;
                    explainability.score_breakdown.popularity = popularityScore;
                    explainability.score_breakdown.genre = genreWeight;
                    explainability.score_breakdown.director_boost = Math.max(
                        explainability.score_breakdown.director_boost,
                        directorBoost
                    );
                    explainability.score_breakdown.total = existing.score;
                }
            } else {
                allRecommendations.set(key, {
                    item: {
                        ...item,
                        explainability: {
                            reason_codes: ['director_affinity', 'genre_match'],
                            source_appearances: 1,
                            matched_genres: matchedGenres,
                            retrieval_channels: usingWatchedSeedFallback
                                ? ['director_discover', 'cold_start_seed']
                                : ['director_discover'],
                            score_breakdown: {
                                base: baseScore,
                                popularity: popularityScore,
                                genre: genreWeight,
                                source_boost: 0,
                                director_boost: directorBoost,
                                writer_boost: 0,
                                actor_boost: 0,
                                primary_boost: 0,
                                reddit_boost: 0,
                                total: combinedScore
                            }
                        }
                    },
                    score: combinedScore,
                    sources: 1
                });

                if (usingWatchedSeedFallback) {
                    const created = allRecommendations.get(key);
                    const explainability = created?.item.explainability;
                    if (explainability) {
                        explainability.reason_codes = addReasonCode(explainability.reason_codes, 'cold_start_seeded');
                    }
                }
            }
        });
    });

    // Get top writers - keep it minimal (only top 2 with multiple appearances)
    const topWriters = Array.from(writerScores.values())
        .filter(w => w.count >= 2)
        .sort((a, b) => b.count - a.count)
        .slice(0, 2);

    const writerWorkPromises = topWriters.map(async (writer) => {
        const movieWorks = await discoverByWriter(writer.id, true, topGenreIds);

        return {
            writer,
            movieWorks: movieWorks.slice(0, 3)
        };
    });

    const writerResults = await Promise.all(writerWorkPromises);

    writerResults.forEach(({ writer, movieWorks }) => {
        movieWorks.forEach(item => {
            const key = `${item.id}`;

            if (existingMovieIds.has(key)) return;

            let genreMatchScore = 0;
            if (item.genre_ids) {
                item.genre_ids.forEach(genreId => {
                    genreMatchScore += genreScores.get(genreId) || 0;
                });
            }

            if (genreMatchScore === 0) return;

            const genreWeight = genreMatchScore * 5;
            const writerBoost = writer.count * 5;
            const baseScore = (item.vote_average || 0) * 10;
            const popularityScore = Math.min((item.popularity || 0) / 10, 20);
            const combinedScore = baseScore + popularityScore + genreWeight + writerBoost;
            const matchedGenres = (item.genre_ids || []).filter((genreId) => (genreScores.get(genreId) || 0) > 0);

            const existing = allRecommendations.get(key);
            if (existing) {
                existing.sources += 1;
                existing.score = Math.max(existing.score, combinedScore) + 10;
                const explainability = existing.item.explainability;
                if (explainability) {
                    explainability.reason_codes = addReasonCode(explainability.reason_codes, 'writer_affinity');
                    if (usingWatchedSeedFallback) {
                        explainability.reason_codes = addReasonCode(explainability.reason_codes, 'cold_start_seeded');
                    }
                    explainability.source_appearances = existing.sources;
                    explainability.matched_genres = matchedGenres;
                    explainability.retrieval_channels = addRetrievalChannel(
                        explainability.retrieval_channels,
                        'writer_discover'
                    );
                    explainability.score_breakdown.base = baseScore;
                    explainability.score_breakdown.popularity = popularityScore;
                    explainability.score_breakdown.genre = genreWeight;
                    explainability.score_breakdown.writer_boost = Math.max(
                        safeNumber(explainability.score_breakdown.writer_boost),
                        writerBoost
                    );
                    explainability.score_breakdown.total = existing.score;
                }
            } else {
                allRecommendations.set(key, {
                    item: {
                        ...item,
                        explainability: {
                            reason_codes: ['writer_affinity', 'genre_match'],
                            source_appearances: 1,
                            matched_genres: matchedGenres,
                            retrieval_channels: usingWatchedSeedFallback
                                ? ['writer_discover', 'cold_start_seed']
                                : ['writer_discover'],
                            score_breakdown: {
                                base: baseScore,
                                popularity: popularityScore,
                                genre: genreWeight,
                                source_boost: 0,
                                director_boost: 0,
                                writer_boost: writerBoost,
                                actor_boost: 0,
                                primary_boost: 0,
                                reddit_boost: 0,
                                total: combinedScore
                            }
                        }
                    },
                    score: combinedScore,
                    sources: 1
                });

                if (usingWatchedSeedFallback) {
                    const created = allRecommendations.get(key);
                    const explainability = created?.item.explainability;
                    if (explainability) {
                        explainability.reason_codes = addReasonCode(explainability.reason_codes, 'cold_start_seeded');
                    }
                }
            }
        });
    });
    
    // Get top actors - keep it minimal (only top 2 with multiple appearances)
    const topActors = Array.from(actorScores.values())
        .filter(a => a.count >= 2) // Only actors appearing in 2+ source items
        .sort((a, b) => b.count - a.count)
        .slice(0, 2); // Limit to top 2 actors
    
    // Fetch a small number of popular works from top actors, filtered by preferred genres
    const actorWorkPromises = topActors.map(async (actor) => {
        // Fetch only movies by this actor (skip TV to reduce volume)
        const movieWorks = await discoverByActor(actor.id, true, topGenreIds);
        
        return {
            actor,
            // Limit to top 3 works per actor
            movieWorks: movieWorks.slice(0, 3)
        };
    });
    
    const actorResults = await Promise.all(actorWorkPromises);
    
    // Process actor-based recommendations (supplementary, not primary)
    // Only add a few popular works from favorite actors that match user's genres
    actorResults.forEach(({ actor, movieWorks }) => {
        movieWorks.forEach(item => {
            const key = `${item.id}`;
            
            // Skip items already in user's collections
            if (existingMovieIds.has(key)) return;
            
            // Calculate genre match score
            let genreMatchScore = 0;
            if (item.genre_ids) {
                item.genre_ids.forEach(genreId => {
                    genreMatchScore += genreScores.get(genreId) || 0;
                });
            }
            
            // Skip actor works that don't match any preferred genres
            if (genreMatchScore === 0) return;
            
            // Genre match is primary, small actor boost
            const genreWeight = genreMatchScore * 5;
            const actorBoost = actor.count * 3;
            const baseScore = (item.vote_average || 0) * 10;
            const popularityScore = Math.min((item.popularity || 0) / 10, 20);
            const combinedScore = baseScore + popularityScore + genreWeight + actorBoost;
            const matchedGenres = (item.genre_ids || []).filter((genreId) => (genreScores.get(genreId) || 0) > 0);
            
            const existing = allRecommendations.get(key);
            if (existing) {
                // If already recommended via similar/recommendations, give small boost
                existing.sources += 1;
                existing.score = Math.max(existing.score, combinedScore) + 10;
                const explainability = existing.item.explainability;
                if (explainability) {
                    explainability.reason_codes = addReasonCode(explainability.reason_codes, 'actor_affinity');
                    if (usingWatchedSeedFallback) {
                        explainability.reason_codes = addReasonCode(explainability.reason_codes, 'cold_start_seeded');
                    }
                    explainability.source_appearances = existing.sources;
                    explainability.matched_genres = matchedGenres;
                    explainability.retrieval_channels = addRetrievalChannel(
                        explainability.retrieval_channels,
                        'actor_discover'
                    );
                    explainability.score_breakdown.base = baseScore;
                    explainability.score_breakdown.popularity = popularityScore;
                    explainability.score_breakdown.genre = genreWeight;
                    explainability.score_breakdown.actor_boost = Math.max(
                        explainability.score_breakdown.actor_boost,
                        actorBoost
                    );
                    explainability.score_breakdown.total = existing.score;
                }
            } else {
                allRecommendations.set(key, {
                    item: {
                        ...item,
                        explainability: {
                            reason_codes: ['actor_affinity', 'genre_match'],
                            source_appearances: 1,
                            matched_genres: matchedGenres,
                            retrieval_channels: usingWatchedSeedFallback
                                ? ['actor_discover', 'cold_start_seed']
                                : ['actor_discover'],
                            score_breakdown: {
                                base: baseScore,
                                popularity: popularityScore,
                                genre: genreWeight,
                                source_boost: 0,
                                director_boost: 0,
                                writer_boost: 0,
                                actor_boost: actorBoost,
                                primary_boost: 0,
                                reddit_boost: 0,
                                total: combinedScore
                            }
                        }
                    },
                    score: combinedScore,
                    sources: 1
                });

                if (usingWatchedSeedFallback) {
                    const created = allRecommendations.get(key);
                    const explainability = created?.item.explainability;
                    if (explainability) {
                        explainability.reason_codes = addReasonCode(explainability.reason_codes, 'cold_start_seeded');
                    }
                }
            }
        });
    });

    // =========================================================================
    // STEP: Inject Reddit-sourced candidates as primary recommendations
    // =========================================================================
    // These are items highly mentioned on Reddit that may not appear in TMDB's
    // recommendation/similar graphs. We fetch them with full TMDB details and
    // inject them directly into the candidate pool.
    
    // Build set of IDs already in pool to pass to Reddit function
    const pooledIds = new Set<string>();
    for (const key of allRecommendations.keys()) {
        pooledIds.add(key);
    }
    // Also add user's excluded movies
    for (const id of existingMovieIds) {
        pooledIds.add(id);
    }

    const redditPrimaryCandidates = await getRedditPrimaryCandidates({
        excludedIds: pooledIds,
        limit: 100,
        minMentions: 2,
        minScore: 50,
    });

    for (const redditCandidate of redditPrimaryCandidates) {
        const item = redditCandidate.item;
        const key = item.media_type === 'tv' ? `${item.id}tv` : `${item.id}`;

        if (allRecommendations.has(key)) {
            // Item already exists from TMDB - add Reddit channel and boost
            const existing = allRecommendations.get(key)!;
            existing.sources += 1;
            
            const explainability = existing.item.explainability;
            if (explainability) {
                explainability.retrieval_channels = addRetrievalChannel(
                    explainability.retrieval_channels,
                    'reddit_primary'
                );
                explainability.reason_codes = addReasonCode(
                    explainability.reason_codes,
                    'reddit_popular'
                );
                explainability.reddit_mentions = redditCandidate.redditData.mentionCount;
                explainability.reddit_sentiment = redditCandidate.redditData.sentiment || undefined;
            }
        } else {
            // New item from Reddit - create full candidate with explainability
            const baseScore = (item.vote_average || 0) * 10;
            const popularityScore = Math.min((item.popularity || 0) / 10, 50);
            
            let redditBoostScore = redditCandidate.redditData.mentionCount * REDDIT_BOOST_MULTIPLIER;
            if (redditCandidate.redditData.sentiment === 'positive') {
                redditBoostScore += REDDIT_POSITIVE_SENTIMENT_BONUS;
            }
            redditBoostScore = Math.min(redditBoostScore, 200);

            const totalScore = baseScore + popularityScore + redditBoostScore;

            allRecommendations.set(key, {
                item: {
                    ...item,
                    explainability: {
                        reason_codes: ['reddit_popular'],
                        source_appearances: 1,
                        matched_genres: item.genre_ids || [],
                        retrieval_channels: ['reddit_primary'],
                        reddit_mentions: redditCandidate.redditData.mentionCount,
                        reddit_sentiment: redditCandidate.redditData.sentiment || undefined,
                        score_breakdown: {
                            base: baseScore,
                            popularity: popularityScore,
                            genre: 0,
                            source_boost: 0,
                            director_boost: 0,
                            writer_boost: 0,
                            actor_boost: 0,
                            primary_boost: 0,
                            reddit_boost: redditBoostScore,
                            total: totalScore,
                        },
                    },
                } as TMDBMovie,
                score: totalScore,
                sources: 1,
            });
        }
    }

    console.log(`[Reddit Primary] Injected ${redditPrimaryCandidates.length} Reddit primary candidates into pool (total pool: ${allRecommendations.size})`);

    // =========================================================================
    // STEP: Inject admin-curated candidates into the recommendation pool
    // =========================================================================
    const adminCuratedMap = await getAdminCuratedItemsMap();
    let adminCuratedInjected = 0;

    for (const [curatedTmdbId, curatedItem] of adminCuratedMap.entries()) {
        const isMovie = curatedItem.mediaType === 'movie';
        const key = isMovie ? curatedTmdbId : `${curatedTmdbId}tv`;

        if (existingMovieIds.has(key)) continue;

        if (allRecommendations.has(key)) {
            const existing = allRecommendations.get(key)!;
            const explainability = existing.item.explainability;
            if (explainability) {
                explainability.retrieval_channels = addRetrievalChannel(
                    explainability.retrieval_channels,
                    'admin_curated'
                );
                explainability.reason_codes = addReasonCode(
                    explainability.reason_codes,
                    'admin_curated'
                );
                const genreMatchCount = (existing.item.genre_ids || []).filter(
                    (gid) => (genreScores.get(gid) || 0) > 0
                ).length;
                const adminBoost = ADMIN_CURATED_BASE_BOOST + genreMatchCount * ADMIN_CURATED_GENRE_MATCH_MULTIPLIER;
                explainability.score_breakdown.admin_curated_boost = adminBoost;
                explainability.score_breakdown.total += adminBoost;
                existing.score += adminBoost;
            }
            adminCuratedInjected++;
        } else {
            const mediaType = isMovie ? 'movie' : 'tv';
            const details = await fetchTMDB<TMDBDetailsResponse>(
                `/${mediaType}/${curatedTmdbId}`,
                { append_to_response: 'keywords' }
            );
            if (!details) continue;

            const genreIds = details.genres?.map((g) => g.id) || [];
            const matchedGenres = genreIds.filter((gid) => (genreScores.get(gid) || 0) > 0);
            const adminBoost = ADMIN_CURATED_BASE_BOOST + matchedGenres.length * ADMIN_CURATED_GENRE_MATCH_MULTIPLIER;
            const baseScore = ((details as unknown as TMDBMovie).vote_average || 0) * 10;
            const popularityScore = Math.min(((details as unknown as TMDBMovie).popularity || 0) / 10, 50);
            const totalScore = baseScore + popularityScore + adminBoost;

            allRecommendations.set(key, {
                item: {
                    id: Number(curatedTmdbId),
                    media_type: mediaType,
                    title: isMovie ? curatedItem.title : undefined,
                    name: !isMovie ? curatedItem.title : undefined,
                    poster_path: curatedItem.posterPath,
                    release_date: (details as unknown as TMDBMovie).release_date,
                    first_air_date: (details as unknown as TMDBMovie).first_air_date,
                    vote_average: (details as unknown as TMDBMovie).vote_average || 0,
                    vote_count: (details as unknown as TMDBMovie).vote_count,
                    popularity: (details as unknown as TMDBMovie).popularity,
                    overview: (details as unknown as TMDBMovie).overview || '',
                    backdrop_path: (details as unknown as TMDBMovie).backdrop_path,
                    genre_ids: genreIds,
                    explainability: {
                        reason_codes: matchedGenres.length > 0
                            ? ['admin_curated', 'genre_match']
                            : ['admin_curated'],
                        source_appearances: 1,
                        matched_genres: matchedGenres,
                        retrieval_channels: ['admin_curated'],
                        score_breakdown: {
                            base: baseScore,
                            popularity: popularityScore,
                            genre: 0,
                            source_boost: 0,
                            director_boost: 0,
                            writer_boost: 0,
                            actor_boost: 0,
                            primary_boost: 0,
                            reddit_boost: 0,
                            admin_curated_boost: adminBoost,
                            total: totalScore,
                        },
                    },
                } as TMDBMovie,
                score: totalScore,
                sources: 1,
            });
            adminCuratedInjected++;
        }
    }

    if (adminCuratedInjected > 0) {
        console.log(`[Admin Curated] Injected/boosted ${adminCuratedInjected} items (total pool: ${allRecommendations.size})`);
    }

    // Apply Reddit popularity boosts to recommendations
    const redditBoostMap = await getRedditBoostMap();
    const withRedditBoost = applyRedditBoosts(
        Array.from(allRecommendations.values()),
        redditBoostMap
    );

    if (usingWatchedSeedFallback) {
        for (const candidate of withRedditBoost) {
            const explainability = candidate.item.explainability;
            if (explainability) {
                explainability.reason_codes = addReasonCode(explainability.reason_codes, 'cold_start_seeded');
                explainability.retrieval_channels = addRetrievalChannel(
                    explainability.retrieval_channels,
                    'cold_start_seed'
                );
            }
        }
    }

    // Overlay IMDB ratings from DB so ranking uses them instead of TMDB vote_average
    const candidateItems = withRedditBoost.map(c => ({
        tmdbId: String(c.item.id),
        mediaType: getItemMediaType(c.item),
    }));
    const imdbRatingsMap = await getImdbRatingsBatch(candidateItems);
    if (imdbRatingsMap.size > 0) {
        for (const candidate of withRedditBoost) {
            const mt = getItemMediaType(candidate.item);
            const imdbRating = imdbRatingsMap.get(`${mt}:${candidate.item.id}`);
            if (imdbRating !== undefined) {
                candidate.item.imdb_rating = imdbRating;
            }
        }
    }

    const rankedCandidates = applyMultiObjectiveRanking(withRedditBoost, genreScores, engagementSignals);
    const rerankedCandidates = rerankCandidatesWithConstraints(rankedCandidates);
    const finalCandidates = applyContextualBanditPolicy(
        rerankedCandidates,
        engagementSignals,
        1,
        rerankedCandidates.length,
        `${userId}:for-you-pool:${recommendationProfileToken}`
    );

    const shuffledCandidates = applyProfileJitter(
        finalCandidates,
        `${userId}:for-you-pool:${recommendationProfileToken}`,
        4
    );

    return {
        candidates: shuffledCandidates,
        sourceCollections,
        totalSourceItems: sourceMovies.length,
        genreScores: Object.fromEntries(genreScores)
    };
}

// The cached pool is read on every For You and category request, so it only keeps
// what those readers and the recommendation cards use. Full TMDB overviews, backdrops,
// original titles and the per-stage scoring detail made it ~1.2 MB; they are needed
// only while the pool is being ranked, never after it is cached.
function compactPoolForCache(pool: RecommendationPool): RecommendationPool {
    return {
        ...pool,
        candidates: pool.candidates.map((candidate) => {
            const {
                overview: _overview,
                backdrop_path: _backdropPath,
                original_title: _originalTitle,
                original_name: _originalName,
                video: _video,
                explainability,
                ...item
            } = candidate.item as TMDBMovie & Record<string, unknown>;

            const compactItem = item as unknown as TMDBMovie;
            if (explainability) {
                const {
                    score_breakdown: _scoreBreakdown,
                    stage_scores: _stageScores,
                    retrieval_channels: _retrievalChannels,
                    ...keptExplainability
                } = explainability;
                compactItem.explainability = keptExplainability as RecommendationExplainability;
            }

            return { ...candidate, item: compactItem };
        }),
    };
}

async function getOrGenerateRecommendationPoolCached(userId: string): Promise<RecommendationPool> {
    return withRecommendationContext(userId, () => {
        // Epoch guard: snapshot the input token when generation starts, then
        // re-check it right before the result is persisted. If the user changed any
        // pool input (sources, items in a source, watched/not-interested) while this
        // (multi-second) generation was running, the pool is stale and must not be
        // cached.
        let inputTokenAtGenerationStart: string | null = null;
        return getCachedRecommendationResult<RecommendationPool>(
            userId,
            'for_you_pool',
            {},
            async () => {
                inputTokenAtGenerationStart = await getRecommendationInputToken(userId);
                return compactPoolForCache(await generateRecommendationPool(userId));
            },
            async () => {
                if (inputTokenAtGenerationStart === null) {
                    return true;
                }
                const currentInputToken = await getRecommendationInputToken(userId);
                const isFresh = currentInputToken === inputTokenAtGenerationStart;
                if (!isFresh) {
                    console.log(`[recommendation-sources] discarding stale pool user=${userId} (inputs changed during generation)`);
                }
                return isFresh;
            }
        );
    });
}

export async function generateRecommendations(
    userId: string,
    limit: number = 60,
    page: number = 1
): Promise<RecommendationResult> {
    const emptyResult: RecommendationResult = {
        results: [],
        sourceCollections: [],
        totalSourceItems: 0,
        page: 1,
        total_pages: 0,
        total_results: 0
    };

    const userResult = await sql`
        SELECT recommendations_enabled FROM "user" WHERE id = ${userId}
    `;

    if (userResult.length === 0 || !userResult[0].recommendations_enabled) {
        return emptyResult;
    }

    const pool = await getOrGenerateRecommendationPoolCached(userId);
    if (pool.candidates.length === 0) {
        return {
            ...emptyResult,
            sourceCollections: pool.sourceCollections,
            totalSourceItems: pool.totalSourceItems
        };
    }

    const presentationShuffleEpoch = getRecommendationPresentationShuffleEpoch();
    const presentedCandidates = applyPresentationShuffle(
        pool.candidates,
        `${userId}:for-you:presentation:${presentationShuffleEpoch}`,
        45
    );

    const totalResults = presentedCandidates.length;
    const totalPages = Math.ceil(totalResults / limit);
    const paginatedItems = paginateOrderedCandidates(presentedCandidates, page, limit).map((result) => result.item);
    const paginatedResults = await overlayImdbRatings(paginatedItems);

    return {
        results: paginatedResults,
        sourceCollections: pool.sourceCollections,
        totalSourceItems: pool.totalSourceItems,
        page,
        total_pages: totalPages,
        total_results: totalResults,
    };
}

/**
 * Generate category-based recommendations
 * 
 * This function uses the same recommendation algorithm as the "For You" page,
 * but organizes the recommendations by genre/category.
 * 
 * Strategy:
 * 1. Generate one ranked For You candidate pool using the main recommendation algorithm
 * 2. Filter that pool to the requested media type
 * 3. Order category rows by source-collection genre affinity when available
 * 4. Fill each row from the already-ranked For You pool, deduping across rows
 */
export async function generateCategoryRecommendations(
    userId: string,
    mediaType: 'movie' | 'tv' = 'movie',
    limit: number = 10
): Promise<CategoryRecommendationsResult> {
    const emptyResult: CategoryRecommendationsResult = {
        categories: [],
        mediaType,
        sourceCollections: [],
        totalSourceItems: 0
    };

    // Check if user has category recommendations enabled
    const userResult = await sql`
        SELECT category_recommendations_enabled, recommendations_enabled 
        FROM "user" WHERE id = ${userId}
    `;
    
    if (userResult.length === 0 || !userResult[0].category_recommendations_enabled) {
        return emptyResult;
    }

    // Category recommendations are now a genre-bucketed view of the same ranked
    // candidate set used by the For You feed. This keeps retrieval, Reddit
    // signals, multi-objective ranking, diversity reranking, exploration, adult
    // filtering, and exclusions aligned with the main recommendation surface.
    if (!userResult[0].recommendations_enabled) {
        return emptyResult;
    }

    const normalizedLimit = Math.max(1, limit);
    const pool = await getOrGenerateRecommendationPoolCached(userId);
    const sourceCollections = pool.sourceCollections;
    const totalSourceItems = pool.totalSourceItems;

    const presentationShuffleEpoch = getRecommendationPresentationShuffleEpoch();
    const presentedCandidates = applyPresentationShuffle(
        pool.candidates,
        `${userId}:categories:presentation:${mediaType}:${presentationShuffleEpoch}`,
        45
    );

    const rankedItems = presentedCandidates
        .map((candidate) => candidate.item)
        .filter((item) => getItemMediaType(item) === mediaType);

    if (rankedItems.length === 0) {
        return {
            ...emptyResult,
            sourceCollections,
            totalSourceItems
        };
    }

    const genreNameMap = await getGenreNameMap(mediaType);
    const sourceGenreScores: Map<number, { id: number; name: string; count: number }> = new Map();

    for (const [genreIdStr, count] of Object.entries(pool.genreScores)) {
        const id = Number(genreIdStr);
        sourceGenreScores.set(id, {
            id,
            name: genreNameMap.get(id) || `Genre ${id}`,
            count,
        });
    }

    // Add any genres that appear in the For You-ranked pool so sparse profiles,
    // watched-history fallback, and cold-start users can still get category rows.
    const recommendationGenreScores = new Map<number, { id: number; name: string; count: number; rankScore: number }>();
    rankedItems.forEach((item, index) => {
        for (const genreId of item.genre_ids || []) {
            const existing = recommendationGenreScores.get(genreId);
            if (existing) {
                existing.count += 1;
                existing.rankScore += rankedItems.length - index;
            } else {
                recommendationGenreScores.set(genreId, {
                    id: genreId,
                    name: genreNameMap.get(genreId) || `Genre ${genreId}`,
                    count: 1,
                    rankScore: rankedItems.length - index
                });
            }
        }
    });

    const sourceSortedGenres = Array.from(sourceGenreScores.values())
        .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
    const sourceGenreIds = new Set(sourceSortedGenres.map((genre) => genre.id));
    const recommendationSortedGenres = Array.from(recommendationGenreScores.values())
        .filter((genre) => !sourceGenreIds.has(genre.id))
        .sort((a, b) => b.count - a.count || b.rankScore - a.rankScore || a.name.localeCompare(b.name));

    const sortedGenres: Genre[] = [
        ...sourceSortedGenres.map((genre) => ({ id: genre.id, name: genre.name })),
        ...recommendationSortedGenres.map((genre) => ({ id: genre.id, name: genre.name }))
    ];

    if (sortedGenres.length === 0) {
        return {
            ...emptyResult,
            sourceCollections,
            totalSourceItems
        };
    }

    // Build a combined genre affinity map for assigning each item to its
    // best-matching genre. Source-collection genres are weighted higher.
    const genreAffinityMap = new Map<number, number>();
    for (const [id, data] of sourceGenreScores) {
        genreAffinityMap.set(id, data.count * 2);
    }
    for (const [id, data] of recommendationGenreScores) {
        genreAffinityMap.set(id, (genreAffinityMap.get(id) || 0) + data.count);
    }

    // Build genre rank from sorted order for tiebreaking
    const genreRankMap = new Map<number, number>();
    sortedGenres.forEach((genre, index) => {
        genreRankMap.set(genre.id, index);
    });

    // Pre-assign each item to its highest-affinity genre so items always
    // land in the most relevant category rather than spilling into a
    // less-relevant row when a higher-affinity row fills up first.
    const genreBuckets = new Map<number, TMDBMovie[]>();
    for (const item of rankedItems) {
        if (!item.genre_ids || item.genre_ids.length === 0) continue;

        let bestGenreId = item.genre_ids[0];
        let bestAffinity = -1;
        let bestRank = Infinity;

        for (const genreId of item.genre_ids) {
            const affinity = genreAffinityMap.get(genreId) || 0;
            const rank = genreRankMap.get(genreId) ?? Infinity;
            if (affinity > bestAffinity || (affinity === bestAffinity && rank < bestRank)) {
                bestAffinity = affinity;
                bestRank = rank;
                bestGenreId = genreId;
            }
        }

        const bucket = genreBuckets.get(bestGenreId);
        if (bucket) {
            bucket.push(item);
        } else {
            genreBuckets.set(bestGenreId, [item]);
        }
    }

    // Build categories from pre-assigned buckets, ordered by genre affinity
    const categories: CategoryRecommendation[] = [];
    for (const genre of sortedGenres) {
        const items = genreBuckets.get(genre.id);
        if (!items || items.length === 0) continue;

        const limitedItems = items.slice(0, normalizedLimit);
        categories.push({
            genre,
            results: limitedItems,
            total_results: limitedItems.length
        });
    }

    const allCategoryItems = categories.flatMap(c => c.results);
    const withRatings = await overlayImdbRatings(allCategoryItems);
    const ratingsLookup = new Map(withRatings.map(item => {
        const key = getItemMediaType(item) === 'tv' ? `${item.id}tv` : `${item.id}`;
        return [key, item];
    }));

    const enrichedCategories = categories.map(cat => ({
        ...cat,
        results: cat.results.map(item => {
            const key = getItemMediaType(item) === 'tv' ? `${item.id}tv` : `${item.id}`;
            return ratingsLookup.get(key) ?? item;
        }),
    }));

    return {
        categories: enrichedCategories,
        mediaType,
        sourceCollections,
        totalSourceItems
    };
}

/**
 * Add a collection to user's recommendation sources
 */
export async function addRecommendationCollection(
    userId: string,
    collectionId: string
): Promise<boolean> {
    try {
        // Verify user has access to this collection
        const collectionCheck = await sql`
            SELECT id FROM collections 
            WHERE id = ${collectionId} 
            AND (owner_id = ${userId} OR id IN (
                SELECT collection_id FROM collection_collaborators WHERE user_id = ${userId}
            ))
        `;
        
        if (collectionCheck.length === 0) {
            return false;
        }
        
        // Add to recommendation collections
        await sql`
            INSERT INTO user_recommendation_collections (id, user_id, collection_id, added_at)
            VALUES (gen_random_uuid()::text, ${userId}, ${collectionId}, NOW())
            ON CONFLICT (user_id, collection_id) DO NOTHING
        `;

        await expireRecommendationCache(userId);
        warmPersonalizedRecommendationCache(userId);
        
        return true;
    } catch (error) {
        console.error("Error adding recommendation collection:", error);
        return false;
    }
}

/**
 * Remove a collection from user's recommendation sources
 */
export async function removeRecommendationCollection(
    userId: string,
    collectionId: string
): Promise<boolean> {
    try {
        await sql`
            DELETE FROM user_recommendation_collections
            WHERE user_id = ${userId} AND collection_id = ${collectionId}
        `;

        await expireRecommendationCache(userId);
        warmPersonalizedRecommendationCache(userId);

        return true;
    } catch (error) {
        console.error("Error removing recommendation collection:", error);
        return false;
    }
}

/**
 * Generate paginated recommendations for a specific genre
 * 
 * Hybrid approach:
 * 1. Primary: Use "For You" algorithm - fetch recommendations/similar from source items, filter by genre
 * 2. Supplement: Use TMDB discover API for additional results, scored by user preferences
 * 
 * This ensures we have enough results for infinite scroll while keeping personalization
 */
export async function generateGenreRecommendations(
    userId: string,
    genreId: number,
    mediaType: 'movie' | 'tv' = 'movie',
    limit: number = 60,
    page: number = 1
): Promise<{
    results: TMDBMovie[];
    page: number;
    total_pages: number;
    total_results: number;
    sourceCollections: { id: string; name: string }[];
    totalSourceItems: number;
}> {
    const emptyResult = {
        results: [],
        page: 1,
        total_pages: 0,
        total_results: 0,
        sourceCollections: [] as { id: string; name: string }[],
        totalSourceItems: 0
    };

    // Check if user has category recommendations enabled
    const userResult = await sql`
        SELECT category_recommendations_enabled, recommendations_enabled 
        FROM "user" WHERE id = ${userId}
    `;
    
    if (userResult.length === 0 || !userResult[0].category_recommendations_enabled) {
        return emptyResult;
    }

    if (!userResult[0].recommendations_enabled) {
        return emptyResult;
    }

    const engagementSignals = await getUserEngagementSignals(userId);

    // Get source collections
    const sourceCollections = await getUserRecommendationCollections(userId);
    if (sourceCollections.length === 0) {
        return emptyResult;
    }

    // Get all movies from recommendation source collections
    const sourceMovies = await getMoviesFromRecommendationCollections(userId);
    if (sourceMovies.length === 0) {
        return { ...emptyResult, sourceCollections };
    }

    const sourceCollectionIds = sourceCollections.map(c => c.id);
    const existingMovieIds = await getUserExcludedMovieIdsSnapshot(userId, sourceCollectionIds);
    const jitterEpoch = getRecommendationJitterEpoch();
    const sourceCollectionsToken = buildStringToken(sourceCollectionIds);
    const exclusionsToken = buildStringToken(Array.from(existingMovieIds));

    // Filter by media type FIRST
    const sourceItemsOfType = sourceMovies.filter(movie => {
        const { isMovie } = parseMovieId(movie.movie_id);
        return isMovie === (mediaType === 'movie');
    });

    if (sourceItemsOfType.length === 0) {
        return { ...emptyResult, sourceCollections, totalSourceItems: sourceMovies.length };
    }

    const sourceItemsToken = buildCollectionMovieToken(sourceItemsOfType);
    const genreProfileToken = buildStringToken([
        sourceCollectionsToken,
        sourceItemsToken,
        exclusionsToken,
        `${genreId}:${mediaType}`,
        `${engagementSignals.watchedCount}`,
        `epoch:${jitterEpoch}`
    ]);

    // Use all source items for genre-specific recommendations (up to 20) to get more results
    const sampleSize = Math.min(sourceItemsOfType.length, 20);
    const sampledItems = deterministicSample(
        sourceItemsOfType,
        sampleSize,
        `${userId}:genre:${genreId}:${mediaType}:${page}:${limit}:${genreProfileToken}`,
        (item) => item.movie_id
    );

    const isMovie = mediaType === 'movie';
    const mediaEndpoint = isMovie ? 'movie' : 'tv';
    const genreScores: Map<number, number> = new Map();
    const allRecommendations: Map<string, RecommendationCandidate> = new Map();

    // STEP 1: Fetch recommendations/similar from source items (primary personalized results)
    const fetchPromises = sampledItems.map(async (movie) => {
        const { id, isMovie: itemIsMovie } = parseMovieId(movie.movie_id);

        const [details, recommendations, similar] = await Promise.all([
            getItemDetails(id, itemIsMovie),
            getRecommendationsForItem(id, itemIsMovie),
            getSimilarForItem(id, itemIsMovie)
        ]);

        // Build genre profile
        if (details?.genres) {
            details.genres.forEach(genre => {
                genreScores.set(genre.id, (genreScores.get(genre.id) || 0) + 1);
            });
        }

        return { recommendations, similar };
    });

    const results = await Promise.all(fetchPromises);

    // Process primary recommendations (from source items)
    results.forEach(({ recommendations, similar }) => {
        const allItems = [...recommendations, ...similar];
        
        allItems.forEach(item => {
            // Only include items that have the requested genre
            if (!item.genre_ids?.includes(genreId)) return;

            const key = isMovie ? `${item.id}` : `${item.id}tv`;
            if (existingMovieIds.has(key)) return;
            
            let genreMatchScore = 0;
            if (item.genre_ids) {
                item.genre_ids.forEach(gId => {
                    genreMatchScore += genreScores.get(gId) || 0;
                });
            }
            
            // Primary recommendations get a boost
            const baseScore = (item.vote_average || 0) * 10;
            const popularityScore = Math.min((item.popularity || 0) / 10, 50);
            const primaryBoost = 100; // Boost for being from recommendations/similar
            const genreBoost = genreMatchScore * 5;
            const combinedScore = baseScore + popularityScore + genreBoost + primaryBoost;
            const matchedGenres = (item.genre_ids || []).filter((gId) => (genreScores.get(gId) || 0) > 0);
            
            const existing = allRecommendations.get(key);
            if (existing) {
                existing.sources += 1;
                const sourceBoost = existing.sources * 20;
                existing.score = combinedScore + sourceBoost;
                const explainability = existing.item.explainability;
                if (explainability) {
                    explainability.reason_codes = addReasonCode(explainability.reason_codes, 'genre_match');
                    explainability.source_appearances = existing.sources;
                    explainability.matched_genres = matchedGenres;
                    explainability.score_breakdown.base = baseScore;
                    explainability.score_breakdown.popularity = popularityScore;
                    explainability.score_breakdown.genre = genreBoost;
                    explainability.score_breakdown.source_boost = sourceBoost;
                    explainability.score_breakdown.primary_boost = primaryBoost;
                    explainability.score_breakdown.total = existing.score;
                }
            } else {
                allRecommendations.set(key, {
                    item: {
                        ...item,
                        explainability: {
                            reason_codes: ['genre_specific_request', 'tmdb_recommendation_or_similar', 'genre_match'],
                            source_appearances: 1,
                            matched_genres: matchedGenres,
                            score_breakdown: {
                                base: baseScore,
                                popularity: popularityScore,
                                genre: genreBoost,
                                source_boost: 0,
                                director_boost: 0,
                                writer_boost: 0,
                                actor_boost: 0,
                                primary_boost: primaryBoost,
                                reddit_boost: 0,
                                total: combinedScore
                            }
                        }
                    },
                    score: combinedScore,
                    sources: 1
                });
            }
        });
    });

    // STEP 2: Supplement with TMDB discover API results for more variety
    // Calculate how many pages we need from discover to fill the request
    const primaryCount = allRecommendations.size;
    const resultsNeeded = page * limit;
    const discoverPagesNeeded = Math.max(1, Math.ceil((resultsNeeded - primaryCount + limit) / 20));
    
    // Fetch discover results
    const discoverPromises = Array.from({ length: Math.min(discoverPagesNeeded, 10) }, (_, i) => i + 1).map(async (tmdbPage) => {
        const params: Record<string, string> = {
            with_genres: genreId.toString(),
            sort_by: 'vote_average.desc',
            'vote_count.gte': '100',
            'vote_average.gte': '6.0',
            page: tmdbPage.toString()
        };

        const response = await fetchTMDB<TMDBDiscoverResponse>(
            `/discover/${mediaEndpoint}`,
            params
        );
        return {
            results: response?.results || [],
            total_pages: response?.total_pages || 0,
            total_results: response?.total_results || 0
        };
    });

    const discoverResults = await Promise.all(discoverPromises);
    const discoverItems = discoverResults.flatMap(r => r.results);
    const discoverTotalResults = discoverResults[0]?.total_results || 0;

    // Add discover results (secondary, lower priority than primary)
    for (const item of discoverItems) {
        const key = isMovie ? `${item.id}` : `${item.id}tv`;
        
        // Skip if already in collections or already added from primary
        if (existingMovieIds.has(key)) continue;
        if (allRecommendations.has(key)) continue;

        let genreMatchScore = 0;
        if (item.genre_ids) {
            item.genre_ids.forEach(gId => {
                genreMatchScore += genreScores.get(gId) || 0;
            });
        }

        // Secondary results don't get the primary boost
        const baseScore = (item.vote_average || 0) * 10;
        const popularityScore = Math.min((item.popularity || 0) / 10, 50);
        const genreBoost = genreMatchScore * 5;
        const combinedScore = baseScore + popularityScore + genreBoost;
        const matchedGenres = (item.genre_ids || []).filter((gId) => (genreScores.get(gId) || 0) > 0);

        allRecommendations.set(key, {
            item: {
                ...item,
                explainability: {
                    reason_codes: ['genre_specific_request', 'discover_supplement'],
                    source_appearances: 0,
                    matched_genres: matchedGenres,
                    score_breakdown: {
                        base: baseScore,
                        popularity: popularityScore,
                        genre: genreBoost,
                        source_boost: 0,
                        director_boost: 0,
                        writer_boost: 0,
                        actor_boost: 0,
                        primary_boost: 0,
                        reddit_boost: 0,
                        total: combinedScore
                    }
                }
            },
            score: combinedScore,
            sources: 0
        });
    }

    const redditBoostMap = await getRedditBoostMap();
    const withRedditBoost = applyRedditBoosts(Array.from(allRecommendations.values()), redditBoostMap);
    const rankedCandidates = applyMultiObjectiveRanking(withRedditBoost, genreScores, engagementSignals);
    const rerankedCandidates = rerankCandidatesWithConstraints(rankedCandidates);
    const finalCandidates = applyContextualBanditPolicy(
        rerankedCandidates,
        engagementSignals,
        page,
        limit,
        `${userId}:genre:${genreId}:${mediaType}:${page}:${limit}:${genreProfileToken}`
    );
    const shuffledCandidates = applyProfileJitter(
        finalCandidates,
        `${userId}:genre:${genreId}:${mediaType}:${genreProfileToken}`,
        4
    );

    // Estimate total - use discover total as baseline since it's larger
    const estimatedTotal = Math.max(shuffledCandidates.length, discoverTotalResults);
    const totalPages = Math.ceil(estimatedTotal / limit);
    const paginatedItems = paginateOrderedCandidates(shuffledCandidates, page, limit).map((result) => result.item);
    const paginatedResults = await overlayImdbRatings(paginatedItems);

    return {
        results: paginatedResults,
        page,
        total_pages: totalPages,
        total_results: estimatedTotal,
        sourceCollections,
        totalSourceItems: sourceMovies.length
    };
}

/**
 * Generate personalized theatrical releases (now playing movies)
 * Scores and sorts based on user preferences
 */
export async function generatePersonalizedTheatricalReleases(
    userId: string,
    limit: number = 60,
    page: number = 1,
    region?: string
): Promise<{
    results: TMDBMovie[];
    page: number;
    total_pages: number;
    total_results: number;
    sourceCollections: { id: string; name: string }[];
    totalSourceItems: number;
}> {
    const emptyResult = {
        results: [],
        page: 1,
        total_pages: 0,
        total_results: 0,
        sourceCollections: [] as { id: string; name: string }[],
        totalSourceItems: 0
    };

    // Check if user has recommendations enabled
    const userResult = await sql`
        SELECT category_recommendations_enabled, recommendations_enabled 
        FROM "user" WHERE id = ${userId}
    `;
    
    if (userResult.length === 0 || !userResult[0].category_recommendations_enabled) {
        return emptyResult;
    }

    if (!userResult[0].recommendations_enabled) {
        return emptyResult;
    }

    const engagementSignals = await getUserEngagementSignals(userId);

    // Get source collections
    const sourceCollections = await getUserRecommendationCollections(userId);
    if (sourceCollections.length === 0) {
        return emptyResult;
    }

    // Get all movies from recommendation source collections
    const sourceMovies = await getMoviesFromRecommendationCollections(userId);
    if (sourceMovies.length === 0) {
        return { ...emptyResult, sourceCollections };
    }

    const sourceCollectionIds = sourceCollections.map(c => c.id);
    const existingMovieIds = await getUserExcludedMovieIdsSnapshot(userId, sourceCollectionIds);
    const jitterEpoch = getRecommendationJitterEpoch();
    const sourceCollectionsToken = buildStringToken(sourceCollectionIds);
    const exclusionsToken = buildStringToken(Array.from(existingMovieIds));

    // Build genre preference profile from source items (movies only for theatrical)
    const genreScores: Map<number, number> = new Map();
    const directorScores: Map<number, DirectorInfo> = new Map();
    const writerScores: Map<number, WriterInfo> = new Map();
    const actorScores: Map<number, ActorInfo> = new Map();

    // Filter to movies only
    const sourceMoviesOnly = sourceMovies.filter(movie => {
        const { isMovie } = parseMovieId(movie.movie_id);
        return isMovie;
    });

    const sourceMoviesOnlyToken = buildCollectionMovieToken(sourceMoviesOnly);
    const theatricalProfileToken = buildStringToken([
        sourceCollectionsToken,
        sourceMoviesOnlyToken,
        exclusionsToken,
        `region:${region ?? 'global'}`,
        `${engagementSignals.watchedCount}`,
        `epoch:${jitterEpoch}`
    ]);

    // Sample a subset to avoid rate limiting
    const sampleSize = Math.min(sourceMoviesOnly.length, 10);
    const sampledItems = deterministicSample(
        sourceMoviesOnly,
        sampleSize,
        `${userId}:theatrical:${page}:${limit}:${theatricalProfileToken}`,
        (item) => item.movie_id
    );

    // Fetch details and credits for each sampled source item
    const fetchPromises = sampledItems.map(async (movie) => {
        const { id, isMovie } = parseMovieId(movie.movie_id);

        const [details, credits] = await Promise.all([
            getItemDetails(id, isMovie),
            getItemCredits(id, isMovie)
        ]);

        if (details?.genres) {
            details.genres.forEach(genre => {
                genreScores.set(genre.id, (genreScores.get(genre.id) || 0) + 1);
            });
        }

        // Build director profile
        const directors = extractDirectors(credits, isMovie);
        directors.forEach(director => {
            const existing = directorScores.get(director.id);
            if (existing) {
                existing.count += 1;
            } else {
                directorScores.set(director.id, {
                    id: director.id,
                    name: director.name,
                    count: 1
                });
            }
        });

        // Build writer profile
        const writers = extractWriters(credits, isMovie);
        writers.forEach(writer => {
            const existing = writerScores.get(writer.id);
            if (existing) {
                existing.count += 1;
            } else {
                writerScores.set(writer.id, {
                    id: writer.id,
                    name: writer.name,
                    count: 1
                });
            }
        });

        // Build actor profile
        const topCast = extractTopCast(credits);
        topCast.forEach(actor => {
            const existing = actorScores.get(actor.id);
            if (existing) {
                existing.count += 1;
            } else {
                actorScores.set(actor.id, {
                    id: actor.id,
                    name: actor.name,
                    count: 1
                });
            }
        });
    });

    await Promise.all(fetchPromises);

    // Get top directors and actors
    const topDirectorIds = new Set(
        Array.from(directorScores.values())
            .filter(d => d.count >= 2)
            .map(d => d.id)
    );
    const topActorIds = new Set(
        Array.from(actorScores.values())
            .filter(a => a.count >= 2)
            .map(a => a.id)
    );
    const topWriterIds = new Set(
        Array.from(writerScores.values())
            .filter(w => w.count >= 2)
            .map(w => w.id)
    );

    // Calculate how many TMDB pages we need to fetch
    const resultsNeeded = page * limit;
    const requestedTmdbPagesToFetch = Math.max(
        MIN_THEATRICAL_TMDB_PAGES_TO_FETCH,
        Math.ceil((resultsNeeded * 2) / 20)
    );
    const tmdbPagesToFetch = Math.min(requestedTmdbPagesToFetch, MAX_THEATRICAL_TMDB_PAGES_TO_FETCH);

    // Fetch now playing movies from TMDB (multiple pages)
    const pagePromises = Array.from({ length: tmdbPagesToFetch }, (_, i) => i + 1).map(async (tmdbPage) => {
        const response = await fetchTMDB<TMDBDiscoverResponse>(
            '/movie/now_playing',
            {
                page: tmdbPage.toString(),
                ...(region ? { region } : {})
            }
        );
        return {
            results: response?.results || [],
            total_pages: response?.total_pages || 0,
            total_results: response?.total_results || 0
        };
    });

    const pageResults = await Promise.all(pagePromises);
    const allResults = pageResults.flatMap(p => p.results);
    const tmdbTotalPages = pageResults[0]?.total_pages || 0;
    const tmdbTotalResults = pageResults[0]?.total_results || 0;

    // For each now playing movie, score and optionally fetch credits for director/actor matching
    const scoredResults: RecommendationCandidate[] = [];
    const seenIds = new Set<number>();

    // Score results - batch credit fetches for efficiency
    const creditPromises = allResults.map(async (item) => {
        // Skip duplicates
        if (seenIds.has(item.id)) return null;
        seenIds.add(item.id);

        const key = `${item.id}`;
        
        // Skip items already in user's collections
        if (existingMovieIds.has(key)) return null;

        // Base score
        const baseScore = (item.vote_average || 0) * 10;
        const popularityScore = Math.min((item.popularity || 0) / 10, 30);
        let score = baseScore + popularityScore;
        let genreBoost = 0;
        let directorBoost = 0;
        let writerBoost = 0;
        let actorBoost = 0;
        const matchedGenres = (item.genre_ids || []).filter((genreId) => (genreScores.get(genreId) || 0) > 0);

        // Genre match boost
        if (item.genre_ids) {
            item.genre_ids.forEach(genreId => {
                const boost = (genreScores.get(genreId) || 0) * 5;
                genreBoost += boost;
                score += boost;
            });
        }

        // Fetch credits for director/actor matching (optional, but improves personalization)
        if (topDirectorIds.size > 0 || topWriterIds.size > 0 || topActorIds.size > 0) {
            const credits = await getItemCredits(item.id, true);
            
            // Director match boost
            const directors = extractDirectors(credits, true);
            directors.forEach(director => {
                if (topDirectorIds.has(director.id)) {
                    const dirInfo = directorScores.get(director.id);
                    const boost = (dirInfo?.count || 1) * 14;
                    directorBoost += boost;
                    score += boost;
                }
            });

            // Writer match boost
            const writers = extractWriters(credits, true);
            writers.forEach(writer => {
                if (topWriterIds.has(writer.id)) {
                    const writerInfo = writerScores.get(writer.id);
                    const boost = (writerInfo?.count || 1) * 12;
                    writerBoost += boost;
                    score += boost;
                }
            });

            // Actor match boost
            const cast = extractTopCast(credits);
            cast.forEach(actor => {
                if (topActorIds.has(actor.id)) {
                    const actorInfo = actorScores.get(actor.id);
                    const boost = (actorInfo?.count || 1) * 5;
                    actorBoost += boost;
                    score += boost;
                }
            });
        }

        const reasonCodes = ['theatrical_now_playing'];
        if (matchedGenres.length > 0) {
            reasonCodes.push('genre_match');
        }
        if (directorBoost > 0) {
            reasonCodes.push('director_affinity');
        }
        if (writerBoost > 0) {
            reasonCodes.push('writer_affinity');
        }
        if (actorBoost > 0) {
            reasonCodes.push('actor_affinity');
        }

        return {
            item: {
                ...item,
                explainability: {
                    reason_codes: reasonCodes,
                    source_appearances: 0,
                    matched_genres: matchedGenres,
                    score_breakdown: {
                        base: baseScore,
                        popularity: popularityScore,
                        genre: genreBoost,
                        source_boost: 0,
                        director_boost: directorBoost,
                        writer_boost: writerBoost,
                        actor_boost: actorBoost,
                        primary_boost: 0,
                        reddit_boost: 0,
                        total: score
                    }
                }
            },
            score,
            sources: 0
        };
    });

    const creditResults = await Promise.all(creditPromises);
    
    for (const result of creditResults) {
        if (result) {
            scoredResults.push(result);
        }
    }

    const redditBoostMap = await getRedditBoostMap();
    const withRedditBoost = applyRedditBoosts(scoredResults, redditBoostMap);
    const rankedCandidates = applyMultiObjectiveRanking(withRedditBoost, genreScores, engagementSignals);
    const rerankedCandidates = rerankCandidatesWithConstraints(rankedCandidates);
    const finalCandidates = applyContextualBanditPolicy(
        rerankedCandidates,
        engagementSignals,
        page,
        limit,
        `${userId}:theatrical:${page}:${limit}:${theatricalProfileToken}`
    );
    const shuffledCandidates = applyProfileJitter(
        finalCandidates,
        `${userId}:theatrical:${theatricalProfileToken}`,
        4
    );

    // Estimate total results based on TMDB total and our filtering ratio
    const filterRatio = allResults.length > 0 ? shuffledCandidates.length / allResults.length : 1;
    const estimatedTotalResults = Math.floor(tmdbTotalResults * filterRatio);
    const totalPages = Math.min(Math.ceil(estimatedTotalResults / limit), tmdbTotalPages);
    const paginatedItems = paginateOrderedCandidates(shuffledCandidates, page, limit).map((result) => result.item);
    const paginatedResults = await overlayImdbRatings(paginatedItems);

    return {
        results: paginatedResults,
        page,
        total_pages: totalPages,
        total_results: estimatedTotalResults,
        sourceCollections,
        totalSourceItems: sourceMovies.length
    };
}

/**
 * Set recommendation collections (replace all)
 */
export async function setRecommendationCollections(
    userId: string,
    collectionIds: string[]
): Promise<boolean> {
    try {
        // Dedupe up front. A client that fires overlapping toggle events can send
        // the same id twice; without this, the access check below (which counts
        // DISTINCT matching rows) would mismatch the input length and reject a
        // perfectly valid request.
        const uniqueCollectionIds = Array.from(new Set(collectionIds));

        // Verify user has access to all collections
        if (uniqueCollectionIds.length > 0) {
            const collectionCheck = await sql`
                SELECT id FROM collections 
                WHERE id = ANY(${uniqueCollectionIds})
                AND (owner_id = ${userId} OR id IN (
                    SELECT collection_id FROM collection_collaborators WHERE user_id = ${userId}
                ))
            `;
            
            if (collectionCheck.length !== uniqueCollectionIds.length) {
                return false;
            }
        }
        
        console.log(`[recommendation-sources] set user=${userId} requested=${uniqueCollectionIds.length} ids=${JSON.stringify(uniqueCollectionIds)}`);

        // Atomically replace all recommendation source collections in a single
        // transaction. This avoids a partial state where the DELETE succeeds but
        // one of the INSERTs fails mid-loop, which would bake recommendations
        // against an incomplete source set. The multi-row INSERT via unnest also
        // collapses N round-trips into one. ON CONFLICT keeps it safe if two writes
        // briefly overlap (concurrent inserts of the same id won't error).
        await sql.transaction(txn => [
            txn`DELETE FROM user_recommendation_collections WHERE user_id = ${userId}`,
            txn`INSERT INTO user_recommendation_collections (id, user_id, collection_id, added_at)
                SELECT gen_random_uuid()::text, ${userId}, collection_id, NOW()
                FROM unnest(${uniqueCollectionIds}::text[]) AS collection_id
                ON CONFLICT (user_id, collection_id) DO NOTHING`
        ]);

        console.log(`[recommendation-sources] set committed user=${userId} inserted=${uniqueCollectionIds.length}`);

        await expireRecommendationCache(userId);
        console.log(`[recommendation-sources] cache expired user=${userId}`);
        warmPersonalizedRecommendationCache(userId);
        console.log(`[recommendation-sources] warm scheduled user=${userId}`);

        return true;
    } catch (error) {
        console.error(`[recommendation-sources] set FAILED user=${userId} ids=${JSON.stringify(collectionIds)}:`, error);
        return false;
    }
}

async function overlayImdbRatings(items: TMDBMovie[]): Promise<TMDBMovie[]> {
    if (items.length === 0) return items;

    const lookups = items.map(item => ({
        tmdbId: String(item.id),
        mediaType: getItemMediaType(item),
    }));

    const ratingsMap = await getImdbRatingsBatch(lookups);
    if (ratingsMap.size === 0) return items;

    return items.map(item => {
        const mediaType = getItemMediaType(item);
        const imdbRating = ratingsMap.get(`${mediaType}:${item.id}`);
        if (imdbRating !== undefined) {
            return { ...item, imdb_rating: imdbRating };
        }
        return item;
    });
}

export async function generateRecommendationsCached(
    userId: string,
    limit: number = 60,
    page: number = 1
): Promise<RecommendationResult> {
    const startedAt = process.hrtime.bigint();
    const result = await generateRecommendations(userId, limit, page);
    logRecommendationTiming('served for you page', startedAt, {
        endpoint: 'for_you',
        limit,
        page,
        totalResults: result.total_results,
        resultCount: result.results.length,
    });
    return result;
}

export async function generateCategoryRecommendationsCached(
    userId: string,
    mediaType: 'movie' | 'tv' = 'movie',
    limit: number = 10
): Promise<CategoryRecommendationsResult> {
    // Category rows are cheap to derive from the cached For You pool. Do not cache
    // the already-sliced rows, or the same top items stay pinned for the cache TTL.
    return withRecommendationContext(userId, () => generateCategoryRecommendations(userId, mediaType, limit));
}

export async function generateGenreRecommendationsCached(
    userId: string,
    genreId: number,
    mediaType: 'movie' | 'tv' = 'movie',
    limit: number = 60,
    page: number = 1
): Promise<{
    results: TMDBMovie[];
    page: number;
    total_pages: number;
    total_results: number;
    sourceCollections: { id: string; name: string }[];
    totalSourceItems: number;
}> {
    return withRecommendationContext(userId, () =>
        getCachedRecommendationResult(
            userId,
            'genre',
            { genreId, mediaType, limit, page },
            () => generateGenreRecommendations(userId, genreId, mediaType, limit, page)
        )
    );
}

export async function generatePersonalizedTheatricalReleasesCached(
    userId: string,
    limit: number = 60,
    page: number = 1,
    region?: string
): Promise<{
    results: TMDBMovie[];
    page: number;
    total_pages: number;
    total_results: number;
    sourceCollections: { id: string; name: string }[];
    totalSourceItems: number;
}> {
    return withRecommendationContext(userId, () =>
        getCachedRecommendationResult(
            userId,
            'theatrical',
            { limit, page, region: region ?? 'global' },
            () => generatePersonalizedTheatricalReleases(userId, limit, page, region)
        )
    );
}
