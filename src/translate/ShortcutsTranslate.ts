import { ITranslateOptions } from 'comment-translate-manager';
import { env, Uri, window } from 'vscode';
import { getConfig } from '../configuration';
import { BaseTranslate } from './baseTranslate';
import { isSupportedShortcutsLanguage, resolveEnglishToChinesePair } from './shortcuts/language';
import { SerialTaskQueue } from './shortcuts/queue';
import {
	BOB_ERROR_FAQ_URL,
	BOB_FAQ_URL,
	BOB_SHORTCUT_INSTALL_URL,
	DEFAULT_SHORTCUT_NAME,
	DEFAULT_TIMEOUT_MS,
	ShortcutsExecutionError,
	executeShortcutsTranslate,
} from './shortcuts/runner';
import type { ShortcutsErrorCode, ShortcutsRunnerMode } from './shortcuts/runner';

export interface ShortcutsTranslateDeps {
	execute?: typeof executeShortcutsTranslate;
	queue?: SerialTaskQueue;
	notify?: (err: ShortcutsExecutionError) => void;
}

const sharedQueue = new SerialTaskQueue({
	getCooldownMs: () => getConfig<number>('shortcutsTranslate.cooldown', 0),
});

const shownErrorCodes = new Set<ShortcutsErrorCode>();

export function resetShortcutsNotifications(): void {
	shownErrorCodes.clear();
}

export const resetShortcutsNotificationsForTest = resetShortcutsNotifications;

function notifyShortcutsErrorOnce(err: ShortcutsExecutionError): void {
	if (shownErrorCodes.has(err.code)) {
		return;
	}
	if (err.code === 'SHORTCUT_NOT_FOUND') {
		shownErrorCodes.add(err.code);
		void Promise.resolve(
			window.showWarningMessage(err.message, 'Install Shortcut', 'Setup Guide')
		)
			.then((choice) => {
				if (choice === 'Install Shortcut') {
					void Promise.resolve(env.openExternal(Uri.parse(BOB_SHORTCUT_INSTALL_URL))).catch(
						() => undefined
					);
				} else if (choice === 'Setup Guide') {
					void Promise.resolve(env.openExternal(Uri.parse(BOB_FAQ_URL))).catch(() => undefined);
				}
			})
			.catch(() => undefined);
	} else if (err.code === 'UNSUPPORTED_PLATFORM') {
		shownErrorCodes.add(err.code);
		void Promise.resolve(window.showWarningMessage(err.message)).catch(() => undefined);
	} else if (
		err.code === 'AUTOMATION_DENIED' ||
		err.code === 'PRIVACY_DENIED' ||
		err.code === 'PROXY_BLOCKED' ||
		err.code === 'RATE_LIMITED' ||
		err.code === 'TIMEOUT'
	) {
		shownErrorCodes.add(err.code);
		void Promise.resolve(window.showWarningMessage(err.message, 'Troubleshooting'))
			.then((choice) => {
				if (choice === 'Troubleshooting') {
					void Promise.resolve(env.openExternal(Uri.parse(BOB_ERROR_FAQ_URL))).catch(
						() => undefined
					);
				}
			})
			.catch(() => undefined);
	}
}

export class ShortcutsTranslate extends BaseTranslate {
	override readonly maxLen = 2000;

	private readonly _execute: typeof executeShortcutsTranslate;
	private readonly _queue: SerialTaskQueue;
	private readonly _notify: (err: ShortcutsExecutionError) => void;

	constructor(deps: ShortcutsTranslateDeps = {}) {
		super();
		this._execute = deps.execute ?? executeShortcutsTranslate;
		this._queue = deps.queue ?? sharedQueue;
		this._notify = deps.notify ?? notifyShortcutsErrorOnce;
	}

	override async translate(
		content: string,
		{ from = 'auto', to = 'zh-CN' }: ITranslateOptions = {}
	): Promise<string> {
		return this._translate(content, { from, to });
	}

	async _translate(
		content: string,
		{ from = 'auto', to = 'zh-CN' }: ITranslateOptions
	): Promise<string> {
		if (!content || !content.trim()) {
			return '';
		}
		const { detectFrom, detectTo } = resolveEnglishToChinesePair(from, to);
		const shortcutName = getConfig<string>(
			'shortcutsTranslate.shortcutName',
			DEFAULT_SHORTCUT_NAME
		);
		const rawRunner = getConfig<string>('shortcutsTranslate.runner', 'auto');
		const mode: ShortcutsRunnerMode =
			rawRunner === 'applescript' || rawRunner === 'cli' ? rawRunner : 'auto';
		const timeoutMs = getConfig<number>('shortcutsTranslate.timeout', DEFAULT_TIMEOUT_MS);
		try {
			return await this._queue.enqueue(() =>
				this._execute({ detectFrom, detectTo, text: content }, { shortcutName, mode, timeoutMs })
			);
		} catch (err) {
			if (err instanceof ShortcutsExecutionError) {
				try {
					this._notify(err);
				} catch {
					// Notification failures must never mask the original error.
				}
			}
			throw err;
		}
	}

	link(_content: string, _options: ITranslateOptions): string {
		return `[Shortcuts](${BOB_FAQ_URL})`;
	}

	override isSupported(src: string): boolean {
		return isSupportedShortcutsLanguage(src);
	}
}
