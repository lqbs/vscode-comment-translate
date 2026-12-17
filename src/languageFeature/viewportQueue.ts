export interface LineRange {
	startLine: number;
	endLine: number;
}

export interface ViewportTask {
	id: string;
	line: number;
	shouldRun: () => boolean;
	run: () => Promise<void>;
	onSkip?: () => void;
}

export interface ViewportTranslationQueueOptions {
	getMaxConcurrency?: () => number;
	getAnchorLine?: () => number;
}

export function expandLineRange(range: LineRange, overscanLines: number, maxLine: number): LineRange {
	const safeMax = Number.isFinite(maxLine) ? Math.max(0, Math.floor(maxLine)) : 0;
	const safeOverscan = Number.isFinite(overscanLines) && overscanLines > 0 ? Math.floor(overscanLines) : 0;
	const lo = Math.min(range.startLine, range.endLine);
	const hi = Math.max(range.startLine, range.endLine);
	const loFloor = Number.isFinite(lo) ? Math.floor(lo) : 0;
	const hiFloor = Number.isFinite(hi) ? Math.floor(hi) : loFloor;
	const startLine = Math.min(Math.max(loFloor - safeOverscan, 0), safeMax);
	const endLine = Math.max(startLine, Math.min(hiFloor + safeOverscan, safeMax));
	return {
		startLine,
		endLine,
	};
}

export function normalizeLineRanges(ranges: readonly LineRange[], overscanLines: number, maxLine: number): LineRange[] {
	if (ranges.length === 0) {
		return [];
	}
	const expanded = ranges.map((range) => expandLineRange(range, overscanLines, maxLine));
	expanded.sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
	const merged: LineRange[] = [];
	for (const range of expanded) {
		const prev = merged.length > 0 ? merged[merged.length - 1] : undefined;
		if (!prev || range.startLine > prev.endLine + 1) {
			merged.push({ startLine: range.startLine, endLine: range.endLine });
		} else {
			prev.endLine = Math.max(prev.endLine, range.endLine);
		}
	}
	return merged;
}

export function isLineInRanges(line: number, ranges: readonly LineRange[]): boolean {
	return ranges.some((range) => line >= range.startLine && line <= range.endLine);
}

export function rangeIntersectsLineRanges(startLine: number, endLine: number, ranges: readonly LineRange[]): boolean {
	const lo = Math.min(startLine, endLine);
	const hi = Math.max(startLine, endLine);
	return ranges.some((range) => lo <= range.endLine && hi >= range.startLine);
}

function safeShouldRun(task: ViewportTask): boolean {
	try {
		return task.shouldRun();
	} catch {
		return false;
	}
}

function safeOnSkip(task: ViewportTask): void {
	try {
		task.onSkip?.();
	} catch {
		// Swallow so a faulty onSkip never stalls the scheduler.
	}
}

export class ViewportTranslationQueue {
	private readonly _options: ViewportTranslationQueueOptions;
	private readonly _pending = new Map<string, { task: ViewportTask; seq: number }>();
	private _activeCount = 0;
	private _nextSeq = 0;

	constructor(options?: ViewportTranslationQueueOptions) {
		this._options = options ?? {};
	}

	get pendingCount(): number {
		return this._pending.size;
	}

	get activeCount(): number {
		return this._activeCount;
	}

	enqueue(task: ViewportTask): void {
		if (!safeShouldRun(task)) {
			safeOnSkip(task);
			return;
		}
		const existing = this._pending.get(task.id);
		if (existing) {
			safeOnSkip(existing.task);
			this._pending.set(task.id, { task, seq: existing.seq });
		} else {
			this._pending.set(task.id, { task, seq: this._nextSeq });
			this._nextSeq += 1;
		}
		this.pump();
	}

	prune(): number {
		let pruned = 0;
		for (const [id, entry] of Array.from(this._pending.entries())) {
			if (this._pending.get(id) !== entry) {
				continue;
			}
			if (!safeShouldRun(entry.task)) {
				this._pending.delete(id);
				safeOnSkip(entry.task);
				pruned += 1;
			}
		}
		return pruned;
	}

	clear(): void {
		const pending = Array.from(this._pending.values());
		this._pending.clear();
		for (const entry of pending) {
			safeOnSkip(entry.task);
		}
	}

	private resolveMaxConcurrency(): number {
		try {
			const raw = this._options.getMaxConcurrency?.() ?? 2;
			if (!Number.isFinite(raw)) {
				return 2;
			}
			return Math.max(1, Math.floor(raw));
		} catch {
			return 2;
		}
	}

	private safeGetAnchorLine(): number | undefined {
		try {
			const anchor = this._options.getAnchorLine?.();
			return anchor !== undefined && Number.isFinite(anchor) ? anchor : undefined;
		} catch {
			return undefined;
		}
	}

	private pump(): void {
		const maxConcurrency = this.resolveMaxConcurrency();
		while (this._activeCount < maxConcurrency && this._pending.size > 0) {
			this.prune();
			if (this._pending.size === 0) {
				break;
			}
			const anchor = this.safeGetAnchorLine();
			let bestId: string | undefined;
			let bestEntry: { task: ViewportTask; seq: number } | undefined;
			for (const [id, entry] of this._pending.entries()) {
				if (bestEntry === undefined) {
					bestId = id;
					bestEntry = entry;
					continue;
				}
				if (anchor !== undefined) {
					const dist = Math.abs(entry.task.line - anchor);
					const bestDist = Math.abs(bestEntry.task.line - anchor);
					if (dist < bestDist || (dist === bestDist && entry.seq < bestEntry.seq)) {
						bestId = id;
						bestEntry = entry;
					}
				} else if (entry.seq < bestEntry.seq) {
					bestId = id;
					bestEntry = entry;
				}
			}
			if (bestId === undefined || bestEntry === undefined) {
				break;
			}
			const task = bestEntry.task;
			this._pending.delete(bestId);
			this._activeCount += 1;
			void (async () => {
				try {
					if (!safeShouldRun(task)) {
						safeOnSkip(task);
						return;
					}
					await task.run();
				} catch {
					// Swallow so the scheduler never stalls.
				} finally {
					this._activeCount = Math.max(0, this._activeCount - 1);
					this.pump();
				}
			})();
		}
	}
}
