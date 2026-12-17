import { getTextLength } from "../util/string";

export const CONTRAST_WRAP_TARGET_WIDTH = 90;
export const CONTRAST_WRAP_ORIGIN_WIDTH = 120;
export const DEFAULT_CHUNK_DISPLAY_WIDTH = 28;
export const WRAPPED_AFTER_PREFIX = '  ↳ ';

export interface CharSpan {
    start: number;
    end: number;
}

const PREFERRED_BREAK_RE = /[。！？；，、.,!?;:）】》」』\s]/;

export function shouldUseWrappedAfterLayout(
    originText: string,
    targetText: string,
    sourceLine: number,
    documentLineCount: number,
    targetThreshold: number = CONTRAST_WRAP_TARGET_WIDTH,
    originThreshold: number = CONTRAST_WRAP_ORIGIN_WIDTH
): boolean {
    if (sourceLine >= documentLineCount - 1) {
        return true;
    }
    if (getTextLength(targetText) > targetThreshold) {
        return true;
    }
    if (getTextLength(originText) > originThreshold) {
        return true;
    }
    return false;
}

export function splitTranslationChunks(text: string, maxChunkDisplayWidth: number = DEFAULT_CHUNK_DISPLAY_WIDTH): string[] {
    if (!text) {
        return [];
    }
    const limit = Number.isFinite(maxChunkDisplayWidth) && maxChunkDisplayWidth >= 4
        ? Math.floor(maxChunkDisplayWidth)
        : DEFAULT_CHUNK_DISPLAY_WIDTH;
    if (getTextLength(text) <= limit) {
        return [text];
    }

    const chars = Array.from(text);
    const chunks: string[] = [];
    const preferredThreshold = Math.floor(limit * 0.45);
    let current: string[] = [];
    let currentWidth = 0;
    // Length of the prefix of `current` ending right after the most recent
    // preferred break character, or -1 when there is none in this chunk.
    let preferredBreakLength = -1;

    for (const char of chars) {
        const charWidth = getTextLength(char);
        if (current.length > 0 && currentWidth + charWidth > limit) {
            if (preferredBreakLength >= 0) {
                const flushed = current.slice(0, preferredBreakLength);
                if (flushed.length > 0) {
                    chunks.push(flushed.join(''));
                }
                current = current.slice(preferredBreakLength);
                currentWidth = current.reduce((sum, c) => sum + getTextLength(c), 0);
            } else {
                chunks.push(current.join(''));
                current = [];
                currentWidth = 0;
            }
            preferredBreakLength = -1;
        }
        current.push(char);
        currentWidth += charWidth;
        if (currentWidth >= preferredThreshold && PREFERRED_BREAK_RE.test(char)) {
            preferredBreakLength = current.length;
        }
    }

    if (current.length > 0) {
        chunks.push(current.join(''));
    }
    return chunks;
}

export function buildProportionalSpans(startChar: number, endChar: number, count: number): CharSpan[] {
    if (endChar <= startChar) {
        return [{ start: startChar, end: startChar }];
    }
    const total = endChar - startChar;
    let safeCount: number;
    if (Number.isNaN(count)) {
        safeCount = 1;
    } else {
        safeCount = Math.max(1, Math.min(Math.floor(count), Math.max(1, total)));
    }
    const spans: CharSpan[] = [];
    for (let i = 0; i < safeCount; i++) {
        spans.push({
            start: startChar + Math.floor((i * total) / safeCount),
            end: startChar + Math.floor(((i + 1) * total) / safeCount),
        });
    }
    return spans;
}
