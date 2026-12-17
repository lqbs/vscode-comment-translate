import {
    commands,
    EventEmitter,
    ExtensionContext,
    Range,
    TextDocument,
    TextDocumentContentProvider,
    Uri,
    window,
    workspace,
} from "vscode";
import { getConfig } from "../configuration";
import {
    buildParsedProgressiveSnapshot,
    MarkdownLineRange,
    ParsedMarkdownDocument,
    parseMarkdownDocument,
    selectTranslatableIndicesForRanges,
    translateMarkdownDocumentIndices,
} from "../syntax/markdownDocument";
import { cachedTranslate } from "../translate/manager";
import { TranslatedMarkdownFileSystemProvider, TranslatedContentProvider, FireChangeCallback } from "./translatedMarkdownFs";

/** Custom URI scheme for translated markdown virtual documents */
export const TRANSLATED_MARKDOWN_SCHEME = "translated-markdown";

/** Language IDs that are treated as markdown for translation preview */
const MARKDOWN_LANGUAGE_IDS = ['markdown', 'prompt', 'instructions', 'chatagent', 'skill'];

function isMarkdownLanguageId(languageId: string): boolean {
    return MARKDOWN_LANGUAGE_IDS.includes(languageId);
}

/** Number of translatable entries to translate per batch */
const TRANSLATION_BATCH_SIZE = 5;

/** Debounce delay (ms) before re-translating after a source document change */
const CHANGE_DEBOUNCE_MS = 500;

/** Debounce delay (ms) before translating newly visible lines after scrolling */
const SCROLL_DEBOUNCE_MS = 150;

/** Fallback top viewport window (lines) when no source editor is visible */
const INITIAL_FALLBACK_LINES = 80;

/** Whether viewport lazy loading is enabled (`commentTranslate.markdownPreview.lazyEnabled`, default true) */
function isLazyLoadingEnabled(): boolean {
    return getConfig<boolean>('markdownPreview.lazyEnabled', true);
}

/** Overscan lines around the viewport (clamped to integer `[0, 300]`, default 30) */
function getOverscanLines(): number {
    const raw = getConfig<number>('markdownPreview.overscanLines', 30);
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        return 30;
    }
    return Math.min(300, Math.max(0, Math.trunc(raw)));
}

/**
 * Batch size for translation. The serial Shortcuts source uses a smaller
 * batch (3) so the first translation lands faster, else `TRANSLATION_BATCH_SIZE` (5).
 */
function getTranslationBatchSize(): number {
    return getConfig<string>('source', '') === 'Shortcuts' ? 3 : TRANSLATION_BATCH_SIZE;
}

/** Whether a document line falls within any range, expanded by `overscanLines` on both sides */
function isLineWithinRanges(lineIndex: number, ranges: readonly MarkdownLineRange[], overscanLines: number): boolean {
    for (const range of ranges) {
        if (lineIndex >= range.startLine - overscanLines && lineIndex <= range.endLine + overscanLines) {
            return true;
        }
    }
    return false;
}

/** Convert VS Code visible ranges to plain markdown line ranges */
function toMarkdownLineRanges(visibleRanges: readonly Range[]): MarkdownLineRange[] {
    return visibleRanges.map((range) => ({
        startLine: range.start.line,
        endLine: range.end.line,
    }));
}

/** Middle line of the primary (first) visible range, used to prioritise nearby lines */
function getAnchorLine(ranges: readonly MarkdownLineRange[]): number | undefined {
    const primary = ranges[0];
    if (primary === undefined) {
        return undefined;
    }
    return Math.floor((primary.startLine + primary.endLine) / 2);
}

/**
 * Visible ranges of every editor showing `sourceUri` (split editors
 * included), unioned together. Matches by
 * `editor.document.uri.toString() === sourceUri.toString()`.
 */
function findVisibleRangesForSource(sourceUri: Uri): MarkdownLineRange[] | undefined {
    const allRanges: MarkdownLineRange[] = [];
    for (const editor of window.visibleTextEditors ?? []) {
        if (editor.document.uri.toString() === sourceUri.toString() && editor.visibleRanges && editor.visibleRanges.length > 0) {
            allRanges.push(...toMarkdownLineRanges(editor.visibleRanges));
        }
    }
    return allRanges.length > 0 ? allRanges : undefined;
}

/** Fallback top viewport window used when no source editor is visible (e.g. a restored preview tab) */
function getFallbackViewportRanges(): MarkdownLineRange[] {
    return [{ startLine: 0, endLine: INITIAL_FALLBACK_LINES }];
}

/**
 * Whole-document viewport used on initial open when no source editor is
 * visible (preview restored standalone): translating only the top
 * `INITIAL_FALLBACK_LINES` would lock the rest of the document
 * untranslated forever, so fall back to translating everything.
 */
function getFullDocumentViewportRanges(parsed: ParsedMarkdownDocument): MarkdownLineRange[] {
    return [{ startLine: 0, endLine: Math.max(parsed.lineMetas.length - 1, 0) }];
}

/**
 * Build the per-translatable-entry translation array for a parsed document,
 * pre-filling any entries present in `previousResults` (sourceText → translatedText).
 */
function buildInitialTranslatedTexts(
    parsed: ParsedMarkdownDocument,
    previousResults?: Map<string, string>,
): (string | null)[] {
    const translatedTexts: (string | null)[] = [];
    for (const meta of parsed.lineMetas) {
        if (!meta.translatable) {
            continue;
        }
        const previousTranslation = previousResults?.get(meta.textToTranslate);
        translatedTexts.push(previousTranslation !== undefined && previousTranslation !== '' ? previousTranslation : null);
    }
    return translatedTexts;
}

/** Indices of all entries that have not been translated yet (`translatedTexts[i] === null`) */
function allUntranslatedIndices(translatedTexts: readonly (string | null)[]): number[] {
    const indices: number[] = [];
    for (let i = 0; i < translatedTexts.length; i++) {
        if (translatedTexts[i] === null) {
            indices.push(i);
        }
    }
    return indices;
}

/**
 * Persistent per-URI preview state. Kept across scroll / edit events so
 * already-translated lines are never lost and in-flight translations can
 * be cancelled via `generation` without discarding completed work.
 */
interface PreviewDocumentState {
    /** Translated-markdown virtual document URI */
    uri: Uri;
    /** Real source file URI */
    sourceUri: Uri;
    /** Current source text this state was built from */
    sourceText: string;
    /** Parsed source document (parsed once per source version) */
    parsed: ParsedMarkdownDocument;
    /** Per-translatable-entry translations; `null` = not yet translated */
    translatedTexts: (string | null)[];
    /** SourceText → translatedText reuse map */
    resultsMap: Map<string, string>;
    /** Translatable-entry indices currently showing a loading indicator */
    loadingIndices: Set<number>;
    /** Bumped to cancel stale in-flight translations */
    generation: number;
    /** Currently visible source line ranges (drives lazy loading) */
    viewportRanges: MarkdownLineRange[];
    /** Middle line of the primary visible range, for prioritising nearby lines */
    anchorLine?: number;
}

function createPreviewState(args: {
    uri: Uri;
    sourceUri: Uri;
    sourceText: string;
    parsed: ParsedMarkdownDocument;
    translatedTexts: (string | null)[];
    resultsMap: Map<string, string>;
    viewportRanges: MarkdownLineRange[];
    anchorLine?: number;
}): PreviewDocumentState {
    return {
        uri: args.uri,
        sourceUri: args.sourceUri,
        sourceText: args.sourceText,
        parsed: args.parsed,
        translatedTexts: args.translatedTexts,
        resultsMap: args.resultsMap,
        loadingIndices: new Set<number>(),
        generation: 0,
        viewportRanges: args.viewportRanges,
        anchorLine: args.anchorLine,
    };
}

/**
 * Provides translated markdown content as a virtual document.
 *
 * Translation is viewport-lazy: only lines inside (or near) the visible
 * ranges of the source editor are translated up front, and scrolling
 * translates newly visible lines incrementally. While translation is in
 * progress, pending lines show the original source text with a loading
 * indicator. Each completed batch triggers a content-change event on
 * the TextDocumentContentProvider channel only (C1: also firing the
 * FileSystemProvider channel closed a 300ms `readFile` refresh loop)
 * so the preview updates incrementally.
 *
 * When the source document changes, only lines whose translatable text
 * actually changed are re-translated; unchanged lines reuse the previous
 * translation result, eliminating loading-indicator flicker for unmodified
 * content.
 */
class TranslatedMarkdownProvider implements TextDocumentContentProvider {
    private onDidChangeEmitter = new EventEmitter<Uri>();
    readonly onDidChange = this.onDidChangeEmitter.event;

    /** True after `dispose()`; timers/callbacks guard on this (L4) */
    private disposed = false;

    /** Current document snapshot per URI (updated progressively during translation) */
    private contentCache = new Map<string, string>();

    /** Active translation generation per URI (used to cancel stale translations) */
    private activeTranslations = new Map<string, number>();

    /**
     * Previous translation results per URI: sourceText → translatedText.
     * Used to skip re-translation of unchanged lines when the document is edited.
     */
    private previousResults = new Map<string, Map<string, string>>();

    /** Persistent per-URI preview state (parsed doc, translations, viewport, generation) */
    private previewStates = new Map<string, PreviewDocumentState>();

    /** Pending debounce timers per URI key (source edits) */
    private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

    /** Pending scroll debounce timers per source URI key */
    private scrollDebounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

    /** In-flight cache-miss `provideTextDocumentContent` loads per URI key (H1 dedup) */
    private inflightProvides = new Map<string, Promise<string>>();

    /** Delayed one-shot re-fire timers (cancelled in `dispose()`, L4) */
    private delayedRefireTimers = new Set<ReturnType<typeof setTimeout>>();

    /**
     * Fire a change event so VS Code re-fetches the translated content.
     * Fires ONLY the TextDocumentContentProvider channel (C1): that
     * channel never cycles back into `TranslatedMarkdownFileSystemProvider.readFile`,
     * whereas also firing the FileSystemProvider channel closed an
     * infinite 300ms refresh loop. Called when the source document
     * changes or the translation config changes.
     */
    fireChange(uri: Uri): void {
        if (this.disposed) {
            return;
        }
        this.onDidChangeEmitter.fire(uri);
    }

    /**
     * Schedule a single delayed re-fire (tracked so `dispose()` cancels
     * it and the callback no-ops after disposal).
     */
    private scheduleDelayedRefire(uri: Uri, delayMs: number, shouldFire: () => boolean): void {
        if (this.disposed) {
            return;
        }
        const timer = setTimeout(() => {
            this.delayedRefireTimers.delete(timer);
            if (this.disposed) {
                return;
            }
            if (!shouldFire()) {
                return;
            }
            this.fireChange(uri);
        }, delayMs);
        this.delayedRefireTimers.add(timer);
    }

    async provideTextDocumentContent(uri: Uri): Promise<string> {
        const uriKey = uri.toString();

        if (this.disposed) {
            return this.contentCache.get(uriKey) ?? '';
        }

        // If we already have a cached snapshot (from an in-progress or completed
        // translation), return it immediately.
        const cached = this.contentCache.get(uriKey);
        if (cached !== undefined) {
            // If a translation is still actively in progress, schedule a
            // single delayed fire so that a newly created webview (e.g. after
            // dragging the preview to another column) receives subsequent
            // updates. We only fire once here; the ongoing translation's
            // onBatchComplete callback will continue to fire change events as
            // batches complete. (C2: this only fires while a real
            // translation generation is active — fake/stale
            // `activeTranslations` entries are never left behind.)
            const currentGeneration = this.activeTranslations.get(uriKey);
            if (currentGeneration !== undefined) {
                this.scheduleDelayedRefire(uri, 500, () =>
                    this.activeTranslations.get(uriKey) === currentGeneration);
            }
            return cached;
        }

        // H1: deduplicate concurrent cache-miss loads (e.g. the TDCP and
        // FS channels racing on first open) — share one in-flight promise.
        const inflight = this.inflightProvides.get(uriKey);
        if (inflight !== undefined) {
            return inflight;
        }
        const promise = this.loadInitialContent(uri);
        this.inflightProvides.set(uriKey, promise);
        try {
            return await promise;
        } finally {
            if (this.inflightProvides.get(uriKey) === promise) {
                this.inflightProvides.delete(uriKey);
            }
        }
    }

    /** Cache-miss path of `provideTextDocumentContent` (deduped via `inflightProvides`). */
    private async loadInitialContent(uri: Uri): Promise<string> {
        const uriKey = uri.toString();

        // No cache – read the source and build an initial snapshot
        // immediately so the preview panel is never blank.
        const sourceUri = toSourceUri(uri);
        let sourceDocument: TextDocument;
        try {
            sourceDocument = await workspace.openTextDocument(sourceUri);
        } catch (error) {
            console.error('[CommentTranslate] Failed to open source document:', sourceUri.toString(), error);
            return `<!-- Failed to open source: ${sourceUri.toString()} -->`;
        }
        if (this.disposed) {
            return '';
        }
        const sourceText = sourceDocument.getText();

        if (!sourceText.trim()) {
            return sourceText;
        }

        // Parse ONCE; the parsed form is reused for every snapshot / batch.
        const parsed = parseMarkdownDocument(sourceText);

        // Pre-fill translations for lines already translated in a previous run.
        const previousResultsForUri = this.previousResults.get(uriKey);
        const translatedTexts = buildInitialTranslatedTexts(parsed, previousResultsForUri);

        // Determine the initial visible ranges from the matching source editor.
        // No visible source editor (preview restored standalone at startup):
        // fall back to translating ALL untranslated lines with a
        // whole-document viewport instead of locking onto the top ~80 lines.
        const visibleRanges = findVisibleRangesForSource(sourceUri);
        const hasVisibleSource = visibleRanges !== undefined && visibleRanges.length > 0;
        const viewportRanges = hasVisibleSource
            ? visibleRanges
            : getFullDocumentViewportRanges(parsed);
        const anchorLine = getAnchorLine(viewportRanges);

        const lazyEnabled = isLazyLoadingEnabled();
        const overscanLines = getOverscanLines();
        const targetIndices = !lazyEnabled || !hasVisibleSource
            ? allUntranslatedIndices(translatedTexts)
            : selectTranslatableIndicesForRanges(parsed.lineMetas, translatedTexts, viewportRanges, overscanLines, anchorLine);

        const state = createPreviewState({
            uri,
            sourceUri,
            sourceText,
            parsed,
            translatedTexts,
            resultsMap: previousResultsForUri !== undefined ? new Map(previousResultsForUri) : new Map<string, string>(),
            viewportRanges,
            anchorLine,
        });
        state.loadingIndices = new Set(targetIndices);
        this.previewStates.set(uriKey, state);

        // Build the immediate snapshot (loading indicators on pending lines)
        // and kick off translation in the background (fire-and-forget).
        // Each batch completion updates the cache and fires a change event,
        // causing VS Code to call provideTextDocumentContent again, which
        // then returns the latest cached snapshot.
        const initialSnapshot = buildParsedProgressiveSnapshot(parsed, translatedTexts, state.loadingIndices);
        this.contentCache.set(uriKey, initialSnapshot);
        this.startViewportTranslation(state, targetIndices);

        return initialSnapshot;
    }

    /**
     * Start translating the given translatable-entry indices for a preview
     * state in the background. Bumping `state.generation` cancels any
     * previous in-flight run (its already-translated lines are kept).
     * Updates `contentCache` and fires change events as batches complete.
     */
    private startViewportTranslation(state: PreviewDocumentState, targetIndices: readonly number[]): void {
        if (this.disposed) {
            return;
        }
        const uriKey = state.uri.toString();

        // Assign a unique generation id so we can detect stale translations.
        state.generation += 1;
        const myGen = state.generation;
        this.activeTranslations.set(uriKey, myGen);

        if (targetIndices.length === 0) {
            state.loadingIndices.clear();
            this.contentCache.set(
                uriKey,
                buildParsedProgressiveSnapshot(state.parsed, state.translatedTexts, state.loadingIndices),
            );
            this.activeTranslations.delete(uriKey);
            this.fireChange(state.uri);
            return;
        }

        const lazyEnabled = isLazyLoadingEnabled();
        const overscanLines = getOverscanLines();
        const batchSize = getTranslationBatchSize();

        translateMarkdownDocumentIndices(
            state.parsed,
            state.translatedTexts,
            targetIndices,
            (text) => cachedTranslate(text),
            state.resultsMap,
            {
                batchSize,
                loadingIndices: state.loadingIndices,
                isCancelled: () => this.disposed || state.generation !== myGen,
                isLineWanted: (lineIndex) => !lazyEnabled || isLineWithinRanges(lineIndex, state.viewportRanges, overscanLines),
                onBatchComplete: (snapshot) => {
                    // H1/L4: ignore batches from disposed, closed/replaced,
                    // or superseded runs.
                    if (this.disposed || this.previewStates.get(uriKey) !== state || state.generation !== myGen) {
                        return;
                    }
                    this.contentCache.set(uriKey, snapshot);
                    this.fireChange(state.uri);
                },
            },
        ).then((result) => {
            if (this.disposed) {
                return;
            }
            // ALWAYS persist the results map (even if cancelled, so partial
            // scroll translations are never lost) – unless this state was
            // invalidated / closed and replaced while in flight. MERGE
            // (M4) instead of overwriting, so a superseded run finishing
            // late cannot wipe entries a newer run already recorded.
            if (this.previewStates.get(uriKey) === state) {
                for (const [sourceText, translatedText] of result.resultsMap) {
                    state.resultsMap.set(sourceText, translatedText);
                }
                const existingPrevious = this.previousResults.get(uriKey);
                if (existingPrevious !== undefined) {
                    for (const [sourceText, translatedText] of result.resultsMap) {
                        existingPrevious.set(sourceText, translatedText);
                    }
                } else {
                    this.previousResults.set(uriKey, new Map(state.resultsMap));
                }
            }

            // Only update the visible snapshot if this is still the active run.
            if (state.generation === myGen && this.previewStates.get(uriKey) === state) {
                if (!result.cancelled) {
                    for (const index of targetIndices) {
                        state.loadingIndices.delete(index);
                    }
                }
                this.contentCache.set(
                    uriKey,
                    buildParsedProgressiveSnapshot(state.parsed, state.translatedTexts, state.loadingIndices),
                );
                this.activeTranslations.delete(uriKey);
                this.fireChange(state.uri);

                // Fire again after a short delay to handle the case where the
                // markdown preview webview has not fully initialized yet (e.g.
                // after VS Code restarts and restores a preview tab). The first
                // fire may be ignored if the webview is still loading.
                // Tracked/cancelled in `dispose()`; only fires if no new
                // translation has started for this URI.
                this.scheduleDelayedRefire(state.uri, 500, () =>
                    !this.activeTranslations.has(uriKey));
            }
        }).catch((error) => {
            if (this.disposed) {
                return;
            }
            console.error('[CommentTranslate] Translation failed:', error);
            if (state.generation === myGen && this.previewStates.get(uriKey) === state) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                state.loadingIndices.clear();
                this.activeTranslations.delete(uriKey);
                // Keep partial translations visible (with an error banner)
                // instead of wiping them out.
                const partialSnapshot = buildParsedProgressiveSnapshot(
                    state.parsed,
                    state.translatedTexts,
                    state.loadingIndices,
                );
                this.contentCache.set(uriKey, `<!-- Translation error: ${errorMessage} -->\n${partialSnapshot}`);
                this.fireChange(state.uri);
            }
        });
    }

    /**
     * Handle a change of the visible ranges of a source editor. Updates the
     * viewport of any open preview for that source immediately (so an
     * in-flight run stops translating offscreen lines), then debounces
     * translation of newly visible lines.
     */
    handleVisibleRangesChange(sourceUri: Uri, visibleRanges: readonly Range[]): void {
        this.scheduleViewportRefresh(sourceUri, visibleRanges);
    }

    /**
     * Update preview viewport(s) for `sourceUri` and, after
     * `SCROLL_DEBOUNCE_MS`, translate newly visible lines (lazy mode only).
     * If every visible line is already translated (or already loading),
     * this is a no-op – zero work.
     */
    private scheduleViewportRefresh(sourceUri: Uri, visibleRanges: readonly Range[]): void {
        if (this.disposed) {
            return;
        }
        // H4: recompute the UNION of visible ranges across ALL visible
        // editors showing `sourceUri` (split panes), falling back to the
        // event's ranges when none matched (e.g. only the translated
        // preview itself scrolled). Scrolling one split pane must not
        // wipe out another split pane's visible ranges.
        const unionRanges = findVisibleRangesForSource(sourceUri);
        const convertedRanges = unionRanges !== undefined && unionRanges.length > 0
            ? unionRanges
            : toMarkdownLineRanges(visibleRanges ?? []);
        const anchorLine = getAnchorLine(convertedRanges);

        let hasPreviewState = false;
        for (const state of this.previewStates.values()) {
            if (state.sourceUri.toString() === sourceUri.toString()) {
                state.viewportRanges = convertedRanges;
                state.anchorLine = anchorLine;
                hasPreviewState = true;
            }
        }
        if (!hasPreviewState) {
            return;
        }

        const sourceUriKey = sourceUri.toString();
        const existingTimer = this.scrollDebounceTimers.get(sourceUriKey);
        if (existingTimer !== undefined) {
            clearTimeout(existingTimer);
        }

        const timer = setTimeout(() => {
            this.scrollDebounceTimers.delete(sourceUriKey);

            if (this.disposed) {
                return;
            }
            if (!isLazyLoadingEnabled()) {
                return;
            }
            const overscanLines = getOverscanLines();

            for (const state of this.previewStates.values()) {
                if (state.sourceUri.toString() !== sourceUriKey) {
                    continue;
                }
                const targetIndices = selectTranslatableIndicesForRanges(
                    state.parsed.lineMetas,
                    state.translatedTexts,
                    state.viewportRanges,
                    overscanLines,
                    state.anchorLine,
                );
                if (targetIndices.length === 0) {
                    continue;
                }
                // All targets already in flight for this viewport (e.g. the
                // preview was just (re)opened) – let the current run continue
                // instead of cancelling and restarting it.
                if (targetIndices.every((index) => state.loadingIndices.has(index))) {
                    continue;
                }

                state.loadingIndices = new Set(targetIndices);
                const uriKey = state.uri.toString();
                this.contentCache.set(
                    uriKey,
                    buildParsedProgressiveSnapshot(state.parsed, state.translatedTexts, state.loadingIndices),
                );
                this.fireChange(state.uri);
                // Bumps generation, cancelling stale offscreen batches while
                // preserving all already-translated lines.
                this.startViewportTranslation(state, targetIndices);
            }
        }, SCROLL_DEBOUNCE_MS);

        this.scrollDebounceTimers.set(sourceUriKey, timer);
    }

    /**
     * Schedule a debounced re-translation for the given URI.
     *
     * Instead of immediately clearing the cache and triggering a full
     * loading-snapshot rebuild on every keystroke, this method:
     * 1. Cancels any pending debounce timer for this URI
     * 2. Bumps the generation to cancel any in-flight translation
     * 3. Keeps the existing contentCache so the preview continues to show
     *    the previous translation (no flicker)
     * 4. After CHANGE_DEBOUNCE_MS of inactivity, re-parses the source,
     *    preserves `previousResults` for unchanged lines, and translates
     *    ONLY the current viewport when lazy loading is enabled
     */
    scheduleRetranslation(uri: Uri): void {
        const uriKey = uri.toString();

        if (this.disposed) {
            return;
        }

        // Only re-translate previews that have actually been opened; a
        // never-opened preview reads the fresh source on first open anyway.
        if (!this.previewStates.has(uriKey) && !this.contentCache.has(uriKey)) {
            this.activeTranslations.delete(uriKey);
            return;
        }

        // Cancel any pending debounce
        const existingTimer = this.debounceTimers.get(uriKey);
        if (existingTimer !== undefined) {
            clearTimeout(existingTimer);
        }

        // Bump generation to cancel any in-flight translation immediately.
        // C2: do NOT write a fake `activeTranslations` entry here — a
        // leftover entry made the cache-hit path of
        // `provideTextDocumentContent` re-fire every 500ms forever
        // (infinite heartbeat on the empty-source / error paths, which
        // never started a real translation to clear it). Clear instead.
        const existingState = this.previewStates.get(uriKey);
        if (existingState !== undefined) {
            existingState.generation += 1;
        }
        this.activeTranslations.delete(uriKey);

        // H2: capture the scheduled state/generation so a preview that is
        // closed/invalidated (state object replaced or removed) during
        // the debounce or the `await` below aborts instead of being
        // resurrected. Generation is monotonic on the same state object,
        // so scroll-triggered bumps (same object) do not abort.
        const scheduledState = existingState;
        const scheduledGen = existingState?.generation;
        const wasClosedOrInvalidated = (): boolean => {
            if (this.disposed) {
                return true;
            }
            if (!this.previewStates.has(uriKey) && !this.contentCache.has(uriKey)) {
                return true;
            }
            const currentState = this.previewStates.get(uriKey);
            if (scheduledState !== undefined && currentState !== scheduledState) {
                return true;
            }
            if (scheduledState === undefined && currentState !== undefined) {
                // A state appeared during the wait (reopen) — it already
                // read the fresh source; do not overwrite it.
                return true;
            }
            if (currentState !== undefined && scheduledGen !== undefined && currentState.generation < scheduledGen) {
                return true;
            }
            return false;
        };

        // Schedule the actual re-translation after debounce delay
        const timer = setTimeout(async () => {
            this.debounceTimers.delete(uriKey);

            // Preview may have been closed / invalidated during the debounce
            if (wasClosedOrInvalidated()) {
                this.activeTranslations.delete(uriKey);
                return;
            }

            const sourceUri = toSourceUri(uri);
            try {
                const sourceDocument = await workspace.openTextDocument(sourceUri);

                // H2: re-check after the await — closed/invalidated
                // during it must abort cleanly without recreating state.
                if (wasClosedOrInvalidated()) {
                    this.activeTranslations.delete(uriKey);
                    return;
                }

                const sourceText = sourceDocument.getText();
                const state = this.previewStates.get(uriKey);

                if (!sourceText.trim()) {
                    this.activeTranslations.delete(uriKey);
                    this.contentCache.set(uriKey, sourceText);
                    if (state !== undefined) {
                        state.sourceText = sourceText;
                        state.parsed = parseMarkdownDocument(sourceText);
                        state.translatedTexts = [];
                        state.resultsMap = new Map<string, string>();
                        state.loadingIndices.clear();
                    }
                    this.fireChange(uri);
                    return;
                }

                // Re-parse and pre-fill unchanged lines from previous results.
                const parsed = parseMarkdownDocument(sourceText);
                const prevResults = this.previousResults.get(uriKey);
                const translatedTexts = buildInitialTranslatedTexts(parsed, prevResults);

                const visibleRanges = findVisibleRangesForSource(sourceUri);
                const viewportRanges = visibleRanges !== undefined && visibleRanges.length > 0
                    ? visibleRanges
                    : state?.viewportRanges ?? getFallbackViewportRanges();
                const anchorLine = visibleRanges !== undefined && visibleRanges.length > 0
                    ? getAnchorLine(visibleRanges)
                    : state?.anchorLine ?? getAnchorLine(viewportRanges);

                let targetState: PreviewDocumentState;
                if (state !== undefined) {
                    state.sourceText = sourceText;
                    state.parsed = parsed;
                    state.translatedTexts = translatedTexts;
                    state.resultsMap = prevResults !== undefined ? new Map(prevResults) : new Map<string, string>();
                    state.viewportRanges = viewportRanges;
                    state.anchorLine = anchorLine;
                    targetState = state;
                } else {
                    targetState = createPreviewState({
                        uri,
                        sourceUri,
                        sourceText,
                        parsed,
                        translatedTexts,
                        resultsMap: prevResults !== undefined ? new Map(prevResults) : new Map<string, string>(),
                        viewportRanges,
                        anchorLine,
                    });
                    this.previewStates.set(uriKey, targetState);
                }

                const lazyEnabled = isLazyLoadingEnabled();
                const overscanLines = getOverscanLines();
                const targetIndices = lazyEnabled
                    ? selectTranslatableIndicesForRanges(parsed.lineMetas, translatedTexts, viewportRanges, overscanLines, anchorLine)
                    : allUntranslatedIndices(translatedTexts);

                targetState.loadingIndices = new Set(targetIndices);
                // The old cache remains visible until the first batch
                // completes (or immediately, if there is nothing to do),
                // so there is no flicker.
                this.startViewportTranslation(targetState, targetIndices);
            } catch {
                // Source document may have been closed; ignore.
                // C2: never leave a stale `activeTranslations` entry
                // behind on this non-translating exit path.
                this.activeTranslations.delete(uriKey);
            }
        }, CHANGE_DEBOUNCE_MS);

        this.debounceTimers.set(uriKey, timer);
    }

    /**
     * Invalidate the cache for a URI so the next provideTextDocumentContent
     * call triggers a fresh translation.
     *
     * `clearPreviousResults` (default `true`) also clears previousResults
     * so all lines are re-translated from scratch — required when the
     * target/source language changes. Pass `false` for viewport-only
     * changes (`lazyEnabled` / `overscanLines`) so already-translated
     * text is preserved and reused on the next load (L5).
     */
    invalidate(uri: Uri, options?: { clearPreviousResults?: boolean }): void {
        const uriKey = uri.toString();
        const clearPreviousResults = options?.clearPreviousResults ?? true;
        const state = this.previewStates.get(uriKey);
        if (state !== undefined) {
            // Bump generation so any in-flight run is cancelled and its
            // completion does not resurrect cleared results.
            state.generation += 1;
            state.loadingIndices.clear();
        }
        this.previewStates.delete(uriKey);
        this.contentCache.delete(uriKey);
        if (clearPreviousResults) {
            this.previousResults.delete(uriKey);
        }
        this.activeTranslations.delete(uriKey);
        this.inflightProvides.delete(uriKey);

        const existingTimer = this.debounceTimers.get(uriKey);
        if (existingTimer !== undefined) {
            clearTimeout(existingTimer);
            this.debounceTimers.delete(uriKey);
        }
        const sourceUriKey = (state?.sourceUri ?? toSourceUri(uri)).toString();
        const scrollTimer = this.scrollDebounceTimers.get(sourceUriKey);
        if (scrollTimer !== undefined) {
            clearTimeout(scrollTimer);
            this.scrollDebounceTimers.delete(sourceUriKey);
        }
    }

    /**
     * Clean up per-document state when the translated-markdown virtual
     * document is closed. `previousResults` is retained so reopening the
     * preview can reuse translations for unchanged lines.
     */
    handleDocumentClosed(uri: Uri): void {
        const uriKey = uri.toString();
        const state = this.previewStates.get(uriKey);
        if (state !== undefined) {
            state.generation += 1;
            state.loadingIndices.clear();
        }
        this.previewStates.delete(uriKey);
        this.contentCache.delete(uriKey);
        this.activeTranslations.delete(uriKey);
        this.inflightProvides.delete(uriKey);

        const existingTimer = this.debounceTimers.get(uriKey);
        if (existingTimer !== undefined) {
            clearTimeout(existingTimer);
            this.debounceTimers.delete(uriKey);
        }
        const sourceUriKey = (state?.sourceUri ?? toSourceUri(uri)).toString();
        const scrollTimer = this.scrollDebounceTimers.get(sourceUriKey);
        if (scrollTimer !== undefined) {
            clearTimeout(scrollTimer);
            this.scrollDebounceTimers.delete(sourceUriKey);
        }
    }

    dispose(): void {
        this.disposed = true;
        // Bump every generation so in-flight runs observe cancellation.
        for (const state of this.previewStates.values()) {
            state.generation += 1;
        }
        this.onDidChangeEmitter.dispose();
        this.contentCache.clear();
        this.activeTranslations.clear();
        this.previousResults.clear();
        this.previewStates.clear();
        this.inflightProvides.clear();
        for (const timer of this.debounceTimers.values()) {
            clearTimeout(timer);
        }
        this.debounceTimers.clear();
        for (const timer of this.scrollDebounceTimers.values()) {
            clearTimeout(timer);
        }
        this.scrollDebounceTimers.clear();
        for (const timer of this.delayedRefireTimers) {
            clearTimeout(timer);
        }
        this.delayedRefireTimers.clear();
    }
}

/**
 * Convert a source file URI to the translated-markdown virtual document URI.
 * The original URI is encoded into the query parameter.
 *
 * The virtual document path mirrors the source file path exactly so that
 * VS Code's markdown preview can synchronise scrolling between the source
 * editor and the translated preview (it matches documents by fsPath).
 */
export function toTranslatedUri(sourceUri: Uri): Uri {
    return Uri.parse(
        `${TRANSLATED_MARKDOWN_SCHEME}://preview${sourceUri.path}?${encodeURIComponent(sourceUri.toString())}`
    );
}

/**
 * Convert a translated-markdown virtual document URI back to the source file URI.
 */
function toSourceUri(translatedUri: Uri): Uri {
    const sourceUriString = decodeURIComponent(translatedUri.query);
    return Uri.parse(sourceUriString);
}


/**
 * Open the translated markdown preview for the currently active markdown file.
 * Uses VS Code's built-in markdown preview to render the translated virtual document.
 *
 * Uses `markdown.showLockedPreviewToSide` to open a locked preview in a side
 * column. A locked preview does not follow the active editor, which prevents
 * it from being hijacked when the user switches files.
 *
 * When `provider` is given, the active editor's visible ranges are passed
 * to it first so viewport lazy loading starts from exactly what is on screen
 * (existing preview state is updated; a first open computes the same ranges
 * while providing the initial content).
 */
async function openTranslatedMarkdownPreview(provider?: TranslatedMarkdownProvider): Promise<void> {
    const activeEditor = window.activeTextEditor;
    if (!activeEditor) {
        window.showWarningMessage("No active markdown file to preview.");
        return;
    }

    const sourceUri = activeEditor.document.uri;
    if (!isMarkdownLanguageId(activeEditor.document.languageId)) {
        window.showWarningMessage("The active file is not a markdown document.");
        return;
    }

    const translatedUri = toTranslatedUri(sourceUri);

    // Capture the active editor's visible ranges for viewport lazy loading.
    provider?.handleVisibleRangesChange(sourceUri, activeEditor.visibleRanges ?? []);

    // Ensure the virtual document is loaded so the markdown preview can
    // read its content. This does NOT open a visible editor tab.
    await workspace.openTextDocument(translatedUri);

    // Use markdown.showLockedPreviewToSide to open a locked translated
    // preview in a side column. A locked preview does not follow the
    // active editor, which prevents it from being hijacked when the user
    // switches files.
    await commands.executeCommand("markdown.showLockedPreviewToSide", translatedUri);
}

/**
 * Register the translated markdown preview feature:
 * - TextDocumentContentProvider for the `translated-markdown` scheme
 * - Command to open the translated preview
 * - Auto-refresh when the source document changes
 * - Viewport lazy translation when the source editor scrolls
 */
export function registerMarkdownPreview(context: ExtensionContext): void {
    const provider = new TranslatedMarkdownProvider();
    const fsProvider = new TranslatedMarkdownFileSystemProvider();

    // Connect the FileSystemProvider to the translation provider so that
    // readFile for the translated document returns translated content
    // (or triggers translation) instead of raw source file content.
    const contentCallback: TranslatedContentProvider = async (uri) => {
        return provider.provideTextDocumentContent(uri);
    };
    fsProvider.setContentProvider(contentCallback);

    // Allow the FileSystemProvider to fire change events on the
    // TextDocumentContentProvider so the preview refreshes when
    // switching back to a previously hidden preview tab.
    const fireChangeCallback: FireChangeCallback = (uri) => {
        provider.fireChange(uri);
    };
    fsProvider.setFireChangeCallback(fireChangeCallback);

    // C1: intentionally NO reverse wiring from the provider back to the
    // FileSystemProvider. `provider.fireChange` fires only the
    // TextDocumentContentProvider channel, which never cycles back into
    // `fsProvider.readFile` — the previous bidirectional wiring closed
    // an infinite 300ms refresh loop.

    context.subscriptions.push(
        workspace.registerFileSystemProvider(TRANSLATED_MARKDOWN_SCHEME, fsProvider, { isReadonly: true }),
        workspace.registerTextDocumentContentProvider(TRANSLATED_MARKDOWN_SCHEME, provider),
        commands.registerCommand(
            "commentTranslate.openMarkdownTranslatePreview",
            () => openTranslatedMarkdownPreview(provider)
        ),
        provider,
        fsProvider,
    );

    // On activation, refresh any translated-markdown documents that VS Code
    // restored from a previous session. We delay the refresh to give the
    // markdown preview webview time to fully initialize; firing too early
    // causes the change event to be ignored and the preview stays stuck on
    // stale loading-indicator HTML.
    setTimeout(() => {
        for (const doc of workspace.textDocuments) {
            if (doc.uri.scheme === TRANSLATED_MARKDOWN_SCHEME) {
                provider.invalidate(doc.uri);
                provider.fireChange(doc.uri);
            }
        }
    }, 2000);

    // Re-translate when the source markdown document changes (debounced).
    // Uses scheduleRetranslation which keeps the old preview visible during
    // the debounce window and reuses previous translations for unchanged lines.
    context.subscriptions.push(
        workspace.onDidChangeTextDocument((event) => {
            if (isMarkdownLanguageId(event.document.languageId) && event.document.uri.scheme === "file") {
                const translatedUri = toTranslatedUri(event.document.uri);
                provider.scheduleRetranslation(translatedUri);
            }
        })
    );

    // Viewport lazy loading: translate newly visible lines as the user scrolls.
    context.subscriptions.push(
        window.onDidChangeTextEditorVisibleRanges((event) => {
            if (event.textEditor.document.uri.scheme === 'file' && isMarkdownLanguageId(event.textEditor.document.languageId)) {
                provider.handleVisibleRangesChange(event.textEditor.document.uri, event.visibleRanges);
            } else if (event.textEditor.document.uri.scheme === TRANSLATED_MARKDOWN_SCHEME) {
                // Preview-only scrolling fallback (H4/M6): the translated
                // editor itself scrolled (no source editor necessarily
                // visible). Its line numbers mirror the source, so derive
                // the source URI and refresh the viewport from these ranges.
                try {
                    const sourceUri = toSourceUri(event.textEditor.document.uri);
                    provider.handleVisibleRangesChange(sourceUri, event.visibleRanges);
                } catch {
                    // Malformed translated URI (no source query) — ignore.
                }
            }
        })
    );

    // Clean up per-document preview state when a virtual document closes.
    context.subscriptions.push(
        workspace.onDidCloseTextDocument((document) => {
            if (document.uri.scheme === TRANSLATED_MARKDOWN_SCHEME) {
                provider.handleDocumentClosed(document.uri);
            }
        })
    );

    // Re-translate when translation configuration changes
    context.subscriptions.push(
        workspace.onDidChangeConfiguration((event) => {
            // L5: language/source changes invalidate all previous
            // translations; viewport-only changes (lazy/overscan) must
            // preserve already-translated text.
            const clearPreviousResults =
                event.affectsConfiguration("commentTranslate.targetLanguage") ||
                event.affectsConfiguration("commentTranslate.source") ||
                event.affectsConfiguration("commentTranslate.sourceLanguage");
            const viewportOnlyChange =
                event.affectsConfiguration("commentTranslate.markdownPreview.lazyEnabled") ||
                event.affectsConfiguration("commentTranslate.markdownPreview.overscanLines");
            if (clearPreviousResults || viewportOnlyChange) {
                // Invalidate and refresh all open translated markdown documents
                for (const doc of workspace.textDocuments) {
                    if (doc.uri.scheme === TRANSLATED_MARKDOWN_SCHEME) {
                        provider.invalidate(doc.uri, { clearPreviousResults });
                        provider.fireChange(doc.uri);
                    }
                }
            }
        })
    );
}
