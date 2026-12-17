import * as fs from 'fs';
import * as path from 'path';
import {
	APPLESCRIPT_SOURCE,
	BOB_ERROR_FAQ_URL,
	BOB_FAQ_URL,
	BOB_SHORTCUT_INSTALL_URL,
	DEFAULT_SHORTCUT_NAME,
	DEFAULT_TIMEOUT_MS,
	MAX_BUFFER_BYTES,
	MAX_TIMEOUT_MS,
	MIN_TIMEOUT_MS,
	ShortcutsExecutionError,
	ShortcutsPayload,
	classifyShortcutsError,
	executeShortcutsTranslate,
	listInstalledShortcuts,
	normalizeShortcutsNewlines,
	runViaAppleScript,
	runViaShortcutsCli,
	type ExecFileFn,
	type ExecFileResult,
} from '../../../src/translate/shortcuts/runner';

const SHORTCUT_NAME = 'Bob.Translate.v2';
const PAYLOAD_JSON = JSON.stringify({
	detectFrom: 'en_US',
	detectTo: 'zh_CN',
	text: 'hello world',
});

type ExecHandler = (
	file: string,
	args: readonly string[],
	options: { timeout: number; maxBuffer: number; encoding: 'utf8' },
	callIndex: number
) => Promise<ExecFileResult>;

function makeExecFileFn(handler: ExecHandler): jest.MockedFunction<ExecFileFn> {
	let callIndex = 0;
	const fn = jest.fn<Promise<ExecFileResult>, Parameters<ExecFileFn>>(
		async (file, args, options) => {
			const index = callIndex;
			callIndex += 1;
			return handler(file, args, options, index);
		}
	);
	return fn as unknown as jest.MockedFunction<ExecFileFn>;
}

function successExec(stdout: string): jest.MockedFunction<ExecFileFn> {
	return makeExecFileFn(async () => ({ stdout, stderr: '' }));
}

function makeProcessError(
	message: string,
	extra: Record<string, unknown> = {}
): Error & Record<string, unknown> {
	const err = new Error(message) as Error & Record<string, unknown>;
	Object.assign(err, extra);
	return err;
}

describe('runner constants', () => {
	test('DEFAULT_SHORTCUT_NAME is Bob.Translate.v2', () => {
		expect(DEFAULT_SHORTCUT_NAME).toBe('Bob.Translate.v2');
	});

	test('DEFAULT_TIMEOUT_MS is 30000', () => {
		expect(DEFAULT_TIMEOUT_MS).toBe(30000);
	});

	test('MIN_TIMEOUT_MS is 1000 and MAX_TIMEOUT_MS is 120000', () => {
		expect(MIN_TIMEOUT_MS).toBe(1000);
		expect(MAX_TIMEOUT_MS).toBe(120_000);
	});

	test('BOB_SHORTCUT_INSTALL_URL points at the iCloud Bob shortcut', () => {
		expect(BOB_SHORTCUT_INSTALL_URL).toBe(
			'https://www.icloud.com/shortcuts/f2379a6c531e494fa6480fb7100b8049'
		);
	});

	test('BOB_FAQ_URL points at bobtranslate.com Apple Translate FAQ', () => {
		expect(BOB_FAQ_URL).toContain('bobtranslate.com');
		expect(BOB_FAQ_URL).toContain('use-apple-translate');
		expect(BOB_FAQ_URL.startsWith('https://')).toBe(true);
	});

	test('BOB_ERROR_FAQ_URL points at bobtranslate.com error FAQ', () => {
		expect(BOB_ERROR_FAQ_URL).toBe(
			'https://bobtranslate.com/faq/apple-translate-error.html'
		);
	});

	test('APPLESCRIPT_SOURCE is a fixed argv-based Shortcuts Events script', () => {
		expect(APPLESCRIPT_SOURCE).toContain('on run argv');
		expect(APPLESCRIPT_SOURCE).toContain('item 1 of argv');
		expect(APPLESCRIPT_SOURCE).toContain('item 2 of argv');
		expect(APPLESCRIPT_SOURCE).toContain('Shortcuts Events');
		expect(APPLESCRIPT_SOURCE).toContain(
			'run the shortcut named shortcutName with input inputString'
		);
	});
});

describe('ShortcutsExecutionError', () => {
	test('stores code, message and causeError and extends Error', () => {
		const cause = new Error('original failure');
		const err = new ShortcutsExecutionError(
			'SHORTCUT_NOT_FOUND',
			'missing shortcut',
			cause
		);
		expect(err.code).toBe('SHORTCUT_NOT_FOUND');
		expect(err.message).toBe('missing shortcut');
		expect(err.causeError).toBe(cause);
		expect(err.name).toBe('ShortcutsExecutionError');
		expect(err).toBeInstanceOf(Error);
		expect(err).toBeInstanceOf(ShortcutsExecutionError);
	});

	test('causeError is optional', () => {
		const err = new ShortcutsExecutionError('EMPTY_OUTPUT', 'empty');
		expect(err.code).toBe('EMPTY_OUTPUT');
		expect(err.causeError).toBeUndefined();
	});
});

describe('classifyShortcutsError', () => {
	test('returns the same instance when the error is already a ShortcutsExecutionError', () => {
		const original = new ShortcutsExecutionError('TIMEOUT', 'already classified');
		expect(classifyShortcutsError(original, SHORTCUT_NAME)).toBe(original);
	});

	test('classifies killed/SIGTERM errors as TIMEOUT', () => {
		const raw = makeProcessError('process killed', {
			killed: true,
			signal: 'SIGTERM',
		});
		const classified = classifyShortcutsError(raw, SHORTCUT_NAME);
		expect(classified.code).toBe('TIMEOUT');
		expect(classified.causeError).toBe(raw);
		expect(classified).toBeInstanceOf(ShortcutsExecutionError);
	});

	test('classifies ETIMEDOUT-coded errors as TIMEOUT', () => {
		const raw = makeProcessError('spawn ETIMEDOUT', { code: 'ETIMEDOUT' });
		expect(classifyShortcutsError(raw, SHORTCUT_NAME).code).toBe('TIMEOUT');
	});

	test('classifies "timed out" messages as TIMEOUT', () => {
		const raw = new Error('The operation timed out after 30000ms');
		const classified = classifyShortcutsError(raw, SHORTCUT_NAME);
		expect(classified.code).toBe('TIMEOUT');
		expect(classified.causeError).toBe(raw);
	});

	test('timeout takes precedence over other markers in the same message', () => {
		const raw = new Error('timed out (-1728)');
		expect(classifyShortcutsError(raw, SHORTCUT_NAME).code).toBe('TIMEOUT');
	});

	test.each([
		'osascript failed: execution error: Shortcuts Events got an error: Can’t get shortcut "Bob.Translate.v2". (-1728)',
		'Cannot find shortcut: -1728',
	])('classifies %j as SHORTCUT_NOT_FOUND', (message) => {
		const raw = new Error(message);
		const classified = classifyShortcutsError(raw, SHORTCUT_NAME);
		expect(classified.code).toBe('SHORTCUT_NOT_FOUND');
		expect(classified.causeError).toBe(raw);
		expect(classified.message).toContain(SHORTCUT_NAME);
		expect(classified.message).toContain(BOB_SHORTCUT_INSTALL_URL);
	});

	test('classifies stderr containing -1728 as SHORTCUT_NOT_FOUND', () => {
		const raw = makeProcessError('osascript exited 1', {
			stderr: 'execution error: (-1728)',
			code: 1,
		});
		expect(classifyShortcutsError(raw, SHORTCUT_NAME).code).toBe(
			'SHORTCUT_NOT_FOUND'
		);
	});

	test('classifies Chinese "找不到快捷指令" (shortcut not found) as SHORTCUT_NOT_FOUND', () => {
		const raw = makeProcessError('运行失败', { stderr: '找不到快捷指令 Bob.Translate.v2' });
		expect(classifyShortcutsError(raw, SHORTCUT_NAME).code).toBe(
			'SHORTCUT_NOT_FOUND'
		);
	});

	test.each([
		'Not authorized to send Apple events. (-1743)',
		'user canceled (-1743)',
	])('classifies %j as AUTOMATION_DENIED', (message) => {
		const raw = new Error(message);
		const classified = classifyShortcutsError(raw, SHORTCUT_NAME);
		expect(classified.code).toBe('AUTOMATION_DENIED');
		expect(classified.causeError).toBe(raw);
		expect(classified.message).toContain(SHORTCUT_NAME);
	});

	test('classifies "Not authorized to send Apple events" from stderr as AUTOMATION_DENIED', () => {
		const raw = makeProcessError('exit 1', {
			stderr: 'Not authorized to send Apple events.',
		});
		expect(classifyShortcutsError(raw, SHORTCUT_NAME).code).toBe(
			'AUTOMATION_DENIED'
		);
	});

	test('classifies "无法访问所需资源" as PRIVACY_DENIED', () => {
		const raw = makeProcessError('快捷指令运行失败', {
			stderr: '无法访问所需资源，请检查隐私设置',
		});
		const classified = classifyShortcutsError(raw, SHORTCUT_NAME);
		expect(classified.code).toBe('PRIVACY_DENIED');
		expect(classified.causeError).toBe(raw);
	});

	test.each(['操作不被允许', 'Operation not permitted'])(
		'classifies %j as PROXY_BLOCKED',
		(marker) => {
			const raw = makeProcessError('failed', { stderr: marker });
			const classified = classifyShortcutsError(raw, SHORTCUT_NAME);
			expect(classified.code).toBe('PROXY_BLOCKED');
			expect(classified.causeError).toBe(raw);
		}
	);

	test.each(['频率过快', '语音翻译已在进行中'])(
		'classifies %j as RATE_LIMITED',
		(marker) => {
			const raw = new Error(marker);
			const classified = classifyShortcutsError(raw, SHORTCUT_NAME);
			expect(classified.code).toBe('RATE_LIMITED');
			expect(classified.causeError).toBe(raw);
		}
	);

	test('falls back to EXECUTION_FAILED for unrecognised errors and keeps the cause', () => {
		const raw = makeProcessError('something totally unexpected exploded', {
			stderr: 'weird diagnostics',
			code: 42,
		});
		const classified = classifyShortcutsError(raw, SHORTCUT_NAME);
		expect(classified.code).toBe('EXECUTION_FAILED');
		expect(classified.causeError).toBe(raw);
		expect(classified.message).toContain(SHORTCUT_NAME);
		expect(classified.message).toContain('something totally unexpected exploded');
	});

	test('falls back to EXECUTION_FAILED for non-Error throwables', () => {
		const classified = classifyShortcutsError('a plain string failure', SHORTCUT_NAME);
		expect(classified.code).toBe('EXECUTION_FAILED');
		expect(classified.causeError).toBe('a plain string failure');
	});

	test('does not read diagnostics from stdout when present on the error', () => {
		// stdout may contain user text, so it is ignored for classification
		// even when it happens to contain an error marker such as -1728.
		const raw = makeProcessError('exit 1', { stdout: '-1728' });
		const classified = classifyShortcutsError(raw, SHORTCUT_NAME);
		expect(classified.code).toBe('EXECUTION_FAILED');
		expect(classified.causeError).toBe(raw);
	});

	test('does not leak sensitive stdout text into error messages', () => {
		const secret = 'SENSITIVE_USER_TEXT_do_not_leak_12345';
		const raw = makeProcessError('exit 1', {
			stdout: secret,
			stderr: 'plain stderr detail',
		});
		const classified = classifyShortcutsError(raw, SHORTCUT_NAME);
		expect(classified.code).toBe('EXECUTION_FAILED');
		expect(classified.message).not.toContain(secret);
		expect(classified.message).toContain('plain stderr detail');
		expect(classified.message).toContain(SHORTCUT_NAME);
	});
});

describe('runViaAppleScript', () => {
	test('invokes /usr/bin/osascript with -e, the source, shortcut name and payload JSON', async () => {
		const execFileFn = successExec('你好世界\n');

		const result = await runViaAppleScript(SHORTCUT_NAME, PAYLOAD_JSON, 5000, execFileFn);

		expect(result).toBe('你好世界');
		expect(execFileFn).toHaveBeenCalledTimes(1);
		expect(execFileFn).toHaveBeenCalledWith(
			'/usr/bin/osascript',
			['-e', APPLESCRIPT_SOURCE, SHORTCUT_NAME, PAYLOAD_JSON],
			{ timeout: 5000, maxBuffer: MAX_BUFFER_BYTES, encoding: 'utf8' }
		);
	});

	test('uses DEFAULT_TIMEOUT_MS when no timeout is supplied', async () => {
		const execFileFn = successExec('ok');

		await runViaAppleScript(SHORTCUT_NAME, PAYLOAD_JSON, undefined, execFileFn);

		expect(execFileFn.mock.calls[0][2]).toEqual({
			timeout: DEFAULT_TIMEOUT_MS,
			maxBuffer: MAX_BUFFER_BYTES,
			encoding: 'utf8',
		});
	});

	test('is injection-safe: quotes, newlines and AppleScript payloads stay single argv entries', async () => {
		const execFileFn = successExec('ok');
		const hostileShortcut = 'Bob"; do shell script "rm -rf ~';
		const hostilePayload = [
			'{"text":"line1\nline2"}',
			'"; tell application "Finder" to delete every document',
			"`touch /tmp/pwned` $(touch /tmp/pwned2) 'single'",
		].join('\n');

		await runViaAppleScript(hostileShortcut, hostilePayload, 1000, execFileFn);

		const [file, args] = execFileFn.mock.calls[0];
		expect(file).toBe('/usr/bin/osascript');
		// Exactly 4 argv entries: the hostile strings are values, never script text.
		expect(args).toEqual(['-e', APPLESCRIPT_SOURCE, hostileShortcut, hostilePayload]);
		expect(args).toHaveLength(4);
		expect(APPLESCRIPT_SOURCE).not.toContain('do shell script');
		expect(APPLESCRIPT_SOURCE).not.toContain(hostileShortcut);
	});

	test('keeps the payload JSON byte-for-byte identical in argv (no interpolation)', async () => {
		const execFileFn = successExec('ok');
		const payload = JSON.stringify({ text: 'a"b\\c\nd\te' });

		await runViaAppleScript(SHORTCUT_NAME, payload, 1000, execFileFn);

		expect(execFileFn.mock.calls[0][1][3]).toBe(payload);
	});

	test('strips exactly one trailing newline from stdout', async () => {
		const execFileFn = successExec('你好\n');
		await expect(
			runViaAppleScript(SHORTCUT_NAME, PAYLOAD_JSON, 1000, execFileFn)
		).resolves.toBe('你好');
	});

	test('preserves internal newlines while stripping the trailing one', async () => {
		const execFileFn = successExec('第一行\n第二行\n第三行\n');
		await expect(
			runViaAppleScript(SHORTCUT_NAME, PAYLOAD_JSON, 1000, execFileFn)
		).resolves.toBe('第一行\n第二行\n第三行');
	});

	test('stdout ending in "\\n\\n" keeps a single trailing newline', async () => {
		const execFileFn = successExec('译文\n\n');
		await expect(
			runViaAppleScript(SHORTCUT_NAME, PAYLOAD_JSON, 1000, execFileFn)
		).resolves.toBe('译文\n');
	});

	test('stdout without a trailing newline is returned unchanged', async () => {
		const execFileFn = successExec('译文');
		await expect(
			runViaAppleScript(SHORTCUT_NAME, PAYLOAD_JSON, 1000, execFileFn)
		).resolves.toBe('译文');
	});

	test('a CRLF line ending is stripped as a single line terminator', async () => {
		const execFileFn = successExec('译文\r\n');
		await expect(
			runViaAppleScript(SHORTCUT_NAME, PAYLOAD_JSON, 1000, execFileFn)
		).resolves.toBe('译文');
	});

	test('empty stdout resolves to an empty string at this layer (no EMPTY_OUTPUT here)', async () => {
		const execFileFn = successExec('');
		await expect(
			runViaAppleScript(SHORTCUT_NAME, PAYLOAD_JSON, 1000, execFileFn)
		).resolves.toBe('');
	});

	test('classifies a -1728 execution failure as SHORTCUT_NOT_FOUND with the cause preserved', async () => {
		const raw = makeProcessError('exit 1', { stderr: 'execution error (-1728)' });
		const execFileFn = makeExecFileFn(async () => {
			throw raw;
		});

		const failure = await runViaAppleScript(
			SHORTCUT_NAME,
			PAYLOAD_JSON,
			1000,
			execFileFn
		).then(
			() => {
				throw new Error('expected runViaAppleScript to reject');
			},
			(err: unknown) => err
		);

		expect(failure).toBeInstanceOf(ShortcutsExecutionError);
		expect((failure as ShortcutsExecutionError).code).toBe('SHORTCUT_NOT_FOUND');
		expect((failure as ShortcutsExecutionError).causeError).toBe(raw);
	});

	test('classifies a timeout failure as TIMEOUT', async () => {
		const raw = makeProcessError('operation timed out', {
			killed: true,
			signal: 'SIGTERM',
		});
		const execFileFn = makeExecFileFn(async () => {
			throw raw;
		});
		await expect(
			runViaAppleScript(SHORTCUT_NAME, PAYLOAD_JSON, 1000, execFileFn)
		).rejects.toMatchObject({ code: 'TIMEOUT' });
	});
});

describe('runViaShortcutsCli', () => {
	test('invokes /usr/bin/shortcuts run <name> -i <tmpFile> and returns stdout', async () => {
		const execFileFn = successExec('译文\n');

		const result = await runViaShortcutsCli(SHORTCUT_NAME, PAYLOAD_JSON, 7000, execFileFn);

		expect(result).toBe('译文\n');
		expect(execFileFn).toHaveBeenCalledTimes(1);
		const [file, args, options] = execFileFn.mock.calls[0];
		expect(file).toBe('/usr/bin/shortcuts');
		expect(args).toHaveLength(4);
		expect(args[0]).toBe('run');
		expect(args[1]).toBe(SHORTCUT_NAME);
		expect(args[2]).toBe('-i');
		expect(path.basename(args[3])).toBe('input.json');
		expect(options).toEqual({
			timeout: 7000,
			maxBuffer: MAX_BUFFER_BYTES,
			encoding: 'utf8',
		});
	});

	test('the temp input file contains exactly payloadJson while the command runs', async () => {
		let contentsDuringRun: string | undefined;
		let pathDuringRun: string | undefined;
		const execFileFn = makeExecFileFn(async (_file, args) => {
			pathDuringRun = args[3];
			contentsDuringRun = await fs.promises.readFile(args[3], 'utf8');
			return { stdout: 'done', stderr: '' };
		});

		await runViaShortcutsCli(SHORTCUT_NAME, PAYLOAD_JSON, 1000, execFileFn);

		expect(pathDuringRun).toBeDefined();
		expect(contentsDuringRun).toBe(PAYLOAD_JSON);
	});

	test('creates the temp input file with 0o600 permissions while the command runs', async () => {
		let modeDuringRun: number | undefined;
		const execFileFn = makeExecFileFn(async (_file, args) => {
			const tmpFile = args[3];
			modeDuringRun = fs.statSync(tmpFile).mode & 0o777;
			expect(modeDuringRun).toBe(0o600);
			return { stdout: 'done', stderr: '' };
		});

		await runViaShortcutsCli(SHORTCUT_NAME, PAYLOAD_JSON, 1000, execFileFn);

		expect(modeDuringRun).toBe(0o600);
	});

	test('the temp file and its directory are cleaned up after success', async () => {
		let tmpFile: string | undefined;
		const execFileFn = makeExecFileFn(async (_file, args) => {
			tmpFile = args[3];
			return { stdout: 'ok', stderr: '' };
		});

		await runViaShortcutsCli(SHORTCUT_NAME, PAYLOAD_JSON, 1000, execFileFn);

		expect(tmpFile).toBeDefined();
		expect(fs.existsSync(tmpFile as string)).toBe(false);
		expect(fs.existsSync(path.dirname(tmpFile as string))).toBe(false);
	});

	test('the temp file and its directory are cleaned up after an execution error', async () => {
		let tmpFile: string | undefined;
		const execFileFn = makeExecFileFn(async (_file, args) => {
			tmpFile = args[3];
			throw makeProcessError('exit 1', { stderr: '-1728' });
		});

		await expect(
			runViaShortcutsCli(SHORTCUT_NAME, PAYLOAD_JSON, 1000, execFileFn)
		).rejects.toMatchObject({ code: 'SHORTCUT_NOT_FOUND' });

		expect(tmpFile).toBeDefined();
		expect(fs.existsSync(tmpFile as string)).toBe(false);
		expect(fs.existsSync(path.dirname(tmpFile as string))).toBe(false);
	});

	test('returns CLI stdout verbatim (no newline stripping at this layer)', async () => {
		const execFileFn = successExec('第一行\n第二行\n\n');
		await expect(
			runViaShortcutsCli(SHORTCUT_NAME, PAYLOAD_JSON, 1000, execFileFn)
		).resolves.toBe('第一行\n第二行\n\n');
	});

	test('uses DEFAULT_TIMEOUT_MS when no timeout is supplied', async () => {
		const execFileFn = successExec('ok');
		await runViaShortcutsCli(SHORTCUT_NAME, PAYLOAD_JSON, undefined, execFileFn);
		expect(execFileFn.mock.calls[0][2].timeout).toBe(DEFAULT_TIMEOUT_MS);
	});

	test('classifies CLI execution failures', async () => {
		const raw = makeProcessError('exit 1', { stderr: '操作不被允许' });
		const execFileFn = makeExecFileFn(async () => {
			throw raw;
		});
		const failure = await runViaShortcutsCli(
			SHORTCUT_NAME,
			PAYLOAD_JSON,
			1000,
			execFileFn
		).catch((err: unknown) => err);
		expect(failure).toBeInstanceOf(ShortcutsExecutionError);
		expect((failure as ShortcutsExecutionError).code).toBe('PROXY_BLOCKED');
		expect((failure as ShortcutsExecutionError).causeError).toBe(raw);
	});
});

describe('listInstalledShortcuts', () => {
	test('invokes /usr/bin/shortcuts list and parses newline-separated names', async () => {
		const execFileFn = successExec('Bob.Translate.v2\nMy Shortcut\nAnother One\n');

		const names = await listInstalledShortcuts(4000, execFileFn);

		expect(names).toEqual(['Bob.Translate.v2', 'My Shortcut', 'Another One']);
		expect(execFileFn).toHaveBeenCalledWith('/usr/bin/shortcuts', ['list'], {
			timeout: 4000,
			maxBuffer: MAX_BUFFER_BYTES,
			encoding: 'utf8',
		});
	});

	test('trims surrounding whitespace and drops blank lines', async () => {
		const execFileFn = successExec('\n  First  \n\nSecond\n   \nThird\n');
		await expect(listInstalledShortcuts(1000, execFileFn)).resolves.toEqual([
			'First',
			'Second',
			'Third',
		]);
	});

	test('handles CRLF output', async () => {
		const execFileFn = successExec('Alpha\r\nBeta\r\n');
		await expect(listInstalledShortcuts(1000, execFileFn)).resolves.toEqual([
			'Alpha',
			'Beta',
		]);
	});

	test('returns an empty list for empty output', async () => {
		const execFileFn = successExec('');
		await expect(listInstalledShortcuts(1000, execFileFn)).resolves.toEqual([]);
	});

	test('uses DEFAULT_TIMEOUT_MS by default', async () => {
		const execFileFn = successExec('One\n');
		await listInstalledShortcuts(undefined, execFileFn);
		expect(execFileFn.mock.calls[0][2].timeout).toBe(DEFAULT_TIMEOUT_MS);
	});

	test('still passes cleanly with an out-of-range timeout clamped to MAX_TIMEOUT_MS', async () => {
		const execFileFn = successExec('Alpha\nBeta\n');
		await expect(listInstalledShortcuts(999_999_999, execFileFn)).resolves.toEqual([
			'Alpha',
			'Beta',
		]);
		expect(execFileFn.mock.calls[0][2].timeout).toBe(MAX_TIMEOUT_MS);
	});

	test('propagates execution errors unchanged (no classification at this layer)', async () => {
		const raw = makeProcessError('shortcuts binary missing', { code: 'ENOENT' });
		const execFileFn = makeExecFileFn(async () => {
			throw raw;
		});
		await expect(listInstalledShortcuts(1000, execFileFn)).rejects.toBe(raw);
	});
});

describe('normalizeShortcutsNewlines', () => {
	test('single-line input returns output unchanged', () => {
		expect(normalizeShortcutsNewlines('Hello world.', '你好世界。')).toBe('你好世界。');
		// Even multi-line output is untouched when the input is a single line.
		expect(normalizeShortcutsNewlines('Hello world.', '第一行。\n\n第二行。')).toBe(
			'第一行。\n\n第二行。'
		);
	});

	test('single-line input still normalizes CRLF to LF', () => {
		expect(normalizeShortcutsNewlines('Hello world.', '你好世界。\r\n译文。')).toBe(
			'你好世界。\n译文。'
		);
	});

	test('collapses Apple doubled newlines for 3 non-empty lines to exact 3 lines', () => {
		const result = normalizeShortcutsNewlines(
			'Line one.\nLine two.\nLine three.',
			'第一行。\n\n第二行。\n\n第三行。'
		);

		expect(result).toBe('第一行。\n第二行。\n第三行。');
		expect(result.split('\n')).toHaveLength(3);
	});

	test('restores exact 11 lines (1:1 aligned) from 21-line doubled Javadoc output', () => {
		const inputLines = [
			'/**',
			' * Calculates the total price for the given items.',
			' * Includes tax and any applicable discounts.',
			' * @param items the items to purchase',
			' * @param taxRate the applicable tax rate',
			' * @returns the total price including tax',
			' * @throws Error when items is empty',
			' * @see Cart#total',
			' * @since 1.0',
			' * @author Comment Translate Team',
			' */',
		];
		const expectedLines = [
			'/**',
			' * 计算给定商品的总价。',
			' * 包含税费及适用折扣。',
			' * @param items 待购商品',
			' * @param taxRate 适用税率',
			' * @returns 含税总价',
			' * @throws Error 商品为空时',
			' * @see Cart#total',
			' * @since 1.0',
			' * @author Comment Translate Team',
			' */',
		];
		const doubledOutput = expectedLines.join('\n\n');

		expect(inputLines).toHaveLength(11);
		expect(doubledOutput.split('\n')).toHaveLength(21);

		const result = normalizeShortcutsNewlines(inputLines.join('\n'), doubledOutput);

		expect(result.split('\n')).toEqual(expectedLines);
		expect(result.split('\n')).toHaveLength(11);
		expect(result).toBe(expectedLines.join('\n'));
	});

	test('preserves an intentional blank line', () => {
		const result = normalizeShortcutsNewlines('Line A.\n\nLine B.', 'A线。\n\nB线。');

		expect(result).toBe('A线。\n\nB线。');
		expect(result.split('\n')).toHaveLength(3);
	});

	test('restores multiple consecutive blank lines', () => {
		const result = normalizeShortcutsNewlines('Line A.\n\n\nLine B.', 'A线。\n\nB线。');

		expect(result).toBe('A线。\n\n\nB线。');
		expect(result.split('\n')).toHaveLength(4);
	});

	test('fallback collapses doubled separators when Apple merges lines (counts mismatch)', () => {
		expect(normalizeShortcutsNewlines('A\nB\nC\nD', '甲乙\n\n丙\n\n丁')).toBe('甲乙\n丙\n丁');
	});

	test('normalizes CRLF input and CRLF output cleanly', () => {
		const result = normalizeShortcutsNewlines(
			'First line.\r\nSecond line.\r\nThird line.',
			'第一行。\r\n\r\n第二行。\r\n\r\n第三行。'
		);

		expect(result).toBe('第一行。\n第二行。\n第三行。');
		expect(result).not.toContain('\r');
	});
});

describe('executeShortcutsTranslate', () => {
	const payload: ShortcutsPayload = {
		detectFrom: 'en_US',
		detectTo: 'zh_CN',
		text: 'hello world',
	};
	const payloadJson = JSON.stringify(payload);

	test.each(['linux', 'win32'] as const)(
		'throws UNSUPPORTED_PLATFORM on %s without invoking execFileFn',
		async (platform) => {
			const execFileFn = successExec('不应被调用');

			const failure = await executeShortcutsTranslate(payload, {
				platform,
				execFileFn,
			}).catch((err: unknown) => err);

			expect(failure).toBeInstanceOf(ShortcutsExecutionError);
			expect((failure as ShortcutsExecutionError).code).toBe(
				'UNSUPPORTED_PLATFORM'
			);
			expect(execFileFn).not.toHaveBeenCalled();
		}
	);

	test.each([
		{ detectFrom: 'en_US', detectTo: 'zh-CN', text: 'hello' },
		{ detectFrom: 'en-US', detectTo: 'zh_CN', text: 'hello' },
		{ detectFrom: 'ja_JP', detectTo: 'zh_CN', text: 'hello' },
		{ detectFrom: 'en_US', detectTo: 'ja_JP', text: 'hello' },
	] as ShortcutsPayload[])(
		'rejects invalid detectFrom/detectTo (%j) with EXECUTION_FAILED before invoking execFileFn',
		async (invalidPayload) => {
			const execFileFn = successExec('不应被调用');

			const failure = await executeShortcutsTranslate(invalidPayload, {
				platform: 'darwin',
				mode: 'applescript',
				execFileFn,
			}).catch((err: unknown) => err);

			expect(failure).toBeInstanceOf(ShortcutsExecutionError);
			expect((failure as ShortcutsExecutionError).code).toBe('EXECUTION_FAILED');
			expect(execFileFn).not.toHaveBeenCalled();
		}
	);

	test.each(['--bad', '-bad', '-', '  --bad  '])(
		'rejects shortcutName %j starting with "-" before invoking execFileFn',
		async (shortcutName) => {
			const execFileFn = successExec('不应被调用');

			const failure = await executeShortcutsTranslate(payload, {
				platform: 'darwin',
				mode: 'applescript',
				shortcutName,
				execFileFn,
			}).catch((err: unknown) => err);

			expect(failure).toBeInstanceOf(ShortcutsExecutionError);
			expect((failure as ShortcutsExecutionError).code).toBe('EXECUTION_FAILED');
			expect(execFileFn).not.toHaveBeenCalled();
		}
	);

	test('auto mode uses AppleScript first and strips its trailing newline', async () => {
		const execFileFn = successExec('你好世界\n');

		const result = await executeShortcutsTranslate(payload, {
			platform: 'darwin',
			execFileFn,
		});

		expect(result).toBe('你好世界');
		expect(execFileFn).toHaveBeenCalledTimes(1);
		expect(execFileFn.mock.calls[0][0]).toBe('/usr/bin/osascript');
		expect(execFileFn.mock.calls[0][1]).toEqual([
			'-e',
			APPLESCRIPT_SOURCE,
			DEFAULT_SHORTCUT_NAME,
			payloadJson,
		]);
	});

	test('auto mode falls back to the CLI when AppleScript is denied (-1743)', async () => {
		const denied = makeProcessError('exit 1', {
			stderr: 'Not authorized to send Apple events. (-1743)',
		});
		const filesSeen: string[] = [];
		const execFileFn = makeExecFileFn(async (file) => {
			filesSeen.push(file);
			if (file === '/usr/bin/osascript') {
				throw denied;
			}
			return { stdout: '通过 CLI 返回', stderr: '' };
		});

		const result = await executeShortcutsTranslate(payload, {
			platform: 'darwin',
			mode: 'auto',
			execFileFn,
		});

		expect(result).toBe('通过 CLI 返回');
		expect(filesSeen).toEqual(['/usr/bin/osascript', '/usr/bin/shortcuts']);
		const cliArgs = execFileFn.mock.calls[1][1];
		expect(cliArgs[0]).toBe('run');
		expect(cliArgs[1]).toBe(DEFAULT_SHORTCUT_NAME);
		expect(cliArgs[2]).toBe('-i');
	});

	test('auto mode preserves the CLI error code and adds AppleScript fallback context when both runners fail', async () => {
		const denied = makeProcessError('exit 1', {
			stderr: 'Not authorized to send Apple events. (-1743)',
		});
		const cliNotFound = makeProcessError('exit 1', { stderr: 'execution error (-1728)' });
		const filesSeen: string[] = [];
		const execFileFn = makeExecFileFn(async (file) => {
			filesSeen.push(file);
			if (file === '/usr/bin/osascript') {
				throw denied;
			}
			throw cliNotFound;
		});

		const failure = await executeShortcutsTranslate(payload, {
			platform: 'darwin',
			mode: 'auto',
			execFileFn,
		}).catch((err: unknown) => err);

		expect(failure).toBeInstanceOf(ShortcutsExecutionError);
		const executionError = failure as ShortcutsExecutionError;
		// The CLI failure (SHORTCUT_NOT_FOUND) wins over the earlier
		// AppleScript AUTOMATION_DENIED failure...
		expect(executionError.code).toBe('SHORTCUT_NOT_FOUND');
		expect(executionError.causeError).toMatchObject({ code: 'SHORTCUT_NOT_FOUND' });
		// ...but the message retains AppleScript fallback context.
		expect(executionError.message).toMatch(/applescript/i);
		expect(executionError.message).toMatch(/fallback/i);
		expect(executionError.message).toMatch(/automation permission denied|AUTOMATION_DENIED/i);
		expect(filesSeen).toEqual(['/usr/bin/osascript', '/usr/bin/shortcuts']);
		expect(execFileFn).toHaveBeenCalledTimes(2);
	});

	test('auto mode falls back to the CLI when osascript is missing (ENOENT)', async () => {
		const missing = makeProcessError('spawn /usr/bin/osascript ENOENT', {
			code: 'ENOENT',
		});
		const execFileFn = makeExecFileFn(async (file) => {
			if (file === '/usr/bin/osascript') {
				throw missing;
			}
			return { stdout: 'cli-result', stderr: '' };
		});

		await expect(
			executeShortcutsTranslate(payload, {
				platform: 'darwin',
				mode: 'auto',
				execFileFn,
			})
		).resolves.toBe('cli-result');
		expect(execFileFn).toHaveBeenCalledTimes(2);
	});

	test('auto mode does NOT fall back on SHORTCUT_NOT_FOUND (-1728)', async () => {
		const notFound = makeProcessError('exit 1', { stderr: 'execution error (-1728)' });
		const execFileFn = makeExecFileFn(async () => {
			throw notFound;
		});

		const failure = await executeShortcutsTranslate(payload, {
			platform: 'darwin',
			mode: 'auto',
			execFileFn,
		}).catch((err: unknown) => err);

		expect(failure).toBeInstanceOf(ShortcutsExecutionError);
		expect((failure as ShortcutsExecutionError).code).toBe('SHORTCUT_NOT_FOUND');
		expect(execFileFn).toHaveBeenCalledTimes(1);
		expect(execFileFn.mock.calls[0][0]).toBe('/usr/bin/osascript');
	});

	test('auto mode does NOT fall back on TIMEOUT', async () => {
		const timedOut = makeProcessError('operation timed out', {
			killed: true,
			signal: 'SIGTERM',
		});
		const execFileFn = makeExecFileFn(async () => {
			throw timedOut;
		});

		await expect(
			executeShortcutsTranslate(payload, {
				platform: 'darwin',
				mode: 'auto',
				execFileFn,
			})
		).rejects.toMatchObject({ code: 'TIMEOUT' });
		expect(execFileFn).toHaveBeenCalledTimes(1);
	});

	test('mode "applescript" does NOT fall back on AUTOMATION_DENIED', async () => {
		const denied = makeProcessError('exit 1', { stderr: '(-1743)' });
		const execFileFn = makeExecFileFn(async () => {
			throw denied;
		});

		await expect(
			executeShortcutsTranslate(payload, {
				platform: 'darwin',
				mode: 'applescript',
				execFileFn,
			})
		).rejects.toMatchObject({ code: 'AUTOMATION_DENIED' });
		expect(execFileFn).toHaveBeenCalledTimes(1);
		expect(execFileFn.mock.calls[0][0]).toBe('/usr/bin/osascript');
	});

	test('mode "cli" calls /usr/bin/shortcuts directly with the payload in the temp file', async () => {
		let contentsDuringRun: string | undefined;
		const execFileFn = makeExecFileFn(async (file, args) => {
			expect(file).toBe('/usr/bin/shortcuts');
			contentsDuringRun = await fs.promises.readFile(args[3], 'utf8');
			return { stdout: 'cli 译文', stderr: '' };
		});

		const result = await executeShortcutsTranslate(payload, {
			platform: 'darwin',
			mode: 'cli',
			execFileFn,
		});

		expect(result).toBe('cli 译文');
		expect(execFileFn).toHaveBeenCalledTimes(1);
		expect(contentsDuringRun).toBe(payloadJson);
	});

	test('an unrecognised mode is treated as auto (AppleScript first)', async () => {
		const execFileFn = successExec('自动模式结果\n');

		const result = await executeShortcutsTranslate(payload, {
			platform: 'darwin',
			mode: 'bogus' as never,
			execFileFn,
		});

		expect(result).toBe('自动模式结果');
		expect(execFileFn.mock.calls[0][0]).toBe('/usr/bin/osascript');
	});

	test('propagates a custom shortcut name and timeout to the runner', async () => {
		const execFileFn = successExec('ok');

		await executeShortcutsTranslate(payload, {
			platform: 'darwin',
			mode: 'applescript',
			shortcutName: 'My.Custom.Shortcut',
			timeoutMs: 1234,
			execFileFn,
		});

		expect(execFileFn.mock.calls[0][1][2]).toBe('My.Custom.Shortcut');
		expect(execFileFn.mock.calls[0][2]).toEqual({
			timeout: 1234,
			maxBuffer: MAX_BUFFER_BYTES,
			encoding: 'utf8',
		});
	});

	test('a blank shortcut name falls back to DEFAULT_SHORTCUT_NAME', async () => {
		const execFileFn = successExec('ok');

		await executeShortcutsTranslate(payload, {
			platform: 'darwin',
			mode: 'applescript',
			shortcutName: '   ',
			execFileFn,
		});

		expect(execFileFn.mock.calls[0][1][2]).toBe(DEFAULT_SHORTCUT_NAME);
	});

	test('uses DEFAULT_TIMEOUT_MS when timeoutMs is omitted or invalid', async () => {
		const omitted = successExec('一');
		await executeShortcutsTranslate(payload, {
			platform: 'darwin',
			mode: 'applescript',
			execFileFn: omitted,
		});
		expect(omitted.mock.calls[0][2].timeout).toBe(DEFAULT_TIMEOUT_MS);

		const invalid = successExec('二');
		await executeShortcutsTranslate(payload, {
			platform: 'darwin',
			mode: 'applescript',
			timeoutMs: 0,
			execFileFn: invalid,
		});
		expect(invalid.mock.calls[0][2].timeout).toBe(DEFAULT_TIMEOUT_MS);
	});

	test.each([
		[1, MIN_TIMEOUT_MS],
		[10, MIN_TIMEOUT_MS],
		[999, MIN_TIMEOUT_MS],
		[1000, MIN_TIMEOUT_MS],
		[120_000, MAX_TIMEOUT_MS],
		[999_999, MAX_TIMEOUT_MS],
		[86_400_000, MAX_TIMEOUT_MS],
	] as Array<[number, number]>)(
		'clamps timeoutMs %j into [MIN_TIMEOUT_MS, MAX_TIMEOUT_MS] as %j',
		async (timeoutMs, expectedTimeout) => {
			const execFileFn = successExec('ok');

			await executeShortcutsTranslate(payload, {
				platform: 'darwin',
				mode: 'applescript',
				timeoutMs,
				execFileFn,
			});

			expect(execFileFn.mock.calls[0][2].timeout).toBe(expectedTimeout);
		}
	);

	test('serializes the payload as JSON exactly once for the runner', async () => {
		const execFileFn = successExec('ok');
		const richPayload: ShortcutsPayload = {
			detectFrom: 'en_US',
			detectTo: 'zh_TW',
			text: 'quotes " newline\n emoji 😀',
		};

		await executeShortcutsTranslate(richPayload, {
			platform: 'darwin',
			mode: 'applescript',
			execFileFn,
		});

		expect(execFileFn.mock.calls[0][1][3]).toBe(JSON.stringify(richPayload));
	});

	test('empty AppleScript stdout throws EMPTY_OUTPUT', async () => {
		const execFileFn = successExec('');

		const failure = await executeShortcutsTranslate(payload, {
			platform: 'darwin',
			mode: 'applescript',
			execFileFn,
		}).catch((err: unknown) => err);

		expect(failure).toBeInstanceOf(ShortcutsExecutionError);
		expect((failure as ShortcutsExecutionError).code).toBe('EMPTY_OUTPUT');
	});

	test('stdout that is only a newline throws EMPTY_OUTPUT (it strips to empty)', async () => {
		const execFileFn = successExec('\n');

		await expect(
			executeShortcutsTranslate(payload, {
				platform: 'darwin',
				mode: 'applescript',
				execFileFn,
			})
		).rejects.toMatchObject({ code: 'EMPTY_OUTPUT' });
	});

	test('empty CLI stdout throws EMPTY_OUTPUT', async () => {
		const execFileFn = successExec('');

		await expect(
			executeShortcutsTranslate(payload, {
				platform: 'darwin',
				mode: 'cli',
				execFileFn,
			})
		).rejects.toMatchObject({ code: 'EMPTY_OUTPUT' });
	});

	test('whitespace-only CLI stdout throws EMPTY_OUTPUT', async () => {
		const execFileFn = successExec('   \n  ');

		const failure = await executeShortcutsTranslate(payload, {
			platform: 'darwin',
			mode: 'cli',
			execFileFn,
		}).catch((err: unknown) => err);

		expect(failure).toBeInstanceOf(ShortcutsExecutionError);
		expect((failure as ShortcutsExecutionError).code).toBe('EMPTY_OUTPUT');
	});

	test('auto mode fallback that returns empty CLI output throws EMPTY_OUTPUT', async () => {
		const execFileFn = makeExecFileFn(async (file) => {
			if (file === '/usr/bin/osascript') {
				throw makeProcessError('exit 1', { stderr: '(-1743)' });
			}
			return { stdout: '', stderr: '' };
		});

		await expect(
			executeShortcutsTranslate(payload, {
				platform: 'darwin',
				mode: 'auto',
				execFileFn,
			})
		).rejects.toMatchObject({ code: 'EMPTY_OUTPUT' });
		expect(execFileFn).toHaveBeenCalledTimes(2);
	});

	test('collapses doubled AppleScript newlines for multi-line text', async () => {
		const execFileFn = successExec('第一行\n\n第二行\n\n第三行\n');

		const result = await executeShortcutsTranslate(
			{
				detectFrom: 'en_US',
				detectTo: 'zh_CN',
				text: 'First line\nSecond line\nThird line',
			},
			{ platform: 'darwin', mode: 'applescript', execFileFn }
		);

		expect(result).toBe('第一行\n第二行\n第三行');
		expect(result.split('\n')).toHaveLength(3);
		expect(execFileFn).toHaveBeenCalledTimes(1);
		expect(execFileFn.mock.calls[0][0]).toBe('/usr/bin/osascript');
	});
});
