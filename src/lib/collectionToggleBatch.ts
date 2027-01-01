// Pure batching logic behind useCollectionToggles. Kept free of React so it
// can be unit tested with fake timers.

import type { CollectionMembershipResponse } from './types';

export type ToggleOperation = 'add' | 'remove';

// Key used for the watchlist row in the pending ops map. Collection ids are
// UUIDs, so this can't collide with a real collection.
export const WATCHLIST_TOGGLE_KEY = 'watchlist';

export interface PlannedToggle {
    key: string;
    operation: ToggleOperation;
}

export const hasMediaInSnapshot = (
    snapshot: CollectionMembershipResponse | null | undefined,
    key: string,
): boolean => {
    if (!snapshot) return false;
    if (key === WATCHLIST_TOGGLE_KEY) return snapshot.watchlist?.hasMedia ?? false;
    return snapshot.membership?.[key]?.hasMedia ?? false;
};

// Drops operations that would leave the server state unchanged, e.g.
// add → remove → add within one burst when the title was already saved.
export const planToggleOps = (
    ops: ReadonlyMap<string, ToggleOperation>,
    original: CollectionMembershipResponse | null | undefined,
): PlannedToggle[] => {
    const planned: PlannedToggle[] = [];
    for (const [key, operation] of ops) {
        const originallyHasMedia = hasMediaInSnapshot(original, key);
        if (operation === 'add' && originallyHasMedia) continue;
        if (operation === 'remove' && !originallyHasMedia) continue;
        planned.push({ key, operation });
    }
    return planned;
};

export interface ToggleBatcherOptions<TContext> {
    delayMs: number;
    onFlush: (ops: Map<string, ToggleOperation>, context: TContext) => void;
}

export interface ToggleBatcher<TContext> {
    // captureContext is only called for the first toggle of a burst; its result
    // (e.g. the server state snapshot) is passed to onFlush.
    queue: (key: string, operation: ToggleOperation, captureContext: () => TContext) => void;
    // Runs a pending burst right away (e.g. on unmount). No-op when idle.
    flushNow: () => void;
    hasPending: () => boolean;
}

export const createToggleBatcher = <TContext>({
    delayMs,
    onFlush,
}: ToggleBatcherOptions<TContext>): ToggleBatcher<TContext> => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let ops = new Map<string, ToggleOperation>();
    let context: TContext | null = null;

    const run = () => {
        timer = null;
        const pending = ops;
        const burstContext = context as TContext;
        ops = new Map();
        context = null;
        if (pending.size === 0) return;
        onFlush(pending, burstContext);
    };

    return {
        queue(key, operation, captureContext) {
            if (!timer) {
                context = captureContext();
            }
            ops.set(key, operation);
            if (timer) clearTimeout(timer);
            timer = setTimeout(run, delayMs);
        },
        flushNow() {
            if (!timer) return;
            clearTimeout(timer);
            run();
        },
        hasPending: () => timer !== null,
    };
};
