export const SHORTCUTS_FROM_LANG = 'en_US' as const;
export const SHORTCUTS_TO_SIMPLIFIED = 'zh_CN' as const;
export const SHORTCUTS_TO_TRADITIONAL = 'zh_TW' as const;

export type ShortcutsTargetLang =
	| typeof SHORTCUTS_TO_SIMPLIFIED
	| typeof SHORTCUTS_TO_TRADITIONAL;

export interface ShortcutsLanguagePair {
	detectFrom: typeof SHORTCUTS_FROM_LANG;
	detectTo: ShortcutsTargetLang;
}

export class ShortcutsUnsupportedLanguageError extends Error {
	readonly from: string;
	readonly to: string;

	constructor(from: string, to: string, message?: string) {
		super(
			message ??
				`Shortcuts Translate only supports English to Chinese (en_US -> zh_CN/zh_TW), received from="${from}" to="${to}".`
		);
		this.name = 'ShortcutsUnsupportedLanguageError';
		this.from = from;
		this.to = to;
		Object.setPrototypeOf(this, ShortcutsUnsupportedLanguageError.prototype);
	}
}

export function isEnglishSource(code?: string): boolean {
	if (code === undefined) {
		return true;
	}
	if (typeof code !== 'string') {
		return false;
	}
	const c = code.trim().toLowerCase();
	return c === '' || c === 'auto' || c === 'en' || /^en(?:[-_][a-z0-9]+)+$/i.test(c);
}

export function normalizeChineseTarget(
	code?: string
): ShortcutsTargetLang | undefined {
	if (typeof code !== 'string') {
		return undefined;
	}
	const n = code.trim().toLowerCase().replace(/_/g, '-');
	if (
		n === 'zh' ||
		n === 'zh-cn' ||
		n === 'zh-sg' ||
		/^zh-hans(?:-[a-z0-9]+)*$/.test(n)
	) {
		return SHORTCUTS_TO_SIMPLIFIED;
	}
	if (
		n === 'zh-tw' ||
		n === 'zh-hk' ||
		n === 'zh-mo' ||
		/^zh-hant(?:-[a-z0-9]+)*$/.test(n)
	) {
		return SHORTCUTS_TO_TRADITIONAL;
	}
	return undefined;
}

export function resolveEnglishToChinesePair(
	from = 'auto',
	to = ''
): ShortcutsLanguagePair {
	if (!isEnglishSource(from)) {
		throw new ShortcutsUnsupportedLanguageError(from, to);
	}
	const explicitChinese = normalizeChineseTarget(to);
	if (explicitChinese) {
		return { detectFrom: SHORTCUTS_FROM_LANG, detectTo: explicitChinese };
	}
	if (isEnglishSource(to)) {
		return {
			detectFrom: SHORTCUTS_FROM_LANG,
			detectTo: SHORTCUTS_TO_SIMPLIFIED,
		};
	}
	throw new ShortcutsUnsupportedLanguageError(from, to);
}

export function isSupportedShortcutsLanguage(src: string): boolean {
	if (typeof src !== 'string' || !src.trim()) {
		return false;
	}
	return isEnglishSource(src);
}
