import express, { RequestHandler } from 'express'; // Import RequestHandler
import {
    getUserCollections,
    getMediaCollectionMembership,
    getCollectionById,
    createCollection,
    updateCollection,
    deleteCollection,
    addMovieToCollection,
    removeMovieFromCollection,
    bulkItemAction,
     addCollaborator,
     updateCollaboratorPermission,
    removeCollaborator,
    getWatchedItems,
    getWatchedStatus,
    getWatchedStatusBatch,
    toggleWatchedStatus,
    getNotInterestedItems,
    getNotInterestedStatus,
    getNotInterestedStatusBatch,
    toggleNotInterestedStatus
} from '../controllers/collectionController.js';
import {
    getWatchlistHandler,
    addToWatchlist,
    removeFromWatchlist,
    markAsWatchlist,
    unmarkAsWatchlist,
} from '../controllers/watchlistController.js';
import { requireAuth } from '../middleware/authMiddleware.js';
import {
    requireCollectionPermission,
    requireCollectionOwner,
    requireCollectionOwnerOrSelf,
} from '../middleware/collectionAuthMiddleware.js';
// Removed asyncHandler import

const router = express.Router();

// Cast middleware and controller functions to RequestHandler
router.get('/', requireAuth as RequestHandler, getUserCollections as RequestHandler);
router.post('/', requireAuth as RequestHandler, createCollection as RequestHandler);

// Which of the user's collections contain a media item (movie id, or "<id>tv")
router.get('/membership/:mediaId', requireAuth as RequestHandler, getMediaCollectionMembership as RequestHandler);

// Watchlist. Registered before '/:collectionId' so '/watchlist' isn't read as a collection id.
router.get('/watchlist', requireAuth as RequestHandler, getWatchlistHandler as RequestHandler);
router.post('/watchlist/items/:mediaId', requireAuth as RequestHandler, addToWatchlist as RequestHandler);
router.delete('/watchlist/items/:mediaId', requireAuth as RequestHandler, removeFromWatchlist as RequestHandler);
router.put(
    '/:collectionId/watchlist',
    requireAuth as RequestHandler,
    requireCollectionOwner('Forbidden: Only the owner can make this collection their watchlist') as RequestHandler,
    markAsWatchlist as RequestHandler
);
router.delete(
    '/:collectionId/watchlist',
    requireAuth as RequestHandler,
    requireCollectionOwner('Forbidden: Only the owner can change this collection') as RequestHandler,
    unmarkAsWatchlist as RequestHandler
);

router.get(
    '/:collectionId',
    requireCollectionPermission('view') as RequestHandler, // Cast returned handler
    getCollectionById as RequestHandler         
);

// Collection settings (name, description, visibility) are owner-only, matching
// the UI, which only offers Edit/Delete to the owner.
router.put(
    '/:collectionId',
    requireAuth as RequestHandler,
    requireCollectionOwner('Forbidden: Only the collection owner can edit this collection') as RequestHandler,
    updateCollection as RequestHandler
);

router.delete(
    '/:collectionId',
    requireAuth as RequestHandler,
    requireCollectionOwner('Forbidden: Only the owner can delete this collection') as RequestHandler,
    deleteCollection as RequestHandler
);

router.post(
    '/:collectionId/movies',
    requireAuth as RequestHandler,
    requireCollectionPermission('edit') as RequestHandler,
    addMovieToCollection as RequestHandler
);

router.delete(
    '/:collectionId/movies/:movieId',
    requireAuth as RequestHandler,
    requireCollectionPermission('edit') as RequestHandler,
    removeMovieFromCollection as RequestHandler
);

router.post(
    '/:collectionId/movies/bulk',
    requireAuth as RequestHandler,
    bulkItemAction as RequestHandler
);

router.post(
    '/:collectionId/collaborators',
    requireAuth as RequestHandler,
    requireCollectionOwner() as RequestHandler,
    addCollaborator as RequestHandler
);

router.put(
    '/:collectionId/collaborators/:userId',
    requireAuth as RequestHandler,
    requireCollectionOwner() as RequestHandler,
    updateCollaboratorPermission as RequestHandler
);

router.delete(
    '/:collectionId/collaborators/:userId',
    requireAuth as RequestHandler,
    requireCollectionOwnerOrSelf() as RequestHandler,
    removeCollaborator as RequestHandler
);

// Watched status routes (system collection)
router.get('/watched/items', requireAuth as RequestHandler, getWatchedItems as RequestHandler);
router.get('/watched/:mediaId', requireAuth as RequestHandler, getWatchedStatus as RequestHandler);
router.post('/watched/batch', requireAuth as RequestHandler, getWatchedStatusBatch as RequestHandler);
router.post('/watched/:mediaId/toggle', requireAuth as RequestHandler, toggleWatchedStatus as RequestHandler);

// Not interested routes (system collection)
router.get('/not-interested/items', requireAuth as RequestHandler, getNotInterestedItems as RequestHandler);
router.get('/not-interested/:mediaId', requireAuth as RequestHandler, getNotInterestedStatus as RequestHandler);
router.post('/not-interested/batch', requireAuth as RequestHandler, getNotInterestedStatusBatch as RequestHandler);
router.post('/not-interested/:mediaId/toggle', requireAuth as RequestHandler, toggleNotInterestedStatus as RequestHandler);

export default router;
