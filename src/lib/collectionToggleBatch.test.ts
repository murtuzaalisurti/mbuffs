import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  WATCHLIST_TOGGLE_KEY,
  createToggleBatcher,
  planToggleOps,
  type ToggleOperation,
} from "@/lib/collectionToggleBatch";
import type { CollectionMembershipResponse } from "@/lib/types";

const DELAY = 1000;

const snapshot = (
  membership: Record<string, boolean>,
  inWatchlist: boolean | null,
): CollectionMembershipResponse => ({
  membership: Object.fromEntries(
    Object.entries(membership).map(([id, hasMedia]) => [id, { hasMedia, addedByUserId: hasMedia ? "u1" : null }]),
  ),
  watchlist: inWatchlist === null ? null : { collectionId: "wl", hasMedia: inWatchlist, addedByUserId: null },
});

describe("planToggleOps", () => {
  it("keeps real changes for collections and the watchlist", () => {
    const ops = new Map<string, ToggleOperation>([
      ["c1", "add"],
      [WATCHLIST_TOGGLE_KEY, "add"],
      ["c2", "remove"],
    ]);
    const planned = planToggleOps(ops, snapshot({ c1: false, c2: true }, false));
    expect(planned).toEqual([
      { key: "c1", operation: "add" },
      { key: WATCHLIST_TOGGLE_KEY, operation: "add" },
      { key: "c2", operation: "remove" },
    ]);
  });

  it("skips ops that match the server state", () => {
    const ops = new Map<string, ToggleOperation>([
      ["c1", "add"],
      [WATCHLIST_TOGGLE_KEY, "add"],
      ["c2", "remove"],
    ]);
    expect(planToggleOps(ops, snapshot({ c1: true, c2: false }, true))).toEqual([]);
  });

  it("treats a missing watchlist as not containing the title", () => {
    const ops = new Map<string, ToggleOperation>([
      [WATCHLIST_TOGGLE_KEY, "remove"],
      ["c1", "remove"],
    ]);
    expect(planToggleOps(ops, snapshot({}, null))).toEqual([]);
    expect(planToggleOps(new Map([[WATCHLIST_TOGGLE_KEY, "add"]]), null)).toEqual([
      { key: WATCHLIST_TOGGLE_KEY, operation: "add" },
    ]);
  });
});

describe("createToggleBatcher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("batches watchlist and collection toggles into one flush", () => {
    const onFlush = vi.fn();
    const captureContext = vi.fn(() => snapshot({ c1: false }, false));
    const batcher = createToggleBatcher({ delayMs: DELAY, onFlush });

    batcher.queue("c1", "add", captureContext);
    vi.advanceTimersByTime(DELAY - 1);
    batcher.queue(WATCHLIST_TOGGLE_KEY, "add", captureContext);
    vi.advanceTimersByTime(DELAY - 1);
    expect(onFlush).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(onFlush).toHaveBeenCalledTimes(1);
    expect(captureContext).toHaveBeenCalledTimes(1);

    const [ops, context] = onFlush.mock.calls[0];
    expect(Object.fromEntries(ops)).toEqual({ c1: "add", [WATCHLIST_TOGGLE_KEY]: "add" });
    expect(planToggleOps(ops, context)).toHaveLength(2);
    expect(batcher.hasPending()).toBe(false);
  });

  it("turns add → remove → add within one burst into a no-op", () => {
    const onFlush = vi.fn();
    // The title is already in the watchlist and in c1 when the burst starts
    const batcher = createToggleBatcher({ delayMs: DELAY, onFlush });
    const capture = () => snapshot({ c1: true }, true);

    for (const key of [WATCHLIST_TOGGLE_KEY, "c1"]) {
      batcher.queue(key, "remove", capture);
      batcher.queue(key, "add", capture);
    }
    vi.advanceTimersByTime(DELAY);

    expect(onFlush).toHaveBeenCalledTimes(1);
    const [ops, context] = onFlush.mock.calls[0];
    expect(planToggleOps(ops, context)).toEqual([]);
  });

  it("add → remove → add on a title not yet saved ends as one add", () => {
    const onFlush = vi.fn();
    const batcher = createToggleBatcher({ delayMs: DELAY, onFlush });
    const capture = () => snapshot({}, null);

    batcher.queue(WATCHLIST_TOGGLE_KEY, "add", capture);
    batcher.queue(WATCHLIST_TOGGLE_KEY, "remove", capture);
    batcher.queue(WATCHLIST_TOGGLE_KEY, "add", capture);
    vi.advanceTimersByTime(DELAY);

    const [ops, context] = onFlush.mock.calls[0];
    expect(planToggleOps(ops, context)).toEqual([{ key: WATCHLIST_TOGGLE_KEY, operation: "add" }]);
  });

  it("captures a fresh snapshot per burst and flushes early on demand", () => {
    const onFlush = vi.fn();
    let call = 0;
    const batcher = createToggleBatcher<number>({ delayMs: DELAY, onFlush });
    const capture = () => ++call;

    batcher.flushNow();
    expect(onFlush).not.toHaveBeenCalled();

    batcher.queue("c1", "add", capture);
    batcher.flushNow();
    expect(onFlush).toHaveBeenLastCalledWith(new Map([["c1", "add"]]), 1);

    batcher.queue("c2", "add", capture);
    batcher.queue("c3", "add", capture);
    vi.advanceTimersByTime(DELAY);
    expect(onFlush).toHaveBeenLastCalledWith(new Map([["c2", "add"], ["c3", "add"]]), 2);
    expect(onFlush).toHaveBeenCalledTimes(2);
  });
});
