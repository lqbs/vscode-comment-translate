import {
    expandLineRange,
    normalizeLineRanges,
    isLineInRanges,
    rangeIntersectsLineRanges,
    ViewportTranslationQueue,
} from "../../../src/languageFeature/viewportQueue";
import type { LineRange, ViewportTask } from "../../../src/languageFeature/viewportQueue";

// ── Helpers ────────────────────────────────────────────────────────────────

function range(startLine: number, endLine: number): LineRange {
    return { startLine, endLine };
}

interface Deferred {
    promise: Promise<void>;
    resolve: () => void;
    reject: (err?: unknown) => void;
}

function deferred(): Deferred {
    let resolveFn: () => void = () => undefined;
    let rejectFn: (err?: unknown) => void = () => undefined;
    const promise = new Promise<void>((resolve, reject) => {
        resolveFn = () => resolve();
        rejectFn = (err?: unknown) => reject(err);
    });
    return { promise, resolve: resolveFn, reject: rejectFn };
}

/** Flush pending microtasks/timers so the queue scheduler can advance. */
async function flush(): Promise<void> {
    await new Promise<void>((resolve) => {
        setTimeout(resolve, 0);
    });
}

/** Wait (bounded) until the queue has no pending and no active tasks. */
async function waitForIdle(queue: ViewportTranslationQueue): Promise<void> {
    for (let i = 0; i < 500; i++) {
        if (queue.pendingCount === 0 && queue.activeCount === 0) {
            return;
        }
        await flush();
    }
    throw new Error(
        `queue did not idle: pending=${queue.pendingCount} active=${queue.activeCount}`
    );
}

interface TaskSpec {
    id: string;
    line: number;
    run: () => Promise<void>;
    shouldRun?: () => boolean;
    onSkip?: () => void;
}

function makeTask(spec: TaskSpec): ViewportTask {
    const task: ViewportTask = {
        id: spec.id,
        line: spec.line,
        shouldRun: spec.shouldRun ?? (() => true),
        run: spec.run,
    };
    if (spec.onSkip) {
        task.onSkip = spec.onSkip;
    }
    return task;
}

interface ConcurrencyTracker {
    current: number;
    max: number;
    started: string[];
}

/** Gated task: records start order, tracks concurrently-active runs. */
function gatedTask(
    id: string,
    line: number,
    gate: Deferred,
    tracker: ConcurrencyTracker,
    onSkip?: () => void
): ViewportTask {
    return makeTask({
        id,
        line,
        onSkip,
        run: async () => {
            tracker.current += 1;
            tracker.max = Math.max(tracker.max, tracker.current);
            tracker.started.push(id);
            await gate.promise;
            tracker.current -= 1;
        },
    });
}

// ── expandLineRange ────────────────────────────────────────────────────────

describe("expandLineRange", () => {
    it("expands both sides by the overscan amount", () => {
        expect(expandLineRange(range(10, 20), 5, 100)).toEqual(range(5, 25));
    });

    it("clamps the start at line 0", () => {
        expect(expandLineRange(range(0, 3), 5, 100)).toEqual(range(0, 8));
        expect(expandLineRange(range(2, 4), 10, 100)).toEqual(range(0, 14));
    });

    it("clamps the end at maxLine", () => {
        expect(expandLineRange(range(95, 99), 10, 100)).toEqual(range(85, 100));
        expect(expandLineRange(range(98, 100), 5, 100)).toEqual(range(93, 100));
    });

    it("clamps both bounds simultaneously when overscan covers the document", () => {
        expect(expandLineRange(range(0, 100), 50, 100)).toEqual(range(0, 100));
    });

    it("normalizes a reversed range (startLine > endLine) before expanding", () => {
        expect(expandLineRange(range(20, 10), 5, 100)).toEqual(range(5, 25));
        expect(expandLineRange(range(20, 10), 0, 100)).toEqual(range(10, 20));
    });

    it("treats a negative overscan as 0", () => {
        expect(expandLineRange(range(10, 20), -5, 100)).toEqual(range(10, 20));
        expect(expandLineRange(range(10, 20), -1, 100)).toEqual(range(10, 20));
    });

    it("treats a NaN overscan as 0", () => {
        expect(expandLineRange(range(10, 20), NaN, 100)).toEqual(range(10, 20));
    });

    it("treats an infinite overscan as 0 (non-finite guard)", () => {
        expect(expandLineRange(range(10, 20), Infinity, 100)).toEqual(range(10, 20));
    });

    it("returns the same bounds with zero overscan", () => {
        expect(expandLineRange(range(7, 9), 0, 100)).toEqual(range(7, 9));
    });

    it("floors fractional overscan and maxLine values", () => {
        expect(expandLineRange(range(10, 20), 2.9, 100)).toEqual(range(8, 22));
        expect(expandLineRange(range(90, 95), 10, 100.9)).toEqual(range(80, 100));
    });

    it("does not mutate the input range", () => {
        const input = range(20, 10);
        expandLineRange(input, 5, 100);
        expect(input).toEqual(range(20, 10));
    });

    it("never returns endLine < startLine for a negative range with a negative maxLine (L11)", () => {
        const result = expandLineRange({ startLine: -10, endLine: -5 }, 2, -3);
        expect(result).toEqual({ startLine: 0, endLine: 0 });
        expect(result.endLine).toBeGreaterThanOrEqual(result.startLine);
    });
});

// ── normalizeLineRanges ────────────────────────────────────────────────────

describe("normalizeLineRanges", () => {
    it("returns an empty array for empty input", () => {
        expect(normalizeLineRanges([], 10, 100)).toEqual([]);
    });

    it("expands and clamps a single range", () => {
        expect(normalizeLineRanges([range(0, 2)], 5, 100)).toEqual([range(0, 7)]);
        expect(normalizeLineRanges([range(98, 99)], 5, 100)).toEqual([range(93, 100)]);
    });

    it("sorts unsorted disjoint ranges into document order", () => {
        const result = normalizeLineRanges(
            [range(50, 60), range(0, 5), range(20, 30)],
            0,
            100
        );
        expect(result).toEqual([range(0, 5), range(20, 30), range(50, 60)]);
    });

    it("merges overlapping ranges", () => {
        expect(
            normalizeLineRanges([range(0, 10), range(5, 15)], 0, 100)
        ).toEqual([range(0, 15)]);
        expect(
            normalizeLineRanges([range(5, 15), range(0, 10)], 0, 100)
        ).toEqual([range(0, 15)]);
    });

    it("merges adjacent ranges (end + 1 === next start)", () => {
        expect(
            normalizeLineRanges([range(0, 10), range(11, 20)], 0, 100)
        ).toEqual([range(0, 20)]);
    });

    it("does not merge ranges separated by a one-line gap (end + 2 === next start)", () => {
        expect(
            normalizeLineRanges([range(0, 10), range(12, 20)], 0, 100)
        ).toEqual([range(0, 10), range(12, 20)]);
    });

    it("keeps clearly disjoint ranges separate", () => {
        expect(
            normalizeLineRanges([range(0, 5), range(50, 55)], 0, 100)
        ).toEqual([range(0, 5), range(50, 55)]);
    });

    it("absorbs fully contained ranges", () => {
        expect(
            normalizeLineRanges([range(0, 30), range(5, 10)], 0, 100)
        ).toEqual([range(0, 30)]);
        expect(
            normalizeLineRanges([range(5, 10), range(0, 30)], 0, 100)
        ).toEqual([range(0, 30)]);
    });

    it("merges a chain of adjacent ranges into one", () => {
        expect(
            normalizeLineRanges(
                [range(0, 2), range(3, 5), range(6, 9)],
                0,
                100
            )
        ).toEqual([range(0, 9)]);
    });

    it("applies overscan before merging so overscan can bridge a gap", () => {
        // Expanded: [0,10] and [10,30] touch at line 10 and must merge.
        expect(
            normalizeLineRanges([range(0, 0), range(20, 20)], 10, 100)
        ).toEqual([range(0, 30)]);
    });

    it("normalizes reversed ranges in the input", () => {
        expect(
            normalizeLineRanges([range(20, 10), range(30, 30)], 0, 100)
        ).toEqual([range(10, 20), range(30, 30)]);
    });

    it("treats NaN overscan as 0 but still merges adjacent ranges", () => {
        expect(
            normalizeLineRanges([range(0, 10), range(11, 20)], NaN, 100)
        ).toEqual([range(0, 20)]);
    });

    it("treats negative overscan as 0 (no bridging)", () => {
        expect(
            normalizeLineRanges([range(0, 10), range(12, 20)], -5, 100)
        ).toEqual([range(0, 10), range(12, 20)]);
    });
});

// ── isLineInRanges ─────────────────────────────────────────────────────────

describe("isLineInRanges", () => {
    it("returns false for an empty range list", () => {
        expect(isLineInRanges(0, [])).toBe(false);
        expect(isLineInRanges(50, [])).toBe(false);
    });

    it("includes both boundary lines (startLine and endLine are inclusive)", () => {
        const ranges = [range(10, 20)];
        expect(isLineInRanges(10, ranges)).toBe(true);
        expect(isLineInRanges(20, ranges)).toBe(true);
    });

    it("includes interior lines", () => {
        expect(isLineInRanges(15, [range(10, 20)])).toBe(true);
        expect(isLineInRanges(10, [range(10, 20)])).toBe(true);
    });

    it("excludes lines just before and just after a range", () => {
        const ranges = [range(10, 20)];
        expect(isLineInRanges(9, ranges)).toBe(false);
        expect(isLineInRanges(21, ranges)).toBe(false);
    });

    it("returns false for a line in the gap between two ranges", () => {
        const ranges = [range(0, 5), range(10, 15)];
        expect(isLineInRanges(7, ranges)).toBe(false);
        expect(isLineInRanges(6, ranges)).toBe(false);
        expect(isLineInRanges(9, ranges)).toBe(false);
    });

    it("returns true when the line hits a later range", () => {
        const ranges = [range(0, 5), range(10, 15), range(90, 100)];
        expect(isLineInRanges(12, ranges)).toBe(true);
        expect(isLineInRanges(100, ranges)).toBe(true);
        expect(isLineInRanges(0, ranges)).toBe(true);
    });
});

// ── rangeIntersectsLineRanges ──────────────────────────────────────────────

describe("rangeIntersectsLineRanges", () => {
    it("returns false for an empty range list", () => {
        expect(rangeIntersectsLineRanges(0, 100, [])).toBe(false);
    });

    it("returns false when the query is entirely before the range", () => {
        expect(rangeIntersectsLineRanges(0, 5, [range(10, 20)])).toBe(false);
    });

    it("returns false when the query is entirely after the range", () => {
        expect(rangeIntersectsLineRanges(30, 40, [range(10, 20)])).toBe(false);
    });

    it("returns false for merely adjacent (non-touching) ranges", () => {
        // Query ends at line 9, range starts at line 10: no shared line.
        expect(rangeIntersectsLineRanges(0, 9, [range(10, 20)])).toBe(false);
        expect(rangeIntersectsLineRanges(21, 30, [range(10, 20)])).toBe(false);
    });

    it("returns true on partial overlap from the left", () => {
        expect(rangeIntersectsLineRanges(5, 15, [range(10, 20)])).toBe(true);
    });

    it("returns true on partial overlap from the right", () => {
        expect(rangeIntersectsLineRanges(15, 25, [range(10, 20)])).toBe(true);
    });

    it("returns true when the query is strictly contained in a range", () => {
        expect(rangeIntersectsLineRanges(12, 18, [range(10, 20)])).toBe(true);
        expect(rangeIntersectsLineRanges(10, 20, [range(10, 20)])).toBe(true);
    });

    it("returns true when a range is strictly contained in the query", () => {
        expect(rangeIntersectsLineRanges(0, 30, [range(10, 20)])).toBe(true);
    });

    it("returns true when the query touches a range at exactly one boundary line", () => {
        expect(rangeIntersectsLineRanges(0, 10, [range(10, 20)])).toBe(true);
        expect(rangeIntersectsLineRanges(20, 30, [range(10, 20)])).toBe(true);
    });

    it("returns true when any one of several ranges intersects", () => {
        const ranges = [range(0, 5), range(50, 60), range(90, 100)];
        expect(rangeIntersectsLineRanges(55, 56, ranges)).toBe(true);
        expect(rangeIntersectsLineRanges(20, 30, ranges)).toBe(false);
    });

    it("normalizes a reversed query range (startLine > endLine)", () => {
        expect(rangeIntersectsLineRanges(15, 5, [range(10, 20)])).toBe(true);
        expect(rangeIntersectsLineRanges(5, 0, [range(10, 20)])).toBe(false);
    });
});

// ── ViewportTranslationQueue: basics ───────────────────────────────────────

describe("ViewportTranslationQueue basics", () => {
    it("starts with zero pending and zero active tasks", () => {
        const queue = new ViewportTranslationQueue();
        expect(queue.pendingCount).toBe(0);
        expect(queue.activeCount).toBe(0);
    });

    it("runs a simple task to completion", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const run = jest.fn(async () => undefined);
        queue.enqueue(makeTask({ id: "a", line: 0, run }));
        await waitForIdle(queue);
        expect(run).toHaveBeenCalledTimes(1);
        expect(queue.pendingCount).toBe(0);
        expect(queue.activeCount).toBe(0);
    });

    it("supports enqueueing a task without an onSkip callback", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const run = jest.fn(async () => undefined);
        queue.enqueue(makeTask({ id: "a", line: 0, run }));
        await waitForIdle(queue);
        expect(run).toHaveBeenCalledTimes(1);
    });
});

// ── ViewportTranslationQueue: bounded concurrency ──────────────────────────

describe("ViewportTranslationQueue bounded concurrency", () => {
    it("never exceeds maxConcurrency = 1 across 6 enqueued tasks", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const tracker: ConcurrencyTracker = { current: 0, max: 0, started: [] };
        const gates: Deferred[] = [];
        const runs = jest.fn(async () => undefined);

        for (let i = 0; i < 6; i++) {
            const gate = deferred();
            gates.push(gate);
            queue.enqueue(
                makeTask({
                    id: `task-${i}`,
                    line: i,
                    run: async () => {
                        tracker.current += 1;
                        tracker.max = Math.max(tracker.max, tracker.current);
                        tracker.started.push(`task-${i}`);
                        await gate.promise;
                        tracker.current -= 1;
                        await runs();
                    },
                })
            );
        }

        await flush();
        expect(tracker.max).toBe(1);
        expect(queue.activeCount).toBe(1);
        expect(queue.pendingCount).toBe(5);

        for (const gate of gates) {
            gate.resolve();
        }
        await waitForIdle(queue);

        expect(tracker.max).toBe(1);
        expect(tracker.started).toHaveLength(6);
        expect(runs).toHaveBeenCalledTimes(6);
        expect(queue.activeCount).toBe(0);
        expect(queue.pendingCount).toBe(0);
    });

    it("never exceeds maxConcurrency = 2 across 6 enqueued tasks", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 2 });
        const tracker: ConcurrencyTracker = { current: 0, max: 0, started: [] };
        const gates: Deferred[] = [];

        for (let i = 0; i < 6; i++) {
            const gate = deferred();
            gates.push(gate);
            queue.enqueue(gatedTask(`task-${i}`, i, gate, tracker));
        }

        await flush();
        expect(tracker.max).toBe(2);
        expect(queue.activeCount).toBe(2);
        expect(queue.pendingCount).toBe(4);

        for (const gate of gates) {
            gate.resolve();
        }
        await waitForIdle(queue);

        expect(tracker.max).toBe(2);
        expect(tracker.started).toHaveLength(6);
        expect(queue.activeCount).toBe(0);
        expect(queue.pendingCount).toBe(0);
    });

    it("defaults to a concurrency of 2 when no options are provided", async () => {
        const queue = new ViewportTranslationQueue();
        const tracker: ConcurrencyTracker = { current: 0, max: 0, started: [] };
        const gates = [deferred(), deferred(), deferred()];

        queue.enqueue(gatedTask("a", 0, gates[0], tracker));
        queue.enqueue(gatedTask("b", 1, gates[1], tracker));
        queue.enqueue(gatedTask("c", 2, gates[2], tracker));

        await flush();
        expect(queue.activeCount).toBe(2);
        expect(queue.pendingCount).toBe(1);
        expect(tracker.max).toBe(2);

        for (const gate of gates) {
            gate.resolve();
        }
        await waitForIdle(queue);
        expect(tracker.started).toEqual(["a", "b", "c"]);
    });

    it("falls back to concurrency 2 when getMaxConcurrency throws", async () => {
        const queue = new ViewportTranslationQueue({
            getMaxConcurrency: () => {
                throw new Error("boom");
            },
        });
        const tracker: ConcurrencyTracker = { current: 0, max: 0, started: [] };
        const gates = [deferred(), deferred(), deferred()];

        queue.enqueue(gatedTask("a", 0, gates[0], tracker));
        queue.enqueue(gatedTask("b", 1, gates[1], tracker));
        queue.enqueue(gatedTask("c", 2, gates[2], tracker));

        await flush();
        expect(queue.activeCount).toBe(2);
        expect(queue.pendingCount).toBe(1);

        for (const gate of gates) {
            gate.resolve();
        }
        await waitForIdle(queue);
        expect(tracker.started).toHaveLength(3);
    });

    it("clamps a getMaxConcurrency of 0 up to 1", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 0 });
        const tracker: ConcurrencyTracker = { current: 0, max: 0, started: [] };
        const gates = [deferred(), deferred()];

        queue.enqueue(gatedTask("a", 0, gates[0], tracker));
        queue.enqueue(gatedTask("b", 1, gates[1], tracker));

        await flush();
        expect(queue.activeCount).toBe(1);
        expect(queue.pendingCount).toBe(1);

        for (const gate of gates) {
            gate.resolve();
        }
        await waitForIdle(queue);
        expect(tracker.max).toBe(1);
    });
});

// ── ViewportTranslationQueue: viewport-center priority ─────────────────────

describe("ViewportTranslationQueue viewport-center priority", () => {
    it("runs pending tasks closest to the anchor first (FIFO on distance ties)", async () => {
        const queue = new ViewportTranslationQueue({
            getMaxConcurrency: () => 1,
            getAnchorLine: () => 500,
        });
        const order: string[] = [];
        const blockerGate = deferred();

        queue.enqueue(
            makeTask({
                id: "first",
                line: 500,
                run: async () => {
                    order.push("first");
                    await blockerGate.promise;
                },
            })
        );
        await flush();
        expect(order).toEqual(["first"]);

        const enqueueLine = (line: number): void => {
            queue.enqueue(
                makeTask({
                    id: `line-${line}`,
                    line,
                    run: async () => {
                        order.push(`line-${line}`);
                    },
                })
            );
        };
        // Enqueue order: 100 (dist 400), 505 (dist 5), 480 (dist 20), 900 (dist 400).
        enqueueLine(100);
        enqueueLine(505);
        enqueueLine(480);
        enqueueLine(900);

        await flush();
        // Nothing else may start while the first task is in flight.
        expect(order).toEqual(["first"]);
        expect(queue.pendingCount).toBe(4);

        blockerGate.resolve();
        await waitForIdle(queue);

        // 505 (5) -> 480 (20) -> 100 vs 900 tie at 400 broken FIFO (100 first).
        expect(order).toEqual(["first", "line-505", "line-480", "line-100", "line-900"]);
    });

    it("preserves FIFO order when no anchor line is provided", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const order: string[] = [];
        const blockerGate = deferred();

        queue.enqueue(
            makeTask({
                id: "blocker",
                line: 0,
                run: async () => {
                    order.push("blocker");
                    await blockerGate.promise;
                },
            })
        );
        await flush();

        for (const line of [900, 10, 500]) {
            queue.enqueue(
                makeTask({
                    id: `line-${line}`,
                    line,
                    run: async () => {
                        order.push(`line-${line}`);
                    },
                })
            );
        }

        blockerGate.resolve();
        await waitForIdle(queue);
        expect(order).toEqual(["blocker", "line-900", "line-10", "line-500"]);
    });

    it("falls back to FIFO order when getAnchorLine throws", async () => {
        const queue = new ViewportTranslationQueue({
            getMaxConcurrency: () => 1,
            getAnchorLine: () => {
                throw new Error("no anchor");
            },
        });
        const order: string[] = [];
        const blockerGate = deferred();

        queue.enqueue(
            makeTask({
                id: "blocker",
                line: 0,
                run: async () => {
                    order.push("blocker");
                    await blockerGate.promise;
                },
            })
        );
        await flush();

        queue.enqueue(
            makeTask({
                id: "far",
                line: 900,
                run: async () => {
                    order.push("far");
                },
            })
        );
        queue.enqueue(
            makeTask({
                id: "near",
                line: 10,
                run: async () => {
                    order.push("near");
                },
            })
        );

        blockerGate.resolve();
        await waitForIdle(queue);
        expect(order).toEqual(["blocker", "far", "near"]);
    });

    it("re-reads the anchor at dequeue time so a moved viewport reprioritizes pending work", async () => {
        let anchor = 0;
        const queue = new ViewportTranslationQueue({
            getMaxConcurrency: () => 1,
            getAnchorLine: () => anchor,
        });
        const order: string[] = [];
        const blockerGate = deferred();

        queue.enqueue(
            makeTask({
                id: "blocker",
                line: 0,
                run: async () => {
                    order.push("blocker");
                    await blockerGate.promise;
                },
            })
        );
        await flush();

        queue.enqueue(
            makeTask({
                id: "near-zero",
                line: 10,
                run: async () => {
                    order.push("near-zero");
                },
            })
        );
        queue.enqueue(
            makeTask({
                id: "near-hundred",
                line: 100,
                run: async () => {
                    order.push("near-hundred");
                },
            })
        );

        // User scrolls: the viewport centre moves before the blocker finishes.
        anchor = 100;
        blockerGate.resolve();
        await waitForIdle(queue);

        expect(order).toEqual(["blocker", "near-hundred", "near-zero"]);
    });
});

// ── ViewportTranslationQueue: prune ────────────────────────────────────────

describe("ViewportTranslationQueue prune", () => {
    it("instantly drops scrolled-away pending tasks: returns count, calls onSkip, never runs them", async () => {
        const queue = new ViewportTranslationQueue({
            getMaxConcurrency: () => 1,
            getAnchorLine: () => 500,
        });
        const blockerGate = deferred();
        const blockerRun = jest.fn(async () => {
            await blockerGate.promise;
        });
        queue.enqueue(makeTask({ id: "blocker", line: 500, run: blockerRun }));
        await flush();
        expect(queue.activeCount).toBe(1);

        const offscreenWanted: boolean[] = [true, true, true, true];
        const offscreenRuns = offscreenWanted.map(() => jest.fn(async () => undefined));
        const offscreenSkips = offscreenWanted.map(() => jest.fn());
        for (let i = 0; i < 4; i++) {
            const idx = i;
            queue.enqueue(
                makeTask({
                    id: `off-${i}`,
                    line: 10 + i,
                    run: offscreenRuns[i],
                    shouldRun: () => offscreenWanted[idx],
                    onSkip: offscreenSkips[i],
                })
            );
        }
        const onscreenRun = jest.fn(async () => undefined);
        const onscreenSkip = jest.fn();
        queue.enqueue(
            makeTask({
                id: "on",
                line: 505,
                run: onscreenRun,
                shouldRun: () => true,
                onSkip: onscreenSkip,
            })
        );
        expect(queue.pendingCount).toBe(5);

        // User scrolls away: the four offscreen tasks are no longer wanted.
        for (let i = 0; i < offscreenWanted.length; i++) {
            offscreenWanted[i] = false;
        }

        const pruned = queue.prune();
        expect(pruned).toBe(4);
        expect(queue.pendingCount).toBe(1);
        for (let i = 0; i < 4; i++) {
            expect(offscreenSkips[i]).toHaveBeenCalledTimes(1);
        }
        expect(onscreenSkip).not.toHaveBeenCalled();

        blockerGate.resolve();
        await waitForIdle(queue);

        for (let i = 0; i < 4; i++) {
            expect(offscreenRuns[i]).not.toHaveBeenCalled();
        }
        expect(blockerRun).toHaveBeenCalledTimes(1);
        expect(onscreenRun).toHaveBeenCalledTimes(1);
        expect(queue.pendingCount).toBe(0);
        expect(queue.activeCount).toBe(0);
    });

    it("returns 0 and keeps pending tasks when every task is still wanted", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const blockerGate = deferred();
        queue.enqueue(
            makeTask({
                id: "blocker",
                line: 0,
                run: async () => {
                    await blockerGate.promise;
                },
            })
        );
        await flush();

        const run = jest.fn(async () => undefined);
        const onSkip = jest.fn();
        queue.enqueue(
            makeTask({ id: "pending", line: 1, run, shouldRun: () => true, onSkip })
        );

        expect(queue.prune()).toBe(0);
        expect(queue.pendingCount).toBe(1);
        expect(onSkip).not.toHaveBeenCalled();

        blockerGate.resolve();
        await waitForIdle(queue);
        expect(run).toHaveBeenCalledTimes(1);
    });

    it("does not skip the currently active task even if its shouldRun flips to false", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const blockerGate = deferred();
        let blockerWanted = true;
        const blockerRun = jest.fn(async () => {
            await blockerGate.promise;
        });
        const blockerSkip = jest.fn();
        queue.enqueue(
            makeTask({
                id: "blocker",
                line: 0,
                run: blockerRun,
                shouldRun: () => blockerWanted,
                onSkip: blockerSkip,
            })
        );
        await flush();

        const pendingRun = jest.fn(async () => undefined);
        queue.enqueue(
            makeTask({ id: "pending", line: 1, run: pendingRun, shouldRun: () => true })
        );

        blockerWanted = false;
        expect(queue.prune()).toBe(0);
        expect(blockerSkip).not.toHaveBeenCalled();
        expect(queue.activeCount).toBe(1);

        blockerGate.resolve();
        await waitForIdle(queue);
        expect(blockerRun).toHaveBeenCalledTimes(1);
        expect(blockerSkip).not.toHaveBeenCalled();
        expect(pendingRun).toHaveBeenCalledTimes(1);
    });

    it("returns 0 on an empty queue without throwing", () => {
        const queue = new ViewportTranslationQueue();
        expect(() => queue.prune()).not.toThrow();
        expect(queue.prune()).toBe(0);
    });

    it("treats a throwing shouldRun as not-wanted during prune", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const blockerGate = deferred();
        queue.enqueue(
            makeTask({
                id: "blocker",
                line: 0,
                run: async () => {
                    await blockerGate.promise;
                },
            })
        );
        await flush();

        let shouldRunImpl: () => boolean = () => true;
        const badRun = jest.fn(async () => undefined);
        const badSkip = jest.fn();
        queue.enqueue(
            makeTask({
                id: "bad",
                line: 1,
                run: badRun,
                shouldRun: () => shouldRunImpl(),
                onSkip: badSkip,
            })
        );
        const goodRun = jest.fn(async () => undefined);
        queue.enqueue(
            makeTask({ id: "good", line: 2, run: goodRun, shouldRun: () => true })
        );

        shouldRunImpl = () => {
            throw new Error("shouldRun exploded");
        };

        let pruned = -1;
        expect(() => {
            pruned = queue.prune();
        }).not.toThrow();
        expect(pruned).toBe(1);
        expect(badSkip).toHaveBeenCalledTimes(1);
        expect(queue.pendingCount).toBe(1);

        blockerGate.resolve();
        await waitForIdle(queue);
        expect(badRun).not.toHaveBeenCalled();
        expect(goodRun).toHaveBeenCalledTimes(1);
    });

    it("does not crash prune when an onSkip callback throws", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const blockerGate = deferred();
        queue.enqueue(
            makeTask({
                id: "blocker",
                line: 0,
                run: async () => {
                    await blockerGate.promise;
                },
            })
        );
        await flush();

        let wanted = true;
        const badRun = jest.fn(async () => undefined);
        const goodRun = jest.fn(async () => undefined);
        const goodSkip = jest.fn();
        queue.enqueue(
            makeTask({
                id: "off-a",
                line: 1,
                run: badRun,
                shouldRun: () => wanted,
                onSkip: () => {
                    throw new Error("onSkip exploded");
                },
            })
        );
        queue.enqueue(
            makeTask({
                id: "off-b",
                line: 2,
                run: goodRun,
                shouldRun: () => wanted,
                onSkip: goodSkip,
            })
        );
        expect(queue.pendingCount).toBe(2);

        wanted = false;
        let pruned = -1;
        expect(() => {
            pruned = queue.prune();
        }).not.toThrow();
        expect(pruned).toBe(2);
        expect(goodSkip).toHaveBeenCalledTimes(1);
        expect(queue.pendingCount).toBe(0);

        blockerGate.resolve();
        await waitForIdle(queue);
        expect(badRun).not.toHaveBeenCalled();
        expect(goodRun).not.toHaveBeenCalled();
    });
});

// ── ViewportTranslationQueue: enqueue-time skipping ────────────────────────

describe("ViewportTranslationQueue enqueue-time skipping", () => {
    it("skips immediately when shouldRun() is already false: onSkip called, run never called", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const run = jest.fn(async () => undefined);
        const onSkip = jest.fn();

        queue.enqueue(
            makeTask({ id: "offscreen", line: 999, run, shouldRun: () => false, onSkip })
        );

        expect(onSkip).toHaveBeenCalledTimes(1);
        expect(queue.pendingCount).toBe(0);
        expect(queue.activeCount).toBe(0);

        await waitForIdle(queue);
        expect(run).not.toHaveBeenCalled();
    });

    it("skips safely when shouldRun() throws and does not stall later tasks", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const badRun = jest.fn(async () => undefined);
        const badSkip = jest.fn();

        expect(() => {
            queue.enqueue(
                makeTask({
                    id: "bad",
                    line: 0,
                    run: badRun,
                    shouldRun: () => {
                        throw new Error("shouldRun exploded");
                    },
                    onSkip: badSkip,
                })
            );
        }).not.toThrow();

        const goodRun = jest.fn(async () => undefined);
        queue.enqueue(makeTask({ id: "good", line: 1, run: goodRun }));
        await waitForIdle(queue);

        expect(badRun).not.toHaveBeenCalled();
        expect(badSkip).toHaveBeenCalledTimes(1);
        expect(goodRun).toHaveBeenCalledTimes(1);
    });

    it("skips safely when shouldRun is missing entirely (malformed task)", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const run = jest.fn(async () => undefined);
        const onSkip = jest.fn();
        const malformed = { id: "malformed", line: 0, run, onSkip } as unknown as ViewportTask;

        expect(() => queue.enqueue(malformed)).not.toThrow();
        await waitForIdle(queue);
        expect(run).not.toHaveBeenCalled();
        expect(onSkip).toHaveBeenCalledTimes(1);
    });

    it("allows the same id to be enqueued again after an immediate skip", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const firstRun = jest.fn(async () => undefined);
        queue.enqueue(
            makeTask({ id: "x", line: 0, run: firstRun, shouldRun: () => false })
        );

        const secondRun = jest.fn(async () => undefined);
        queue.enqueue(
            makeTask({ id: "x", line: 0, run: secondRun, shouldRun: () => true })
        );
        await waitForIdle(queue);

        expect(firstRun).not.toHaveBeenCalled();
        expect(secondRun).toHaveBeenCalledTimes(1);
    });
});

// ── ViewportTranslationQueue: deduplication by id ──────────────────────────

describe("ViewportTranslationQueue deduplication by id", () => {
    it("replaces a pending task with the same id instead of queueing a duplicate", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const blockerGate = deferred();
        queue.enqueue(
            makeTask({
                id: "blocker",
                line: 0,
                run: async () => {
                    await blockerGate.promise;
                },
            })
        );
        await flush();

        const firstRun = jest.fn(async () => undefined);
        const secondRun = jest.fn(async () => undefined);
        queue.enqueue(makeTask({ id: "dup", line: 10, run: firstRun }));
        expect(queue.pendingCount).toBe(1);

        queue.enqueue(makeTask({ id: "dup", line: 10, run: secondRun }));
        expect(queue.pendingCount).toBe(1);

        blockerGate.resolve();
        await waitForIdle(queue);

        expect(firstRun).not.toHaveBeenCalled();
        expect(secondRun).toHaveBeenCalledTimes(1);
    });

    it("invokes onSkip on the replaced pending task and runs the replacement in its original FIFO slot (M3)", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const order: string[] = [];
        const blockerGate = deferred();
        queue.enqueue(
            makeTask({
                id: "blocker",
                line: 0,
                run: async () => {
                    order.push("blocker");
                    await blockerGate.promise;
                },
            })
        );
        await flush();
        expect(queue.activeCount).toBe(1);

        const firstRun = jest.fn(async () => {
            order.push("dup-first");
        });
        const firstOnSkip = jest.fn();
        queue.enqueue(
            makeTask({ id: "dup", line: 10, run: firstRun, onSkip: firstOnSkip })
        );

        const otherRun = jest.fn(async () => {
            order.push("other");
        });
        queue.enqueue(makeTask({ id: "other", line: 20, run: otherRun }));
        expect(queue.pendingCount).toBe(2);

        const secondRun = jest.fn(async () => {
            order.push("dup-second");
        });
        const secondOnSkip = jest.fn();
        queue.enqueue(
            makeTask({ id: "dup", line: 10, run: secondRun, onSkip: secondOnSkip })
        );

        // The replaced task is skipped immediately (exactly once) and the
        // pending count does not grow: the replacement takes its slot.
        expect(firstOnSkip).toHaveBeenCalledTimes(1);
        expect(queue.pendingCount).toBe(2);

        blockerGate.resolve();
        await waitForIdle(queue);

        expect(firstRun).not.toHaveBeenCalled();
        expect(firstOnSkip).toHaveBeenCalledTimes(1);
        expect(secondRun).toHaveBeenCalledTimes(1);
        expect(secondOnSkip).not.toHaveBeenCalled();
        expect(otherRun).toHaveBeenCalledTimes(1);
        // "dup-second" runs ahead of "other" (enqueued after the original
        // "dup" task but before the replacement), proving it inherited the
        // original task's FIFO slot rather than joining the tail.
        expect(order).toEqual(["blocker", "dup-second", "other"]);
    });

    it("allows re-enqueueing the same id after the previous task completed", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const run = jest.fn(async () => undefined);

        queue.enqueue(makeTask({ id: "x", line: 0, run }));
        await waitForIdle(queue);
        expect(run).toHaveBeenCalledTimes(1);

        queue.enqueue(makeTask({ id: "x", line: 0, run }));
        await waitForIdle(queue);
        expect(run).toHaveBeenCalledTimes(2);
    });

    it("queues a same-id task submitted while the original is active (runs sequentially)", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const gate = deferred();
        const order: string[] = [];

        queue.enqueue(
            makeTask({
                id: "same",
                line: 0,
                run: async () => {
                    order.push("first");
                    await gate.promise;
                },
            })
        );
        await flush();

        queue.enqueue(
            makeTask({
                id: "same",
                line: 0,
                run: async () => {
                    order.push("second");
                },
            })
        );
        expect(queue.pendingCount).toBe(1);
        expect(queue.activeCount).toBe(1);

        gate.resolve();
        await waitForIdle(queue);
        expect(order).toEqual(["first", "second"]);
    });
});

// ── ViewportTranslationQueue: error isolation ──────────────────────────────

describe("ViewportTranslationQueue error isolation", () => {
    it("a rejected run() does not stall subsequent queued tasks", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const order: string[] = [];

        queue.enqueue(
            makeTask({
                id: "rejecter",
                line: 0,
                run: async () => {
                    order.push("rejecter");
                    throw new Error("translation failed");
                },
            })
        );
        queue.enqueue(
            makeTask({
                id: "good-1",
                line: 1,
                run: async () => {
                    order.push("good-1");
                },
            })
        );
        queue.enqueue(
            makeTask({
                id: "good-2",
                line: 2,
                run: async () => {
                    order.push("good-2");
                },
            })
        );

        await waitForIdle(queue);
        expect(order).toEqual(["rejecter", "good-1", "good-2"]);
        expect(queue.pendingCount).toBe(0);
        expect(queue.activeCount).toBe(0);
    });

    it("a synchronously throwing run() is swallowed and the queue keeps draining", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const order: string[] = [];

        queue.enqueue(
            makeTask({
                id: "thrower",
                line: 0,
                run: () => {
                    order.push("thrower");
                    throw new Error("sync explosion");
                },
            })
        );
        queue.enqueue(
            makeTask({
                id: "after",
                line: 1,
                run: async () => {
                    order.push("after");
                },
            })
        );

        await waitForIdle(queue);
        expect(order).toEqual(["thrower", "after"]);
    });

    it("keeps activeCount consistent after a failing task finishes", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        queue.enqueue(
            makeTask({
                id: "bad",
                line: 0,
                run: async () => {
                    throw new Error("nope");
                },
            })
        );
        await waitForIdle(queue);
        expect(queue.activeCount).toBe(0);
        expect(queue.pendingCount).toBe(0);
    });
});

// ── ViewportTranslationQueue: clear ────────────────────────────────────────

describe("ViewportTranslationQueue clear", () => {
    it("drops all pending tasks, invokes onSkip on each, and leaves the active task consistent", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const blockerGate = deferred();
        const blockerRun = jest.fn(async () => {
            await blockerGate.promise;
        });
        queue.enqueue(makeTask({ id: "blocker", line: 0, run: blockerRun }));
        await flush();
        expect(queue.activeCount).toBe(1);

        const runs = [jest.fn(async () => undefined), jest.fn(async () => undefined), jest.fn(async () => undefined)];
        const skips = [jest.fn(), jest.fn(), jest.fn()];
        for (let i = 0; i < 3; i++) {
            queue.enqueue(
                makeTask({
                    id: `pending-${i}`,
                    line: 10 + i,
                    run: runs[i],
                    shouldRun: () => true,
                    onSkip: skips[i],
                })
            );
        }
        expect(queue.pendingCount).toBe(3);

        queue.clear();
        expect(queue.pendingCount).toBe(0);
        // The in-flight task is unaffected by clear().
        expect(queue.activeCount).toBe(1);
        for (let i = 0; i < 3; i++) {
            expect(skips[i]).toHaveBeenCalledTimes(1);
        }

        blockerGate.resolve();
        await waitForIdle(queue);

        expect(blockerRun).toHaveBeenCalledTimes(1);
        for (let i = 0; i < 3; i++) {
            expect(runs[i]).not.toHaveBeenCalled();
        }
        expect(queue.activeCount).toBe(0);
        expect(queue.pendingCount).toBe(0);
    });

    it("does not crash clear when an onSkip callback throws", async () => {
        const queue = new ViewportTranslationQueue({ getMaxConcurrency: () => 1 });
        const blockerGate = deferred();
        queue.enqueue(
            makeTask({
                id: "blocker",
                line: 0,
                run: async () => {
                    await blockerGate.promise;
                },
            })
        );
        await flush();

        const goodSkip = jest.fn();
        queue.enqueue(
            makeTask({
                id: "bad-skip",
                line: 1,
                run: async () => undefined,
                shouldRun: () => true,
                onSkip: () => {
                    throw new Error("onSkip exploded");
                },
            })
        );
        queue.enqueue(
            makeTask({
                id: "good-skip",
                line: 2,
                run: async () => undefined,
                shouldRun: () => true,
                onSkip: goodSkip,
            })
        );
        expect(queue.pendingCount).toBe(2);

        expect(() => queue.clear()).not.toThrow();
        expect(queue.pendingCount).toBe(0);
        expect(goodSkip).toHaveBeenCalledTimes(1);

        blockerGate.resolve();
        await waitForIdle(queue);
        expect(queue.activeCount).toBe(0);
    });

    it("clearing an empty queue is a no-op that does not throw", () => {
        const queue = new ViewportTranslationQueue();
        expect(() => queue.clear()).not.toThrow();
        expect(queue.pendingCount).toBe(0);
        expect(queue.activeCount).toBe(0);
    });
});
