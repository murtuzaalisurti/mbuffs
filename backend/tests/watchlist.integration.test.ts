import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import request from 'supertest';
import app from '../api/index.js';
import { sql } from '../lib/db.js';
import { generateId } from '../lib/utils.js';

const frontendOrigin = process.env.FRONTEND_URL || 'http://localhost:8080';
const suffix = `${Date.now()}_${Math.floor(Math.random() * 10000)}`;

type TestUser = { id: string; email: string; name: string; role: string };

const makeUser = (label: string): TestUser => ({
    id: `wl_${label}_${suffix}`,
    email: `wl_${label}_${suffix}@example.com`,
    name: `Watchlist ${label}`,
    role: 'user',
});

const users = {
    fresh: makeUser('fresh'),
    racer: makeUser('racer'),
    marker: makeUser('marker'),
    collaborator: makeUser('collab'),
    stranger: makeUser('stranger'),
    bulk: makeUser('bulk'),
    reader: makeUser('reader'),
    rewatcher: makeUser('rewatch'),
    rewatchCollab: makeUser('rwcollab'),
    sourcer: makeUser('sourcer'),
};

const authed = (req: request.Test, user: TestUser) =>
    req.set('x-test-user-id', user.id).set('x-test-user-role', user.role).set('Origin', frontendOrigin);

const createCollection = async (ownerId: string, name: string) => {
    const id = generateId(21);
    await sql`
        INSERT INTO collections (id, name, description, owner_id, is_public, shareable_id, is_system)
        VALUES (${id}, ${name}, 'test', ${ownerId}, false, ${generateId(12)}, false)
    `;
    return id;
};

const addItem = async (collectionId: string, movieId: string, userId: string, addedAt?: string) => {
    await sql`
        INSERT INTO collection_movies (id, collection_id, movie_id, added_by_user_id, added_at)
        VALUES (${generateId(21)}, ${collectionId}, ${movieId}, ${userId}, COALESCE(${addedAt ?? null}::timestamptz, CURRENT_TIMESTAMP))
    `;
};

const watchlistRows = async (userId: string) =>
    await sql`
        SELECT id, name, is_system FROM collections
        WHERE owner_id = ${userId} AND is_watchlist = true
    ` as Array<{ id: string; name: string; is_system: boolean }>;

const itemsOf = async (collectionId: string) =>
    await sql`
        SELECT movie_id, added_at FROM collection_movies
        WHERE collection_id = ${collectionId} ORDER BY movie_id
    ` as Array<{ movie_id: string; added_at: string }>;

const addToWatchlist = (user: TestUser, mediaId: string) =>
    authed(request(app).post(`/api/collections/watchlist/items/${mediaId}`).send({}), user);

const mark = (user: TestUser, collectionId: string, confirmMerge?: boolean) =>
    authed(
        request(app)
            .put(`/api/collections/${collectionId}/watchlist`)
            .send(confirmMerge === undefined ? {} : { confirmMerge }),
        user,
    );

beforeAll(async () => {
    for (const user of Object.values(users)) {
        await sql`
            INSERT INTO "user" (id, name, email, email_verified, role)
            VALUES (${user.id}, ${user.name}, ${user.email}, true, ${user.role})
        `;
    }
});

afterAll(async () => {
    // Collections cascade from their owner, and their items and collaborators from them
    const ids = Object.values(users).map((u) => u.id);
    await sql`DELETE FROM "user" WHERE id = ANY(${ids}::text[])`;
});

describe('internal watchlist', () => {
    test('concurrent first adds create exactly one watchlist', async () => {
        const responses = await Promise.all(
            ['300001', '300002', '300003', '300004', '300005'].map((id) => addToWatchlist(users.fresh, id)),
        );
        for (const res of responses) expect(res.status).toBe(200);

        const rows = await watchlistRows(users.fresh.id);
        expect(rows).toHaveLength(1);
        expect(rows[0].is_system).toBe(true);
        expect(await itemsOf(rows[0].id)).toHaveLength(5);
    });

    test('add and remove are idempotent', async () => {
        const first = await addToWatchlist(users.fresh, '300010');
        const second = await addToWatchlist(users.fresh, '300010');
        expect(first.body.added).toBe(true);
        expect(second.body.added).toBe(false);

        const remove = () =>
            authed(request(app).delete('/api/collections/watchlist/items/300010'), users.fresh);
        expect((await remove()).status).toBe(204);
        expect((await remove()).status).toBe(204);
    });

    test('GET /watchlist returns the watchlist, not a collection lookup', async () => {
        const res = await authed(request(app).get('/api/collections/watchlist'), users.fresh);
        expect(res.status).toBe(200);
        expect(res.body.watchlist.isInternal).toBe(true);
        expect(res.body.items).toHaveLength(5);
    });

    test('the internal watchlist is hidden from the collections list', async () => {
        const res = await authed(request(app).get('/api/collections'), users.fresh);
        expect(res.status).toBe(200);
        expect(res.body.collections).toHaveLength(0);
    });

    test('membership reports the internal watchlist', async () => {
        const res = await authed(request(app).get('/api/collections/membership/300001'), users.fresh);
        expect(res.status).toBe(200);
        expect(res.body.watchlist.hasMedia).toBe(true);
    });
});

describe('system collection races', () => {
    test('concurrent watched toggles create one watched collection', async () => {
        await Promise.all(
            ['310001', '310002', '310003', '310004', '310005'].map((id) =>
                authed(request(app).post(`/api/collections/watched/${id}/toggle`), users.racer),
            ),
        );
        const rows = await sql`
            SELECT id FROM collections WHERE owner_id = ${users.racer.id} AND is_system AND name = '__watched__'
        `;
        expect(rows).toHaveLength(1);
    });

    test('concurrent not-interested toggles create one not-interested collection', async () => {
        await Promise.all(
            ['310011', '310012', '310013'].map((id) =>
                authed(request(app).post(`/api/collections/not-interested/${id}/toggle`), users.racer),
            ),
        );
        const rows = await sql`
            SELECT id FROM collections WHERE owner_id = ${users.racer.id} AND is_system AND name = '__not_interested__'
        `;
        expect(rows).toHaveLength(1);
    });
});

describe('marking a collection as watchlist', () => {
    let collectionA: string;
    let collectionB: string;

    beforeAll(async () => {
        collectionA = await createCollection(users.marker.id, 'To watch');
        collectionB = await createCollection(users.marker.id, 'Later');
        await addItem(collectionA, '320001', users.marker.id, '2026-06-01T00:00:00Z');
        await addItem(collectionA, '320099', users.marker.id);
        await sql`
            INSERT INTO collection_collaborators (id, collection_id, user_id, permission)
            VALUES (${generateId(21)}, ${collectionA}, ${users.collaborator.id}, 'edit')
        `;
    });

    test('needs confirmation when the internal watchlist has items', async () => {
        await addToWatchlist(users.marker, '320001'); // also in A, newer
        await addToWatchlist(users.marker, '320002');
        await addToWatchlist(users.marker, '320003');
        // Make the internal copy of 320001 older than A's, so the merge must keep it
        await sql`
            UPDATE collection_movies SET added_at = '2026-01-01T00:00:00Z'
            WHERE movie_id = '320001'
              AND collection_id IN (SELECT id FROM collections WHERE owner_id = ${users.marker.id} AND is_system AND is_watchlist)
        `;

        const res = await mark(users.marker, collectionA);
        expect(res.status).toBe(409);
        expect(res.body).toEqual({ requiresMerge: true, itemCount: 3 });

        const rows = await watchlistRows(users.marker.id);
        expect(rows).toHaveLength(1);
        expect(rows[0].is_system).toBe(true);
    });

    test('with confirmation, merges, keeps the earliest added_at and deletes the internal watchlist', async () => {
        const internalId = (await watchlistRows(users.marker.id))[0].id;

        const res = await mark(users.marker, collectionA, true);
        expect(res.status).toBe(200);
        expect(res.body.mergedCount).toBe(3);

        const rows = await watchlistRows(users.marker.id);
        expect(rows).toEqual([{ id: collectionA, name: 'To watch', is_system: false }]);
        expect(await sql`SELECT id FROM collections WHERE id = ${internalId}`).toHaveLength(0);

        const items = await itemsOf(collectionA);
        expect(items.map((i) => i.movie_id)).toEqual(['320001', '320002', '320003', '320099']);
        expect(new Date(items[0].added_at).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    });

    test('marking again is a no-op', async () => {
        const res = await mark(users.marker, collectionA);
        expect(res.status).toBe(200);
        expect(res.body.mergedCount).toBe(0);
    });

    test('the marked collection stays listed, flagged for the owner only', async () => {
        const ownerList = await authed(request(app).get('/api/collections'), users.marker);
        const ownerA = ownerList.body.collections.find((c: { id: string }) => c.id === collectionA);
        expect(ownerA.is_watchlist).toBe(true);

        const collabList = await authed(request(app).get('/api/collections'), users.collaborator);
        const collabA = collabList.body.collections.find((c: { id: string }) => c.id === collectionA);
        expect(collabA.is_watchlist).toBe(false);
    });

    test('adds go to the marked collection', async () => {
        const res = await addToWatchlist(users.marker, '320004');
        expect(res.body.collectionId).toBe(collectionA);
        expect(await watchlistRows(users.marker.id)).toHaveLength(1);

        const membership = await authed(request(app).get('/api/collections/membership/320004'), users.marker);
        expect(membership.body.watchlist).toMatchObject({ collectionId: collectionA, hasMedia: true });
    });

    test("a collaborator marking a title watched leaves the owner's watchlist alone", async () => {
        const res = await authed(request(app).post('/api/collections/watched/320002/toggle'), users.collaborator);
        expect(res.body.removedFromWatchlist).toBe(false);
        expect((await itemsOf(collectionA)).some((i) => i.movie_id === '320002')).toBe(true);
    });

    test('the owner marking a title watched removes it from the shared watchlist', async () => {
        const res = await authed(request(app).post('/api/collections/watched/320002/toggle'), users.marker);
        expect(res.body.isWatched).toBe(true);
        expect(res.body.removedFromWatchlist).toBe(true);
        expect((await itemsOf(collectionA)).some((i) => i.movie_id === '320002')).toBe(false);
    });

    test('marking another collection moves the flag and leaves the old items', async () => {
        const before = (await itemsOf(collectionA)).length;
        const res = await mark(users.marker, collectionB);
        expect(res.status).toBe(200);
        expect(res.body.mergedCount).toBe(0);

        expect((await watchlistRows(users.marker.id)).map((r) => r.id)).toEqual([collectionB]);
        expect(await itemsOf(collectionA)).toHaveLength(before);
    });

    test('concurrent marks leave exactly one watchlist', async () => {
        const responses = await Promise.all([mark(users.marker, collectionA), mark(users.marker, collectionB)]);
        for (const res of responses) expect([200, 409]).toContain(res.status);
        expect(await watchlistRows(users.marker.id)).toHaveLength(1);
    });

    test('collaborators, strangers and system collections are rejected', async () => {
        expect((await mark(users.collaborator, collectionA)).status).toBe(403);
        expect((await mark(users.stranger, collectionA)).status).toBe(403);

        const [watched] = await sql`
            SELECT id FROM collections WHERE owner_id = ${users.marker.id} AND name = '__watched__'
        ` as Array<{ id: string }>;
        expect((await mark(users.marker, watched.id)).status).toBe(403);
    });

    test('unmark clears the flag; the next add creates a fresh internal watchlist', async () => {
        const current = (await watchlistRows(users.marker.id))[0].id;
        const res = await authed(request(app).delete(`/api/collections/${current}/watchlist`), users.marker);
        expect(res.status).toBe(200);
        expect(await watchlistRows(users.marker.id)).toHaveLength(0);

        const other = current === collectionA ? collectionB : collectionA;
        const notWatchlist = await authed(request(app).delete(`/api/collections/${other}/watchlist`), users.marker);
        expect(notWatchlist.status).toBe(400);

        await addToWatchlist(users.marker, '320050');
        const rows = await watchlistRows(users.marker.id);
        expect(rows).toHaveLength(1);
        expect(rows[0].is_system).toBe(true);
    });
});

describe('adding a watched title to the watchlist', () => {
    const toggleWatched = (user: TestUser, mediaId: string) =>
        authed(request(app).post(`/api/collections/watched/${mediaId}/toggle`), user);

    const isWatched = async (user: TestUser, mediaId: string) => {
        const rows = await sql`
            SELECT cm.id FROM collection_movies cm
            JOIN collections c ON c.id = cm.collection_id
            WHERE c.owner_id = ${user.id} AND c.is_system AND c.name = '__watched__' AND cm.movie_id = ${mediaId}
        `;
        return rows.length > 0;
    };

    test('clears the watched mark and adds the title', async () => {
        expect((await toggleWatched(users.rewatcher, '340001')).body.isWatched).toBe(true);

        const res = await addToWatchlist(users.rewatcher, '340001');
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ added: true, removedFromWatched: true });
        expect(await isWatched(users.rewatcher, '340001')).toBe(false);
        expect((await itemsOf(res.body.collectionId)).some((i) => i.movie_id === '340001')).toBe(true);
    });

    test('an unwatched title reports nothing removed', async () => {
        const res = await addToWatchlist(users.rewatcher, '340002');
        expect(res.body).toMatchObject({ added: true, removedFromWatched: false });
    });

    test('marking it watched again takes it back off the watchlist', async () => {
        const res = await toggleWatched(users.rewatcher, '340001');
        expect(res.body).toMatchObject({ isWatched: true, removedFromWatchlist: true });
        const watchlistId = (await watchlistRows(users.rewatcher.id))[0].id;
        expect((await itemsOf(watchlistId)).some((i) => i.movie_id === '340001')).toBe(false);
    });

    describe('through the collection endpoint of a marked watchlist', () => {
        let marked: string;

        beforeAll(async () => {
            marked = await createCollection(users.rewatcher.id, 'Queue');
            await sql`
                INSERT INTO collection_collaborators (id, collection_id, user_id, permission)
                VALUES (${generateId(21)}, ${marked}, ${users.rewatchCollab.id}, 'edit')
            `;
            // Confirm the merge of the internal watchlist built by the tests above
            expect((await mark(users.rewatcher, marked, true)).status).toBe(200);
        });

        const addToCollection = (user: TestUser, mediaId: string) =>
            authed(request(app).post(`/api/collections/${marked}/movies`).send({ movieId: mediaId }), user);

        test("the owner's add clears their watched mark", async () => {
            await toggleWatched(users.rewatcher, '340010');
            const res = await addToCollection(users.rewatcher, '340010');
            expect(res.status).toBe(201);
            expect(res.body.removedFromWatched).toBe(true);
            expect(await isWatched(users.rewatcher, '340010')).toBe(false);
        });

        test("a collaborator's add leaves both users' watched marks alone", async () => {
            await toggleWatched(users.rewatcher, '340011');
            await toggleWatched(users.rewatchCollab, '340011');
            const res = await addToCollection(users.rewatchCollab, '340011');
            expect(res.status).toBe(201);
            expect(res.body.removedFromWatched).toBe(false);
            expect(await isWatched(users.rewatcher, '340011')).toBe(true);
            expect(await isWatched(users.rewatchCollab, '340011')).toBe(true);
        });

        test('adding to a normal collection leaves the watched mark alone', async () => {
            const normal = await createCollection(users.rewatcher.id, 'Favourites');
            await toggleWatched(users.rewatcher, '340012');
            const res = await authed(
                request(app).post(`/api/collections/${normal}/movies`).send({ movieId: '340012' }),
                users.rewatcher,
            );
            expect(res.status).toBe(201);
            expect(res.body.removedFromWatched).toBe(false);
            expect(await isWatched(users.rewatcher, '340012')).toBe(true);
        });
    });
});

describe('bulk move into the watchlist', () => {
    test('creates the watchlist, skips watched titles and keeps them in the source', async () => {
        const source = await createCollection(users.bulk.id, 'Old watchlist');
        for (const id of ['330001', '330002', '330003', '330004']) {
            await addItem(source, id, users.bulk.id);
        }
        await authed(request(app).post('/api/collections/watched/330004/toggle'), users.bulk);

        const res = await authed(
            request(app)
                .post(`/api/collections/${source}/movies/bulk`)
                .send({ action: 'move', movieIds: ['330001', '330002', '330003', '330004'], targetCollectionId: 'watchlist' }),
            users.bulk,
        );

        expect(res.status).toBe(200);
        expect(res.body.addedCount).toBe(3);
        expect(res.body.skippedWatchedCount).toBe(1);
        expect(res.body.removedCount).toBe(3);

        const rows = await watchlistRows(users.bulk.id);
        expect(rows).toHaveLength(1);
        expect((await itemsOf(rows[0].id)).map((i) => i.movie_id)).toEqual(['330001', '330002', '330003']);
        expect((await itemsOf(source)).map((i) => i.movie_id)).toEqual(['330004']);
    });

    test('moving out of the marked watchlist into itself is rejected', async () => {
        const marked = await createCollection(users.reader.id, 'Marked');
        await addItem(marked, '340001', users.reader.id);
        expect((await mark(users.reader, marked)).status).toBe(200);

        const res = await authed(
            request(app)
                .post(`/api/collections/${marked}/movies/bulk`)
                .send({ action: 'copy', movieIds: ['340001'], targetCollectionId: 'watchlist' }),
            users.reader,
        );
        expect(res.status).toBe(400);
    });

    test('targeting the marked watchlist by its id also skips watched titles', async () => {
        const marked = (await watchlistRows(users.reader.id))[0].id;
        const source = await createCollection(users.reader.id, 'Source');
        await addItem(source, '340010', users.reader.id);
        await addItem(source, '340011', users.reader.id);
        await authed(request(app).post('/api/collections/watched/340011/toggle'), users.reader);

        const res = await authed(
            request(app)
                .post(`/api/collections/${source}/movies/bulk`)
                .send({ action: 'copy', movieIds: ['340010', '340011'], targetCollectionId: marked }),
            users.reader,
        );
        expect(res.status).toBe(200);
        expect(res.body.addedCount).toBe(1);
        expect(res.body.skippedWatchedCount).toBe(1);
    });
});

describe('bulk actions from the internal watchlist', () => {
    let internalId: string;
    let target: string;

    const bulk = (user: TestUser, body: Record<string, unknown>) =>
        authed(request(app).post(`/api/collections/${internalId}/movies/bulk`).send(body), user);

    beforeAll(async () => {
        for (const id of ['350001', '350002', '350003', '350004']) {
            await addToWatchlist(users.sourcer, id);
        }
        internalId = (await watchlistRows(users.sourcer.id))[0].id;
        target = await createCollection(users.sourcer.id, 'Picked');
    });

    test('copy leaves the titles on the watchlist', async () => {
        const res = await bulk(users.sourcer, { action: 'copy', movieIds: ['350001'], targetCollectionId: target });
        expect(res.status).toBe(200);
        expect(res.body.addedCount).toBe(1);
        expect((await itemsOf(internalId)).map((i) => i.movie_id)).toContain('350001');
        expect((await itemsOf(target)).map((i) => i.movie_id)).toEqual(['350001']);
    });

    test('move takes them off the watchlist', async () => {
        const res = await bulk(users.sourcer, { action: 'move', movieIds: ['350002'], targetCollectionId: target });
        expect(res.status).toBe(200);
        expect((await itemsOf(internalId)).map((i) => i.movie_id)).not.toContain('350002');
        expect((await itemsOf(target)).map((i) => i.movie_id)).toContain('350002');
    });

    test('remove deletes them from the watchlist', async () => {
        const res = await bulk(users.sourcer, { action: 'remove', movieIds: ['350003', '350004'] });
        expect(res.status).toBe(200);
        expect(res.body.removedCount).toBe(2);
        expect((await itemsOf(internalId)).map((i) => i.movie_id)).toEqual(['350001']);
    });

    test("other users can't touch someone's internal watchlist", async () => {
        const res = await bulk(users.stranger, { action: 'remove', movieIds: ['350001'] });
        expect(res.status).toBe(403);
        expect((await itemsOf(internalId)).map((i) => i.movie_id)).toEqual(['350001']);
    });

    test('other system collections stay off limits', async () => {
        await authed(request(app).post('/api/collections/watched/350009/toggle'), users.sourcer);
        const [watched] = await sql`
            SELECT id FROM collections WHERE owner_id = ${users.sourcer.id} AND is_system AND name = '__watched__'
        ` as Array<{ id: string }>;
        const res = await authed(
            request(app).post(`/api/collections/${watched.id}/movies/bulk`).send({ action: 'remove', movieIds: ['350009'] }),
            users.sourcer,
        );
        expect(res.status).toBe(403);
    });
});

describe('migration 0032 dedupe', () => {
    test('merges duplicate system collections into the oldest and keeps the earliest added_at', async () => {
        const fs = await import('fs');
        const path = await import('path');
        const { fileURLToPath } = await import('url');
        const dir = path.dirname(fileURLToPath(import.meta.url));
        const migration = fs.readFileSync(path.join(dir, '../db/migrations/0032_add_watchlist.sql'), 'utf-8');

        // The first two statements are the merge and the delete
        const statements = migration
            .split('\n')
            .filter((line) => !line.trim().startsWith('--'))
            .join('\n')
            .split(/;\s*\n/)
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 2);
        expect(statements[0]).toMatch(/^WITH ranked AS/);
        expect(statements[1]).toMatch(/^DELETE FROM collections/);

        // Temp tables shadow the real ones (pg_temp comes first in search_path), so the
        // migration SQL runs against isolated copies without the new unique index.
        const results = await sql.transaction((txn) => [
            txn`CREATE TEMP TABLE collections (LIKE public.collections INCLUDING DEFAULTS) ON COMMIT DROP`,
            txn`CREATE TEMP TABLE collection_movies (LIKE public.collection_movies INCLUDING DEFAULTS) ON COMMIT DROP`,
            txn`ALTER TABLE collections ADD PRIMARY KEY (id)`,
            txn`ALTER TABLE collection_movies ADD UNIQUE (collection_id, movie_id)`,
            txn`ALTER TABLE collection_movies ADD FOREIGN KEY (collection_id) REFERENCES collections (id) ON DELETE CASCADE`,
            txn`INSERT INTO collections (id, name, owner_id, is_system, created_at) VALUES
                ('keep', '__watched__', 'u1', true, '2026-01-01'),
                ('dupe', '__watched__', 'u1', true, '2026-02-01'),
                ('other', '__watched__', 'u2', true, '2026-03-01'),
                ('normal', 'Mine', 'u1', false, '2026-01-01')`,
            txn`INSERT INTO collection_movies (id, collection_id, movie_id, added_at) VALUES
                ('m1', 'keep', 'a', '2026-05-01'),
                ('m2', 'dupe', 'a', '2026-04-01'),
                ('m3', 'dupe', 'b', '2026-04-02'),
                ('m4', 'other', 'c', '2026-04-03')`,
            txn.query(statements[0]),
            txn.query(statements[1]),
            txn`SELECT id FROM collections ORDER BY id`,
            txn`SELECT collection_id, movie_id, added_at FROM collection_movies ORDER BY collection_id, movie_id`,
        ]);

        const collections = results[results.length - 2] as Array<{ id: string }>;
        const items = results[results.length - 1] as Array<{ collection_id: string; movie_id: string; added_at: string }>;

        expect(collections.map((c) => c.id)).toEqual(['keep', 'normal', 'other']);
        expect(items.map((i) => `${i.collection_id}:${i.movie_id}`)).toEqual(['keep:a', 'keep:b', 'other:c']);
        expect(new Date(items[0].added_at).toISOString()).toBe(new Date('2026-04-01').toISOString());
    });
});
