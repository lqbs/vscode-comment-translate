import {
    CONTRAST_WRAP_ORIGIN_WIDTH,
    CONTRAST_WRAP_TARGET_WIDTH,
    DEFAULT_CHUNK_DISPLAY_WIDTH,
    WRAPPED_AFTER_PREFIX,
    buildProportionalSpans,
    shouldUseWrappedAfterLayout,
    splitTranslationChunks,
} from "../../../src/languageFeature/decorationLayout";
import type { CharSpan } from "../../../src/languageFeature/decorationLayout";
import { getTextLength } from "../../../src/util/string";

// ── Helpers ────────────────────────────────────────────────────────────────

function expectLossless(text: string, chunks: string[]): void {
    expect(chunks.join("")).toBe(text);
    for (const chunk of chunks) {
        expect(chunk.length).toBeGreaterThan(0);
    }
}

function expectWithinWidth(chunks: string[], limit: number): void {
    for (const chunk of chunks) {
        expect(getTextLength(chunk)).toBeLessThanOrEqual(limit);
    }
}

function hasLoneSurrogate(text: string): boolean {
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
            const next = text.charCodeAt(i + 1);
            if (!(next >= 0xdc00 && next <= 0xdfff)) {
                return true;
            }
            i++;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
            return true;
        }
    }
    return false;
}

function expectContiguousCoverage(
    spans: CharSpan[],
    startChar: number,
    endChar: number
): void {
    expect(spans.length).toBeGreaterThan(0);
    expect(spans[0].start).toBe(startChar);
    expect(spans[spans.length - 1].end).toBe(endChar);
    for (let i = 0; i < spans.length; i++) {
        expect(spans[i].end).toBeGreaterThanOrEqual(spans[i].start);
        if (i + 1 < spans.length) {
            expect(spans[i].end).toBe(spans[i + 1].start);
        }
    }
}

const LONG_CHINESE_SENTENCE =
    "Bearer密钥仅适用于服务端调用，支持签名请求与令牌刷新；" +
    "`kind: 'system'`表示系统级凭据，调用方必须妥善保管密钥，不得写入客户端代码或公开仓库。";
const LONG_CHINESE_MARKDOWN = LONG_CHINESE_SENTENCE.repeat(3);

// ── Exported constants ─────────────────────────────────────────────────────

describe("exported constants", () => {
    it("exposes the contrast wrap target width as 90", () => {
        expect(CONTRAST_WRAP_TARGET_WIDTH).toBe(90);
    });

    it("exposes the contrast wrap origin width as 120", () => {
        expect(CONTRAST_WRAP_ORIGIN_WIDTH).toBe(120);
    });

    it("exposes the default chunk display width as 28", () => {
        expect(DEFAULT_CHUNK_DISPLAY_WIDTH).toBe(28);
    });

    it("exposes the wrapped-after prefix as two spaces, an arrow and a space", () => {
        expect(WRAPPED_AFTER_PREFIX).toBe("  ↳ ");
    });
});

// ── shouldUseWrappedAfterLayout ────────────────────────────────────────────

describe("shouldUseWrappedAfterLayout", () => {
    it("returns false for a short code comment heading in the middle of a document", () => {
        expect(
            shouldUseWrappedAfterLayout(
                "// Query Operations",
                "查询操作",
                10,
                100
            )
        ).toBe(false);
    });

    it("returns false for empty origin and target text on a non-last line", () => {
        expect(shouldUseWrappedAfterLayout("", "", 10, 100)).toBe(false);
    });

    it("returns true when the target exceeds the target width (180-char Chinese paragraph)", () => {
        const targetText = LONG_CHINESE_MARKDOWN.slice(0, 180);
        expect(targetText.length).toBe(180);
        expect(targetText.length).toBeGreaterThan(CONTRAST_WRAP_TARGET_WIDTH);
        expect(
            shouldUseWrappedAfterLayout(
                "// Bearer Keys",
                targetText,
                10,
                100
            )
        ).toBe(true);
    });

    it("returns false when the target is exactly at the target width", () => {
        const targetText = "a".repeat(CONTRAST_WRAP_TARGET_WIDTH);
        expect(
            shouldUseWrappedAfterLayout("// Heading", targetText, 10, 100)
        ).toBe(false);
    });

    it("returns true when the target is one past the target width", () => {
        const targetText = "a".repeat(CONTRAST_WRAP_TARGET_WIDTH + 1);
        expect(
            shouldUseWrappedAfterLayout("// Heading", targetText, 10, 100)
        ).toBe(true);
    });

    it("returns true when the origin exceeds the origin width even if the target is short", () => {
        const originText = "// " + "operations ".repeat(12);
        expect(originText.length).toBeGreaterThan(CONTRAST_WRAP_ORIGIN_WIDTH);
        expect(
            shouldUseWrappedAfterLayout(originText, "查询操作简介", 10, 100)
        ).toBe(true);
    });

    it("returns false when the origin is exactly at the origin width", () => {
        const originText = "o".repeat(CONTRAST_WRAP_ORIGIN_WIDTH);
        expect(
            shouldUseWrappedAfterLayout(originText, "短译文", 10, 100)
        ).toBe(false);
    });

    it("returns true when the origin is one past the origin width", () => {
        const originText = "o".repeat(CONTRAST_WRAP_ORIGIN_WIDTH + 1);
        expect(
            shouldUseWrappedAfterLayout(originText, "短译文", 10, 100)
        ).toBe(true);
    });

    it("returns true on the last line of the document (no sourceLine + 1 for CodeLens)", () => {
        expect(
            shouldUseWrappedAfterLayout("// Query Operations", "查询操作", 99, 100)
        ).toBe(true);
    });

    it("returns true when sourceLine is beyond the last line index", () => {
        expect(
            shouldUseWrappedAfterLayout("// Query Operations", "查询操作", 100, 100)
        ).toBe(true);
    });

    it("returns false on the second-to-last line with short texts", () => {
        expect(
            shouldUseWrappedAfterLayout("// Query Operations", "查询操作", 98, 100)
        ).toBe(false);
    });

    it("returns true for line 0 of a single-line document", () => {
        expect(
            shouldUseWrappedAfterLayout("// Query Operations", "查询操作", 0, 1)
        ).toBe(true);
    });

    it("returns true when a custom target threshold is exceeded", () => {
        expect(
            shouldUseWrappedAfterLayout(
                "// Heading",
                "a".repeat(50),
                10,
                100,
                10,
                CONTRAST_WRAP_ORIGIN_WIDTH
            )
        ).toBe(true);
    });

    it("returns false when the target is within a custom target threshold", () => {
        expect(
            shouldUseWrappedAfterLayout(
                "// Heading",
                "a".repeat(50),
                10,
                100,
                100,
                CONTRAST_WRAP_ORIGIN_WIDTH
            )
        ).toBe(false);
    });

    it("returns true when a custom origin threshold is exceeded", () => {
        expect(
            shouldUseWrappedAfterLayout(
                "o".repeat(50),
                "短译文",
                10,
                100,
                CONTRAST_WRAP_TARGET_WIDTH,
                10
            )
        ).toBe(true);
    });

    it("returns false when the origin is within a custom origin threshold", () => {
        expect(
            shouldUseWrappedAfterLayout(
                "o".repeat(50),
                "短译文",
                10,
                100,
                CONTRAST_WRAP_TARGET_WIDTH,
                100
            )
        ).toBe(false);
    });

    it("returns false when lengths are exactly at custom thresholds", () => {
        expect(
            shouldUseWrappedAfterLayout(
                "o".repeat(50),
                "a".repeat(50),
                10,
                100,
                50,
                50
            )
        ).toBe(false);
    });

    it("still returns true on the last line with very large custom thresholds", () => {
        expect(
            shouldUseWrappedAfterLayout(
                "// Query Operations",
                "查询操作",
                99,
                100,
                1000,
                1000
            )
        ).toBe(true);
    });
});

// ── splitTranslationChunks ─────────────────────────────────────────────────

describe("splitTranslationChunks", () => {
    it("returns an empty array for an empty string", () => {
        expect(splitTranslationChunks("")).toEqual([]);
    });

    it("returns short text unchanged as a single chunk", () => {
        expect(splitTranslationChunks("短文本")).toEqual(["短文本"]);
    });

    it("returns text within a custom limit unchanged as a single chunk", () => {
        expect(splitTranslationChunks("hello world", 80)).toEqual([
            "hello world",
        ]);
    });

    it("returns text exactly at the limit as a single chunk", () => {
        expect(splitTranslationChunks("12345", 5)).toEqual(["12345"]);
    });

    it("uses the default chunk width when no width is supplied", () => {
        const text = "a".repeat(60);
        const chunks = splitTranslationChunks(text);
        expect(chunks.length).toBeGreaterThan(1);
        expectLossless(text, chunks);
        expectWithinWidth(chunks, DEFAULT_CHUNK_DISPLAY_WIDTH);
    });

    it("hard-breaks unpunctuated text at the width limit", () => {
        const text = "a".repeat(60);
        const chunks = splitTranslationChunks(text, 28);
        expect(chunks.map((chunk) => chunk.length)).toEqual([28, 28, 4]);
        expectLossless(text, chunks);
    });

    it("splits a long Chinese Markdown paragraph losslessly within the default width", () => {
        expect(LONG_CHINESE_MARKDOWN.length).toBeGreaterThan(200);
        const chunks = splitTranslationChunks(LONG_CHINESE_MARKDOWN);
        expect(chunks.length).toBeGreaterThan(1);
        expectLossless(LONG_CHINESE_MARKDOWN, chunks);
        expectWithinWidth(chunks, DEFAULT_CHUNK_DISPLAY_WIDTH);
        expect(chunks.join("")).toContain("`kind: 'system'`");
    });

    it("splits a long Chinese Markdown paragraph within a custom width", () => {
        const chunks = splitTranslationChunks(LONG_CHINESE_MARKDOWN, 40);
        expect(chunks.length).toBeGreaterThan(1);
        expectLossless(LONG_CHINESE_MARKDOWN, chunks);
        expectWithinWidth(chunks, 40);
    });

    it("preserves every character of long punctuated English text", () => {
        const text =
            "This is a fairly long English sentence, with several clauses; " +
            "it keeps going with more words and punctuation. The final part " +
            "of the sentence wraps up the available sample text.";
        const chunks = splitTranslationChunks(text, 20);
        expect(chunks.length).toBeGreaterThan(1);
        expectLossless(text, chunks);
        expectWithinWidth(chunks, 20);
    });

    it('prefers breaking right after "。" instead of mid-phrase', () => {
        const text =
            "甲乙丙丁戊己庚辛壬癸子丑寅。" +
            "后续内容继续不断地补充说明更多细节信息以便触发";
        const chunks = splitTranslationChunks(text, 28);
        expect(chunks.length).toBeGreaterThan(1);
        expectLossless(text, chunks);
        expect(chunks[0].endsWith("。")).toBe(true);
    });

    it('prefers breaking right after "；" instead of mid-phrase', () => {
        const text =
            "甲乙丙丁戊己庚辛壬癸子丑寅；" +
            "后续内容继续不断地补充说明更多细节信息以便触发";
        const chunks = splitTranslationChunks(text, 28);
        expect(chunks.length).toBeGreaterThan(1);
        expectLossless(text, chunks);
        expect(chunks[0].endsWith("；")).toBe(true);
    });

    it('prefers breaking right after "，" instead of mid-phrase', () => {
        const text =
            "甲乙丙丁戊己庚辛壬癸子丑寅，" +
            "后续内容继续不断地补充说明更多细节信息以便触发";
        const chunks = splitTranslationChunks(text, 28);
        expect(chunks.length).toBeGreaterThan(1);
        expectLossless(text, chunks);
        expect(chunks[0].endsWith("，")).toBe(true);
    });

    it("prefers breaking after an English sentence stop instead of mid-word", () => {
        const text =
            "First sentence here. Secondlycontinueswithmorewordstofollowhere.";
        const chunks = splitTranslationChunks(text, 28);
        expect(chunks.length).toBeGreaterThan(1);
        expectLossless(text, chunks);
        expect(chunks[0].trimEnd().endsWith(".")).toBe(true);
    });

    it("prefers breaking after a space at a word boundary", () => {
        const text = "one two three four five six seven eight nine ten eleven";
        const chunks = splitTranslationChunks(text, 20);
        expect(chunks.length).toBeGreaterThan(1);
        expectLossless(text, chunks);
        expect(chunks[0].endsWith(" ")).toBe(true);
        expect(chunks[1].startsWith("five")).toBe(true);
    });

    it("does not split surrogate pairs with a small width", () => {
        const text = "🚀测试文本🎉更多内容";
        const chunks = splitTranslationChunks(text, 4);
        expect(chunks.length).toBeGreaterThan(1);
        expectLossless(text, chunks);
        for (const chunk of chunks) {
            expect(hasLoneSurrogate(chunk)).toBe(false);
        }
    });

    it("does not split surrogate pairs in longer emoji text", () => {
        const text = "🚀测试文本🎉更多内容".repeat(3);
        const chunks = splitTranslationChunks(text, 6);
        expect(chunks.length).toBeGreaterThan(1);
        expectLossless(text, chunks);
        expectWithinWidth(chunks, 6);
        for (const chunk of chunks) {
            expect(hasLoneSurrogate(chunk)).toBe(false);
        }
    });

    it("splits at the minimum valid width of 4", () => {
        const text = "abcdefghij";
        const chunks = splitTranslationChunks(text, 4);
        expect(chunks.map((chunk) => chunk.length)).toEqual([4, 4, 2]);
        expectLossless(text, chunks);
        expectWithinWidth(chunks, 4);
    });

    it("handles a tiny width of 1 without looping forever", () => {
        const text = "abcdefghijklmnopqrstuvwxyz".repeat(4);
        const chunks = splitTranslationChunks(text, 1);
        expectLossless(text, chunks);
        expectWithinWidth(chunks, DEFAULT_CHUNK_DISPLAY_WIDTH);
    });

    it("handles a width of 0 without looping forever", () => {
        const text = "abcdefghijklmnopqrstuvwxyz".repeat(4);
        const chunks = splitTranslationChunks(text, 0);
        expectLossless(text, chunks);
        expectWithinWidth(chunks, DEFAULT_CHUNK_DISPLAY_WIDTH);
    });

    it("handles a negative width without looping forever", () => {
        const text = "abcdefghijklmnopqrstuvwxyz".repeat(4);
        const chunks = splitTranslationChunks(text, -5);
        expectLossless(text, chunks);
        expectWithinWidth(chunks, DEFAULT_CHUNK_DISPLAY_WIDTH);
    });

    it("handles a NaN width without looping forever", () => {
        const text = "abcdefghijklmnopqrstuvwxyz".repeat(4);
        const chunks = splitTranslationChunks(text, NaN);
        expectLossless(text, chunks);
        expectWithinWidth(chunks, DEFAULT_CHUNK_DISPLAY_WIDTH);
    });

    it("handles an infinite width without looping forever", () => {
        const text = "abcdefghijklmnopqrstuvwxyz".repeat(4);
        const chunks = splitTranslationChunks(text, Infinity);
        expectLossless(text, chunks);
        expectWithinWidth(chunks, DEFAULT_CHUNK_DISPLAY_WIDTH);
    });

    it("handles a negatively infinite width without looping forever", () => {
        const text = "abcdefghijklmnopqrstuvwxyz".repeat(4);
        const chunks = splitTranslationChunks(text, -Infinity);
        expectLossless(text, chunks);
        expectWithinWidth(chunks, DEFAULT_CHUNK_DISPLAY_WIDTH);
    });

    it("floors a fractional width", () => {
        const text = "a".repeat(55);
        const chunks = splitTranslationChunks(text, 10.9);
        expectLossless(text, chunks);
        expectWithinWidth(chunks, 10);
    });
});

// ── buildProportionalSpans ─────────────────────────────────────────────────

describe("buildProportionalSpans", () => {
    it("divides [0, 680] into 4 contiguous spans covering the whole range", () => {
        const spans: CharSpan[] = buildProportionalSpans(0, 680, 4);
        expect(spans).toEqual([
            { start: 0, end: 170 },
            { start: 170, end: 340 },
            { start: 340, end: 510 },
            { start: 510, end: 680 },
        ]);
        expectContiguousCoverage(spans, 0, 680);
    });

    it("handles a non-zero startChar", () => {
        const spans: CharSpan[] = buildProportionalSpans(10, 50, 3);
        expect(spans).toHaveLength(3);
        expectContiguousCoverage(spans, 10, 50);
        for (const span of spans) {
            expect([13, 14]).toContain(span.end - span.start);
        }
        const totalWidth = spans.reduce(
            (sum, span) => sum + (span.end - span.start),
            0
        );
        expect(totalWidth).toBe(40);
    });

    it("keeps uneven spans contiguous with widths differing by at most one", () => {
        const spans = buildProportionalSpans(0, 10, 3);
        expect(spans).toHaveLength(3);
        expectContiguousCoverage(spans, 0, 10);
        for (const span of spans) {
            expect([3, 4]).toContain(span.end - span.start);
        }
    });

    it("clamps the count when it exceeds the range width", () => {
        expect(buildProportionalSpans(0, 3, 10)).toEqual([
            { start: 0, end: 1 },
            { start: 1, end: 2 },
            { start: 2, end: 3 },
        ]);
    });

    it("returns width-1 spans when the count equals the range width", () => {
        const spans = buildProportionalSpans(0, 5, 5);
        expect(spans).toHaveLength(5);
        expectContiguousCoverage(spans, 0, 5);
        for (const span of spans) {
            expect(span.end - span.start).toBe(1);
        }
    });

    it("returns a single span for an empty range", () => {
        expect(buildProportionalSpans(10, 10, 3)).toEqual([
            { start: 10, end: 10 },
        ]);
    });

    it("returns a single zero-width span at startChar for a reversed range", () => {
        expect(buildProportionalSpans(50, 10, 2)).toEqual([
            { start: 50, end: 50 },
        ]);
    });

    it("returns the whole range as one span when count is 1", () => {
        expect(buildProportionalSpans(5, 9, 1)).toEqual([
            { start: 5, end: 9 },
        ]);
    });

    it("clamps a count of 0 up to a single span", () => {
        expect(buildProportionalSpans(5, 9, 0)).toEqual([
            { start: 5, end: 9 },
        ]);
    });

    it("clamps a NaN count up to a single span", () => {
        expect(buildProportionalSpans(5, 9, NaN)).toEqual([
            { start: 5, end: 9 },
        ]);
    });
});
