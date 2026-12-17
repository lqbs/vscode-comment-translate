import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import {
    SHORTCUTS_FROM_LANG,
    SHORTCUTS_TO_SIMPLIFIED,
    SHORTCUTS_TO_TRADITIONAL,
} from './language';

export const DEFAULT_SHORTCUT_NAME = 'Bob.Translate.v2';
export const BOB_SHORTCUT_INSTALL_URL = 'https://www.icloud.com/shortcuts/f2379a6c531e494fa6480fb7100b8049';
export const BOB_FAQ_URL = 'https://bobtranslate.com/faq/use-apple-translate.html#%E5%AE%89%E8%A3%85%E5%BF%AB%E6%8D%B7%E6%8C%87%E4%BB%A4';
export const BOB_ERROR_FAQ_URL = 'https://bobtranslate.com/faq/apple-translate-error.html';
export const DEFAULT_TIMEOUT_MS = 30000;
export const MIN_TIMEOUT_MS = 1000;
export const MAX_TIMEOUT_MS = 120_000;
export const MAX_BUFFER_BYTES = 16 * 1024 * 1024;
export const APPLESCRIPT_SOURCE: string = [
    'on run argv',
    '    set shortcutName to item 1 of argv',
    '    set inputString to item 2 of argv',
    '    tell application "Shortcuts Events"',
    '        set outputString to run the shortcut named shortcutName with input inputString',
    '    end tell',
    '    return outputString',
    'end run',
].join('\n');

export type ShortcutsRunnerMode = 'auto' | 'applescript' | 'cli';

export type ShortcutsErrorCode =
    | 'UNSUPPORTED_PLATFORM'
    | 'SHORTCUT_NOT_FOUND'
    | 'AUTOMATION_DENIED'
    | 'PRIVACY_DENIED'
    | 'PROXY_BLOCKED'
    | 'RATE_LIMITED'
    | 'TIMEOUT'
    | 'EMPTY_OUTPUT'
    | 'EXECUTION_FAILED';

export class ShortcutsExecutionError extends Error {
    readonly code: ShortcutsErrorCode;
    readonly causeError?: unknown;

    constructor(code: ShortcutsErrorCode, message: string, causeError?: unknown) {
        super(message);
        this.name = 'ShortcutsExecutionError';
        this.code = code;
        this.causeError = causeError;
        Object.setPrototypeOf(this, ShortcutsExecutionError.prototype);
    }
}

export interface ShortcutsPayload {
    detectFrom: string;
    detectTo: string;
    text: string;
}

export interface ExecFileResult {
    stdout: string;
    stderr: string;
}

export type ExecFileFn = (
    file: string,
    args: readonly string[],
    options: { timeout: number; maxBuffer: number; encoding: 'utf8' }
) => Promise<ExecFileResult>;

export interface ShortcutsRunOptions {
    shortcutName?: string;
    mode?: ShortcutsRunnerMode;
    timeoutMs?: number;
    platform?: NodeJS.Platform;
    execFileFn?: ExecFileFn;
}

function normalizeTimeout(timeoutMs?: number): number {
    if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
        return DEFAULT_TIMEOUT_MS;
    }
    return Math.min(MAX_TIMEOUT_MS, Math.max(MIN_TIMEOUT_MS, Math.floor(timeoutMs)));
}

function getErrorRecord(err: unknown): Record<string, unknown> {
    if (err !== null && (typeof err === 'object' || typeof err === 'function')) {
        return err as unknown as Record<string, unknown>;
    }
    return {};
}

function getDiagnosticString(err: unknown): string {
    const record = getErrorRecord(err);
    const parts: string[] = [];
    // Only stderr/message are used for diagnostics: stdout may contain user
    // text (the translated content) and must never leak into error details.
    for (const field of ['stderr', 'message'] as const) {
        const value = record[field];
        if (typeof value === 'string') {
            if (value.length > 0) {
                parts.push(value);
            }
        } else if (value !== undefined && value !== null) {
            const text = String(value);
            if (text.length > 0) {
                parts.push(text);
            }
        }
    }
    if (parts.length > 0) {
        return parts.join('\n');
    }
    return String(err);
}

function getConciseDetail(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) {
        return 'unknown error';
    }
    return trimmed.length > 1000 ? `${trimmed.slice(0, 1000)}...` : trimmed;
}

const defaultExecFile: ExecFileFn = (file, args, options) => {
    return new Promise<ExecFileResult>((resolve, reject) => {
        execFile(
            file,
            [...args],
            {
                timeout: options.timeout,
                maxBuffer: options.maxBuffer,
                encoding: options.encoding,
            },
            (error, stdout, stderr) => {
                if (error) {
                    const errRecord = error as unknown as Record<string, unknown>;
                    if (errRecord.stdout === undefined) {
                        errRecord.stdout = stdout;
                    }
                    if (errRecord.stderr === undefined) {
                        errRecord.stderr = stderr;
                    }
                    reject(error);
                    return;
                }
                resolve({ stdout: stdout as string, stderr: stderr as string });
            }
        );
    });
};

export function classifyShortcutsError(err: unknown, shortcutName: string): ShortcutsExecutionError {
    if (err instanceof ShortcutsExecutionError) {
        return err;
    }

    const record = getErrorRecord(err);
    const raw = getDiagnosticString(err);

    // a. Timeout
    if (
        (record.killed === true && record.signal === 'SIGTERM') ||
        record.code === 'ETIMEDOUT' ||
        /timed?\s*out/i.test(raw)
    ) {
        return new ShortcutsExecutionError('TIMEOUT', `Shortcut "${shortcutName}" execution timed out.`, err);
    }

    // b. Missing shortcut
    if (
        /-1728\b/.test(raw) ||
        /找不到快捷指令|couldn['’]t find.*shortcut|can['’]t get.*shortcut|no shortcut named|shortcut.*not found/i.test(raw)
    ) {
        return new ShortcutsExecutionError(
            'SHORTCUT_NOT_FOUND',
            `Shortcut "${shortcutName}" was not found. Install it from ${BOB_SHORTCUT_INSTALL_URL}.`,
            err
        );
    }

    // c. Automation TCC denied
    if (
        /-1743\b/.test(raw) ||
        /not authorized to send apple events|不允许发送\s*apple\s*事件/i.test(raw)
    ) {
        return new ShortcutsExecutionError(
            'AUTOMATION_DENIED',
            `Automation permission denied for shortcut "${shortcutName}". Go to System Settings -> Privacy & Security -> Automation -> Shortcuts Events and allow access.`,
            err
        );
    }

    // d. Shortcut privacy denied
    if (/无法访问所需资源|cannot access|privacy settings|隐私设置/i.test(raw)) {
        return new ShortcutsExecutionError(
            'PRIVACY_DENIED',
            `Shortcut "${shortcutName}" was denied by privacy settings. This may be caused by macOS system/TCC permissions or by a proxy block: open Shortcuts app -> Privacy -> Always Allow / 始终允许, check macOS System Settings -> Privacy & Security permissions, and bypass sequoia.apple.com and seed-sequoia.siri.apple.com in proxy settings.`,
            err
        );
    }

    // e. Proxy / sandbox blocked
    if (/操作不被允许|operation not permitted/i.test(raw)) {
        return new ShortcutsExecutionError(
            'PROXY_BLOCKED',
            `Shortcut "${shortcutName}" was blocked (operation not permitted). This may be caused by a proxy block or by macOS system/TCC permissions: please bypass sequoia.apple.com and seed-sequoia.siri.apple.com completely in proxy settings, and check macOS System Settings -> Privacy & Security permissions.`,
            err
        );
    }

    // f. Rate limited / busy
    if (/频率过快|语音翻译已在进行中|too many requests|already in progress/i.test(raw)) {
        return new ShortcutsExecutionError(
            'RATE_LIMITED',
            `Shortcut "${shortcutName}" is rate limited or already in progress. Wait for a cooldown period, or try killing translationd and retrying.`,
            err
        );
    }

    // g. Fallback
    return new ShortcutsExecutionError(
        'EXECUTION_FAILED',
        `Shortcut "${shortcutName}" execution failed: ${getConciseDetail(raw)}`,
        err
    );
}

export async function runViaAppleScript(
    shortcutName: string,
    payloadJson: string,
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
    execFileFn: ExecFileFn = defaultExecFile
): Promise<string> {
    const effectiveTimeout = normalizeTimeout(timeoutMs);
    try {
        const { stdout } = await execFileFn(
            '/usr/bin/osascript',
            ['-e', APPLESCRIPT_SOURCE, shortcutName, payloadJson],
            { timeout: effectiveTimeout, maxBuffer: MAX_BUFFER_BYTES, encoding: 'utf8' }
        );
        // osascript appends a trailing newline to the AppleScript output, so
        // strip exactly one; the shortcuts CLI adds none, so its stdout is
        // returned as-is in runViaShortcutsCli below.
        return stdout.replace(/\r?\n$/, '');
    } catch (err) {
        throw classifyShortcutsError(err, shortcutName);
    }
}

export async function runViaShortcutsCli(
    shortcutName: string,
    payloadJson: string,
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
    execFileFn: ExecFileFn = defaultExecFile
): Promise<string> {
    const effectiveTimeout = normalizeTimeout(timeoutMs);
    let tmpDir: string | undefined;
    try {
        tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'comment-translate-shortcuts-'));
        const inputPath = path.join(tmpDir, 'input.json');
        await fs.writeFile(inputPath, payloadJson, { encoding: 'utf8', mode: 0o600 });
        const { stdout } = await execFileFn(
            '/usr/bin/shortcuts',
            ['run', shortcutName, '-i', inputPath],
            { timeout: effectiveTimeout, maxBuffer: MAX_BUFFER_BYTES, encoding: 'utf8' }
        );
        // Unlike osascript (see runViaAppleScript), the shortcuts CLI does
        // not append a trailing newline, so stdout is returned as-is.
        return stdout;
    } catch (err) {
        throw classifyShortcutsError(err, shortcutName);
    } finally {
        if (tmpDir !== undefined) {
            await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
        }
    }
}

export async function listInstalledShortcuts(
    timeoutMs: number = DEFAULT_TIMEOUT_MS,
    execFileFn: ExecFileFn = defaultExecFile
): Promise<string[]> {
    const effectiveTimeout = normalizeTimeout(timeoutMs);
    const { stdout } = await execFileFn(
        '/usr/bin/shortcuts',
        ['list'],
        { timeout: effectiveTimeout, maxBuffer: MAX_BUFFER_BYTES, encoding: 'utf8' }
    );
    return stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
}

export function normalizeShortcutsNewlines(inputText: string, rawOutput: string): string {
    const normalized = rawOutput.replace(/\r\n/g, '\n');
    const inputLines = inputText.split(/\r?\n/);
    if (inputLines.length <= 1) {
        return normalized;
    }
    const outputLines = normalized.split('\n');
    if (
        outputLines.length === inputLines.length &&
        outputLines.every((line, i) => (inputLines[i].trim() === '') === (line.trim() === ''))
    ) {
        return normalized;
    }
    const nonEmptyInputIndices: number[] = [];
    inputLines.forEach((line, i) => {
        if (line.trim() !== '') {
            nonEmptyInputIndices.push(i);
        }
    });
    const nonEmptyOutputLines = outputLines.filter((line) => line.trim() !== '');
    if (nonEmptyInputIndices.length > 0 && nonEmptyOutputLines.length === nonEmptyInputIndices.length) {
        const resultLines = inputLines.map((line) => (line.trim() === '' ? line : ''));
        for (let k = 0; k < nonEmptyInputIndices.length; k++) {
            resultLines[nonEmptyInputIndices[k]] = nonEmptyOutputLines[k];
        }
        return resultLines.join('\n');
    }
    if (normalized.includes('\n\n') && !/\r?\n[ \t]*\r?\n/.test(inputText)) {
        return normalized.replace(/\n{2,}/g, '\n');
    }
    return normalized;
}

export async function executeShortcutsTranslate(
    payload: ShortcutsPayload,
    options: ShortcutsRunOptions = {}
): Promise<string> {
    const platform = options.platform ?? process.platform;
    if (platform !== 'darwin') {
        throw new ShortcutsExecutionError(
            'UNSUPPORTED_PLATFORM',
            'Shortcuts Translate is only supported on macOS (darwin).'
        );
    }

    if (
        payload.detectFrom !== SHORTCUTS_FROM_LANG ||
        (payload.detectTo !== SHORTCUTS_TO_SIMPLIFIED &&
            payload.detectTo !== SHORTCUTS_TO_TRADITIONAL)
    ) {
        throw new ShortcutsExecutionError(
            'EXECUTION_FAILED',
            `Unsupported Shortcuts language pair "${payload.detectFrom}" -> "${payload.detectTo}". Only ${SHORTCUTS_FROM_LANG} -> ${SHORTCUTS_TO_SIMPLIFIED}/${SHORTCUTS_TO_TRADITIONAL} is supported.`
        );
    }

    const shortcutName = (options.shortcutName ?? DEFAULT_SHORTCUT_NAME).trim() || DEFAULT_SHORTCUT_NAME;
    if (shortcutName.startsWith('-')) {
        throw new ShortcutsExecutionError(
            'EXECUTION_FAILED',
            `Invalid shortcut name "${shortcutName}": shortcut names must not start with "-".`
        );
    }
    const mode: ShortcutsRunnerMode =
        options.mode === 'applescript' || options.mode === 'cli' ? options.mode : 'auto';
    const timeoutMs = normalizeTimeout(options.timeoutMs);
    const payloadJson = JSON.stringify(payload);

    let result: string;
    if (mode === 'applescript') {
        result = await runViaAppleScript(shortcutName, payloadJson, timeoutMs, options.execFileFn);
    } else if (mode === 'cli') {
        result = await runViaShortcutsCli(shortcutName, payloadJson, timeoutMs, options.execFileFn);
    } else {
        try {
            result = await runViaAppleScript(shortcutName, payloadJson, timeoutMs, options.execFileFn);
        } catch (err) {
            const classified = classifyShortcutsError(err, shortcutName);
            const shouldFallback =
                classified.code === 'AUTOMATION_DENIED' ||
                (classified.causeError as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';
            if (!shouldFallback) {
                throw classified;
            }
            try {
                result = await runViaShortcutsCli(shortcutName, payloadJson, timeoutMs, options.execFileFn);
            } catch (cliErr) {
                const cliClassified = classifyShortcutsError(cliErr, shortcutName);
                throw new ShortcutsExecutionError(
                    cliClassified.code,
                    `${cliClassified.message} (after AppleScript fallback: ${classified.message})`,
                    cliClassified
                );
            }
        }
    }

    if (!result || !result.trim()) {
        throw new ShortcutsExecutionError(
            'EMPTY_OUTPUT',
            `Shortcut "${shortcutName}" returned empty output.`
        );
    }

    return normalizeShortcutsNewlines(payload.text, result);
}
