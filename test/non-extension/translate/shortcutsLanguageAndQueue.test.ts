import {
	SHORTCUTS_FROM_LANG,
	SHORTCUTS_TO_SIMPLIFIED,
	SHORTCUTS_TO_TRADITIONAL,
	ShortcutsUnsupportedLanguageError,
	isEnglishSource,
	isSupportedShortcutsLanguage,
	normalizeChineseTarget,
	resolveEnglishToChinesePair,
} from '../../../src/translate/shortcuts/language';
import { MAX_COOLDOWN_MS, SerialTaskQueue } from '../../../src/translate/shortcuts/queue';

function deferred<T = void>(): {
	promise: Promise<T>;
	resolve: (value: T | PromiseLike<T>) => void;
	reject: (reason?: unknown) => void;
} {
	let resolve!: (value: T | PromiseLike<T>) => void;
	let reject!: (reason?: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

const delay = (ms: number): Promise<void> =>
	new Promise<void>((resolve) => {
		setTimeout(resolve, ms);
	});

describe('shortcuts language constants', () => {
	test('SHORTCUTS_FROM_LANG is en_US', () => {
		expect(SHORTCUTS_FROM_LANG).toBe('en_US');
	});

	test('SHORTCUTS_TO_SIMPLIFIED is zh_CN', () => {
		expect(SHORTCUTS_TO_SIMPLIFIED).toBe('zh_CN');
	});

	test('SHORTCUTS_TO_TRADITIONAL is zh_TW', () => {
		expect(SHORTCUTS_TO_TRADITIONAL).toBe('zh_TW');
	});

	test('all constants use underscore format (no hyphens)', () => {
		for (const code of [
			SHORTCUTS_FROM_LANG,
			SHORTCUTS_TO_SIMPLIFIED,
			SHORTCUTS_TO_TRADITIONAL,
		]) {
			expect(code).not.toContain('-');
			expect(code).toMatch(/^[a-z]{2}_[A-Z]{2}$/);
		}
	});
});

describe('ShortcutsUnsupportedLanguageError', () => {
	test('has the correct name, from and to properties and extends Error', () => {
		const err = new ShortcutsUnsupportedLanguageError('ja', 'en');
		expect(err.name).toBe('ShortcutsUnsupportedLanguageError');
		expect(err.from).toBe('ja');
		expect(err.to).toBe('en');
		expect(err).toBeInstanceOf(Error);
		expect(err).toBeInstanceOf(ShortcutsUnsupportedLanguageError);
	});

	test('default message mentions the received pair', () => {
		const err = new ShortcutsUnsupportedLanguageError('fr', 'de');
		expect(err.message).toContain('fr');
		expect(err.message).toContain('de');
	});

	test('preserves a custom message when one is supplied', () => {
		const err = new ShortcutsUnsupportedLanguageError('ja', 'en', 'custom message');
		expect(err.message).toBe('custom message');
		expect(err.from).toBe('ja');
		expect(err.to).toBe('en');
	});
});

describe('isEnglishSource', () => {
	test.each([undefined, '', 'auto', 'en', 'en-US', 'en_US', 'en-GB', 'en-US-x-custom'])(
		'accepts %j as an English source',
		(code) => {
			expect(isEnglishSource(code)).toBe(true);
		}
	);

	test('does not throw a TypeError for a null runtime input', () => {
		expect(() => isEnglishSource(null as any)).not.toThrow();
		expect(isEnglishSource(null as any)).toBe(false);
	});

	test.each(['ja', 'zh-CN', 'fr', 'de', 'english'])(
		'rejects %j as a non-English source',
		(code) => {
			expect(isEnglishSource(code)).toBe(false);
		}
	);

	test('accepts other English regional codes and case variants', () => {
		expect(isEnglishSource('en-AU')).toBe(true);
		expect(isEnglishSource('EN')).toBe(true);
		expect(isEnglishSource('En-us')).toBe(true);
	});

	test('rejects other non-English codes', () => {
		expect(isEnglishSource('ko')).toBe(false);
		expect(isEnglishSource('zh_TW')).toBe(false);
		expect(isEnglishSource('es')).toBe(false);
	});
});

describe('normalizeChineseTarget', () => {
	test.each(['zh', 'zh-CN', 'zh_CN', 'zh-cn', 'zh-Hans', 'zh-SG', 'zh-Hans-CN', 'zh-Hans-SG'])(
		'normalizes %j to zh_CN (simplified)',
		(code) => {
			expect(normalizeChineseTarget(code)).toBe('zh_CN');
			expect(normalizeChineseTarget(code)).toBe(SHORTCUTS_TO_SIMPLIFIED);
		}
	);

	test.each(['zh-TW', 'zh_TW', 'zh-Hant', 'zh-HK', 'zh-MO', 'zh-Hant-TW', 'zh-Hant-HK'])(
		'normalizes %j to zh_TW (traditional)',
		(code) => {
			expect(normalizeChineseTarget(code)).toBe('zh_TW');
			expect(normalizeChineseTarget(code)).toBe(SHORTCUTS_TO_TRADITIONAL);
		}
	);

	test('does not throw a TypeError for a null runtime input', () => {
		expect(() => normalizeChineseTarget(null as any)).not.toThrow();
		expect(normalizeChineseTarget(null as any)).toBeUndefined();
	});

	test.each(['en', 'ja', 'auto', '', undefined, 'fr', 'de', 'en-US', 'ko'])(
		'returns undefined for non-Chinese target %j',
		(code) => {
			expect(normalizeChineseTarget(code)).toBeUndefined();
		}
	);

	test('is case-insensitive for Chinese targets', () => {
		expect(normalizeChineseTarget('ZH-CN')).toBe('zh_CN');
		expect(normalizeChineseTarget('ZH-tw')).toBe('zh_TW');
		expect(normalizeChineseTarget('Zh-Hant')).toBe('zh_TW');
	});
});

describe('resolveEnglishToChinesePair', () => {
	test('resolves auto -> zh-CN to en_US / zh_CN', () => {
		expect(resolveEnglishToChinesePair('auto', 'zh-CN')).toEqual({
			detectFrom: 'en_US',
			detectTo: 'zh_CN',
		});
	});

	test('resolves en -> zh-TW to en_US / zh_TW', () => {
		expect(resolveEnglishToChinesePair('en', 'zh-TW')).toEqual({
			detectFrom: 'en_US',
			detectTo: 'zh_TW',
		});
	});

	test('resolves en-US -> zh-Hant to en_US / zh_TW', () => {
		expect(resolveEnglishToChinesePair('en-US', 'zh-Hant')).toEqual({
			detectFrom: 'en_US',
			detectTo: 'zh_TW',
		});
	});

	test('resolves en-GB -> zh-HK to en_US / zh_TW', () => {
		expect(resolveEnglishToChinesePair('en-GB', 'zh-HK')).toEqual({
			detectFrom: 'en_US',
			detectTo: 'zh_TW',
		});
	});

	test('resolves en-US-x-custom -> zh-CN to en_US / zh_CN', () => {
		expect(resolveEnglishToChinesePair('en-US-x-custom', 'zh-CN')).toEqual({
			detectFrom: 'en_US',
			detectTo: 'zh_CN',
		});
	});

	test('resolves zh-Hans-CN to simplified and zh-Hant-TW to traditional', () => {
		expect(resolveEnglishToChinesePair('en', 'zh-Hans-CN')).toEqual({
			detectFrom: 'en_US',
			detectTo: 'zh_CN',
		});
		expect(resolveEnglishToChinesePair('en', 'zh-Hant-TW')).toEqual({
			detectFrom: 'en_US',
			detectTo: 'zh_TW',
		});
	});

	test('resolves zh-Hans-SG to simplified and zh-Hant-HK to traditional', () => {
		expect(resolveEnglishToChinesePair('en', 'zh-Hans-SG')).toEqual({
			detectFrom: 'en_US',
			detectTo: 'zh_CN',
		});
		expect(resolveEnglishToChinesePair('en', 'zh-Hant-HK')).toEqual({
			detectFrom: 'en_US',
			detectTo: 'zh_TW',
		});
	});

	test('throws ShortcutsUnsupportedLanguageError (not TypeError) for null runtime inputs', () => {
		let caughtFrom: unknown;
		try {
			resolveEnglishToChinesePair(null as any, 'zh-CN');
		} catch (err) {
			caughtFrom = err;
		}
		expect(caughtFrom).toBeInstanceOf(ShortcutsUnsupportedLanguageError);
		expect(caughtFrom).not.toBeInstanceOf(TypeError);

		let caughtTo: unknown;
		try {
			resolveEnglishToChinesePair('en', null as any);
		} catch (err) {
			caughtTo = err;
		}
		expect(caughtTo).toBeInstanceOf(ShortcutsUnsupportedLanguageError);
		expect(caughtTo).not.toBeInstanceOf(TypeError);
	});

	test('treats an undefined source like auto', () => {
		expect(resolveEnglishToChinesePair(undefined, 'zh-CN')).toEqual({
			detectFrom: 'en_US',
			detectTo: 'zh_CN',
		});
	});

	test('treats an empty source like auto', () => {
		expect(resolveEnglishToChinesePair('', 'zh-TW')).toEqual({
			detectFrom: 'en_US',
			detectTo: 'zh_TW',
		});
	});

	test('treats a bare zh target as simplified Chinese', () => {
		expect(resolveEnglishToChinesePair('en', 'zh')).toEqual({
			detectFrom: 'en_US',
			detectTo: 'zh_CN',
		});
	});

	test('always returns underscore-format codes for every valid combination', () => {
		const pairs: Array<[string | undefined, string]> = [
			['auto', 'zh-CN'],
			['en', 'zh-TW'],
			['en-US', 'zh'],
			['en_US', 'zh-Hans'],
			['en-GB', 'zh-Hant'],
			[undefined, 'zh-SG'],
			['en', 'zh-MO'],
		];
		for (const [from, to] of pairs) {
			const pair = resolveEnglishToChinesePair(from, to);
			expect(pair.detectFrom).toBe('en_US');
			expect(pair.detectTo).toMatch(/^zh_(CN|TW)$/);
			expect(pair.detectFrom).not.toContain('-');
			expect(pair.detectTo).not.toContain('-');
		}
	});

	test.each([
		['auto', 'en'],
		['en', 'en'],
		['en', 'en-US'],
		['auto', 'auto'],
		['en', 'auto'],
		['en', ''],
		['auto', undefined],
	] as Array<[string, string | undefined]>)(
		'defaults %s -> %j to en_US / zh_CN',
		(from, to) => {
			expect(resolveEnglishToChinesePair(from, to)).toEqual({
				detectFrom: 'en_US',
				detectTo: 'zh_CN',
			});
		}
	);

	test.each([
		['en', 'ja'],
		['auto', 'fr'],
		['en', 'de'],
		['en', 'ko'],
		['en', 'chinese'],
		['ja', 'zh-CN'],
		['zh-CN', 'en'],
		['zh-TW', 'zh-CN'],
		['fr', 'zh-CN'],
		['zh-CN', 'zh-TW'],
		['de', 'zh-TW'],
	] as Array<[string, string]>)(
		'throws ShortcutsUnsupportedLanguageError for %s -> %s',
		(from, to) => {
			let caught: unknown;
			try {
				resolveEnglishToChinesePair(from, to);
			} catch (err) {
				caught = err;
			}
			expect(caught).toBeInstanceOf(ShortcutsUnsupportedLanguageError);
			const error = caught as ShortcutsUnsupportedLanguageError;
			expect(error.name).toBe('ShortcutsUnsupportedLanguageError');
			expect(error.from).toBe(from);
			expect(error.to).toBe(to);
		}
	);

	test('defaults to en_US / zh_CN when the target is omitted', () => {
		expect(resolveEnglishToChinesePair('en')).toEqual({
			detectFrom: 'en_US',
			detectTo: 'zh_CN',
		});
		expect(resolveEnglishToChinesePair()).toEqual({
			detectFrom: 'en_US',
			detectTo: 'zh_CN',
		});
	});
});

describe('isSupportedShortcutsLanguage', () => {
	test.each(['auto', 'en', 'en-US', 'en_US', 'en-GB'])(
		'supports %j',
		(code) => {
			expect(isSupportedShortcutsLanguage(code)).toBe(true);
		}
	);

	test.each(['zh-CN', 'zh-TW', 'ja', 'fr', '', 'de', 'ko', 'es'])(
		'does not support %j',
		(code) => {
			expect(isSupportedShortcutsLanguage(code)).toBe(false);
		}
	);

	test('supports English regional codes and rejects Chinese variants', () => {
		expect(isSupportedShortcutsLanguage('en-US')).toBe(true);
		expect(isSupportedShortcutsLanguage('en_GB')).toBe(true);
		expect(isSupportedShortcutsLanguage('en-US-x-custom')).toBe(true);
		expect(isSupportedShortcutsLanguage('zh')).toBe(false);
		expect(isSupportedShortcutsLanguage('zh-Hant')).toBe(false);
		expect(isSupportedShortcutsLanguage('zh-HK')).toBe(false);
		expect(isSupportedShortcutsLanguage('zh-Hans-SG')).toBe(false);
		expect(isSupportedShortcutsLanguage('zh-Hant-HK')).toBe(false);
	});

	test('does not support whitespace-only input', () => {
		expect(isSupportedShortcutsLanguage('   ')).toBe(false);
	});

	test('does not throw a TypeError for a null runtime input', () => {
		expect(() => isSupportedShortcutsLanguage(null as any)).not.toThrow();
		expect(isSupportedShortcutsLanguage(null as any)).toBe(false);
	});
});

describe('SerialTaskQueue', () => {
	test('runs a single task and resolves with its value', async () => {
		const queue = new SerialTaskQueue();
		await expect(queue.enqueue(async () => 42)).resolves.toBe(42);
	});

	test('works with no constructor options at all', async () => {
		const queue = new SerialTaskQueue();
		const results = await Promise.all([
			queue.enqueue(async () => 'a'),
			queue.enqueue(async () => 'b'),
		]);
		expect(results).toEqual(['a', 'b']);
	});

	test('serializes 4 concurrently enqueued tasks strictly one at a time (max concurrency 1)', async () => {
		const queue = new SerialTaskQueue();
		let active = 0;
		let maxActive = 0;
		const started: number[] = [];
		const finished: number[] = [];

		// Delays are deliberately inverse to enqueue order: if the tasks ran
		// in parallel they would finish in reverse order, and maxActive > 1.
		const taskDelays = [30, 0, 20, 10];
		const promises = taskDelays.map((ms, index) =>
			queue.enqueue(async () => {
				started.push(index);
				active += 1;
				maxActive = Math.max(maxActive, active);
				await delay(ms);
				active -= 1;
				finished.push(index);
				return index;
			})
		);

		const results = await Promise.all(promises);
		expect(results).toEqual([0, 1, 2, 3]);
		expect(started).toEqual([0, 1, 2, 3]);
		expect(finished).toEqual([0, 1, 2, 3]);
		expect(maxActive).toBe(1);
	});

	test('a task does not start until the previously enqueued task settles', async () => {
		const queue = new SerialTaskQueue();
		const gate = deferred<void>();
		const events: string[] = [];

		const first = queue.enqueue(async () => {
			events.push('first:start');
			await gate.promise;
			events.push('first:end');
			return 'first';
		});
		const second = queue.enqueue(async () => {
			events.push('second:start');
			return 'second';
		});

		// Give the queue a chance to (incorrectly) start the second task.
		await delay(20);
		expect(events).toEqual(['first:start']);

		gate.resolve(undefined);
		await expect(Promise.all([first, second])).resolves.toEqual([
			'first',
			'second',
		]);
		expect(events).toEqual(['first:start', 'first:end', 'second:start']);
	});

	test('a rejected task does not block later tasks (error isolation)', async () => {
		const queue = new SerialTaskQueue();
		const boom = new Error('boom');

		const first = queue.enqueue(async () => {
			throw boom;
		});
		const second = queue.enqueue(async () => 'second-ok');
		const third = queue.enqueue(async () => {
			throw new Error('third failure');
		});
		const fourth = queue.enqueue(async () => 'fourth-ok');

		await expect(first).rejects.toBe(boom);
		await expect(second).resolves.toBe('second-ok');
		await expect(third).rejects.toThrow('third failure');
		await expect(fourth).resolves.toBe('fourth-ok');
	});

	test('propagates the exact rejection reason (identity preserved)', async () => {
		const queue = new SerialTaskQueue();
		const failure = new TypeError('specific failure');
		await expect(
			queue.enqueue(async () => {
				throw failure;
			})
		).rejects.toBe(failure);
	});

	test('keeps FIFO order across many sequentially awaited tasks', async () => {
		const queue = new SerialTaskQueue();
		const order: number[] = [];
		for (let i = 0; i < 5; i += 1) {
			const value = await queue.enqueue(async () => {
				order.push(i);
				return i * 10;
			});
			expect(value).toBe(i * 10);
		}
		expect(order).toEqual([0, 1, 2, 3, 4]);
	});

	test('does not sleep before the first task even when a cooldown is configured', async () => {
		let current = 1000;
		const sleep = jest.fn(async (_ms: number) => {
			// no-op: the fake clock is advanced explicitly by the test tasks
		});
		const queue = new SerialTaskQueue({
			getCooldownMs: () => 100,
			sleep,
			now: () => current,
		});

		await queue.enqueue(async () => {
			current += 10;
			return 'first';
		});

		expect(sleep).not.toHaveBeenCalled();
	});

	test('sleeps for the full cooldown between tasks when no time has elapsed', async () => {
		let current = 1000;
		const sleepCalls: number[] = [];
		const sleep = jest.fn(async (ms: number) => {
			sleepCalls.push(ms);
			current += ms;
		});
		const queue = new SerialTaskQueue({
			getCooldownMs: () => 100,
			sleep,
			now: () => current,
		});

		await queue.enqueue(async () => 'one');
		await queue.enqueue(async () => 'two');
		await queue.enqueue(async () => 'three');

		// Before task 2 and before task 3: 100ms cooldown each, nothing elapsed.
		expect(sleepCalls).toEqual([100, 100]);
		expect(sleep).toHaveBeenCalledTimes(2);
		expect(sleep).toHaveBeenCalledWith(100);
	});

	test('sleeps only for the remaining cooldown when some time already elapsed', async () => {
		let currentTime = 1000;
		const sleepCalls: number[] = [];
		const sleep = jest.fn(async (ms: number) => {
			sleepCalls.push(ms);
			currentTime += ms;
		});
		const queue = new SerialTaskQueue({
			getCooldownMs: () => 100,
			sleep,
			now: () => currentTime,
		});

		// Finish-to-start cooldown: lastFinishedAt is recorded in the
		// finally block when task 1 completes, so time consumed *during*
		// task 1 does not count towards the cooldown.
		await queue.enqueue(async () => 'one');
		// 40ms elapse after task 1 finished, before task 2 is enqueued.
		currentTime += 40;
		await queue.enqueue(async () => 'two');

		// 100ms cooldown - 40ms elapsed since task 1 finished = 60ms sleep.
		expect(sleepCalls).toEqual([60]);
		expect(sleep).toHaveBeenCalledWith(60);
	});

	test('does not sleep when more than the cooldown already elapsed', async () => {
		let currentTime = 1000;
		const sleep = jest.fn(async (_ms: number) => {
			currentTime += _ms;
		});
		const queue = new SerialTaskQueue({
			getCooldownMs: () => 100,
			sleep,
			now: () => currentTime,
		});

		await queue.enqueue(async () => 'one');
		// 250ms elapse after task 1 finished (past the 100ms cooldown).
		currentTime += 250;
		await queue.enqueue(async () => 'two');

		expect(sleep).not.toHaveBeenCalled();
	});

	test('does not sleep when the cooldown is zero or unset', async () => {
		const sleep = jest.fn(async (_ms: number) => undefined);
		const queue = new SerialTaskQueue({
			getCooldownMs: () => 0,
			sleep,
			now: () => 5000,
		});

		await queue.enqueue(async () => 'one');
		await queue.enqueue(async () => 'two');
		await queue.enqueue(async () => 'three');

		expect(sleep).not.toHaveBeenCalled();
	});

	test('reads the cooldown dynamically before each subsequent task', async () => {
		let current = 0;
		let cooldown = 0;
		const sleepCalls: number[] = [];
		const queue = new SerialTaskQueue({
			getCooldownMs: () => cooldown,
			sleep: async (ms: number) => {
				sleepCalls.push(ms);
				current += ms;
			},
			now: () => current,
		});

		// Task 1 enables a 50ms cooldown as a side effect; task 2 must honour it.
		await queue.enqueue(async () => {
			cooldown = 50;
			return 'one';
		});
		await queue.enqueue(async () => 'two');

		expect(sleepCalls).toEqual([50]);
	});

	test('applies the cooldown even after a task fails', async () => {
		let current = 1000;
		const sleepCalls: number[] = [];
		const queue = new SerialTaskQueue({
			getCooldownMs: () => 80,
			sleep: async (ms: number) => {
				sleepCalls.push(ms);
				current += ms;
			},
			now: () => current,
		});

		await expect(
			queue.enqueue(async () => {
				throw new Error('fail');
			})
		).rejects.toThrow('fail');
		await queue.enqueue(async () => 'after-failure');

		expect(sleepCalls).toEqual([80]);
	});

	test('reset() clears the cooldown so the next task runs immediately', async () => {
		let current = 1000;
		const sleep = jest.fn(async (_ms: number) => {
			current += _ms;
		});
		const queue = new SerialTaskQueue({
			getCooldownMs: () => 100,
			sleep,
			now: () => current,
		});

		await queue.enqueue(async () => 'one');
		queue.reset();
		await queue.enqueue(async () => 'two');

		expect(sleep).not.toHaveBeenCalled();
	});

	test('reset() on a fresh queue is a no-op and the queue still works', async () => {
		const queue = new SerialTaskQueue();
		queue.reset();
		await expect(queue.enqueue(async () => 'ok')).resolves.toBe('ok');
	});

	test('reset() does not cancel or drop already-queued tasks', async () => {
		const queue = new SerialTaskQueue();
		const gate = deferred<void>();
		const started: string[] = [];

		const first = queue.enqueue(async () => {
			started.push('first');
			await gate.promise;
			return 'first';
		});
		const second = queue.enqueue(async () => {
			started.push('second');
			return 'second';
		});

		queue.reset();
		gate.resolve(undefined);

		await expect(Promise.all([first, second])).resolves.toEqual([
			'first',
			'second',
		]);
		expect(started).toEqual(['first', 'second']);
	});

	test('cooldown re-arms after reset once another task has finished', async () => {
		let current = 1000;
		const sleepCalls: number[] = [];
		const queue = new SerialTaskQueue({
			getCooldownMs: () => 100,
			sleep: async (ms: number) => {
				sleepCalls.push(ms);
				current += ms;
			},
			now: () => current,
		});

		await queue.enqueue(async () => 'one');
		queue.reset();
		await queue.enqueue(async () => 'two');
		// No sleep was needed before task 2 thanks to reset(),
		// but task 3 must wait a full cooldown after task 2 finished.
		await queue.enqueue(async () => 'three');

		expect(sleepCalls).toEqual([100]);
	});

	test('MAX_COOLDOWN_MS is 10000', () => {
		expect(MAX_COOLDOWN_MS).toBe(10_000);
	});

	test('clamps a huge configured cooldown to MAX_COOLDOWN_MS', async () => {
		let currentTime = 1000;
		const sleepCalls: number[] = [];
		const queue = new SerialTaskQueue({
			getCooldownMs: () => 86_400_000,
			sleep: async (ms: number) => {
				sleepCalls.push(ms);
				currentTime += ms;
			},
			now: () => currentTime,
		});

		await queue.enqueue(async () => 'one');
		await queue.enqueue(async () => 'two');

		expect(sleepCalls).toEqual([MAX_COOLDOWN_MS]);
		expect(sleepCalls).toEqual([10_000]);
	});

	test.each([Number.NaN, -100, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
		'treats an invalid cooldown (%j) as 0 with no sleep',
		async (cooldown) => {
			const sleep = jest.fn(async (_ms: number) => undefined);
			const queue = new SerialTaskQueue({
				getCooldownMs: () => cooldown,
				sleep,
				now: () => 1000,
			});

			await expect(queue.enqueue(async () => 'one')).resolves.toBe('one');
			await expect(queue.enqueue(async () => 'two')).resolves.toBe('two');

			expect(sleep).not.toHaveBeenCalled();
		}
	);

	test('a throwing getCooldownMs does not drop or abort the enqueued task', async () => {
		const queue = new SerialTaskQueue({
			getCooldownMs: () => {
				throw new Error('cooldown config exploded');
			},
			sleep: async () => undefined,
			now: () => 1000,
		});

		await expect(queue.enqueue(async () => 'one')).resolves.toBe('one');
		await expect(queue.enqueue(async () => 'two')).resolves.toBe('two');
	});

	test('a rejecting sleep does not drop or abort the enqueued task', async () => {
		const sleep = jest.fn(async (_ms: number) => {
			throw new Error('sleep exploded');
		});
		const queue = new SerialTaskQueue({
			getCooldownMs: () => 100,
			sleep,
			now: () => 1000,
		});

		await expect(queue.enqueue(async () => 'one')).resolves.toBe('one');
		await expect(queue.enqueue(async () => 'two')).resolves.toBe('two');

		expect(sleep).toHaveBeenCalledTimes(1);
		expect(sleep).toHaveBeenCalledWith(100);
	});

	test('reset() while a task is in-flight prevents its finally from arming the cooldown', async () => {
		let currentTime = 1000;
		const sleepCalls: number[] = [];
		const queue = new SerialTaskQueue({
			getCooldownMs: () => 100,
			sleep: async (ms: number) => {
				sleepCalls.push(ms);
				currentTime += ms;
			},
			now: () => currentTime,
		});
		const started = deferred<void>();
		const gate = deferred<void>();

		const first = queue.enqueue(async () => {
			started.resolve(undefined);
			await gate.promise;
			return 'one';
		});
		// Wait until task 1 is actually in-flight, then reset mid-flight.
		await started.promise;
		queue.reset();
		gate.resolve(undefined);

		await expect(first).resolves.toBe('one');
		await expect(queue.enqueue(async () => 'two')).resolves.toBe('two');

		// Task 1's finally must not have recorded lastFinishedAt after the
		// reset, so task 2 runs with no cooldown sleep...
		expect(sleepCalls).toEqual([]);

		// ...but the cooldown re-arms normally after task 2 finishes.
		await expect(queue.enqueue(async () => 'three')).resolves.toBe('three');
		expect(sleepCalls).toEqual([100]);
	});
});
