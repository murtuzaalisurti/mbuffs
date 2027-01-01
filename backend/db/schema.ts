import { pgTable, index, uniqueIndex, foreignKey, unique, text, varchar, timestamp, boolean, primaryKey, pgSequence, integer, bigint, numeric, check, jsonb } from "drizzle-orm/pg-core"
import { sql } from "drizzle-orm"

export const migrationsIdSeq = pgSequence("_migrations_id_seq", { startWith: "1", increment: "1", minValue: "1", maxValue: "2147483647", cache: "1", cycle: false })

// ============================================================================
// USER TABLE (Better Auth compatible)
// Note: Foreign key to collections.id for recommendations_collection_id exists in DB
// but is omitted here to avoid circular reference issues. See relations.ts for the relationship.
// ============================================================================
export const user = pgTable("user", {
	id: text().primaryKey().notNull(),
	name: text().notNull(), // Better Auth required field
	email: text().notNull(),
	emailVerified: boolean("email_verified").default(false).notNull(),
	image: text(), // Better Auth field (profile picture)
	// Name fields
	firstName: text("first_name"),
	lastName: text("last_name"),
	// Legacy fields - keep for backward compatibility
	username: text(),
	avatarUrl: text("avatar_url"),
	hashedPassword: text("hashed_password"),
	role: text().default('user').notNull(),
	// Timestamps
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	// Custom fields
	recommendationsEnabled: boolean("recommendations_enabled").default(false),
	recommendationsCollectionId: text("recommendations_collection_id"),
	categoryRecommendationsEnabled: boolean("category_recommendations_enabled").default(true),
	showAdultItems: boolean("show_adult_items").default(false).notNull(),
	showRedditLabel: boolean("show_reddit_label").default(true).notNull(),
	showMovieCardInfo: boolean("show_movie_card_info").default(false).notNull(),
	// AI taste profile on the stats page (sends comments and ratings to Groq); on unless turned off
	tasteProfileEnabled: boolean("taste_profile_enabled").default(true).notNull(),
	// Account suspension (admin-managed). A non-null suspended_at blocks sign-in.
	// FK to user.id (ON DELETE SET NULL) exists in DB; omitted here like the other self-reference.
	suspendedAt: timestamp("suspended_at", { withTimezone: true, mode: 'string' }),
	suspensionReason: text("suspension_reason"),
	suspendedByUserId: text("suspended_by_user_id"),
}, (table) => [
	index("idx_user_email").using("btree", table.email.asc().nullsLast().op("text_ops")),
	unique("user_username_key").on(table.username),
	unique("user_email_key").on(table.email),
]);

// ============================================================================
// SESSION TABLE (Better Auth compatible)
// ============================================================================
export const session = pgTable("session", {
	id: text().primaryKey().notNull(),
	userId: text("user_id").notNull(),
	token: text().notNull(),
	expiresAt: timestamp("expires_at", { withTimezone: true, mode: 'string' }).notNull(),
	ipAddress: text("ip_address"),
	userAgent: text("user_agent"),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	foreignKey({
		columns: [table.userId],
		foreignColumns: [user.id],
		name: "session_user_id_fkey"
	}).onDelete("cascade"),
	unique("session_token_unique").on(table.token),
]);

// ============================================================================
// ACCOUNT TABLE (Better Auth - replaces oauth_account)
// ============================================================================
export const account = pgTable("account", {
	id: text().primaryKey().notNull(),
	userId: text("user_id").notNull(),
	accountId: text("account_id").notNull(),
	providerId: text("provider_id").notNull(),
	accessToken: text("access_token"),
	refreshToken: text("refresh_token"),
	accessTokenExpiresAt: timestamp("access_token_expires_at", { withTimezone: true, mode: 'string' }),
	refreshTokenExpiresAt: timestamp("refresh_token_expires_at", { withTimezone: true, mode: 'string' }),
	scope: text(),
	idToken: text("id_token"),
	password: text(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	foreignKey({
		columns: [table.userId],
		foreignColumns: [user.id],
		name: "account_user_id_fkey"
	}).onDelete("cascade"),
	index("idx_account_user_id").using("btree", table.userId.asc().nullsLast().op("text_ops")),
]);

// ============================================================================
// VERIFICATION TABLE (Better Auth - for email verification, password reset, etc.)
// ============================================================================
export const verification = pgTable("verification", {
	id: text().primaryKey().notNull(),
	identifier: text().notNull(),
	value: text().notNull(),
	expiresAt: timestamp("expires_at", { withTimezone: true, mode: 'string' }).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
	index("idx_verification_identifier").using("btree", table.identifier.asc().nullsLast().op("text_ops")),
]);

// ============================================================================
// RATE LIMIT TABLE (Better Auth - rateLimit.storage: "database")
// One row per client IP + auth path, shared by every serverless instance.
// ============================================================================
export const rateLimit = pgTable("rate_limit", {
	id: text().primaryKey().notNull(),
	key: text().notNull(), // "<ip>|<path>"
	count: integer().notNull(),
	lastRequest: bigint("last_request", { mode: "number" }).notNull(), // epoch ms
}, (table) => [
	unique("rate_limit_key_unique").on(table.key),
	index("idx_rate_limit_last_request").using("btree", table.lastRequest.asc().nullsLast()),
]);

// ============================================================================
// LEGACY: OAUTH ACCOUNT TABLE (kept for migration purposes)
// ============================================================================
export const oauthAccount = pgTable("oauth_account", {
	providerId: text("provider_id").notNull(),
	providerUserId: text("provider_user_id").notNull(),
	userId: text("user_id").notNull(),
}, (table) => [
	foreignKey({
		columns: [table.userId],
		foreignColumns: [user.id],
		name: "oauth_account_user_id_fkey"
	}).onDelete("cascade"),
	primaryKey({ columns: [table.providerId, table.providerUserId], name: "oauth_account_pkey" }),
]);

// ============================================================================
// COLLECTIONS TABLE
// ============================================================================
export const collections = pgTable("collections", {
	id: text().primaryKey().notNull(),
	name: varchar({ length: 255 }).notNull(),
	description: text(),
	isPublic: boolean("is_public").default(false).notNull(),
	ownerId: text("owner_id").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`),
	shareableId: text("shareable_id"),
	isSystem: boolean("is_system").default(false).notNull(),
	// The user's watchlist: the internal one (also is_system) or a collection they marked
	isWatchlist: boolean("is_watchlist").default(false).notNull(),
}, (table) => [
	index("collections_owner_id_idx").using("btree", table.ownerId.asc().nullsLast().op("text_ops")),
	index("idx_collections_owner_id").using("btree", table.ownerId.asc().nullsLast().op("text_ops")),
	uniqueIndex("collections_system_name_per_owner").on(table.ownerId, table.name).where(sql`is_system = true`),
	uniqueIndex("collections_one_watchlist_per_owner").on(table.ownerId).where(sql`is_watchlist = true`),
	foreignKey({
		columns: [table.ownerId],
		foreignColumns: [user.id],
		name: "collections_owner_id_fkey"
	}).onDelete("cascade"),
	unique("collections_shareable_id_key").on(table.shareableId),
]);

// ============================================================================
// COLLECTION COLLABORATORS TABLE
// ============================================================================
export const collectionCollaborators = pgTable("collection_collaborators", {
	id: text().primaryKey().notNull(),
	collectionId: text("collection_id").notNull(),
	userId: text("user_id").notNull(),
	permission: text().default('view').notNull(),
	addedAt: timestamp("added_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
	index("collection_collaborators_collection_id_idx").using("btree", table.collectionId.asc().nullsLast().op("text_ops")),
	index("collection_collaborators_user_id_idx").using("btree", table.userId.asc().nullsLast().op("text_ops")),
	index("idx_collection_collaborators_collection_id").using("btree", table.collectionId.asc().nullsLast().op("text_ops")),
	index("idx_collection_collaborators_user_id").using("btree", table.userId.asc().nullsLast().op("text_ops")),
	foreignKey({
		columns: [table.collectionId],
		foreignColumns: [collections.id],
		name: "collection_collaborators_collection_id_fkey"
	}).onDelete("cascade"),
	foreignKey({
		columns: [table.userId],
		foreignColumns: [user.id],
		name: "collection_collaborators_user_id_fkey"
	}).onDelete("cascade"),
	unique("collection_collaborators_collection_id_user_id_key").on(table.collectionId, table.userId),
]);

// ============================================================================
// COLLECTION MOVIES TABLE
// ============================================================================
export const collectionMovies = pgTable("collection_movies", {
	id: text().primaryKey().notNull(),
	collectionId: text("collection_id").notNull(),
	movieId: varchar("movie_id").notNull(),
	addedByUserId: text("added_by_user_id"),
	addedAt: timestamp("added_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`),
	isMovie: boolean("is_movie"),
}, (table) => [
	index("collection_movies_collection_id_idx").using("btree", table.collectionId.asc().nullsLast().op("text_ops")),
	index("idx_collection_movies_collection_id").using("btree", table.collectionId.asc().nullsLast().op("text_ops")),
	index("idx_collection_movies_movie_id").using("btree", table.movieId.asc().nullsLast().op("text_ops")),
	foreignKey({
		columns: [table.addedByUserId],
		foreignColumns: [user.id],
		name: "collection_movies_added_by_user_id_fkey"
	}).onDelete("set null"),
	foreignKey({
		columns: [table.collectionId],
		foreignColumns: [collections.id],
		name: "collection_movies_collection_id_fkey"
	}).onDelete("cascade"),
	unique("collection_movies_collection_id_movie_id_key").on(table.collectionId, table.movieId),
]);

// ============================================================================
// USER RECOMMENDATION COLLECTIONS TABLE (Junction table for multiple recommendation sources)
// ============================================================================
export const userRecommendationCollections = pgTable("user_recommendation_collections", {
	id: text().primaryKey().notNull(),
	userId: text("user_id").notNull(),
	collectionId: text("collection_id").notNull(),
	addedAt: timestamp("added_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
	index("idx_user_recommendation_collections_user_id").using("btree", table.userId.asc().nullsLast().op("text_ops")),
	index("idx_user_recommendation_collections_collection_id").using("btree", table.collectionId.asc().nullsLast().op("text_ops")),
	foreignKey({
		columns: [table.userId],
		foreignColumns: [user.id],
		name: "user_recommendation_collections_user_id_fkey"
	}).onDelete("cascade"),
	foreignKey({
		columns: [table.collectionId],
		foreignColumns: [collections.id],
		name: "user_recommendation_collections_collection_id_fkey"
	}).onDelete("cascade"),
	unique("user_recommendation_collections_user_collection_key").on(table.userId, table.collectionId),
]);

// ============================================================================
// RECOMMENDATION CACHE TABLE
// ============================================================================
export const recommendationCache = pgTable("recommendation_cache", {
	id: text().primaryKey().notNull(),
	userId: text("user_id").notNull(),
	cacheKey: text("cache_key").notNull(),
	slot: text().default('active').notNull(),
	endpoint: text().default('unknown').notNull(),
	payloadJson: text("payload_json").notNull(),
	cacheVersion: text("cache_version").default('v1').notNull(),
	expiresAt: timestamp("expires_at", { withTimezone: true, mode: 'string' }).notNull(),
	generationStartedAt: timestamp("generation_started_at", { withTimezone: true, mode: 'string' }),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	index("idx_recommendation_cache_user_id").using("btree", table.userId.asc().nullsLast().op("text_ops")),
	unique("recommendation_cache_user_cache_key").on(table.userId, table.cacheKey, table.slot),
	foreignKey({
		columns: [table.userId],
		foreignColumns: [user.id],
		name: "recommendation_cache_user_id_fkey"
	}).onDelete("cascade"),
]);

// ============================================================================
// PARENTAL GUIDANCE TABLE (scraped from IMDB)
// ============================================================================
export const parentalGuidance = pgTable("parental_guidance", {
	id: text().primaryKey().notNull(),
	imdbId: text("imdb_id").notNull(),
	tmdbId: text("tmdb_id").notNull(),
	mediaType: text("media_type").notNull(), // 'movie' or 'tv'
	// Severity levels: 'none', 'mild', 'moderate', 'severe'
	nudity: text(),
	violence: text(),
	profanity: text(),
	alcohol: text(),
	frightening: text(),
	// Detailed descriptions for each category
	nudityDescription: text("nudity_description"),
	violenceDescription: text("violence_description"),
	profanityDescription: text("profanity_description"),
	alcoholDescription: text("alcohol_description"),
	frighteningDescription: text("frightening_description"),
	// Metadata
	scrapedAt: timestamp("scraped_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
	index("idx_parental_guidance_imdb_id").using("btree", table.imdbId.asc().nullsLast().op("text_ops")),
	index("idx_parental_guidance_tmdb_id").using("btree", table.tmdbId.asc().nullsLast().op("text_ops")),
	unique("parental_guidance_imdb_id_key").on(table.imdbId),
	unique("parental_guidance_tmdb_id_media_type_key").on(table.tmdbId, table.mediaType),
]);

// ============================================================================
// SCRAPE METADATA TABLE (tracks last scrape time)
// ============================================================================
export const scrapeMetadata = pgTable("scrape_metadata", {
	id: text().primaryKey().notNull(),
	scrapeType: text("scrape_type").notNull(), // e.g., 'parental_guidance'
	lastScrapedAt: timestamp("last_scraped_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`),
	itemsScraped: text("items_scraped"), // JSON array of scraped items
}, (table) => [
	unique("scrape_metadata_type_key").on(table.scrapeType),
]);

// ============================================================================
// REDDIT RECOMMENDATIONS TABLE (scraped from Reddit)
// ============================================================================
export const redditRecommendations = pgTable("reddit_recommendations", {
	id: text().primaryKey().notNull(),
	title: text().notNull(), // TMDB canonical title
	tmdbId: text("tmdb_id"), // Matched TMDB ID (null if not found)
	releaseYear: integer("release_year"), // TMDB canonical release year for disambiguation
	mediaType: text("media_type").notNull().default('movie'), // 'movie' or 'tv'
	subreddit: text().notNull(), // Source subreddit
	postId: text("post_id").notNull(), // Reddit post ID
	postTitle: text("post_title"), // Reddit post title
	mentionCount: integer("mention_count").default(1).notNull(), // How many times mentioned
	totalScore: integer("total_score").default(0).notNull(), // Sum of upvotes
	sentiment: text(), // 'positive', 'neutral', 'negative'
	genres: text(), // JSON array of extracted genre keywords
	scrapedAt: timestamp("scraped_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
	index("idx_reddit_recommendations_tmdb_id").using("btree", table.tmdbId.asc().nullsLast().op("text_ops")),
	index("idx_reddit_recommendations_media_type").using("btree", table.mediaType.asc().nullsLast().op("text_ops")),
	index("idx_reddit_recommendations_subreddit").using("btree", table.subreddit.asc().nullsLast().op("text_ops")),
	unique("reddit_recommendations_tmdb_id_key").on(table.tmdbId),
]);

// ============================================================================
// ADMIN CURATED ITEMS TABLE (shared list of items injected into recommendations)
// ============================================================================
export const adminCuratedItems = pgTable("admin_curated_items", {
	id: text().primaryKey().notNull(),
	tmdbId: text("tmdb_id").notNull(),
	mediaType: text("media_type").notNull(),
	title: text().notNull(),
	posterPath: text("poster_path"),
	addedByUserId: text("added_by_user_id"),
	addedAt: timestamp("added_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
	index("idx_admin_curated_items_tmdb_id").using("btree", table.tmdbId.asc().nullsLast().op("text_ops")),
	foreignKey({
		columns: [table.addedByUserId],
		foreignColumns: [user.id],
		name: "admin_curated_items_added_by_user_id_fkey"
	}).onDelete("set null"),
	unique("admin_curated_items_tmdb_id_media_type_key").on(table.tmdbId, table.mediaType),
	check("admin_curated_items_media_type_check", sql`${table.mediaType} IN ('movie', 'tv')`),
]);

// ============================================================================
// HOMEPAGE COLLAGE ITEMS TABLE (admin-managed list for the homepage poster collage)
// ============================================================================
export const homepageCollageItems = pgTable("homepage_collage_items", {
	id: text().primaryKey().notNull(),
	tmdbId: text("tmdb_id").notNull(),
	mediaType: text("media_type").notNull(),
	title: text().notNull(),
	posterPath: text("poster_path"),
	addedByUserId: text("added_by_user_id"),
	addedAt: timestamp("added_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
	index("idx_homepage_collage_items_tmdb_id").using("btree", table.tmdbId.asc().nullsLast().op("text_ops")),
	foreignKey({
		columns: [table.addedByUserId],
		foreignColumns: [user.id],
		name: "homepage_collage_items_added_by_user_id_fkey"
	}).onDelete("set null"),
	unique("homepage_collage_items_tmdb_id_media_type_key").on(table.tmdbId, table.mediaType),
	check("homepage_collage_items_media_type_check", sql`${table.mediaType} IN ('movie', 'tv')`),
]);

// ============================================================================
// MEDIA RATINGS TABLE
// Canonical media identity: (media_type, tmdb_id)
// ============================================================================
export const mediaRatings = pgTable("media_ratings", {
	id: text().primaryKey().notNull(),
	userId: text("user_id").notNull(),
	mediaType: text("media_type").notNull(), // 'movie' | 'tv'
	tmdbId: integer("tmdb_id").notNull(),
	// NULL = show-level (overall) rating; 0 = TMDB specials; 1..N = season number
	seasonNumber: integer("season_number"),
	rating: integer().notNull(), // 1..10
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	foreignKey({
		columns: [table.userId],
		foreignColumns: [user.id],
		name: "media_ratings_user_id_fkey"
	}).onDelete("cascade"),
	index("idx_media_ratings_media").using("btree", table.mediaType.asc().nullsLast().op("text_ops"), table.tmdbId.asc().nullsLast()),
	index("idx_media_ratings_media_season").using("btree", table.mediaType.asc().nullsLast().op("text_ops"), table.tmdbId.asc().nullsLast(), table.seasonNumber.asc().nullsLast()),
	index("idx_media_ratings_user_id").using("btree", table.userId.asc().nullsLast().op("text_ops")),
	uniqueIndex("media_ratings_user_media_overall_unique").on(table.userId, table.mediaType, table.tmdbId).where(sql`season_number IS NULL`),
	uniqueIndex("media_ratings_user_media_season_unique").on(table.userId, table.mediaType, table.tmdbId, table.seasonNumber).where(sql`season_number IS NOT NULL`),
	check("media_ratings_media_type_check", sql`${table.mediaType} IN ('movie', 'tv')`),
	check("media_ratings_rating_check", sql`${table.rating} >= 1 AND ${table.rating} <= 10`),
	check("media_ratings_season_number_check", sql`${table.seasonNumber} IS NULL OR (${table.seasonNumber} >= 0 AND ${table.seasonNumber} <= 500)`),
]);

// ============================================================================
// MEDIA COMMENTS TABLE
// Threaded comments (single reply level). Soft-delete ready.
// ============================================================================
export const mediaComments = pgTable("media_comments", {
	id: text().primaryKey().notNull(),
	userId: text("user_id").notNull(),
	mediaType: text("media_type").notNull(), // 'movie' | 'tv'
	tmdbId: integer("tmdb_id").notNull(),
	parentCommentId: text("parent_comment_id"),
	replyToCommentId: text("reply_to_comment_id"),
	comment: text().notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	deletedAt: timestamp("deleted_at", { withTimezone: true, mode: 'string' }),
	deletedByUserId: text("deleted_by_user_id"),
	deletionReason: text("deletion_reason"),
}, (table) => [
	foreignKey({
		columns: [table.userId],
		foreignColumns: [user.id],
		name: "media_comments_user_id_fkey"
	}).onDelete("cascade"),
	foreignKey({
		columns: [table.parentCommentId],
		foreignColumns: [table.id],
		name: "media_comments_parent_comment_id_fkey"
	}).onDelete("cascade"),
	foreignKey({
		columns: [table.replyToCommentId],
		foreignColumns: [table.id],
		name: "media_comments_reply_to_comment_id_fkey"
	}).onDelete("set null"),
	foreignKey({
		columns: [table.deletedByUserId],
		foreignColumns: [user.id],
		name: "media_comments_deleted_by_user_id_fkey"
	}).onDelete("set null"),
	index("idx_media_comments_media_created_desc").using("btree", table.mediaType.asc().nullsLast().op("text_ops"), table.tmdbId.asc().nullsLast(), table.createdAt.desc().nullsLast(), table.id.desc().nullsLast().op("text_ops")),
	index("idx_media_comments_parent_comment_id").using("btree", table.parentCommentId.asc().nullsLast().op("text_ops")),
	index("idx_media_comments_reply_to_comment_id").using("btree", table.replyToCommentId.asc().nullsLast().op("text_ops")),
	index("idx_media_comments_user_id").using("btree", table.userId.asc().nullsLast().op("text_ops")),
	index("idx_media_comments_deleted_at").using("btree", table.deletedAt.asc().nullsLast()),
	check("media_comments_media_type_check", sql`${table.mediaType} IN ('movie', 'tv')`),
	check("media_comments_comment_length_check", sql`char_length(btrim(${table.comment})) BETWEEN 1 AND 2000`),
	check("media_comments_parent_not_self_check", sql`${table.parentCommentId} IS NULL OR ${table.parentCommentId} <> ${table.id}`),
]);

// ============================================================================
// MEDIA COMMENT LIKES TABLE
// ============================================================================
// ============================================================================
// NOTIFICATIONS TABLE
// ============================================================================
export const notifications = pgTable("notifications", {
	id: text().primaryKey().notNull(),
	recipientId: text("recipient_id").notNull(),
	senderId: text("sender_id"),
	type: text().notNull(),
	payload: text().notNull(),
	isRead: boolean("is_read").default(false).notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
	readAt: timestamp("read_at", { withTimezone: true, mode: 'string' }),
}, (table) => [
	index("idx_notifications_recipient_id").using("btree", table.recipientId.asc().nullsLast().op("text_ops")),
	index("idx_notifications_created_at").using("btree", table.createdAt.desc().nullsLast()),
	foreignKey({
		columns: [table.recipientId],
		foreignColumns: [user.id],
		name: "notifications_recipient_id_fkey"
	}).onDelete("cascade"),
	foreignKey({
		columns: [table.senderId],
		foreignColumns: [user.id],
		name: "notifications_sender_id_fkey"
	}).onDelete("set null"),
]);

// ============================================================================
// PUSH SUBSCRIPTIONS TABLE
// ============================================================================
export const pushSubscriptions = pgTable("push_subscriptions", {
	id: text().primaryKey().notNull(),
	userId: text("user_id").notNull(),
	endpoint: text().notNull(),
	p256dh: text().notNull(),
	auth: text().notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	index("idx_push_subscriptions_user_id").using("btree", table.userId.asc().nullsLast().op("text_ops")),
	foreignKey({
		columns: [table.userId],
		foreignColumns: [user.id],
		name: "push_subscriptions_user_id_fkey"
	}).onDelete("cascade"),
	unique("push_subscriptions_endpoint_key").on(table.endpoint),
]);

// ============================================================================
// MEDIA COMMENT LIKES TABLE
// ============================================================================
export const mediaCommentLikes = pgTable("media_comment_likes", {
	id: text().primaryKey().notNull(),
	commentId: text("comment_id").notNull(),
	userId: text("user_id").notNull(),
	createdAt: timestamp("created_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	foreignKey({
		columns: [table.commentId],
		foreignColumns: [mediaComments.id],
		name: "media_comment_likes_comment_id_fkey"
	}).onDelete("cascade"),
	foreignKey({
		columns: [table.userId],
		foreignColumns: [user.id],
		name: "media_comment_likes_user_id_fkey"
	}).onDelete("cascade"),
	index("idx_media_comment_likes_comment_id").using("btree", table.commentId.asc().nullsLast().op("text_ops")),
	index("idx_media_comment_likes_user_id").using("btree", table.userId.asc().nullsLast().op("text_ops")),
	unique("media_comment_likes_comment_user_unique").on(table.commentId, table.userId),
]);

// ============================================================================
// OMDB RATINGS TABLE (fetched from OMDB API)
// ============================================================================
export const omdbRatings = pgTable("omdb_ratings", {
	id: text().primaryKey().notNull(),
	tmdbId: text("tmdb_id").notNull(),
	mediaType: text("media_type").notNull(),
	imdbId: text("imdb_id"),
	title: text(),
	year: text(),
	imdbRating: numeric("imdb_rating", { precision: 3, scale: 1 }),
	imdbVotes: text("imdb_votes"),
	rottenTomatoesRating: integer("rotten_tomatoes_rating"),
	metacriticRating: integer("metacritic_rating"),
	scrapedAt: timestamp("scraped_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`),
	updatedAt: timestamp("updated_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`),
}, (table) => [
	index("idx_omdb_ratings_tmdb_id").using("btree", table.tmdbId.asc().nullsLast().op("text_ops")),
	index("idx_omdb_ratings_imdb_id").using("btree", table.imdbId.asc().nullsLast().op("text_ops")),
	unique("omdb_ratings_tmdb_id_media_type_key").on(table.tmdbId, table.mediaType),
]);

// ============================================================================
// MEDIA METADATA TABLE
// Shared TMDB metadata cache used by viewing stats (one row per title).
// ============================================================================
export const mediaMetadata = pgTable("media_metadata", {
	mediaType: text("media_type").notNull(),
	tmdbId: integer("tmdb_id").notNull(),
	title: text(),
	posterPath: text("poster_path"),
	releaseYear: integer("release_year"),
	runtimeMinutes: integer("runtime_minutes"),
	genres: jsonb().default([]).notNull(),
	directors: jsonb().default([]).notNull(),
	topCast: jsonb("top_cast").default([]).notNull(),
	originalLanguage: text("original_language"),
	originCountries: jsonb("origin_countries").default([]).notNull(),
	voteCount: integer("vote_count"),
	voteAverage: numeric("vote_average", { precision: 3, scale: 1 }),
	popularity: numeric({ precision: 10, scale: 3 }),
	fetchedAt: timestamp("fetched_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	primaryKey({ columns: [table.mediaType, table.tmdbId], name: "media_metadata_pkey" }),
	check("media_metadata_media_type_check", sql`${table.mediaType} IN ('movie', 'tv')`),
]);

// ============================================================================
// USER TASTE PROFILES TABLE
// AI-written summary of a user's comments, cached per period ('all' or a year).
// ============================================================================
export const userTasteProfiles = pgTable("user_taste_profiles", {
	userId: text("user_id").notNull(),
	period: text().notNull(),
	summary: text().notNull(),
	commentCount: integer("comment_count").notNull(),
	fingerprint: text().notNull(),
	model: text().notNull(),
	generatedAt: timestamp("generated_at", { withTimezone: true, mode: 'string' }).default(sql`CURRENT_TIMESTAMP`).notNull(),
}, (table) => [
	primaryKey({ columns: [table.userId, table.period], name: "user_taste_profiles_pkey" }),
	foreignKey({
		columns: [table.userId],
		foreignColumns: [user.id],
		name: "user_taste_profiles_user_id_fkey"
	}).onDelete("cascade"),
]);
