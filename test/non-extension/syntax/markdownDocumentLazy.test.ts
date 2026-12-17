import {
    parseMarkdownDocument,
    buildParsedProgressiveSnapshot,
    selectTranslatableIndicesForRanges,
    translateMarkdownDocumentIndices,
} from "../../../src/syntax/markdownDocument";
import type { ParsedMarkdownDocument } from "../../../src/syntax/markdownDocument";

// ── Helpers ────────────────────────────────────────────────────────────────

/** N plain paragraph lines ("Line i text"), every line translatable. */
function plainDoc(lineCount: number): string {
    return Array.from({ length: lineCount }, (_unused, i) => `Line ${i} text`).join("\n");
}

function translatableCount(parsed: ParsedMarkdownDocument): number {
    return parsed.lineMetas.filter((meta) => meta.translatable).length;
}

/** Compact translatable index for a given 0-based line index (-1 if none). */
function compactIndexOfLine(parsed: ParsedMarkdownDocument, lineIndex: number): number {
    let idx = -1;
    for (const meta of parsed.lineMetas) {
        if (!meta.translatable) {
            continue;
        }
        idx += 1;
        if (meta.lineIndex === lineIndex) {
            return idx;
        }
    }
    return -1;
}

function freshTranslated(parsed: ParsedMarkdownDocument): (string | null)[] {
    return new Array<string | null>(translatableCount(parsed)).fill(null);
}

/** Translated entries where every translatable segment gets `tag` prefixed. */
function taggedTexts(parsed: ParsedMarkdownDocument, tag: string): (string | null)[] {
    return parsed.lineMetas
        .filter((meta) => meta.translatable)
        .map((meta) =>
            meta.textToTranslate
                .split("\n")
                .map((part) => `${tag}${part}`)
                .join("\n")
        );
}

/** Mock translator prefixing every input line with "[T]". */
function prefixTranslator() {
    return jest.fn(async (text: string): Promise<string> =>
        text
            .split("\n")
            .map((line) => `[T]${line}`)
            .join("\n")
    );
}

/** Every line ever passed to a translator mock, flattened in call order. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function allInputLines(translator: any): string[] {
    const calls: unknown[] = translator.mock.calls;
    const lines: string[] = [];
    for (const call of calls) {
        const text = (call as [string])[0];
        lines.push(...text.split("\n"));
    }
    return lines;
}

function lineIndexOf(source: string, exactLine: string): number {
    const idx = source.split("\n").indexOf(exactLine);
    if (idx === -1) {
        throw new Error(`line not found in fixture: ${exactLine}`);
    }
    return idx;
}

/** Snapshot body with the optional <style> block stripped off. */
function snapshotBody(snapshot: string): string {
    return snapshot.replace(/<style>[\s\S]*?<\/style>\n*/, "");
}

function snapshotBodyLines(snapshot: string): string[] {
    return snapshotBody(snapshot).split("\n");
}

// ── Shared fixtures ────────────────────────────────────────────────────────

const DOC_A = `# Alpha Title

Intro paragraph with **Important** words and \`inlineCode\` token.

Visit [our site](https://example.com) today for details.

| Name | Age | City |
|------|-----|------|
| Alice | 30 | Paris |
| Bob | 25 | Rome |

Closing paragraph for alpha.`;

const DOC_B = `# Beta Different

Beta has *italic* text and a different table:

| Product | Price |
|---------|-------|
| Widget | 99 |

Beta closing line here.`;

// ── parseMarkdownDocument ──────────────────────────────────────────────────

describe("parseMarkdownDocument", () => {
    it("produces one LineMeta per source line with correct translatable flags", () => {
        const source = `# Heading

Some text here.

\`\`\`js
const x = 1;
\`\`\`

| A | B |
|---|---|
| 1 | 2 |`;
        const parsed = parseMarkdownDocument(source);
        expect(parsed.lineMetas).toHaveLength(source.split("\n").length);
        expect(parsed.lineMetas[0].translatable).toBe(true); // heading
        expect(parsed.lineMetas[1].translatable).toBe(false); // blank
        expect(parsed.lineMetas[2].translatable).toBe(true); // paragraph
        expect(parsed.lineMetas[4].translatable).toBe(false); // ```js fence
        expect(parsed.lineMetas[5].translatable).toBe(false); // code content
        expect(parsed.lineMetas[8].translatable).toBe(true); // table header
        expect(parsed.lineMetas[9].translatable).toBe(false); // table separator
        expect(parsed.lineMetas[10].translatable).toBe(true); // table data row
        // Line numbers are 0-based and sequential.
        parsed.lineMetas.forEach((meta, i) => {
            expect(meta.lineIndex).toBe(i);
        });
    });

    it("exposes per-document segment maps keyed by line index", () => {
        const parsed = parseMarkdownDocument(DOC_A);
        const headerLine = lineIndexOf(DOC_A, "| Name | Age | City |");
        const dataLine = lineIndexOf(DOC_A, "| Alice | 30 | Paris |");
        const introLine = lineIndexOf(
            DOC_A,
            "Intro paragraph with **Important** words and `inlineCode` token."
        );

        // Table rows are recorded in the table segment map.
        expect(parsed.tableRowCellSegments.get(headerLine)).toBeDefined();
        expect(parsed.tableRowCellSegments.get(dataLine)).toBeDefined();
        // Regular inline-formatted lines are recorded in the inline segment map.
        expect(parsed.lineInlineSegments.get(introLine)).toBeDefined();
        // Blank lines appear in neither map.
        const blankLine = lineIndexOf(DOC_A, "");
        expect(parsed.tableRowCellSegments.get(blankLine)).toBeUndefined();
        expect(parsed.lineInlineSegments.get(blankLine)).toBeUndefined();
    });

    it("keeps table cell texts aligned per cell for a table row", () => {
        const parsed = parseMarkdownDocument(DOC_A);
        const headerMeta = parsed.lineMetas[lineIndexOf(DOC_A, "| Name | Age | City |")];
        expect(headerMeta.textToTranslate.split("\n")).toEqual(["Name", "Age", "City"]);
    });
});

// ── parseMarkdownDocument isolation (no global state) ──────────────────────

describe("parseMarkdownDocument isolation", () => {
    it("parsing doc B afterwards does not clobber doc A's reconstruction data", () => {
        const parsedA = parseMarkdownDocument(DOC_A);
        // Parse a completely different document afterwards.
        const parsedB = parseMarkdownDocument(DOC_B);
        expect(parsedB).toBeDefined();

        // Doc A's metas/raws are untouched.
        const headingLine = lineIndexOf(DOC_A, "# Alpha Title");
        expect(parsedA.lineMetas[headingLine].raw).toBe("# Alpha Title");

        const snapshotA = buildParsedProgressiveSnapshot(
            parsedA,
            taggedTexts(parsedA, "[A]"),
            new Set<number>()
        );
        expect(snapshotA).not.toContain("<style>");
        expect(snapshotA).not.toContain("ct-loading");
        expect(snapshotA).not.toContain("Beta");
        expect(snapshotA).not.toContain("Widget");

        const lines = snapshotA.split("\n");
        expect(lines).toHaveLength(DOC_A.split("\n").length);

        // Heading translated, prefix preserved.
        expect(lines[headingLine]).toBe("# [A]Alpha Title");

        // Inline formatting: bold markers wrap only the translated bold text,
        // inline code is preserved byte-for-byte.
        const introLine = lineIndexOf(
            DOC_A,
            "Intro paragraph with **Important** words and `inlineCode` token."
        );
        expect(lines[introLine]).toContain("[A]Intro paragraph with");
        expect(lines[introLine]).toContain("**[A]Important**");
        expect(lines[introLine]).toContain("`inlineCode`");

        // Links: display text translated, URL untouched.
        const linkLine = lineIndexOf(
            DOC_A,
            "Visit [our site](https://example.com) today for details."
        );
        expect(lines[linkLine]).toContain("[A]our site");
        expect(lines[linkLine]).toContain("](https://example.com)");
        expect(lines[linkLine]).not.toContain("[A]https");

        // Table: cells translated in place, padding + separator preserved.
        const headerLine = lineIndexOf(DOC_A, "| Name | Age | City |");
        expect(lines[headerLine]).toBe("| [A]Name | [A]Age | [A]City |");
        const separatorLine = lineIndexOf(DOC_A, "|------|-----|------|");
        expect(lines[separatorLine]).toBe("|------|-----|------|");
        const aliceLine = lineIndexOf(DOC_A, "| Alice | 30 | Paris |");
        expect(lines[aliceLine]).toBe("| [A]Alice | [A]30 | [A]Paris |");
        expect(lines[aliceLine].split("|")).toHaveLength(5);
        const bobLine = lineIndexOf(DOC_A, "| Bob | 25 | Rome |");
        expect(lines[bobLine]).toBe("| [A]Bob | [A]25 | [A]Rome |");

        const closingLine = lineIndexOf(DOC_A, "Closing paragraph for alpha.");
        expect(lines[closingLine]).toBe("[A]Closing paragraph for alpha.");
    });

    it("doc B still reconstructs correctly after doc A was parsed first", () => {
        // Parse A first (pollutes legacy globals in the old design)...
        parseMarkdownDocument(DOC_A);
        const parsedB = parseMarkdownDocument(DOC_B);

        const snapshotB = buildParsedProgressiveSnapshot(
            parsedB,
            taggedTexts(parsedB, "[B]"),
            new Set<number>()
        );
        const lines = snapshotB.split("\n");
        expect(lines).toHaveLength(DOC_B.split("\n").length);
        expect(lines[lineIndexOf(DOC_B, "# Beta Different")]).toBe("# [B]Beta Different");
        expect(lines[lineIndexOf(DOC_B, "| Product | Price |")]).toBe(
            "| [B]Product | [B]Price |"
        );
        expect(lines[lineIndexOf(DOC_B, "| Widget | 99 |")]).toBe("| [B]Widget | [B]99 |");
        expect(snapshotB).not.toContain("Alpha");
        expect(snapshotB).not.toContain("Alice");
    });

    it("re-parsing doc A after doc B leaves the first parse of A fully intact", () => {
        const parsedA1 = parseMarkdownDocument(DOC_A);
        parseMarkdownDocument(DOC_B);
        const parsedA2 = parseMarkdownDocument(DOC_A);

        const snapshot1 = buildParsedProgressiveSnapshot(
            parsedA1,
            taggedTexts(parsedA1, "[A]"),
            new Set<number>()
        );
        const snapshot2 = buildParsedProgressiveSnapshot(
            parsedA2,
            taggedTexts(parsedA2, "[A]"),
            new Set<number>()
        );
        expect(snapshot1).toBe(snapshot2);
        expect(snapshot1).toContain("| [A]Name | [A]Age | [A]City |");
        expect(snapshot1).toContain("`inlineCode`");
        expect(snapshot1).not.toContain("Widget");
    });
});

// ── selectTranslatableIndicesForRanges ─────────────────────────────────────

describe("selectTranslatableIndicesForRanges", () => {
    const doc200 = plainDoc(200);

    function expectedRange(from: number, to: number): number[] {
        return Array.from({ length: to - from + 1 }, (_unused, i) => from + i);
    }

    it("selects only translatable lines inside the overscanned viewport [90, 130]", () => {
        const parsed = parseMarkdownDocument(doc200);
        const translated = freshTranslated(parsed);
        const result = selectTranslatableIndicesForRanges(
            parsed.lineMetas,
            translated,
            [{ startLine: 100, endLine: 120 }],
            10
        );
        expect(result).toEqual(expectedRange(90, 130));
        expect(result).not.toContain(89);
        expect(result).not.toContain(131);
        expect(result).not.toContain(0);
        expect(result).not.toContain(199);
    });

    it("includes the viewport boundaries with zero overscan", () => {
        const parsed = parseMarkdownDocument(doc200);
        const result = selectTranslatableIndicesForRanges(
            parsed.lineMetas,
            freshTranslated(parsed),
            [{ startLine: 100, endLine: 120 }],
            0
        );
        expect(result).toEqual(expectedRange(100, 120));
        expect(result).toContain(100);
        expect(result).toContain(120);
        expect(result).not.toContain(99);
        expect(result).not.toContain(121);
    });

    it("skips already-translated entries (translatedTexts[i] !== null)", () => {
        const parsed = parseMarkdownDocument(doc200);
        const translated = freshTranslated(parsed);
        for (let i = 100; i <= 105; i++) {
            translated[i] = `[DONE]${i}`;
        }
        const result = selectTranslatableIndicesForRanges(
            parsed.lineMetas,
            translated,
            [{ startLine: 100, endLine: 120 }],
            0
        );
        expect(result).toEqual(expectedRange(106, 120));
        for (let i = 100; i <= 105; i++) {
            expect(result).not.toContain(i);
        }
    });

    it("treats undefined translated entries as not yet translated", () => {
        const parsed = parseMarkdownDocument(doc200);
        const translated = freshTranslated(parsed);
        // Index 110 has no entry at all (undefined) -> must still be selected.
        (translated as unknown as (string | undefined)[])[110] = undefined;
        const result = selectTranslatableIndicesForRanges(
            parsed.lineMetas,
            translated,
            [{ startLine: 100, endLine: 120 }],
            0
        );
        expect(result).toContain(110);
    });

    it("returns an empty array when every in-viewport entry is already translated", () => {
        const parsed = parseMarkdownDocument(doc200);
        const translated = freshTranslated(parsed);
        for (let i = 100; i <= 120; i++) {
            translated[i] = `[DONE]${i}`;
        }
        const result = selectTranslatableIndicesForRanges(
            parsed.lineMetas,
            translated,
            [{ startLine: 100, endLine: 120 }],
            0
        );
        expect(result).toEqual([]);
    });

    it("orders indices closest-to-anchor first when anchorLine is given", () => {
        const parsed = parseMarkdownDocument(doc200);
        const result = selectTranslatableIndicesForRanges(
            parsed.lineMetas,
            freshTranslated(parsed),
            [{ startLine: 100, endLine: 120 }],
            10,
            110
        );
        expect(result).toHaveLength(41);
        // Distance 0 is unique: line 110 itself must come first.
        expect(result[0]).toBe(110);
        // Distances must be non-decreasing along the result.
        const distances = result.map((idx) => Math.abs(idx - 110));
        for (let i = 1; i < distances.length; i++) {
            expect(distances[i]).toBeGreaterThanOrEqual(distances[i - 1]);
        }
        // Distance-1 tie pair (either order acceptable).
        expect(new Set(result.slice(1, 3))).toEqual(new Set([109, 111]));
        // Farthest lines from 110 within [90,130] are 90 and 130 (either order).
        expect(new Set(result.slice(-2))).toEqual(new Set([90, 130]));
    });

    it("with an anchor far above the viewport, ordering degenerates to ascending", () => {
        const parsed = parseMarkdownDocument(doc200);
        const result = selectTranslatableIndicesForRanges(
            parsed.lineMetas,
            freshTranslated(parsed),
            [{ startLine: 100, endLine: 120 }],
            0,
            0
        );
        expect(result).toEqual(expectedRange(100, 120));
    });

    it("returns [] for an empty range list", () => {
        const parsed = parseMarkdownDocument(doc200);
        const result = selectTranslatableIndicesForRanges(
            parsed.lineMetas,
            freshTranslated(parsed),
            [],
            10,
            110
        );
        expect(result).toEqual([]);
    });

    it("unions multiple disjoint ranges in document order", () => {
        const parsed = parseMarkdownDocument(doc200);
        const result = selectTranslatableIndicesForRanges(
            parsed.lineMetas,
            freshTranslated(parsed),
            [
                { startLine: 20, endLine: 22 },
                { startLine: 10, endLine: 12 },
            ],
            0
        );
        expect(result).toEqual([10, 11, 12, 20, 21, 22]);
    });

    it("deduplicates overlapping ranges (each index selected once)", () => {
        const parsed = parseMarkdownDocument(doc200);
        const result = selectTranslatableIndicesForRanges(
            parsed.lineMetas,
            freshTranslated(parsed),
            [
                { startLine: 100, endLine: 110 },
                { startLine: 105, endLine: 115 },
            ],
            0
        );
        expect(result).toEqual(expectedRange(100, 115));
        expect(new Set(result).size).toBe(result.length);
    });

    it("normalizes reversed ranges", () => {
        const parsed = parseMarkdownDocument(doc200);
        const result = selectTranslatableIndicesForRanges(
            parsed.lineMetas,
            freshTranslated(parsed),
            [{ startLine: 120, endLine: 100 }],
            0
        );
        expect(result).toEqual(expectedRange(100, 120));
    });

    it("clamps overscroll beyond the document end to existing lines only", () => {
        const parsed = parseMarkdownDocument(doc200);
        const result = selectTranslatableIndicesForRanges(
            parsed.lineMetas,
            freshTranslated(parsed),
            [{ startLine: 190, endLine: 999 }],
            50
        );
        expect(result).toEqual(expectedRange(140, 199));
        expect(Math.max(...result)).toBe(199);
    });

    it("never selects non-translatable lines (blanks, code blocks, separators)", () => {
        const source = `Alpha text

\`\`\`js
const x = 1;
\`\`\`
Beta text
| H1 | H2 |
|---|---|
| a | b |
Gamma text`;
        const parsed = parseMarkdownDocument(source);
        // Translatable lines: 0 (Alpha), 5 (Beta), 6 (header), 8 (data), 9 (Gamma)
        // -> compact indices 0..4.
        const all = selectTranslatableIndicesForRanges(
            parsed.lineMetas,
            freshTranslated(parsed),
            [{ startLine: 0, endLine: 9 }],
            0
        );
        expect(all).toEqual([0, 1, 2, 3, 4]);

        // A viewport covering only the code block selects nothing.
        const codeOnly = selectTranslatableIndicesForRanges(
            parsed.lineMetas,
            freshTranslated(parsed),
            [{ startLine: 2, endLine: 4 }],
            0
        );
        expect(codeOnly).toEqual([]);
    });
});

// ── buildParsedProgressiveSnapshot ─────────────────────────────────────────

describe("buildParsedProgressiveSnapshot", () => {
    const doc20 = plainDoc(20);

    it("puts ct-loading spinners only on loadingIndices lines; other pending lines stay raw", () => {
        const parsed = parseMarkdownDocument(doc20);
        const snapshot = buildParsedProgressiveSnapshot(
            parsed,
            freshTranslated(parsed),
            new Set([10, 11])
        );
        expect(snapshot).toContain("<style>");
        const body = snapshotBodyLines(snapshot);
        expect(body).toHaveLength(20);

        expect(body[10]).toContain("ct-loading");
        expect(body[10]).toContain("Line 10 text");
        expect(body[11]).toContain("ct-loading");
        expect(body[11]).toContain("Line 11 text");

        // Off-viewport pending lines render as plain raw markdown, no spinner.
        for (const i of [0, 5, 9, 12, 19]) {
            expect(body[i]).toBe(`Line ${i} text`);
            expect(body[i]).not.toContain("ct-loading");
        }
    });

    it("preserves the exact 1:1 line count (style block excluded)", () => {
        const parsed = parseMarkdownDocument(doc20);
        const withLoading = buildParsedProgressiveSnapshot(
            parsed,
            freshTranslated(parsed),
            new Set([0])
        );
        expect(snapshotBodyLines(withLoading)).toHaveLength(20);
        expect(snapshotBody(withLoading).split("\n")).toHaveLength(
            doc20.split("\n").length
        );
    });

    it("emits no <style> block and no spinners when loadingIndices is an empty set", () => {
        const parsed = parseMarkdownDocument(doc20);
        const snapshot = buildParsedProgressiveSnapshot(
            parsed,
            freshTranslated(parsed),
            new Set<number>()
        );
        expect(snapshot).not.toContain("<style>");
        expect(snapshot).not.toContain("ct-loading");
        expect(snapshot).toBe(doc20);
    });

    it("renders translated lines and emits no style block when everything is translated", () => {
        const parsed = parseMarkdownDocument(doc20);
        const translated = freshTranslated(parsed);
        for (let i = 0; i < translated.length; i++) {
            translated[i] = `[DONE]${i}`;
        }
        const snapshot = buildParsedProgressiveSnapshot(
            parsed,
            translated,
            new Set<number>()
        );
        expect(snapshot).not.toContain("<style>");
        expect(snapshot).not.toContain("ct-loading");
        const body = snapshotBodyLines(snapshot);
        expect(body).toHaveLength(20);
        expect(body[0]).toBe("[DONE]0");
        expect(body[19]).toBe("[DONE]19");
    });

    it("a translated line wins over a loading indicator for the same index", () => {
        const parsed = parseMarkdownDocument(doc20);
        const translated = freshTranslated(parsed);
        translated[10] = "[DONE]10";
        const snapshot = buildParsedProgressiveSnapshot(
            parsed,
            translated,
            new Set([10, 11])
        );
        expect(snapshot).toContain("<style>");
        const body = snapshotBodyLines(snapshot);
        expect(body[10]).toBe("[DONE]10");
        expect(body[10]).not.toContain("ct-loading");
        expect(body[11]).toContain("ct-loading");
    });

    it("without loadingIndices (legacy mode) every pending line gets a spinner", () => {
        const parsed = parseMarkdownDocument(doc20);
        const translated = freshTranslated(parsed);
        translated[0] = "[DONE]0";
        const snapshot = buildParsedProgressiveSnapshot(parsed, translated);
        expect(snapshot).toContain("<style>");
        const body = snapshotBodyLines(snapshot);
        expect(body).toHaveLength(20);
        expect(body[0]).toBe("[DONE]0");
        expect(body[1]).toContain("ct-loading");
        expect(body[19]).toContain("ct-loading");
    });

    it("keeps untranslated table rows byte-identical when no loading is requested", () => {
        const source = `| Name | Age |
|------|-----|
| Alice | 30 |`;
        const parsed = parseMarkdownDocument(source);
        const snapshot = buildParsedProgressiveSnapshot(
            parsed,
            freshTranslated(parsed),
            new Set<number>()
        );
        expect(snapshot).toBe(source);
    });

    it("reconstructs translated table rows with original cell padding", () => {
        const source = `| Name | Age |
|------|-----|
| Alice | 30 |`;
        const parsed = parseMarkdownDocument(source);
        const translated = taggedTexts(parsed, "[T]");
        const snapshot = buildParsedProgressiveSnapshot(
            parsed,
            translated,
            new Set<number>()
        );
        const lines = snapshot.split("\n");
        expect(lines[0]).toBe("| [T]Name | [T]Age |");
        expect(lines[1]).toBe("|------|-----|");
        expect(lines[2]).toBe("| [T]Alice | [T]30 |");
    });
});

// ── translateMarkdownDocumentIndices ───────────────────────────────────────

describe("translateMarkdownDocumentIndices", () => {
    const doc100 = plainDoc(100);

    it("translates only the requested viewport indices, never off-screen lines", async () => {
        const parsed = parseMarkdownDocument(doc100);
        const translated = freshTranslated(parsed);
        const targets = selectTranslatableIndicesForRanges(
            parsed.lineMetas,
            translated,
            [{ startLine: 40, endLine: 45 }],
            0
        );
        expect(targets).toEqual([40, 41, 42, 43, 44, 45]);

        const translator = prefixTranslator();
        const loadingIndices = new Set<number>(targets);
        const result = await translateMarkdownDocumentIndices(
            parsed,
            translated,
            targets,
            translator,
            undefined,
            { batchSize: 10, loadingIndices }
        );

        expect(result.cancelled).toBe(false);
        expect(result.translatedCount).toBe(6);

        const sent = allInputLines(translator);
        expect(sent).toHaveLength(6);
        expect(new Set(sent)).toEqual(
            new Set([40, 41, 42, 43, 44, 45].map((i) => `Line ${i} text`))
        );
        for (const line of sent) {
            expect(line).toMatch(/^Line 4[0-5] text$/);
        }

        for (let i = 40; i <= 45; i++) {
            expect(translated[i]).toBe(`[T]Line ${i} text`);
        }
        // Off-screen lines were never touched.
        expect(translated[0]).toBeNull();
        expect(translated[39]).toBeNull();
        expect(translated[46]).toBeNull();
        expect(translated[99]).toBeNull();

        expect(result.resultsMap.get("Line 40 text")).toBe("[T]Line 40 text");
        expect(result.resultsMap.get("Line 45 text")).toBe("[T]Line 45 text");
        expect(result.resultsMap.has("Line 39 text")).toBe(false);
        // Loading markers are cleared as entries complete.
        expect(loadingIndices.size).toBe(0);
    });

    it("reuses previousResults instantly without calling translateFn for cached lines", async () => {
        const parsed = parseMarkdownDocument(doc100);
        const translated = freshTranslated(parsed);
        const previous = new Map<string, string>([
            ["Line 40 text", "[PREV]40"],
            ["Line 41 text", "[PREV]41"],
            ["Unrelated entry", "[U]"],
        ]);
        const translator = prefixTranslator();
        const onBatchComplete = jest.fn();

        const result = await translateMarkdownDocumentIndices(
            parsed,
            translated,
            [40, 41, 42],
            translator,
            previous,
            { batchSize: 10, onBatchComplete }
        );

        expect(translated[40]).toBe("[PREV]40");
        expect(translated[41]).toBe("[PREV]41");
        expect(translated[42]).toBe("[T]Line 42 text");
        expect(allInputLines(translator)).toEqual(["Line 42 text"]);
        expect(result.translatedCount).toBe(3);
        expect(result.cancelled).toBe(false);
        expect(result.resultsMap.get("Line 40 text")).toBe("[PREV]40");
        expect(result.resultsMap.get("Line 42 text")).toBe("[T]Line 42 text");
        // Previous results are carried into the merged results map.
        expect(result.resultsMap.get("Unrelated entry")).toBe("[U]");
        // Cache phase notifies once (2 done of 3), then the batch notifies again.
        expect(onBatchComplete).toHaveBeenCalledTimes(2);
        expect(onBatchComplete.mock.calls[0][1]).toBe(2);
        expect(onBatchComplete.mock.calls[0][2]).toBe(3);
        expect(onBatchComplete.mock.calls[1][1]).toBe(3);
    });

    it("never calls translateFn when every target is already in previousResults", async () => {
        const parsed = parseMarkdownDocument(doc100);
        const translated = freshTranslated(parsed);
        const previous = new Map<string, string>([
            ["Line 40 text", "[PREV]40"],
            ["Line 41 text", "[PREV]41"],
        ]);
        const translator = prefixTranslator();
        const onBatchComplete = jest.fn();

        const result = await translateMarkdownDocumentIndices(
            parsed,
            translated,
            [40, 41],
            translator,
            previous,
            { onBatchComplete }
        );

        expect(translator).not.toHaveBeenCalled();
        expect(translated[40]).toBe("[PREV]40");
        expect(translated[41]).toBe("[PREV]41");
        expect(result.translatedCount).toBe(2);
        expect(result.cancelled).toBe(false);
        expect(onBatchComplete).toHaveBeenCalledTimes(1);
    });

    it("stops immediately when cancelled mid-batch: batch 1 retained, no onBatchComplete after cancellation", async () => {
        const parsed = parseMarkdownDocument(doc100);
        const translated = freshTranslated(parsed);
        const translator = prefixTranslator();
        const onBatchComplete = jest.fn();
        // Cancellation kicks in as soon as the first batch has been sent
        // (e.g. the user scrolled: a new run superseded this one).
        const isCancelled = jest.fn(() => translator.mock.calls.length >= 1);

        const result = await translateMarkdownDocumentIndices(
            parsed,
            translated,
            [0, 1, 2, 3, 4, 5],
            translator,
            undefined,
            { batchSize: 2, isCancelled, onBatchComplete }
        );

        expect(result.cancelled).toBe(true);
        expect(translator).toHaveBeenCalledTimes(1);
        // Batch 1 results are retained in translatedTexts and resultsMap.
        expect(translated[0]).toBe("[T]Line 0 text");
        expect(translated[1]).toBe("[T]Line 1 text");
        expect(result.translatedCount).toBe(2);
        expect(result.resultsMap.get("Line 0 text")).toBe("[T]Line 0 text");
        expect(result.resultsMap.get("Line 1 text")).toBe("[T]Line 1 text");
        // Batches 2 and 3 never ran.
        expect(translated[2]).toBeNull();
        expect(translated[3]).toBeNull();
        expect(translated[4]).toBeNull();
        expect(translated[5]).toBeNull();
        expect(result.resultsMap.has("Line 2 text")).toBe(false);
        expect(result.resultsMap.has("Line 5 text")).toBe(false);
        // The cancelled batch must not fire the completion callback.
        expect(onBatchComplete).not.toHaveBeenCalled();
    });

    it("stops before batch 2 when cancelled between batches (batch 1 callback fired exactly once)", async () => {
        const parsed = parseMarkdownDocument(doc100);
        const translated = freshTranslated(parsed);
        const translator = prefixTranslator();
        let notified = false;
        const onBatchComplete = jest.fn(() => {
            notified = true;
        });
        const isCancelled = jest.fn(() => notified);

        const result = await translateMarkdownDocumentIndices(
            parsed,
            translated,
            [0, 1, 2, 3, 4, 5],
            translator,
            undefined,
            { batchSize: 2, isCancelled, onBatchComplete }
        );

        expect(result.cancelled).toBe(true);
        expect(translator).toHaveBeenCalledTimes(1);
        expect(onBatchComplete).toHaveBeenCalledTimes(1);
        expect(translated[0]).toBe("[T]Line 0 text");
        expect(translated[1]).toBe("[T]Line 1 text");
        expect(translated[2]).toBeNull();
        expect(translated[5]).toBeNull();
        expect(result.translatedCount).toBe(2);
    });

    it("calls onBatchComplete once per batch on the happy path with running counts", async () => {
        const parsed = parseMarkdownDocument(doc100);
        const translated = freshTranslated(parsed);
        const translator = prefixTranslator();
        const onBatchComplete = jest.fn();

        const result = await translateMarkdownDocumentIndices(
            parsed,
            translated,
            [0, 1, 2, 3, 4, 5],
            translator,
            undefined,
            { batchSize: 2, onBatchComplete }
        );

        expect(result.cancelled).toBe(false);
        expect(result.translatedCount).toBe(6);
        expect(translator).toHaveBeenCalledTimes(3);
        expect(onBatchComplete).toHaveBeenCalledTimes(3);
        expect(onBatchComplete.mock.calls[0][1]).toBe(2);
        expect(onBatchComplete.mock.calls[1][1]).toBe(4);
        expect(onBatchComplete.mock.calls[2][1]).toBe(6);
        expect(onBatchComplete.mock.calls[2][2]).toBe(6);
    });

    it("skips lines where isLineWanted returns false and removes them from loadingIndices", async () => {
        const parsed = parseMarkdownDocument(doc100);
        const translated = freshTranslated(parsed);
        const translator = prefixTranslator();
        const loadingIndices = new Set<number>([0, 1, 2, 3, 4, 5]);
        // Only lines 0..2 stay in the viewport; 3..5 scrolled away.
        const isLineWanted = jest.fn((lineIndex: number) => lineIndex < 3);

        const result = await translateMarkdownDocumentIndices(
            parsed,
            translated,
            [0, 1, 2, 3, 4, 5],
            translator,
            undefined,
            { batchSize: 2, isLineWanted, loadingIndices }
        );

        expect(result.cancelled).toBe(false);
        expect(result.translatedCount).toBe(3);
        expect(allInputLines(translator)).toEqual([
            "Line 0 text",
            "Line 1 text",
            "Line 2 text",
        ]);
        expect(translated[0]).toBe("[T]Line 0 text");
        expect(translated[1]).toBe("[T]Line 1 text");
        expect(translated[2]).toBe("[T]Line 2 text");
        expect(translated[3]).toBeNull();
        expect(translated[4]).toBeNull();
        expect(translated[5]).toBeNull();
        expect(result.resultsMap.has("Line 3 text")).toBe(false);
        // Unwanted lines (and completed lines) leave the loading set.
        expect(loadingIndices.has(3)).toBe(false);
        expect(loadingIndices.has(4)).toBe(false);
        expect(loadingIndices.has(5)).toBe(false);
        expect(loadingIndices.size).toBe(0);
        expect(isLineWanted).toHaveBeenCalled();
    });

    it("honours isLineWanted flips that happen mid-run (scroll during translation)", async () => {
        const parsed = parseMarkdownDocument(doc100);
        const translated = freshTranslated(parsed);
        let visibleUntil = 5;
        const translator = jest.fn(async (text: string): Promise<string> => {
            // While batch 1 is in flight the user scrolls up; only lines
            // 0..1 remain wanted from the next batch onwards.
            visibleUntil = 1;
            return text
                .split("\n")
                .map((line) => `[T]${line}`)
                .join("\n");
        });
        const loadingIndices = new Set<number>([0, 1, 2, 3, 4, 5]);
        const isLineWanted = (lineIndex: number): boolean => lineIndex <= visibleUntil;

        const result = await translateMarkdownDocumentIndices(
            parsed,
            translated,
            [0, 1, 2, 3, 4, 5],
            translator,
            undefined,
            { batchSize: 2, isLineWanted, loadingIndices }
        );

        expect(result.cancelled).toBe(false);
        expect(translator).toHaveBeenCalledTimes(1);
        expect(allInputLines(translator)).toEqual(["Line 0 text", "Line 1 text"]);
        expect(translated[0]).toBe("[T]Line 0 text");
        expect(translated[1]).toBe("[T]Line 1 text");
        expect(translated[2]).toBeNull();
        expect(translated[3]).toBeNull();
        expect(translated[4]).toBeNull();
        expect(translated[5]).toBeNull();
        // Skipped lines are cleaned out of the loading set too.
        expect(loadingIndices.size).toBe(0);
    });

    it("preserves multi-cell table row alignment when translating table rows lazily", async () => {
        const source = `# Title here

| Name | Age |
|------|-----|
| Alice | 30 |
| Bob | 25 |

After table text.`;
        const parsed = parseMarkdownDocument(source);
        const translated = freshTranslated(parsed);

        const targets = [
            compactIndexOfLine(parsed, 2), // header row
            compactIndexOfLine(parsed, 4), // Alice row
            compactIndexOfLine(parsed, 5), // Bob row
        ];
        expect(targets).not.toContain(-1);

        const translator = prefixTranslator();
        const result = await translateMarkdownDocumentIndices(
            parsed,
            translated,
            targets,
            translator,
            undefined,
            { batchSize: 2 }
        );

        expect(result.cancelled).toBe(false);
        expect(result.translatedCount).toBe(3);

        const sent = allInputLines(translator);
        expect(sent).toContain("Name");
        expect(sent).toContain("Age");
        expect(sent).toContain("Alice");
        expect(sent).toContain("Bob");
        // Heading and post-table line were never sent for translation.
        expect(sent).not.toContain("Title here");
        expect(sent).not.toContain("After table text.");

        // Multi-line (multi-cell) entry stayed intact.
        expect(translated[targets[0]]).toBe("[T]Name\n[T]Age");

        const snapshot = buildParsedProgressiveSnapshot(
            parsed,
            translated,
            new Set<number>()
        );
        const lines = snapshot.split("\n");
        expect(lines).toHaveLength(source.split("\n").length);
        expect(lines[0]).toBe("# Title here");
        expect(lines[2]).toBe("| [T]Name | [T]Age |");
        expect(lines[3]).toBe("|------|-----|");
        expect(lines[4]).toBe("| [T]Alice | [T]30 |");
        expect(lines[5]).toBe("| [T]Bob | [T]25 |");
        expect(lines[7]).toBe("After table text.");
        // Cell alignment: header row still has exactly two cells.
        expect(lines[2].split("|")).toHaveLength(4);
        expect(lines[4].split("|")).toHaveLength(4);
    });

    it("does nothing (and does not call translateFn) for an empty target list", async () => {
        const parsed = parseMarkdownDocument(doc100);
        const translated = freshTranslated(parsed);
        const translator = prefixTranslator();

        const result = await translateMarkdownDocumentIndices(
            parsed,
            translated,
            [],
            translator
        );

        expect(translator).not.toHaveBeenCalled();
        expect(result.cancelled).toBe(false);
        expect(result.translatedCount).toBe(0);
        expect(result.resultsMap.size).toBe(0);
        expect(translated.every((entry) => entry === null)).toBe(true);
    });

    it("ignores duplicate, invalid and already-translated target indices", async () => {
        const parsed = parseMarkdownDocument(doc100);
        const translated = freshTranslated(parsed);
        translated[40] = "[PRE]40";
        const translator = prefixTranslator();

        const result = await translateMarkdownDocumentIndices(
            parsed,
            translated,
            [40, 40, 41, -1, 9999, 41.5, 41],
            translator,
            undefined,
            { batchSize: 5 }
        );

        expect(allInputLines(translator)).toEqual(["Line 41 text"]);
        expect(result.translatedCount).toBe(1);
        expect(translated[40]).toBe("[PRE]40");
        expect(translated[41]).toBe("[T]Line 41 text");
        // Pre-existing translations are merged into the results map.
        expect(result.resultsMap.get("Line 40 text")).toBe("[PRE]40");
        expect(result.resultsMap.get("Line 41 text")).toBe("[T]Line 41 text");
    });

    it("keeps truncated batch results retryable as null instead of baking '' (L6)", async () => {
        const parsed = parseMarkdownDocument(plainDoc(3));
        const translated = freshTranslated(parsed);
        // Translator returns only 1 of the 3 requested lines.
        const translateFn = jest.fn(async (_text: string): Promise<string> => "译文1");

        const result = await translateMarkdownDocumentIndices(
            parsed,
            translated,
            [0, 1, 2],
            translateFn,
            undefined,
            { batchSize: 3 }
        );

        expect(translateFn).toHaveBeenCalledTimes(1);
        expect(result.cancelled).toBe(false);
        expect(translated[0]).toBe("译文1");
        // Indices 1 and 2 were never returned: they must stay null (retryable
        // on a later scroll/retry), NOT be baked in as empty strings.
        expect(translated[1]).toBeNull();
        expect(translated[1]).not.toBe("");
        expect(translated[2]).toBeNull();
        expect(translated[2]).not.toBe("");
        expect(result.translatedCount).toBe(1);
        expect(result.resultsMap.get("Line 0 text")).toBe("译文1");
        expect(result.resultsMap.has("Line 1 text")).toBe(false);
        expect(result.resultsMap.has("Line 2 text")).toBe(false);
        // The still-null entries are exactly what a retry would re-select.
        const retryable = selectTranslatableIndicesForRanges(
            parsed.lineMetas,
            translated,
            [{ startLine: 0, endLine: 2 }],
            0
        );
        expect(retryable).toEqual([1, 2]);
    });
});
