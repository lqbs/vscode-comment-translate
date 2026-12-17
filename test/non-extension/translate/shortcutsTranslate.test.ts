jest.mock('../../../src/configuration', () => ({
	getConfig: jest.fn(),
}));

import * as vscode from 'vscode';
import { getConfig } from '../../../src/configuration';
import {
	ShortcutsTranslate,
	resetShortcutsNotifications,
	type ShortcutsTranslateDeps,
} from '../../../src/translate/ShortcutsTranslate';
import { ShortcutsUnsupportedLanguageError } from '../../../src/translate/shortcuts/language';
import { SerialTaskQueue } from '../../../src/translate/shortcuts/queue';
import {
	BOB_ERROR_FAQ_URL,
	BOB_FAQ_URL,
	BOB_SHORTCUT_INSTALL_URL,
	DEFAULT_SHORTCUT_NAME,
	DEFAULT_TIMEOUT_MS,
	ShortcutsExecutionError,
	type ShortcutsErrorCode,
	type ShortcutsPayload,
	type ShortcutsRunOptions,
} from '../../../src/translate/shortcuts/runner';

type ExecuteFn = (
	payload: ShortcutsPayload,
	options: ShortcutsRunOptions
) => Promise<string>;

const mockGetConfig = getConfig as unknown as jest.Mock;
const mockShowWarningMessage = vscode.window
	.showWarningMessage as unknown as jest.Mock;
const mockOpenExternal = jest.fn(async (_uri: unknown) => true);

// jest-mock-vscode does not provide `env`, but ShortcutsTranslate uses
// env.openExternal when a notification action is clicked. Install it on the
// shared mock object so the module under test sees it at call time.
(vscode as unknown as { env: unknown }).env = {
	openExternal: mockOpenExternal,
};

let configValues: Record<string, unknown> = {};

function makeExecuteMock(
	implementation?: ExecuteFn
): jest.MockedFunction<ExecuteFn> {
	const fallback: ExecuteFn = async () => '译文';
	return jest.fn(implementation ?? fallback) as unknown as jest.MockedFunction<ExecuteFn>;
}

function makeTranslator(
	execute: jest.MockedFunction<ExecuteFn>,
	extraDeps: Partial<ShortcutsTranslateDeps> = {}
): ShortcutsTranslate {
	return new ShortcutsTranslate({
		execute: execute as unknown as ShortcutsTranslateDeps['execute'],
		queue: extraDeps.queue ?? new SerialTaskQueue(),
		notify: extraDeps.notify,
	});
}

async function flushAsyncNotifications(): Promise<void> {
	await new Promise<void>((resolve) => {
		setTimeout(() => resolve(undefined), 0);
	});
}

function openedUrl(callIndex = 0): string {
	const arg = mockOpenExternal.mock.calls[callIndex][0] as unknown;
	return String(arg);
}

// Translators constructed without an injected queue share the module-level
// queue in ShortcutsTranslate. Resetting it (via a probe instance, which
// holds the same shared queue) prevents cooldown/generation state from a
// previous test bleeding into the next one.
function resetSharedQueueState(): void {
	const probe = new ShortcutsTranslate();
	const queue = (probe as unknown as { _queue?: SerialTaskQueue })._queue;
	queue?.reset();
}

// Run `action`, then give async notification chains a chance to settle,
// collecting any unhandled rejections that escape during that window.
async function collectUnhandledRejections(
	action: () => Promise<void>
): Promise<unknown[]> {
	const unhandled: unknown[] = [];
	const listener = (reason: unknown) => {
		unhandled.push(reason);
	};
	process.on('unhandledRejection', listener);
	try {
		await action();
		await flushAsyncNotifications();
		await new Promise<void>((resolve) => {
			setTimeout(() => resolve(undefined), 10);
		});
	} finally {
		process.removeListener('unhandledRejection', listener);
	}
	return unhandled;
}

beforeEach(() => {
	configValues = {};
	mockGetConfig.mockReset();
	mockGetConfig.mockImplementation((key: string, defaultValue?: unknown) =>
		Object.prototype.hasOwnProperty.call(configValues, key)
			? configValues[key]
			: defaultValue
	);
	mockShowWarningMessage.mockReset();
	mockShowWarningMessage.mockResolvedValue(undefined);
	mockOpenExternal.mockReset();
	mockOpenExternal.mockResolvedValue(true);
	(vscode as unknown as { env: unknown }).env = {
		openExternal: mockOpenExternal,
	};
	resetShortcutsNotifications();
	resetSharedQueueState();
});

describe('ShortcutsTranslate construction', () => {
	test('can be constructed with zero arguments', () => {
		expect(() => new ShortcutsTranslate()).not.toThrow();
		const translator = new ShortcutsTranslate();
		expect(translator).toBeInstanceOf(ShortcutsTranslate);
	});

	test('maxLen is 2000', () => {
		expect(new ShortcutsTranslate().maxLen).toBe(2000);
	});
});

describe('ShortcutsTranslate.link', () => {
	test('returns a markdown link labelled Shortcuts pointing at bobtranslate.com', () => {
		const translator = new ShortcutsTranslate();
		const link = translator.link('hello world', { from: 'en', to: 'zh-CN' });
		expect(link).toContain('[Shortcuts](');
		expect(link).toContain('bobtranslate.com');
		expect(link).toBe(`[Shortcuts](${BOB_FAQ_URL})`);
	});

	test('returns the same link regardless of content and options', () => {
		const translator = new ShortcutsTranslate();
		expect(translator.link('', {})).toBe(`[Shortcuts](${BOB_FAQ_URL})`);
		expect(translator.link('别的内容', { from: 'auto', to: 'zh-TW' })).toBe(
			`[Shortcuts](${BOB_FAQ_URL})`
		);
	});
});

describe('ShortcutsTranslate.isSupported', () => {
	test.each(['auto', 'en', 'en-US', 'en_US', 'en-GB'])('supports %j', (code) => {
		expect(new ShortcutsTranslate().isSupported(code)).toBe(true);
	});

	test.each(['zh-CN', 'zh-TW', 'ja', 'fr', ''])('does not support %j', (code) => {
		expect(new ShortcutsTranslate().isSupported(code)).toBe(false);
	});

	test('supports English regional codes and rejects Chinese variants', () => {
		const translator = new ShortcutsTranslate();
		expect(translator.isSupported('en-US')).toBe(true);
		expect(translator.isSupported('en_GB')).toBe(true);
		expect(translator.isSupported('en-US-x-custom')).toBe(true);
		expect(translator.isSupported('zh-Hant')).toBe(false);
		expect(translator.isSupported('zh')).toBe(false);
		expect(translator.isSupported('de')).toBe(false);
	});
});

describe('ShortcutsTranslate._translate empty content', () => {
	test.each(['', '   ', '\n\t '])(
		'returns an empty string immediately for %j without calling execute',
		async (content) => {
			const execute = makeExecuteMock();
			const translator = makeTranslator(execute);

			await expect(
				translator._translate(content, { from: 'auto', to: 'zh-CN' })
			).resolves.toBe('');
			expect(execute).not.toHaveBeenCalled();
		}
	);

	test('empty content also returns empty via the public translate() method', async () => {
		const execute = makeExecuteMock();
		const translator = makeTranslator(execute);

		await expect(
			translator.translate('   ', { from: 'en', to: 'zh-TW' })
		).resolves.toBe('');
		expect(execute).not.toHaveBeenCalled();
	});
});

describe('ShortcutsTranslate._translate valid English to Chinese', () => {
	const cases: Array<[string, string, string]> = [
		['auto', 'zh-CN', 'zh_CN'],
		['en', 'zh-CN', 'zh_CN'],
		['en-US', 'zh-TW', 'zh_TW'],
		['en', 'zh-TW', 'zh_TW'],
		['en-GB', 'zh', 'zh_CN'],
		['auto', 'en', 'zh_CN'],
		['en', 'en', 'zh_CN'],
		['en', 'auto', 'zh_CN'],
	];

	test.each(cases)(
		'maps from=%s to=%s to detectTo=%s and invokes execute with the exact payload',
		async (from, to, detectTo) => {
			const execute = makeExecuteMock(async () => '翻译结果');
			const translator = makeTranslator(execute);

			const result = await translator._translate('hello world', { from, to });

			expect(result).toBe('翻译结果');
			expect(execute).toHaveBeenCalledTimes(1);
			expect(execute).toHaveBeenCalledWith(
				{ detectFrom: 'en_US', detectTo, text: 'hello world' },
				{
					shortcutName: DEFAULT_SHORTCUT_NAME,
					mode: 'auto',
					timeoutMs: DEFAULT_TIMEOUT_MS,
				}
			);
		}
	);

	test('passes the content through verbatim (no trimming of non-empty text)', async () => {
		const execute = makeExecuteMock(async () => 'ok');
		const translator = makeTranslator(execute);

		await translator._translate('  padded hello  ', {
			from: 'en',
			to: 'zh-CN',
		});

		expect(execute).toHaveBeenCalledWith(
			expect.objectContaining({ text: '  padded hello  ' }),
			expect.anything()
		);
	});

	test('defaults from=auto and to=zh-CN when options are omitted', async () => {
		const execute = makeExecuteMock(async () => 'ok');
		const translator = makeTranslator(execute);

		await translator._translate('hello', {});

		expect(execute).toHaveBeenCalledWith(
			{ detectFrom: 'en_US', detectTo: 'zh_CN', text: 'hello' },
			expect.anything()
		);
	});

	test('public translate() delegates to _translate with the same mapping', async () => {
		const execute = makeExecuteMock(async () => '公开方法结果');
		const translator = makeTranslator(execute);

		await expect(
			translator.translate('good morning', { from: 'en-US', to: 'zh-TW' })
		).resolves.toBe('公开方法结果');
		expect(execute).toHaveBeenCalledWith(
			{ detectFrom: 'en_US', detectTo: 'zh_TW', text: 'good morning' },
			expect.anything()
		);
	});
});

describe('ShortcutsTranslate.translate public defaults', () => {
	test("translate('Hello', {}) defaults to zh-CN and invokes execute with en_US -> zh_CN", async () => {
		const execute = makeExecuteMock(async () => '你好');
		const translator = makeTranslator(execute);

		await expect(translator.translate('Hello', {})).resolves.toBe('你好');

		expect(execute).toHaveBeenCalledTimes(1);
		expect(execute).toHaveBeenCalledWith(
			{ detectFrom: 'en_US', detectTo: 'zh_CN', text: 'Hello' },
			{
				shortcutName: DEFAULT_SHORTCUT_NAME,
				mode: 'auto',
				timeoutMs: DEFAULT_TIMEOUT_MS,
			}
		);
	});

	test("translate('Hello', { from: 'en' }) defaults to zh-CN and works", async () => {
		const execute = makeExecuteMock(async () => '你好');
		const translator = makeTranslator(execute);

		await expect(translator.translate('Hello', { from: 'en' })).resolves.toBe('你好');

		expect(execute).toHaveBeenCalledTimes(1);
		expect(execute).toHaveBeenCalledWith(
			{ detectFrom: 'en_US', detectTo: 'zh_CN', text: 'Hello' },
			expect.anything()
		);
	});

	test.each([
		['auto', 'en'],
		['en', 'en'],
		['en', 'auto'],
	] as Array<[string, string]>)(
		"translate('Hello', { from: %s, to: %s }) defaults to zh-CN and invokes execute with en_US -> zh_CN",
		async (from, to) => {
			const execute = makeExecuteMock(async () => '你好');
			const translator = makeTranslator(execute);

			await expect(translator.translate('Hello', { from, to })).resolves.toBe(
				'你好'
			);

			expect(execute).toHaveBeenCalledTimes(1);
			expect(execute).toHaveBeenCalledWith(
				{ detectFrom: 'en_US', detectTo: 'zh_CN', text: 'Hello' },
				expect.anything()
			);
			expect(mockShowWarningMessage).not.toHaveBeenCalled();
		}
	);
});

describe('ShortcutsTranslate configuration', () => {
	test('reads shortcutName, runner and timeout from configuration', async () => {
		configValues = {
			'shortcutsTranslate.shortcutName': 'My.Custom.Shortcut',
			'shortcutsTranslate.runner': 'cli',
			'shortcutsTranslate.timeout': 12345,
		};
		const execute = makeExecuteMock(async () => 'ok');
		const translator = makeTranslator(execute);

		await translator._translate('hello', { from: 'en', to: 'zh-CN' });

		expect(mockGetConfig).toHaveBeenCalledWith(
			'shortcutsTranslate.shortcutName',
			DEFAULT_SHORTCUT_NAME
		);
		expect(mockGetConfig).toHaveBeenCalledWith(
			'shortcutsTranslate.runner',
			'auto'
		);
		expect(mockGetConfig).toHaveBeenCalledWith(
			'shortcutsTranslate.timeout',
			DEFAULT_TIMEOUT_MS
		);
		expect(execute).toHaveBeenCalledWith(expect.anything(), {
			shortcutName: 'My.Custom.Shortcut',
			mode: 'cli',
			timeoutMs: 12345,
		});
	});

	test.each([
		['auto', 'auto'],
		['applescript', 'applescript'],
		['cli', 'cli'],
		['bogus-value', 'auto'],
	] as Array<[string, string]>)(
		'maps configured runner %j to mode %j',
		async (configured, expectedMode) => {
			configValues = { 'shortcutsTranslate.runner': configured };
			const execute = makeExecuteMock(async () => 'ok');
			const translator = makeTranslator(execute);

			await translator._translate('hello', { from: 'en', to: 'zh-CN' });

			expect(execute).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({ mode: expectedMode })
			);
		}
	);
});

describe('ShortcutsTranslate._translate unsupported languages', () => {
	const unsupported: Array<[string, string]> = [
		['ja', 'zh-CN'],
		['zh-CN', 'en'],
		['zh-CN', 'zh-TW'],
		['en', 'ja'],
		['auto', 'fr'],
		['auto', 'ja'],
		['fr', 'zh-CN'],
		['en', 'fr'],
	];

	test.each(unsupported)(
		'throws ShortcutsUnsupportedLanguageError for from=%s to=%s without calling execute',
		async (from, to) => {
			const execute = makeExecuteMock();
			const translator = makeTranslator(execute);

			const failure = await translator
				._translate('hello', { from, to })
				.catch((err: unknown) => err);

			expect(failure).toBeInstanceOf(ShortcutsUnsupportedLanguageError);
			expect((failure as ShortcutsUnsupportedLanguageError).from).toBe(from);
			expect((failure as ShortcutsUnsupportedLanguageError).to).toBe(to);
			expect(execute).not.toHaveBeenCalled();
			expect(mockShowWarningMessage).not.toHaveBeenCalled();
		}
	);
});

describe('ShortcutsTranslate queue serialization', () => {
	test('concurrent calls via Promise.all are serialized through the queue', async () => {
		const delays: Record<string, number> = {
			text0: 30,
			text1: 0,
			text2: 20,
			text3: 10,
		};
		let active = 0;
		let maxActive = 0;
		const started: string[] = [];
		const execute = makeExecuteMock(async (payload) => {
			started.push(payload.text);
			active += 1;
			maxActive = Math.max(maxActive, active);
			await new Promise<void>((resolve) => {
				setTimeout(() => resolve(undefined), delays[payload.text] ?? 0);
			});
			active -= 1;
			return `译:${payload.text}`;
		});
		const translator = makeTranslator(execute);

		const results = await Promise.all([
			translator._translate('text0', { from: 'en', to: 'zh-CN' }),
			translator._translate('text1', { from: 'en', to: 'zh-CN' }),
			translator._translate('text2', { from: 'en', to: 'zh-CN' }),
			translator._translate('text3', { from: 'en', to: 'zh-CN' }),
		]);

		expect(results).toEqual(['译:text0', '译:text1', '译:text2', '译:text3']);
		expect(started).toEqual(['text0', 'text1', 'text2', 'text3']);
		expect(maxActive).toBe(1);
		expect(execute).toHaveBeenCalledTimes(4);
	});

	test('a failed call does not prevent a later queued call from running', async () => {
		let calls = 0;
		const execute = makeExecuteMock(async () => {
			calls += 1;
			if (calls === 1) {
				throw new Error('first attempt exploded');
			}
			return 'second ok';
		});
		const translator = makeTranslator(execute);

		await expect(
			translator._translate('first', { from: 'en', to: 'zh-CN' })
		).rejects.toThrow('first attempt exploded');
		await expect(
			translator._translate('second', { from: 'en', to: 'zh-CN' })
		).resolves.toBe('second ok');
		expect(execute).toHaveBeenCalledTimes(2);
	});

	test('the default (shared) queue also serializes concurrent calls', async () => {
		let active = 0;
		let maxActive = 0;
		const execute = makeExecuteMock(async () => {
			active += 1;
			maxActive = Math.max(maxActive, active);
			await new Promise<void>((resolve) => {
				setTimeout(() => resolve(undefined), 10);
			});
			active -= 1;
			return 'ok';
		});
		// No queue injected: this instance falls back to the shared queue.
		const translator = new ShortcutsTranslate({
			execute: execute as unknown as ShortcutsTranslateDeps['execute'],
		});

		await Promise.all([
			translator._translate('a', { from: 'en', to: 'zh-CN' }),
			translator._translate('b', { from: 'en', to: 'zh-CN' }),
			translator._translate('c', { from: 'en', to: 'zh-CN' }),
		]);

		expect(maxActive).toBe(1);

		// Do not leak shared-queue cooldown/generation state into later tests.
		resetSharedQueueState();
	});
});

describe('ShortcutsTranslate execution errors and notifications', () => {
	function makeExecutionError(code: ShortcutsErrorCode): ShortcutsExecutionError {
		return new ShortcutsExecutionError(code, `failure (${code})`, new Error(code));
	}

	test('rethrows the exact ShortcutsExecutionError after notifying (so callers do not cache empty results)', async () => {
		const failure = makeExecutionError('SHORTCUT_NOT_FOUND');
		const execute = makeExecuteMock(async () => {
			throw failure;
		});
		const translator = makeTranslator(execute);

		await expect(
			translator._translate('hello', { from: 'en', to: 'zh-CN' })
		).rejects.toBe(failure);
		expect(mockShowWarningMessage).toHaveBeenCalledTimes(1);
	});

	test('rethrows non-Shortcuts errors unchanged and shows no warning for them', async () => {
		const failure = new Error('totally unexpected');
		const execute = makeExecuteMock(async () => {
			throw failure;
		});
		const translator = makeTranslator(execute);

		await expect(
			translator._translate('hello', { from: 'en', to: 'zh-CN' })
		).rejects.toBe(failure);
		expect(mockShowWarningMessage).not.toHaveBeenCalled();
	});

	test('SHORTCUT_NOT_FOUND warns only once per session across instances until reset', async () => {
		mockShowWarningMessage.mockResolvedValue('Install Shortcut');

		const firstFailure = makeExecutionError('SHORTCUT_NOT_FOUND');
		const first = makeTranslator(
			makeExecuteMock(async () => {
				throw firstFailure;
			})
		);
		await expect(
			first._translate('hello', { from: 'en', to: 'zh-CN' })
		).rejects.toBe(firstFailure);
		await flushAsyncNotifications();

		expect(mockShowWarningMessage).toHaveBeenCalledTimes(1);
		expect(mockShowWarningMessage).toHaveBeenCalledWith(
			firstFailure.message,
			'Install Shortcut',
			'Setup Guide'
		);

		// A brand-new translator instance (same session) must NOT re-notify.
		const secondFailure = makeExecutionError('SHORTCUT_NOT_FOUND');
		const second = makeTranslator(
			makeExecuteMock(async () => {
				throw secondFailure;
			})
		);
		await expect(
			second._translate('hello again', { from: 'en', to: 'zh-CN' })
		).rejects.toBe(secondFailure);
		await flushAsyncNotifications();

		expect(mockShowWarningMessage).toHaveBeenCalledTimes(1);
		expect(mockOpenExternal).toHaveBeenCalledTimes(1);

		// After resetting the notification state, the next failure warns again.
		resetShortcutsNotifications();
		const thirdFailure = makeExecutionError('SHORTCUT_NOT_FOUND');
		const third = makeTranslator(
			makeExecuteMock(async () => {
				throw thirdFailure;
			})
		);
		await expect(
			third._translate('hello once more', { from: 'en', to: 'zh-CN' })
		).rejects.toBe(thirdFailure);
		await flushAsyncNotifications();

		expect(mockShowWarningMessage).toHaveBeenCalledTimes(2);
	});

	test("clicking 'Install Shortcut' opens BOB_SHORTCUT_INSTALL_URL externally", async () => {
		mockShowWarningMessage.mockResolvedValue('Install Shortcut');
		const failure = makeExecutionError('SHORTCUT_NOT_FOUND');
		const translator = makeTranslator(
			makeExecuteMock(async () => {
				throw failure;
			})
		);

		await expect(
			translator._translate('hello', { from: 'en', to: 'zh-CN' })
		).rejects.toBe(failure);
		await flushAsyncNotifications();

		expect(mockOpenExternal).toHaveBeenCalledTimes(1);
		expect(openedUrl()).toBe(BOB_SHORTCUT_INSTALL_URL);
	});

	test("clicking 'Setup Guide' opens the Bob FAQ URL externally", async () => {
		mockShowWarningMessage.mockResolvedValue('Setup Guide');
		const failure = makeExecutionError('SHORTCUT_NOT_FOUND');
		const translator = makeTranslator(
			makeExecuteMock(async () => {
				throw failure;
			})
		);

		await expect(
			translator._translate('hello', { from: 'en', to: 'zh-CN' })
		).rejects.toBe(failure);
		await flushAsyncNotifications();

		expect(mockOpenExternal).toHaveBeenCalledTimes(1);
		// Uri.parse may normalise percent-encoding, so assert on the
		// identifying parts of the FAQ URL rather than byte equality.
		expect(openedUrl()).toContain('bobtranslate.com');
		expect(openedUrl()).toContain('use-apple-translate');
	});

	test('dismissing the warning (no choice) does not open any URL', async () => {
		mockShowWarningMessage.mockResolvedValue(undefined);
		const failure = makeExecutionError('SHORTCUT_NOT_FOUND');
		const translator = makeTranslator(
			makeExecuteMock(async () => {
				throw failure;
			})
		);

		await expect(
			translator._translate('hello', { from: 'en', to: 'zh-CN' })
		).rejects.toBe(failure);
		await flushAsyncNotifications();

		expect(mockShowWarningMessage).toHaveBeenCalledTimes(1);
		expect(mockOpenExternal).not.toHaveBeenCalled();
	});

	test("AUTOMATION_DENIED warns with 'Troubleshooting' and opens the error FAQ when clicked", async () => {
		mockShowWarningMessage.mockResolvedValue('Troubleshooting');
		const failure = makeExecutionError('AUTOMATION_DENIED');
		const translator = makeTranslator(
			makeExecuteMock(async () => {
				throw failure;
			})
		);

		await expect(
			translator._translate('hello', { from: 'en', to: 'zh-CN' })
		).rejects.toBe(failure);
		await flushAsyncNotifications();

		expect(mockShowWarningMessage).toHaveBeenCalledWith(
			failure.message,
			'Troubleshooting'
		);
		expect(mockOpenExternal).toHaveBeenCalledTimes(1);
		expect(openedUrl()).toBe(BOB_ERROR_FAQ_URL);
	});

	test('different error codes are notified independently (once each)', async () => {
		mockShowWarningMessage.mockResolvedValue(undefined);

		const denied = makeExecutionError('AUTOMATION_DENIED');
		const deniedTranslator = makeTranslator(
			makeExecuteMock(async () => {
				throw denied;
			})
		);
		await expect(
			deniedTranslator._translate('hello', { from: 'en', to: 'zh-CN' })
		).rejects.toBe(denied);

		const missing = makeExecutionError('SHORTCUT_NOT_FOUND');
		const missingTranslator = makeTranslator(
			makeExecuteMock(async () => {
				throw missing;
			})
		);
		await expect(
			missingTranslator._translate('hello', { from: 'en', to: 'zh-CN' })
		).rejects.toBe(missing);

		expect(mockShowWarningMessage).toHaveBeenCalledTimes(2);
	});

	test.each([
		'UNSUPPORTED_PLATFORM',
		'TIMEOUT',
		'PRIVACY_DENIED',
		'PROXY_BLOCKED',
		'RATE_LIMITED',
		'AUTOMATION_DENIED',
		'SHORTCUT_NOT_FOUND',
	] as ShortcutsErrorCode[])(
		'%s warns only once per session across instances',
		async (code) => {
			mockShowWarningMessage.mockResolvedValue(undefined);

			const firstFailure = makeExecutionError(code);
			const first = makeTranslator(
				makeExecuteMock(async () => {
					throw firstFailure;
				})
			);
			await expect(
				first._translate('hello', { from: 'en', to: 'zh-CN' })
			).rejects.toBe(firstFailure);
			await flushAsyncNotifications();

			expect(mockShowWarningMessage).toHaveBeenCalledTimes(1);
			const firstCallArgs = mockShowWarningMessage.mock.calls[0] as unknown[];
			expect(firstCallArgs[0]).toBe(firstFailure.message);

			const secondFailure = makeExecutionError(code);
			const second = makeTranslator(
				makeExecuteMock(async () => {
					throw secondFailure;
				})
			);
			await expect(
				second._translate('hello again', { from: 'en', to: 'zh-CN' })
			).rejects.toBe(secondFailure);
			await flushAsyncNotifications();

			// Still only the single per-session warning for this code.
			expect(mockShowWarningMessage).toHaveBeenCalledTimes(1);
		}
	);

	test('resetShortcutsNotifications() re-enables notifications for a previously shown code', async () => {
		mockShowWarningMessage.mockResolvedValue(undefined);

		const makeFailingTranslator = (code: ShortcutsErrorCode) => {
			const failure = makeExecutionError(code);
			return {
				failure,
				translator: makeTranslator(
					makeExecuteMock(async () => {
						throw failure;
					})
				),
			};
		};

		const first = makeFailingTranslator('TIMEOUT');
		await expect(
			first.translator._translate('hello', { from: 'en', to: 'zh-CN' })
		).rejects.toBe(first.failure);
		await flushAsyncNotifications();
		expect(mockShowWarningMessage).toHaveBeenCalledTimes(1);

		const second = makeFailingTranslator('TIMEOUT');
		await expect(
			second.translator._translate('hello again', { from: 'en', to: 'zh-CN' })
		).rejects.toBe(second.failure);
		await flushAsyncNotifications();
		expect(mockShowWarningMessage).toHaveBeenCalledTimes(1);

		resetShortcutsNotifications();

		const third = makeFailingTranslator('TIMEOUT');
		await expect(
			third.translator._translate('hello once more', { from: 'en', to: 'zh-CN' })
		).rejects.toBe(third.failure);
		await flushAsyncNotifications();
		expect(mockShowWarningMessage).toHaveBeenCalledTimes(2);
	});

	test('a throwing notify dep does not mask the original ShortcutsExecutionError', async () => {
		const failure = makeExecutionError('TIMEOUT');
		const notify = jest.fn((_err: ShortcutsExecutionError) => {
			throw new Error('notify exploded');
		});
		const translator = makeTranslator(
			makeExecuteMock(async () => {
				throw failure;
			}),
			{ notify: notify as unknown as ShortcutsTranslateDeps['notify'] }
		);

		await expect(
			translator._translate('hello', { from: 'en', to: 'zh-CN' })
		).rejects.toBe(failure);

		expect(notify).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith(failure);
		expect(mockShowWarningMessage).not.toHaveBeenCalled();
	});

	test('a rejecting showWarningMessage does not mask the original error or leak an unhandled rejection', async () => {
		mockShowWarningMessage.mockRejectedValue(new Error('warning UI exploded'));
		const failure = makeExecutionError('SHORTCUT_NOT_FOUND');
		const translator = makeTranslator(
			makeExecuteMock(async () => {
				throw failure;
			})
		);

		const unhandled = await collectUnhandledRejections(async () => {
			await expect(
				translator._translate('hello', { from: 'en', to: 'zh-CN' })
			).rejects.toBe(failure);
		});

		expect(mockShowWarningMessage).toHaveBeenCalledTimes(1);
		expect(unhandled).toEqual([]);
	});

	test('a rejecting env.openExternal (Install Shortcut) does not mask the original error or leak an unhandled rejection', async () => {
		mockShowWarningMessage.mockResolvedValue('Install Shortcut');
		mockOpenExternal.mockRejectedValue(new Error('cannot open URL'));
		const failure = makeExecutionError('SHORTCUT_NOT_FOUND');
		const translator = makeTranslator(
			makeExecuteMock(async () => {
				throw failure;
			})
		);

		const unhandled = await collectUnhandledRejections(async () => {
			await expect(
				translator._translate('hello', { from: 'en', to: 'zh-CN' })
			).rejects.toBe(failure);
		});

		expect(mockOpenExternal).toHaveBeenCalledTimes(1);
		expect(openedUrl()).toBe(BOB_SHORTCUT_INSTALL_URL);
		expect(unhandled).toEqual([]);
	});

	test('a rejecting env.openExternal (Troubleshooting) does not mask the original error or leak an unhandled rejection', async () => {
		mockShowWarningMessage.mockResolvedValue('Troubleshooting');
		mockOpenExternal.mockRejectedValue(new Error('cannot open URL'));
		const failure = makeExecutionError('TIMEOUT');
		const translator = makeTranslator(
			makeExecuteMock(async () => {
				throw failure;
			})
		);

		const unhandled = await collectUnhandledRejections(async () => {
			await expect(
				translator._translate('hello', { from: 'en', to: 'zh-CN' })
			).rejects.toBe(failure);
		});

		expect(mockShowWarningMessage).toHaveBeenCalledWith(failure.message, 'Troubleshooting');
		expect(mockOpenExternal).toHaveBeenCalledTimes(1);
		expect(openedUrl()).toBe(BOB_ERROR_FAQ_URL);
		expect(unhandled).toEqual([]);
	});
});
