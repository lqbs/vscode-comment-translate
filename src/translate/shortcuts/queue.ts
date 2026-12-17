export const MAX_COOLDOWN_MS = 10_000;

export interface SerialTaskQueueOptions {
	getCooldownMs?: () => number;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}

/**
 * Serial task queue with a finish-to-start cooldown.
 *
 * The cooldown is measured from the moment the previous task finishes
 * (`lastFinishedAt`, recorded in a `finally` block when a task settles)
 * until the next task starts. It is not start-to-start and it is not
 * idle-time based: a long-running task does not consume its cooldown
 * while it is running.
 */
export class SerialTaskQueue {
	private chain: Promise<void> = Promise.resolve();
	private lastFinishedAt: number | null = null;
	private generation = 0;
	private readonly getCooldownMs?: () => number;
	private readonly sleep: (ms: number) => Promise<void>;
	private readonly now: () => number;

	constructor(options?: SerialTaskQueueOptions) {
		this.getCooldownMs = options?.getCooldownMs;
		this.sleep =
			options?.sleep ??
			((ms: number) =>
				new Promise<void>((resolve) => {
					setTimeout(resolve, ms);
				}));
		this.now = options?.now ?? (() => Date.now());
	}

	/**
	 * Resolve the configured cooldown, clamped to `MAX_COOLDOWN_MS`.
	 * Finite positive numbers are clamped; non-finite or `<= 0` values
	 * (and any failure reading the cooldown) resolve to `0`.
	 */
	private resolveCooldownMs(): number {
		let rawCooldown: number;
		try {
			rawCooldown = this.getCooldownMs ? this.getCooldownMs() : 0;
		} catch {
			return 0;
		}
		if (typeof rawCooldown !== 'number' || !Number.isFinite(rawCooldown) || rawCooldown <= 0) {
			return 0;
		}
		return Math.min(rawCooldown, MAX_COOLDOWN_MS);
	}

	enqueue<T>(task: () => Promise<T>): Promise<T> {
		const run = async (): Promise<T> => {
			if (this.lastFinishedAt !== null) {
				try {
					const cooldownMs = this.resolveCooldownMs();
					if (cooldownMs > 0) {
						const remaining = cooldownMs - (this.now() - this.lastFinishedAt);
						if (remaining > 0) {
							await this.sleep(remaining);
						}
					}
				} catch {
					// Cooldown infrastructure failures must never abort or drop
					// the enqueued task; proceed without waiting.
				}
			}
			const runGen = this.generation;
			try {
				return await task();
			} finally {
				if (this.generation === runGen) {
					this.lastFinishedAt = this.now();
				}
			}
		};

		const result = this.chain.then(run);
		this.chain = result.then(
			() => undefined,
			() => undefined
		);
		return result;
	}

	reset(): void {
		this.generation++;
		this.lastFinishedAt = null;
	}
}
