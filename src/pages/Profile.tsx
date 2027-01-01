import { useRef, useState, useEffect } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { fetchUserCollectionsApi, updateUserPreferencesApi, fetchRecommendationCollectionsApi, setRecommendationCollectionsApi, fetchUserPreferencesApi, fetchWatchedItemsApi, fetchNotInterestedItemsApi, fetchWatchlistApi, uploadAvatarApi, removeAvatarApi, fetchCurrentUserApi, deleteOwnAccountApi, fetchCountriesApi } from '@/lib/api';
import { UserCollectionsResponse, UpdateUserPreferencesInput, RecommendationCollectionsResponse, UserPreferences } from '@/lib/types';
import { Navbar } from "@/components/Navbar";
import { SecuritySettings } from '@/components/profile/SecuritySettings';
import { Card, CardHeader, CardTitle, CardDescription, CardContent } from "@/components/ui/card";
import { Avatar, AvatarImage, AvatarFallback } from "@/components/ui/avatar";
import { Switch } from "@/components/ui/switch";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Skeleton } from '@/components/ui/skeleton';
import { Separator } from '@/components/ui/separator';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Input } from '@/components/ui/input';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@/components/ui/accordion';
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import { useAuth } from '@/hooks/useAuth';
import { useIsMobile } from '@/hooks/use-mobile';
import { Mail, Calendar, FolderHeart, X, ChevronDown, Grid3X3, Eye, ThumbsDown, Bookmark, ArrowRight, Camera, Loader2, Trash2, SlidersHorizontal, Sparkles, TriangleAlert, Globe, UserRound, KeyRound, ListChecks, BarChart3, type LucideIcon } from 'lucide-react';
import { toast } from "sonner";
import { Link, useSearchParams } from 'react-router-dom';
import { cn } from '@/lib/utils';
import { setMotionSetting, systemPrefersReducedMotion, useMotionSetting } from '@/lib/motionPreference';
import { setRegionOverride, useRegionOverride } from '@/lib/regionPreference';
import { useDetectedRegion } from '@/hooks/useUserRegion';
import {
    getCategoryRecommendationsQueryKey,
    getForYouRecommendationsQueryKey,
    getPreferencesQueryKey,
    RECOMMENDATION_TOGGLE_DEBOUNCE_MS,
} from '@/lib/recommendationQueries';

// ============================================================================
// Image helpers
// ============================================================================
const MAX_IMAGE_SIZE = 512; // max width/height in px
const MAX_FILE_SIZE = 5 * 1024 * 1024; // 5MB
const ACCEPTED_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

function resizeImageToDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => {
            const img = new Image();
            img.onload = () => {
                const canvas = document.createElement('canvas');
                let { width, height } = img;

                // Scale down to fit within MAX_IMAGE_SIZE
                if (width > MAX_IMAGE_SIZE || height > MAX_IMAGE_SIZE) {
                    if (width > height) {
                        height = Math.round((height * MAX_IMAGE_SIZE) / width);
                        width = MAX_IMAGE_SIZE;
                    } else {
                        width = Math.round((width * MAX_IMAGE_SIZE) / height);
                        height = MAX_IMAGE_SIZE;
                    }
                }

                canvas.width = width;
                canvas.height = height;
                const ctx = canvas.getContext('2d');
                if (!ctx) return reject(new Error('Canvas not supported'));
                ctx.drawImage(img, 0, 0, width, height);
                resolve(canvas.toDataURL('image/webp', 0.8));
            };
            img.onerror = () => reject(new Error('Failed to load image'));
            img.src = reader.result as string;
        };
        reader.onerror = () => reject(new Error('Failed to read file'));
        reader.readAsDataURL(file);
    });
}

const COLLECTIONS_QUERY_KEY = ['collections', 'user'];
const USER_QUERY_KEY = ['user'];
const USER_ME_QUERY_KEY = ['user', 'me'];
const RECOMMENDATION_COLLECTIONS_QUERY_KEY = ['recommendations', 'collections'];
const WATCHED_ITEMS_QUERY_KEY = ['collections', 'watched', 'items'];
const NOT_INTERESTED_ITEMS_QUERY_KEY = ['collections', 'not-interested', 'items'];

// ============================================================================
// Sections (side nav on desktop, dropdown on mobile; active one lives in ?section=)
// ============================================================================
const PROFILE_SECTION_GROUPS = ['Account', 'Preferences', 'Library', 'Danger zone'] as const;

type ProfileSectionId = 'account' | 'security' | 'recommendations' | 'display' | 'region' | 'stats' | 'marked' | 'delete';

interface ProfileSection {
    id: ProfileSectionId;
    group: typeof PROFILE_SECTION_GROUPS[number];
    label: string;
    title: string;
    description: string;
    icon: LucideIcon;
}

const PROFILE_SECTIONS: ProfileSection[] = [
    { id: 'account', group: 'Account', label: 'Personal Info', title: 'Personal Info', description: 'Your picture and account details.', icon: UserRound },
    { id: 'security', group: 'Account', label: 'Sign-in & Security', title: 'Sign-in & Security', description: 'Manage your email verification and password.', icon: KeyRound },
    { id: 'recommendations', group: 'Preferences', label: 'Recommendations', title: 'Recommendations', description: 'Get personalized movie and TV show recommendations based on your collections.', icon: Sparkles },
    { id: 'display', group: 'Preferences', label: 'Content & Display', title: 'Content & Display', description: 'Control which titles appear across the app and how it looks and moves.', icon: SlidersHorizontal },
    { id: 'region', group: 'Preferences', label: 'Region', title: 'Region', description: "Sets which country's theatrical releases and streaming providers you see on this device.", icon: Globe },
    { id: 'stats', group: 'Library', label: 'Your Stats', title: 'Your Stats', description: 'Your year in film: time spent watching, your era, favourite genres and people, and a recap you can share.', icon: BarChart3 },
    { id: 'marked', group: 'Library', label: 'Marked Items', title: 'Marked Items', description: 'Review your watchlist and everything you have marked as watched or not interested.', icon: ListChecks },
    { id: 'delete', group: 'Danger zone', label: 'Delete Account', title: 'Delete Account', description: "Permanently delete your account and all of your data. This can't be undone.", icon: TriangleAlert },
];

const isProfileSectionId = (value: string | null): value is ProfileSectionId =>
    PROFILE_SECTIONS.some((s) => s.id === value);

const Profile = () => {
    const queryClient = useQueryClient();
    const { user, isLoadingUser, logout } = useAuth();
    const motion = useMotionSetting();

    const [searchParams, setSearchParams] = useSearchParams();
    const sectionParam = searchParams.get('section');
    const isMobile = useIsMobile();
    // Verification links from older emails return with only ?verified=1
    const requestedSection: ProfileSectionId | null = isProfileSectionId(sectionParam)
        ? sectionParam
        : searchParams.has('verified') ? 'security' : null;
    // Desktop always shows one section; the mobile accordion may have none open
    const activeSection: ProfileSectionId = requestedSection ?? 'account';
    const openMobileSection = requestedSection;
    const selectSection = (id: ProfileSectionId | null) => {
        setSearchParams((params) => {
            if (id) params.set('section', id);
            else params.delete('section');
            return params;
        }, { replace: true });
    };
    const selectMobileSection = (id: ProfileSectionId | null) => {
        selectSection(id);
        if (!id) return;
        // Collapsing the previous item shifts the page; bring the opened one into view once it settles
        setTimeout(() => {
            document.querySelector(`[data-section="${id}"]`)?.scrollIntoView({
                behavior: motion.reduced ? 'auto' : 'smooth',
                block: 'start',
            });
        }, 250);
    };

    // Arriving on mobile with a section already open (e.g. "Back to Profile"): bring it into view once
    const hasScrolledToInitialSection = useRef(false);
    useEffect(() => {
        if (hasScrolledToInitialSection.current || !isMobile || !openMobileSection || !user) return;
        hasScrolledToInitialSection.current = true;
        document.querySelector(`[data-section="${openMobileSection}"]`)?.scrollIntoView({ block: 'start' });
    }, [isMobile, openMobileSection, user]);

    const regionOverride = useRegionOverride();
    const { data: detectedRegion } = useDetectedRegion();
    const { data: countries = [] } = useQuery({
        queryKey: ['countries'],
        queryFn: fetchCountriesApi,
        staleTime: Infinity,
    });
    const countryName = (code: string | undefined) =>
        countries.find((country) => country.iso_3166_1 === code)?.english_name ?? code;
    const preferencesQueryKey = getPreferencesQueryKey(user?.id);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const [isUploadingAvatar, setIsUploadingAvatar] = useState(false);
    const recommendationCollectionsDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const [isDeleteDialogOpen, setIsDeleteDialogOpen] = useState(false);
    const [deleteConfirmEmail, setDeleteConfirmEmail] = useState('');

    // Fetch full user data from /me (includes avatarUrl for custom uploads)
    const { data: meData } = useQuery({
        queryKey: USER_ME_QUERY_KEY,
        queryFn: fetchCurrentUserApi,
        enabled: !!user,
    });

    // Resolved avatar: custom upload > Google/OAuth image from DB > session image > null
    const resolvedAvatarUrl = meData?.user?.avatarUrl || meData?.user?.image || user?.avatarUrl || user?.image || undefined;

    // Fetch user preferences separately (not from session)
    const {
        data: preferencesData,
        isLoading: isLoadingPreferences,
    } = useQuery<{ preferences: UserPreferences }, Error>({
        queryKey: preferencesQueryKey,
        queryFn: fetchUserPreferencesApi,
        enabled: !!user,
    });

    // Fetch user's collections for the recommendation source selector
    const {
        data: collectionsData,
        isLoading: isLoadingCollections,
    } = useQuery<UserCollectionsResponse, Error>({
        queryKey: COLLECTIONS_QUERY_KEY,
        queryFn: fetchUserCollectionsApi,
        enabled: !!user,
    });

    // Fetch user's selected recommendation collections
    const {
        data: recommendationCollectionsData,
        isLoading: isLoadingRecommendationCollections,
    } = useQuery<RecommendationCollectionsResponse, Error>({
        queryKey: RECOMMENDATION_COLLECTIONS_QUERY_KEY,
        queryFn: fetchRecommendationCollectionsApi,
        enabled: !!user && (preferencesData?.preferences?.recommendations_enabled ?? false),
    });

    const {
        data: watchedItemsData,
        isLoading: isLoadingWatchedItems,
    } = useQuery({
        queryKey: WATCHED_ITEMS_QUERY_KEY,
        queryFn: fetchWatchedItemsApi,
        enabled: !!user,
    });

    const {
        data: watchlistData,
        isLoading: isLoadingWatchlist,
    } = useQuery({
        queryKey: ['watchlist'],
        queryFn: fetchWatchlistApi,
        enabled: !!user,
    });

    const {
        data: notInterestedItemsData,
        isLoading: isLoadingNotInterestedItems,
    } = useQuery({
        queryKey: NOT_INTERESTED_ITEMS_QUERY_KEY,
        queryFn: fetchNotInterestedItemsApi,
        enabled: !!user,
    });

    const deleteAccountMutation = useMutation({
        mutationFn: () => deleteOwnAccountApi(deleteConfirmEmail.trim()),
        onSuccess: async () => {
            // The account and its sessions are gone server-side. Signing out
            // clears the session cookies (otherwise the 5-minute cookie cache
            // would keep the deleted user "signed in"); the full reload then
            // drops every cached query.
            try {
                await logout();
            } finally {
                window.location.href = '/';
            }
        },
        onError: (error: Error) => {
            toast.error(error.message || 'Failed to delete your account.');
        },
    });

    // Mutation for updating preferences with optimistic updates
    const updatePreferencesMutation = useMutation({
        mutationFn: updateUserPreferencesApi,
        onMutate: async (newPreferences) => {
            // Cancel outgoing refetches
            await queryClient.cancelQueries({ queryKey: preferencesQueryKey });
            
            // Snapshot previous value
            const previousPreferences = queryClient.getQueryData<{ preferences: UserPreferences }>(preferencesQueryKey);
            
            // Optimistically update
            queryClient.setQueryData(preferencesQueryKey, (old: { preferences: UserPreferences } | undefined) => ({
                preferences: {
                    ...old?.preferences,
                    ...newPreferences,
                }
            }));
            
            return { previousPreferences };
        },
        onError: (error: Error, _, context) => {
            // Rollback on error
            if (context?.previousPreferences) {
                queryClient.setQueryData(preferencesQueryKey, context.previousPreferences);
            }
            toast.error(`Failed to update preferences`);
        },
    });

    // Mutation for updating recommendation collections. The optimistic UI update
    // happens immediately in commitRecommendationCollections (below); the network
    // write itself is debounced, so this mutation fires once per settled burst.
    const setRecommendationCollectionsMutation = useMutation({
        mutationFn: setRecommendationCollectionsApi,
        onError: () => {
            // The optimistic edit failed: re-sync from the server to discard it.
            toast.error(`Failed to update collections`);
            queryClient.invalidateQueries({ queryKey: RECOMMENDATION_COLLECTIONS_QUERY_KEY });
        },
        onSuccess: (data) => {
            // Adopt the server's authoritative list, unless a newer edit is already
            // queued (debounce pending) — otherwise we'd revert a change in flight.
            if (!recommendationCollectionsDebounceRef.current) {
                queryClient.setQueryData(RECOMMENDATION_COLLECTIONS_QUERY_KEY, data);
            }
            if (!user?.id) return;
            queryClient.invalidateQueries({ queryKey: getForYouRecommendationsQueryKey(user.id) });
            queryClient.invalidateQueries({ queryKey: getCategoryRecommendationsQueryKey(user.id) });
        },
    });

    // Optimistically reflect the new selection right away, then debounce the write.
    const commitRecommendationCollections = (rawIds: string[]) => {
        // Dedupe: overlapping toggle events (row click + checkbox/label change) can
        // produce the same id twice, which the server would reject as a mismatch.
        const newIds = Array.from(new Set(rawIds));

        queryClient.cancelQueries({ queryKey: RECOMMENDATION_COLLECTIONS_QUERY_KEY });

        const optimisticCollections = (collectionsData?.collections || [])
            .filter((c) => newIds.includes(c.id))
            .map((c) => ({
                id: c.id,
                name: c.name,
                description: c.description,
                added_at: new Date().toISOString(),
            }));
        queryClient.setQueryData<RecommendationCollectionsResponse>(RECOMMENDATION_COLLECTIONS_QUERY_KEY, {
            collections: optimisticCollections,
        });

        if (recommendationCollectionsDebounceRef.current) {
            clearTimeout(recommendationCollectionsDebounceRef.current);
        }
        recommendationCollectionsDebounceRef.current = setTimeout(() => {
            recommendationCollectionsDebounceRef.current = null;
            setRecommendationCollectionsMutation.mutate(newIds);
        }, RECOMMENDATION_TOGGLE_DEBOUNCE_MS);
    };

    // Flush a pending change on unmount so navigating away mid-debounce doesn't drop it.
    useEffect(() => {
        return () => {
            if (recommendationCollectionsDebounceRef.current) {
                clearTimeout(recommendationCollectionsDebounceRef.current);
                recommendationCollectionsDebounceRef.current = null;
                const pending = queryClient.getQueryData<RecommendationCollectionsResponse>(RECOMMENDATION_COLLECTIONS_QUERY_KEY);
                const ids = pending?.collections.map((c) => c.id) ?? [];
                setRecommendationCollectionsApi(ids).catch(() => { /* best-effort flush */ });
            }
        };
    }, [queryClient]);

    const handleToggleRecommendations = (enabled: boolean) => {
        const updateData: UpdateUserPreferencesInput = {
            recommendations_enabled: enabled,
        };
        // If disabling, also clear the collection and disable category recommendations
        if (!enabled) {
            updateData.recommendations_collection_id = null;
            updateData.category_recommendations_enabled = false;
        } else {
            // Auto-enable category recommendations when enabling main recommendations
            updateData.category_recommendations_enabled = true;
        }
        updatePreferencesMutation.mutate(updateData, {
            onSuccess: () => {
                if (!user?.id) return;

                if (enabled) {
                    queryClient.invalidateQueries({ queryKey: getForYouRecommendationsQueryKey(user.id) });
                    queryClient.invalidateQueries({ queryKey: getCategoryRecommendationsQueryKey(user.id) });
                    return;
                }

                queryClient.removeQueries({ queryKey: getForYouRecommendationsQueryKey(user.id) });
                queryClient.removeQueries({ queryKey: getCategoryRecommendationsQueryKey(user.id) });
            },
        });
        
        // If enabling, refetch recommendation collections
        if (enabled) {
            queryClient.invalidateQueries({ queryKey: RECOMMENDATION_COLLECTIONS_QUERY_KEY });
        }
    };

    const handleToggleCategoryRecommendations = (enabled: boolean) => {
        updatePreferencesMutation.mutate(
            {
                category_recommendations_enabled: enabled,
            },
            {
                onSuccess: () => {
                    if (!user?.id) return;

                    if (enabled) {
                        queryClient.invalidateQueries({ queryKey: getCategoryRecommendationsQueryKey(user.id) });
                        return;
                    }

                    queryClient.removeQueries({ queryKey: getCategoryRecommendationsQueryKey(user.id) });
                },
            }
        );
    };

    const handleToggleShowAdultItems = (enabled: boolean) => {
        updatePreferencesMutation.mutate(
            { show_adult_items: enabled },
            {
                onSuccess: () => {
                    if (!user?.id) return;
                    // Adult filter is enforced server-side and affects every TMDB-backed list.
                    // Blow away cached content so users see results refiltered on next fetch.
                    queryClient.invalidateQueries();
                },
            }
        );
    };

    const handleToggleShowMovieCardInfo = (enabled: boolean) => {
        updatePreferencesMutation.mutate({ show_movie_card_info: enabled });
    };

    const handleCollectionToggle = (collectionId: string, isChecked: boolean) => {
        // Read the freshest selection from the cache so rapid toggles within a burst
        // build on each other's optimistic updates rather than a stale render value.
        const current = queryClient.getQueryData<RecommendationCollectionsResponse>(RECOMMENDATION_COLLECTIONS_QUERY_KEY);
        const currentIds = current?.collections.map(c => c.id) || [];
        const newIds = isChecked
            ? [...currentIds, collectionId]
            : currentIds.filter(id => id !== collectionId);

        commitRecommendationCollections(newIds);
    };

    const handleRemoveCollection = (collectionId: string) => {
        const current = queryClient.getQueryData<RecommendationCollectionsResponse>(RECOMMENDATION_COLLECTIONS_QUERY_KEY);
        const currentIds = current?.collections.map(c => c.id) || [];
        const newIds = currentIds.filter(id => id !== collectionId);

        commitRecommendationCollections(newIds);
    };

    const formatDate = (dateString: string | Date | undefined) => {
        if (!dateString) return 'Unknown';
        return new Date(dateString).toLocaleDateString(undefined, {
            year: 'numeric',
            month: 'long',
            day: 'numeric'
        });
    };

    const getInitials = (name: string | null | undefined) => {
        if (!name) return 'U';
        return name.split(' ').map(n => n[0]).join('').toUpperCase().slice(0, 2);
    };

    const handleAvatarClick = () => {
        fileInputRef.current?.click();
    };

    const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const file = e.target.files?.[0];
        if (!file) return;

        // Reset file input so the same file can be re-selected
        e.target.value = '';

        if (!ACCEPTED_TYPES.includes(file.type)) {
            toast.error('Please select a JPEG, PNG, WebP, or GIF image.');
            return;
        }

        if (file.size > MAX_FILE_SIZE) {
            toast.error('Image must be under 5 MB.');
            return;
        }

        setIsUploadingAvatar(true);
        try {
            const dataUrl = await resizeImageToDataUrl(file);
            await uploadAvatarApi(dataUrl);
            toast.success('Profile picture updated!');
            queryClient.invalidateQueries({ queryKey: USER_ME_QUERY_KEY });
        } catch {
            toast.error('Failed to update profile picture.');
        } finally {
            setIsUploadingAvatar(false);
        }
    };

    const handleRemoveAvatar = async () => {
        setIsUploadingAvatar(true);
        try {
            await removeAvatarApi();
            toast.success('Profile picture removed.');
            queryClient.invalidateQueries({ queryKey: USER_ME_QUERY_KEY });
        } catch {
            toast.error('Failed to remove profile picture.');
        } finally {
            setIsUploadingAvatar(false);
        }
    };

    if (isLoadingUser) {
        return (
            <>
                <Navbar />
                <main className="container py-8 max-w-5xl mx-auto">
                    <div className="space-y-6">
                        <Skeleton className="h-32 w-full rounded-xl" />
                        <Skeleton className="h-48 w-full rounded-xl" />
                    </div>
                </main>
            </>
        );
    }

    if (!user) {
        return (
            <>
                <Navbar />
                <main className="container py-8 max-w-5xl mx-auto">
                    <div className="text-center py-12">
                        <p className="text-muted-foreground">Please log in to view your profile.</p>
                    </div>
                </main>
            </>
        );
    }

    const recommendationsEnabled = preferencesData?.preferences?.recommendations_enabled ?? false;
    const categoryRecommendationsEnabled = preferencesData?.preferences?.category_recommendations_enabled ?? false;
    const showAdultItems = preferencesData?.preferences?.show_adult_items ?? false;
    const showMovieCardInfo = preferencesData?.preferences?.show_movie_card_info ?? false;
    const selectedCollectionIds = new Set(recommendationCollectionsData?.collections.map(c => c.id) || []);
    const isLoading = isLoadingCollections || isLoadingRecommendationCollections || isLoadingPreferences;
    const watchedItemsCount = watchedItemsData?.items.length ?? 0;
    const notInterestedItemsCount = notInterestedItemsData?.items.length ?? 0;
    const watchlistCount = watchlistData?.items.length ?? 0;

    const sectionContent: Record<ProfileSectionId, React.ReactNode> = {
        account: (
            <Card>
                <CardContent>
                    <div className="flex flex-col sm:flex-row items-center sm:items-start gap-4">
                        {/* Editable avatar */}
                        <div className="relative group shrink-0">
                            <Avatar className="h-20 w-20">
                                <AvatarImage
                                    src={resolvedAvatarUrl}
                                    alt={user.username || user.name || 'User'}
                                    referrerPolicy="no-referrer"
                                />
                                <AvatarFallback className="text-lg">
                                    {getInitials(user.username)}
                                </AvatarFallback>
                            </Avatar>

                            {/* Upload overlay */}
                            <button
                                type="button"
                                onClick={handleAvatarClick}
                                disabled={isUploadingAvatar}
                                className="absolute inset-0 flex items-center justify-center rounded-full bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer disabled:cursor-wait"
                                aria-label="Change profile picture"
                            >
                                {isUploadingAvatar ? (
                                    <Loader2 className="h-5 w-5 text-white animate-spin" />
                                ) : (
                                    <Camera className="h-5 w-5 text-white" />
                                )}
                            </button>

                            {/* Hidden file input */}
                            <input
                                ref={fileInputRef}
                                type="file"
                                accept="image/jpeg,image/png,image/webp,image/gif"
                                className="hidden"
                                onChange={handleFileChange}
                            />

                            {/* Remove button (only when there's a custom uploaded avatar) */}
                            {meData?.user?.avatarUrl && (
                                <button
                                    type="button"
                                    onClick={handleRemoveAvatar}
                                    disabled={isUploadingAvatar}
                                    className="absolute -bottom-1 -right-1 rounded-full bg-destructive p-1 opacity-0 group-hover:opacity-100 transition-opacity cursor-pointer disabled:cursor-wait"
                                    aria-label="Remove profile picture"
                                >
                                    <Trash2 className="h-3 w-3 text-white" />
                                </button>
                            )}
                        </div>

                        <div className="flex-1 min-w-0 space-y-1 text-center sm:text-left w-full">
                            <h3 className="text-2xl font-semibold">
                                {user.username || 'User'}
                            </h3>
                            <div className="flex items-center justify-center sm:justify-start gap-2 text-muted-foreground">
                                <Mail className="h-4 w-4 shrink-0" />
                                <span className="truncate">{user.email || 'No email'}</span>
                            </div>
                            {user.createdAt && (
                                <div className="flex items-center justify-center sm:justify-start gap-2 text-muted-foreground text-sm">
                                    <Calendar className="h-4 w-4 shrink-0" />
                                    <span>Joined {formatDate(user.createdAt)}</span>
                                </div>
                            )}
                            <p className="text-xs text-muted-foreground pt-2">
                                Hover your picture to change or remove it.
                            </p>
                        </div>
                    </div>
                </CardContent>
            </Card>
        ),

        // Until the session loads, older cached snapshots lack emailVerified; don't flash "Unverified"
        security: <SecuritySettings email={user.email} emailVerified={user.emailVerified ?? true} />,

        recommendations: (
            <Card>
                <CardContent className="space-y-6">
                    {/* Enable Recommendations Toggle */}
                    <div className="flex items-center justify-between gap-4">
                        <div className="space-y-0.5">
                            <Label htmlFor="recommendations-toggle" className="text-base">
                                Enable Recommendations
                            </Label>
                            <p className="text-sm text-muted-foreground">
                                Receive personalized suggestions based on your taste
                            </p>
                        </div>
                        <Switch
                            id="recommendations-toggle"
                            checked={recommendationsEnabled}
                            onCheckedChange={handleToggleRecommendations}
                        />
                    </div>

                    {recommendationsEnabled && (
                        <>
                            <Separator />

                            {/* Collection Multi-Select Dropdown */}
                            <div className="space-y-3">
                                <div className="space-y-0.5">
                                    <Label className="text-base flex items-center gap-2">
                                        <FolderHeart className="h-4 w-4" />
                                        Source Collections
                                    </Label>
                                    <p className="text-sm text-muted-foreground">
                                        Select one or more collections to base your recommendations on
                                    </p>
                                </div>

                                {isLoading ? (
                                    <Skeleton className="h-10 w-full" />
                                ) : collectionsData?.collections.length === 0 ? (
                                    <p className="text-sm text-muted-foreground py-4">
                                        You don't have any collections yet. Create one to enable personalized recommendations.
                                    </p>
                                ) : (
                                    <Popover>
                                        <PopoverTrigger asChild>
                                            <Button
                                                variant="outline"
                                                role="combobox"
                                                className="w-full justify-between h-auto min-h-10 py-2"
                                            >
                                                <span className="flex flex-wrap gap-1 text-left">
                                                    {selectedCollectionIds.size === 0 ? (
                                                        <span className="text-muted-foreground">Select collections...</span>
                                                    ) : (
                                                        <span className="text-sm">
                                                            {selectedCollectionIds.size} collection{selectedCollectionIds.size !== 1 ? 's' : ''} selected
                                                        </span>
                                                    )}
                                                </span>
                                                <ChevronDown className="ml-2 h-4 w-4 shrink-0 opacity-50" />
                                            </Button>
                                        </PopoverTrigger>
                                        <PopoverContent className="w-(--radix-popover-trigger-width) p-0" align="start">
                                            <div className="max-h-64 overflow-y-auto p-2">
                                                {collectionsData?.collections.map((collection) => {
                                                    const isSelected = selectedCollectionIds.has(collection.id);
                                                    return (
                                                        <div
                                                            key={collection.id}
                                                            className="flex items-center space-x-3 py-2 px-2 rounded-md hover:bg-muted/50 transition-colors cursor-pointer"
                                                            onClick={() => handleCollectionToggle(collection.id, !isSelected)}
                                                        >
                                                            <Checkbox
                                                                id={`collection-${collection.id}`}
                                                                checked={isSelected}
                                                                onCheckedChange={(checked) =>
                                                                    handleCollectionToggle(collection.id, checked === true)
                                                                }
                                                                onClick={(e) => e.stopPropagation()}
                                                            />
                                                            <label
                                                                htmlFor={`collection-${collection.id}`}
                                                                className="flex-1 text-sm font-medium cursor-pointer select-none"
                                                            >
                                                                {collection.name}
                                                            </label>
                                                        </div>
                                                    );
                                                })}
                                            </div>
                                        </PopoverContent>
                                    </Popover>
                                )}

                                {/* Selected Collections Display */}
                                {selectedCollectionIds.size > 0 && (
                                    <div className="flex flex-wrap gap-2">
                                        {recommendationCollectionsData?.collections.map((collection) => (
                                            <Badge
                                                key={collection.id}
                                                variant="secondary"
                                                className="flex items-center gap-1 pr-1"
                                            >
                                                {collection.name}
                                                <button
                                                    onClick={() => handleRemoveCollection(collection.id)}
                                                    className="ml-1 rounded-full p-0.5 hover:bg-muted-foreground/20 transition-colors"
                                                    aria-label={`Remove ${collection.name}`}
                                                >
                                                    <X className="h-3 w-3" />
                                                </button>
                                            </Badge>
                                        ))}
                                    </div>
                                )}
                            </div>

                            <Separator />

                            {/* Category Recommendations Toggle */}
                            <div className="flex items-center justify-between gap-4">
                                <div className="space-y-0.5">
                                    <Label htmlFor="category-recommendations-toggle" className="text-base flex items-center gap-2">
                                        <Grid3X3 className="h-4 w-4" />
                                        Personalized Categories
                                    </Label>
                                    <p className="text-sm text-muted-foreground">
                                        Show personalized recommendations on the Categories page based on your taste
                                    </p>
                                </div>
                                <Switch
                                    id="category-recommendations-toggle"
                                    checked={categoryRecommendationsEnabled}
                                    onCheckedChange={handleToggleCategoryRecommendations}
                                    disabled={selectedCollectionIds.size === 0}
                                />
                            </div>
                            {selectedCollectionIds.size === 0 && (
                                <p className="text-xs text-muted-foreground">
                                    Select at least one source collection to enable personalized categories
                                </p>
                            )}
                        </>
                    )}
                </CardContent>
            </Card>
        ),

        display: (
            <>
                <Card>
                    <CardHeader>
                        <CardTitle>Content</CardTitle>
                        <CardDescription>Synced to your account across devices.</CardDescription>
                    </CardHeader>
                    <CardContent className="space-y-6">
                        <div className="flex items-center justify-between gap-4">
                            <div className="space-y-0.5">
                                <Label htmlFor="show-adult-items-toggle" className="text-base">
                                    Show adult items
                                </Label>
                                <p className="text-sm text-muted-foreground">
                                    When off, TMDB-flagged adult titles are hidden from collections, recommendations, categories, and search.
                                </p>
                            </div>
                            <Switch
                                id="show-adult-items-toggle"
                                checked={showAdultItems}
                                onCheckedChange={handleToggleShowAdultItems}
                                disabled={isLoadingPreferences}
                            />
                        </div>

                        <Separator />

                        <div className="flex items-center justify-between gap-4">
                            <div className="space-y-0.5">
                                <Label htmlFor="show-movie-card-info-toggle" className="text-base">
                                    Show info on cards
                                </Label>
                                <p className="text-sm text-muted-foreground">
                                    When on, recommendation cards show title, year, rating, and occasional explainability text.
                                </p>
                            </div>
                            <Switch
                                id="show-movie-card-info-toggle"
                                checked={showMovieCardInfo}
                                onCheckedChange={handleToggleShowMovieCardInfo}
                                disabled={isLoadingPreferences}
                            />
                        </div>
                    </CardContent>
                </Card>

                {/* Motion (stored on this device, applies instantly) */}
                <Card>
                    <CardHeader>
                        <CardTitle>Motion</CardTitle>
                        <CardDescription>Stored on this device only.</CardDescription>
                    </CardHeader>
                    <CardContent>
                        <div className="flex items-center justify-between gap-4">
                            <div className="space-y-0.5">
                                <Label htmlFor="reduce-motion-toggle" className="text-base">
                                    Reduce motion
                                </Label>
                                <p className="text-sm text-muted-foreground">
                                    Turns off animations, page transitions and scroll effects. Follows your device setting unless you change it here.
                                </p>
                                {motion.setting !== 'system' && (
                                    <p className="text-xs text-muted-foreground pt-1">
                                        Overriding your device setting.{' '}
                                        <button
                                            type="button"
                                            onClick={() => setMotionSetting('system')}
                                            className="font-medium text-foreground underline-offset-4 hover:underline"
                                        >
                                            Use device setting
                                        </button>
                                    </p>
                                )}
                            </div>
                            <Switch
                                id="reduce-motion-toggle"
                                checked={motion.reduced}
                                onCheckedChange={(checked) =>
                                    // Matching the device again means following it again
                                    setMotionSetting(checked === systemPrefersReducedMotion() ? 'system' : checked ? 'reduce' : 'full')
                                }
                            />
                        </div>
                    </CardContent>
                </Card>
            </>
        ),

        // Region (stored on this device)
        region: (
            <Card>
                <CardContent>
                    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                        <div className="space-y-0.5">
                            <Label htmlFor="region-select" className="text-base">
                                Country
                            </Label>
                            <p className="text-sm text-muted-foreground">
                                {detectedRegion
                                    ? `Detected from your location: ${countryName(detectedRegion)}.`
                                    : 'Detected from your location unless you pick one here.'}
                            </p>
                        </div>
                        <Select
                            value={regionOverride ?? 'auto'}
                            onValueChange={(value) => setRegionOverride(value === 'auto' ? null : value)}
                        >
                            <SelectTrigger id="region-select" className="w-full sm:w-60">
                                <SelectValue />
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="auto">Automatic</SelectItem>
                                {countries.map((country) => (
                                    <SelectItem key={country.iso_3166_1} value={country.iso_3166_1}>
                                        {country.english_name}
                                    </SelectItem>
                                ))}
                                {/* Keep a pinned code selectable while the list loads */}
                                {regionOverride && !countries.some((country) => country.iso_3166_1 === regionOverride) && (
                                    <SelectItem value={regionOverride}>{regionOverride}</SelectItem>
                                )}
                            </SelectContent>
                        </Select>
                    </div>
                </CardContent>
            </Card>
        ),

        stats: (
            <Card>
                <CardContent>
                    <Button asChild variant="outline" className="w-full h-11 justify-between">
                        <Link to="/stats">
                            <span className="inline-flex items-center gap-2">
                                <BarChart3 className="h-4 w-4" />
                                Open Your Stats
                            </span>
                            <ArrowRight className="h-4 w-4 text-muted-foreground" />
                        </Link>
                    </Button>
                </CardContent>
            </Card>
        ),

        marked: (
            <Card>
                <CardContent className="space-y-3">
                    <Button asChild variant="outline" className="w-full h-11 justify-between">
                        <Link to="/watchlist">
                            <span className="inline-flex items-center gap-2">
                                <Bookmark className="h-4 w-4" />
                                Watchlist
                            </span>
                            <span className="inline-flex items-center gap-2 text-muted-foreground">
                                {isLoadingWatchlist ? '...' : watchlistCount}
                                <ArrowRight className="h-4 w-4" />
                            </span>
                        </Link>
                    </Button>

                    <Button asChild variant="outline" className="w-full h-11 justify-between">
                        <Link to="/watched">
                            <span className="inline-flex items-center gap-2">
                                <Eye className="h-4 w-4" />
                                Watched Items
                            </span>
                            <span className="inline-flex items-center gap-2 text-muted-foreground">
                                {isLoadingWatchedItems ? '...' : watchedItemsCount}
                                <ArrowRight className="h-4 w-4" />
                            </span>
                        </Link>
                    </Button>

                    <Button asChild variant="outline" className="w-full h-11 justify-between">
                        <Link to="/not-interested">
                            <span className="inline-flex items-center gap-2">
                                <ThumbsDown className="h-4 w-4" />
                                Not Interested Items
                            </span>
                            <span className="inline-flex items-center gap-2 text-muted-foreground">
                                {isLoadingNotInterestedItems ? '...' : notInterestedItemsCount}
                                <ArrowRight className="h-4 w-4" />
                            </span>
                        </Link>
                    </Button>
                </CardContent>
            </Card>
        ),

        delete: (
            <Card className="border-destructive/30">
                <CardContent className="space-y-4">
                    <div className="space-y-1.5 text-sm">
                        <p className="font-medium">What gets deleted</p>
                        <ul className="list-disc pl-5 space-y-1 text-muted-foreground">
                            <li>Your profile, sign-in methods, and preferences</li>
                            <li>Your collections, including ones you've shared with others</li>
                            <li>Your watched and not-interested lists and recommendations</li>
                            <li>Your ratings, comments, and likes (replies to your comments go too)</li>
                            <li>Your notifications and push subscriptions</li>
                        </ul>
                        <p className="text-muted-foreground pt-1">
                            Titles you added to other people's collections stay in those collections.
                        </p>
                    </div>
                    <Dialog
                        open={isDeleteDialogOpen}
                        onOpenChange={(open) => {
                            if (deleteAccountMutation.isPending) return;
                            setIsDeleteDialogOpen(open);
                            if (!open) setDeleteConfirmEmail('');
                        }}
                    >
                        <DialogTrigger asChild>
                            <Button variant="destructive" className="w-full sm:w-auto">
                                <Trash2 className="h-4 w-4" />
                                Delete my account
                            </Button>
                        </DialogTrigger>
                        <DialogContent className="w-[90%] sm:max-w-[460px]">
                            <DialogHeader>
                                <DialogTitle>Delete your account?</DialogTitle>
                                <DialogDescription>
                                    This permanently deletes your account and signs you out everywhere.
                                </DialogDescription>
                            </DialogHeader>
                            <div className="space-y-2 text-sm">
                                <Label htmlFor="delete-account-confirm">
                                    Type <span className="font-semibold break-all">{user.email}</span> to confirm
                                </Label>
                                <Input
                                    id="delete-account-confirm"
                                    type="email"
                                    autoComplete="off"
                                    value={deleteConfirmEmail}
                                    onChange={(e) => setDeleteConfirmEmail(e.target.value)}
                                    disabled={deleteAccountMutation.isPending}
                                />
                            </div>
                            <DialogFooter>
                                <DialogClose asChild>
                                    <Button variant="outline" disabled={deleteAccountMutation.isPending}>Cancel</Button>
                                </DialogClose>
                                <Button
                                    variant="destructive"
                                    disabled={
                                        deleteAccountMutation.isPending ||
                                        deleteConfirmEmail.trim().toLowerCase() !== (user.email || '').toLowerCase()
                                    }
                                    onClick={() => deleteAccountMutation.mutate()}
                                >
                                    {deleteAccountMutation.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                                    Delete account permanently
                                </Button>
                            </DialogFooter>
                        </DialogContent>
                    </Dialog>
                </CardContent>
            </Card>
        ),
    };

    const section = PROFILE_SECTIONS.find((s) => s.id === activeSection) ?? PROFILE_SECTIONS[0];
    const showUnverifiedHint = user.emailVerified === false;

    const renderBetaBadge = (id: ProfileSectionId) => id === 'recommendations' && (
        <span className="text-xs font-medium bg-primary/10 text-primary px-2 py-0.5 rounded-full">
            Beta
        </span>
    );
    const renderUnverifiedDot = (id: ProfileSectionId) => id === 'security' && showUnverifiedHint && (
        <span className="h-2 w-2 shrink-0 rounded-full bg-primary" aria-label="Email unverified" />
    );

    return (
        <>
            <Navbar />
            <main className="container py-8 max-w-5xl mx-auto">
                <h1 className="page-title mb-6 md:mb-8">Profile</h1>

                {isMobile ? (
                    // Mobile: every section listed, one expanded at a time
                    <Accordion
                        type="single"
                        collapsible
                        value={openMobileSection ?? ''}
                        onValueChange={(value) => selectMobileSection(isProfileSectionId(value) ? value : null)}
                        className="space-y-6"
                    >
                        {PROFILE_SECTION_GROUPS.map((group) => (
                            <div key={group} className="space-y-2">
                                <p className="px-1 text-xs font-medium uppercase tracking-wider text-muted-foreground/80">
                                    {group}
                                </p>
                                <div className="rounded-lg border bg-card">
                                    {PROFILE_SECTIONS.filter((s) => s.group === group).map(({ id, label, description, icon: Icon }) => {
                                        const isDanger = id === 'delete';
                                        return (
                                            <AccordionItem key={id} value={id} className="scroll-mt-20" data-section={id}>
                                                <AccordionTrigger
                                                    className={cn(
                                                        'items-center px-4 text-base hover:no-underline',
                                                        isDanger && 'text-destructive',
                                                    )}
                                                >
                                                    <span className="flex flex-1 items-center gap-3">
                                                        <Icon className={cn('h-4 w-4 shrink-0', !isDanger && 'text-muted-foreground')} />
                                                        {label}
                                                        {renderBetaBadge(id)}
                                                        {renderUnverifiedDot(id)}
                                                    </span>
                                                </AccordionTrigger>
                                                <AccordionContent className="space-y-4 px-4">
                                                    <p className="text-sm text-muted-foreground">{description}</p>
                                                    {sectionContent[id]}
                                                </AccordionContent>
                                            </AccordionItem>
                                        );
                                    })}
                                </div>
                            </div>
                        ))}
                    </Accordion>
                ) : (
                    <div className="flex gap-10">
                        {/* Desktop: side nav */}
                        <aside className="w-56 shrink-0">
                            <nav aria-label="Profile sections" className="sticky top-24 space-y-6">
                                {PROFILE_SECTION_GROUPS.map((group) => (
                                    <div key={group} className="space-y-1">
                                        <p className="px-3 pb-1 text-xs font-medium uppercase tracking-wider text-muted-foreground/80">
                                            {group}
                                        </p>
                                        {PROFILE_SECTIONS.filter((s) => s.group === group).map(({ id, label, icon: Icon }) => {
                                            const isActive = id === activeSection;
                                            const isDanger = id === 'delete';
                                            return (
                                                <button
                                                    key={id}
                                                    type="button"
                                                    onClick={() => selectSection(id)}
                                                    aria-current={isActive ? 'page' : undefined}
                                                    className={cn(
                                                        'flex w-full items-center gap-2.5 rounded-md px-3 py-2 text-sm font-medium transition-colors',
                                                        isActive
                                                            ? isDanger ? 'bg-destructive/10 text-destructive' : 'bg-muted text-foreground'
                                                            : isDanger ? 'text-destructive/80 hover:bg-destructive/10 hover:text-destructive' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                                                    )}
                                                >
                                                    <Icon className="h-4 w-4 shrink-0" />
                                                    <span className="flex-1 text-left">{label}</span>
                                                    {renderUnverifiedDot(id)}
                                                </button>
                                            );
                                        })}
                                    </div>
                                ))}
                            </nav>
                        </aside>

                        {/* Active section */}
                        <section key={section.id} aria-labelledby="profile-section-title" className="flex-1 min-w-0 space-y-6 animate-stagger">
                            <div className="space-y-1">
                                <h2
                                    id="profile-section-title"
                                    className={cn('text-xl font-semibold flex items-center gap-2', section.id === 'delete' && 'text-destructive')}
                                >
                                    {section.title}
                                    {renderBetaBadge(section.id)}
                                </h2>
                                <p className="text-sm text-muted-foreground">{section.description}</p>
                            </div>
                            {sectionContent[section.id]}
                        </section>
                    </div>
                )}
            </main>
        </>
    );
};

export default Profile;
