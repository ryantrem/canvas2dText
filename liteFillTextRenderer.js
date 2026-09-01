// A Canvas2D-shaped `fillText(text, x, y)` facade backed by Babylon Lite's retained
// text renderer.
//
// This exists to measure one number: the cost of *preserving the fillText abstraction*
// on top of a retained-mode text engine. babylonLiteGridRenderer.js is the ceiling —
// it is handed a cell index and mutates a known glyph template, so it never shapes and
// never searches. This renderer is handed an opaque string and a pixel position, which
// is all a real fillText call site provides, and has to recover cell identity itself.
//
// The gap between the two arms is the abstraction tax, and it decides how invasive a
// migration from fillText to Babylon Lite has to be:
//   - tax near zero  -> the existing fillText signature can stay, call sites don't move
//   - tax large      -> callers must hand over identity, which means touching every site
//
// FINDING: the tax is small, and in Excel the identity problem turns out not to exist.
// This facade recovers identity from (x, y) because that is all a bare fillText call
// carries, but Excel's real wrapper already threads the cell through --
// fillTextUnclipped(ctx, text, x, y, maxTextWidth, cell, model, context) reads cell.Row
// and cell.Col. A real integration passes that straight in and deletes keyOf entirely,
// along with its scroll caveat. ExtendedRenderingContext is likewise already an extension
// point, so a Lite handle rides along with no signature change. Conclusion: this is an
// implementation change behind fillText.ts, not a call-site migration.
//
// Design, in the order the problems appear:
//
//  1. Immediate vs retained. fillText paints and forgets; Lite holds runs that keep
//     rendering until removed. So calls are accumulated, not executed.
//  2. Identity. fillText carries no cell id, so (x, y) *is* the key. Keying is done per
//     tile object rather than globally, which makes coordinates tile-local and therefore
//     stable under scroll — a scrolled grid redraws the same tile-local positions. This
//     is the worst-case assumption, kept because it is what the bare signature affords;
//     see FINDING above for why Excel would not need any of it.
//  3. Flush timing. queueMicrotask, scheduled on the first call of a burst, drains when
//     the caller's synchronous draw loop unwinds. That yields the complete visible set
//     without the caller announcing a frame. deferToFrame() hands work to that same
//     boundary: it runs inside flush() before the scheduled flag clears, so draws it
//     issues fold into the one flush rather than forcing a second. Excel would not need
//     this either — CanvasViewBlockRenderer.render() is already an explicit frame.
//  4. Deletion. A retained run renders forever unless removed, so a cell that stops
//     being drawn must be swept. Sweeping is only safe against a *complete* set, which
//     is why batching is a correctness requirement here and not just an optimization.
//     beginFrame("full") is the signal that a repaint covers the whole block; a
//     differential frame promises nothing of the kind and must not sweep, or every cell
//     the caller did not happen to redraw this frame is deleted. clearRect forwards to
//     beginFrame("full") for callers that clear before repainting. Excel already knows
//     which kind of frame it is running at the render() entry point, so this is a signal
//     it can supply rather than one the facade has to infer.
//
// NOT IMPLEMENTED. This is a measurement POC, not a drop-in replacement. It implements
// four members — font, beginFrame, clearRect, fillText — and covers only the innermost
// simple path of Excel's wrapper. Missing, roughly in order of difficulty:
//   - clipping. Lite has none, and fillTextClipped calls applyClipping on every call.
//   - measureText. Excel branches on metrics mid-pass for truncation, spill hints, and
//     text-decoration geometry, and they must match Canvas2D's or layout shifts.
//   - the wrapper's other branches: vertical text, rich text, spill-hint drawing,
//     alignment-fill, bidi, rotated text, per-glyph font fallback.
//   - z-order. Text is pass 2 of 5 on a single canvas, so a WebGPU surface has to be
//     layered between the background pass and the decoration/border passes.
// See FILLTEXT-FACADE-VIABILITY.md for what this measured and what it did not.

import { trackNextWebGpuDevice } from "./gpuMemoryTracker.js";
import { COLUMNS, ROWS, COLUMN_WIDTH, ROW_HEIGHT } from "./canvasGrid.js";

const BABYLON_LITE_CDN_URL = "https://cdn.jsdelivr.net/npm/@babylonjs/lite@1.26.0/dist/index.js";
const BABYLON_LITE_LOCAL_URL = new URL("./vendor/babylon-lite/index.js", import.meta.url).href;
const BABYLON_LITE_BUNDLE_URL = new URL("./dist/bundle.js", import.meta.url).href;

function resolveBabylonLiteUrl() {
    const requested = new URLSearchParams(globalThis.location?.search ?? "").get("lite");
    if (!requested || requested === "cdn") {
        return BABYLON_LITE_CDN_URL;
    }
    if (requested === "local") {
        return BABYLON_LITE_LOCAL_URL;
    }
    return requested === "bundle" ? BABYLON_LITE_BUNDLE_URL : requested;
}

// "dirty" replays only the cell that changed, which is what a caller with its own
// invalidation tracking does. "naive" clears and replays all 840 cells, which is what a
// caller that just repaints on every change does. The second mode is the interesting
// one: if it stays fast, Excel's call sites need no dirty tracking added to them.
//
// "excel" is what Excel actually does. Its differential render builds a clip mask from
// the dirty cells and then runs the text pass over every cell anyway, letting the mask
// discard the writes (differentialRendering.ts / text.ts). Cell-level skipping is gated
// off by default, so a one-cell edit still issues 840 fillText calls. The dirty set
// narrows the clip, never the loop.
function resolveCallerMode() {
    const requested = new URLSearchParams(globalThis.location?.search ?? "").get("callerMode");
    return requested === "naive" || requested === "excel" ? requested : "dirty";
}

const SUPPORTED_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const CELL_COUNT = COLUMNS * ROWS;

// Matches FONT_VARIETY in script.js so both arms vary identically. Lite shares one
// curve-set and atlas across sizes and only re-layouts, which is the asymmetry under test.
const FONT_VARIETY = (() => {
    const requested = new URLSearchParams(globalThis.location?.search ?? "").get("fontVariety");
    return requested === "size" ? requested : "none";
})();
const VARIED_FONT_SIZES = [9, 10, 11, 12];

function cellFontSize(index) {
    return VARIED_FONT_SIZES[index % VARIED_FONT_SIZES.length];
}

// A sheet uses few distinct font strings against very many draws, so the string -> size
// parse is shared across every tile rather than repeated per call.
const FONT_SIZE_CACHE = new Map();
const TEXT_BASELINE = 12;
const ZOOM_CHARACTER = "A";
const LENGTH_SUFFIX = "0";

let initPromise;
let state;

function srgbToLinear(value) {
    const channel = value / 255;
    return channel <= 0.04045
        ? channel / 12.92
        : Math.pow((channel + 0.055) / 1.055, 2.4);
}

function toLinearRgba(cssColor) {
    const probe = document.createElement("canvas");
    probe.width = 1;
    probe.height = 1;
    const probeCtx = probe.getContext("2d", { willReadFrequently: true });
    probeCtx.clearRect(0, 0, 1, 1);
    probeCtx.fillStyle = cssColor;
    probeCtx.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = probeCtx.getImageData(0, 0, 1, 1).data;
    return [srgbToLinear(r), srgbToLinear(g), srgbToLinear(b), a / 255];
}

// Positions are packed into one number so the pending and retained maps can stay
// numeric-keyed. Grid coordinates are integers well under 65536 (2400px wide, 572px
// tall), so rounding is lossless here. A production wrapper drawing at subpixel
// positions would need a finer quantization than whole pixels.
function keyOf(x, y) {
    return Math.round(y) * 65536 + Math.round(x);
}

// Every string the benchmark can draw, so the shared glyph storage is complete before
// any measurement starts. Matches what the hand-tuned renderer's probe accomplishes and
// keeps curve extraction out of the measured path for both arms.
function buildWarmupText() {
    const lines = [];
    for (const char of SUPPORTED_CHARACTERS) {
        lines.push(`${char}: 0_0`);
    }
    lines.push("0123456789");
    lines.push("_ :");
    return lines.join("\n");
}

// One layout per distinct size. Lite renders glyphs from curves, so every size shares the
// single curve-set and its atlas - which is precisely why size variety is expected to be
// cheap here, while Canvas2D pays a full ctx.font set per size on every draw.
function scratchForSize(shared, fontSize) {
    let entry = shared.scratchBySize.get(fontSize);
    if (entry === undefined) {
        const scratch = shared.lite.createDefaultTextData(
            shared.font,
            fontSize,
            buildWarmupText(),
            shared.textColor,
            { lineHeight: 1 },
        );
        entry = { scratch, pixelsPerFontUnit: scratch.runs[0].pixelsPerFontUnit };
        shared.scratchBySize.set(fontSize, entry);
    }
    return entry;
}

// The fillText-shaped facade. One per tile, which is what makes (x, y) tile-local.
class LiteFillTextContext {
    constructor(shared, data) {
        this._shared = shared;
        this._data = data;
        this._cells = new Map();
        this._pending = new Map();
        this._scheduled = false;
        this._sweepArmed = false;
        this._stamp = 0;
        this._beforeFlush = null;
        this._fontSize = shared.fontSize;
        this._font = null;
    }

    // Canvas2D carries font as ambient context state, and Excel's wrapper sets it before
    // drawing, so mirroring it here keeps the facade drop-in and lets a per-cell size
    // reach the layout. Only the size is parsed: family or weight variety would need a
    // second curve-set, which is a different and more expensive question. The parse is
    // cached because a sheet uses a handful of distinct font strings against a very large
    // number of draws, and re-parsing per call would measure the regex, not the renderer.
    set font(value) {
        if (value === this._font) {
            return;
        }
        this._font = value;
        let size = FONT_SIZE_CACHE.get(value);
        if (size === undefined) {
            const match = /(\d+(?:\.\d+)?)px/.exec(value);
            size = match !== null ? parseFloat(match[1]) : this._shared.fontSize;
            FONT_SIZE_CACHE.set(value, size);
        }
        this._fontSize = size;
    }

    get font() {
        return this._font ?? `${this._shared.fontSize}px`;
    }

    // Runs a callback at the frame boundary, in the same turn as the paint, without
    // adding a microtask hop. Excel's differential replay happens inside render(), so
    // deferring it to its own microtask would push the GPU flush into the turn after the
    // caller's frame - and out of any measurement bracketing that frame. Repeated calls
    // in one frame overwrite each other, which is the coalescing.
    deferToFrame(callback) {
        this._beforeFlush = callback;
        this._schedule();
    }

    // Explicit frame boundary. A full paint promises a complete visible set, so the sweep
    // can remove runs whose cells were not redrawn. A differential paint promises nothing
    // of the kind — only the dirty cells are drawn — so sweeping it would delete every
    // clean cell in the block. Excel already knows which kind of paint it is running
    // (DirtyGridCellArea at the render() entry point), so this is a signal it can supply
    // rather than one the facade has to infer.
    beginFrame(mode = "full") {
        if (mode === "full") {
            this._sweepArmed = true;
        }
        this._schedule();
    }

    // Canvas2D's implicit version of the same signal, for callers that clear before a
    // full repaint. Excel never clears the block — its background pass overpaints — so a
    // real integration would call beginFrame directly.
    clearRect() {
        this.beginFrame("full");
    }

    fillText(text, x, y) {
        this._pending.set(keyOf(x, y), { text, x, y, fontSize: this._fontSize });
        this._schedule();
    }

    _schedule() {
        if (this._scheduled) {
            return;
        }
        this._scheduled = true;
        const shared = this._shared;
        shared.pendingFlushes++;
        queueMicrotask(() => {
            // A dispose or scenario switch between scheduling and draining invalidates
            // the batch.
            if (state?.shared !== shared) {
                return;
            }
            this.flush();
        });
    }

    // Shapes `text` into origin-relative glyphs, reusing a previous result when the same
    // string has been seen. Space glyphs are kept: Lite emits one inline (glyphId 3) and
    // the hand-tuned arm keeps them too, so both arms carry the same instance count.
    // updateDefaultTextData allocates a fresh run each call, so the returned glyphs array
    // is stable and can be cached by reference without copying.
    _shape(text, fontSize) {
        const shared = this._shared;
        // The base size keeps its bare-text key so the common single-size case does not
        // pay for string concatenation on every lookup.
        const key = fontSize === shared.fontSize ? text : `${fontSize}|${text}`;
        const cached = shared.shapeCache.get(key);
        if (cached !== undefined) {
            shared.stats.shapeHits++;
            return cached;
        }
        shared.stats.shapeMisses++;
        const { scratch } = scratchForSize(shared, fontSize);
        shared.lite.updateDefaultTextData(scratch, text, shared.textColor);
        const shaped = scratch.runs[0].glyphs;
        // Blank glyphs draw nothing but still consume an instance slot, and Lite parks
        // those slots at the tail of the buffer. Dropping them keeps a run's slots
        // contiguous, so an edit uploads only its own glyphs instead of every instance
        // between it and the end. Advances are already baked into each glyph's x, so
        // removing blanks does not move the visible glyphs.
        let blanks = 0;
        for (let i = 0; i < shaped.length; i++) {
            if (shaped[i].glyphId === shared.blankGlyphId) {
                blanks++;
            }
        }
        let glyphs = shaped;
        if (blanks > 0) {
            glyphs = [];
            for (let i = 0; i < shaped.length; i++) {
                if (shaped[i].glyphId !== shared.blankGlyphId) {
                    glyphs.push(shaped[i]);
                }
            }
        }
        shared.shapeCache.set(key, glyphs);
        return glyphs;
    }

    // Canvas2D y is the baseline and grows downward; Lite glyph y grows upward with the
    // baseline of a single-line layout at 0. So a shaped glyph lands at (x + gx, gy - y).
    _writeGlyphs(target, shaped, x, y) {
        if (target.length !== shaped.length) {
            this._shared.stats.lengthChanges++;
        }
        target.length = shaped.length;
        for (let i = 0; i < shaped.length; i++) {
            const glyph = shaped[i];
            const existing = target[i];
            if (existing === undefined) {
                target[i] = { glyphId: glyph.glyphId, x: glyph.x + x, y: glyph.y - y };
            } else {
                existing.glyphId = glyph.glyphId;
                existing.x = glyph.x + x;
                existing.y = glyph.y - y;
            }
        }
    }

    reset() {
        this._shared.lite.updateTextData(this._data, { update: "reset", runs: [] });
        this._cells.clear();
        this._pending.clear();
        this._scheduled = false;
        this._sweepArmed = false;
        this._beforeFlush = null;
    }

    flush() {
        if (!this._scheduled) {
            return;
        }
        // Deliberately before _scheduled is cleared: the callback draws, and those draws
        // must fold into this flush rather than scheduling another one.
        const beforeFlush = this._beforeFlush;
        if (beforeFlush !== null) {
            this._beforeFlush = null;
            beforeFlush();
        }
        this._scheduled = false;
        const shared = this._shared;
        const { lite } = shared;
        const data = this._data;
        const cells = this._cells;
        const stamp = ++this._stamp;
        const start = performance.now();
        let structural = false;

        for (const [key, entry] of this._pending) {
            const cell = cells.get(key);
            if (cell !== undefined) {
                cell.seen = stamp;
                // The whole point of the diff: an unchanged cell costs one map lookup
                // and one string compare, and touches neither the shaper nor the GPU.
                if (cell.text === entry.text && cell.fontSize === entry.fontSize) {
                    shared.stats.unchanged++;
                    continue;
                }
                const shaped = this._shape(entry.text, entry.fontSize);
                // Mutating the retained run and handing the same reference back is the
                // cheapest replaceRun path, and is what the hand-tuned arm does.
                this._writeGlyphs(cell.run.glyphs, shaped, entry.x, entry.y);
                cell.text = entry.text;
                if (cell.fontSize !== entry.fontSize) {
                    cell.run.pixelsPerFontUnit = scratchForSize(shared, entry.fontSize).pixelsPerFontUnit;
                    cell.fontSize = entry.fontSize;
                }
                // `previous` must be the run's index, not the run object. The object form
                // makes Lite re-resolve the run and recycle its style entries, which bumps
                // `_styleVersion` and forces a full run/style table re-upload every frame.
                lite.updateTextData(data, { update: "replaceRun", previous: cell.index, run: cell.run });
                shared.stats.replaced++;
            } else {
                const shaped = this._shape(entry.text, entry.fontSize);
                const glyphs = [];
                this._writeGlyphs(glyphs, shaped, entry.x, entry.y);
                const run = {
                    curveSet: shared.curveSetId,
                    glyphs,
                    pixelsPerFontUnit: scratchForSize(shared, entry.fontSize).pixelsPerFontUnit,
                    defaultColor: shared.textColor,
                };
                lite.updateTextData(data, { update: "addRun", run });
                cells.set(key, {
                    text: entry.text,
                    fontSize: entry.fontSize,
                    run,
                    seen: stamp,
                    index: data.runs.length - 1,
                });
                shared.stats.added++;
                structural = true;
            }
        }
        this._pending.clear();

        // Only safe against a complete visible set, which clearRect is the promise of.
        if (this._sweepArmed) {
            this._sweepArmed = false;
            let removedAny = false;
            for (const [key, cell] of cells) {
                if (cell.seen !== stamp) {
                    lite.updateTextData(data, { update: "removeRun", run: cell.run });
                    cells.delete(key);
                    shared.stats.removed++;
                    removedAny = true;
                    structural = true;
                }
            }
            // Removal shifts every later run down, invalidating the cached indices
            // that replaceRun depends on. Rebuild them in one pass.
            if (removedAny) {
                const position = new Map();
                for (let i = 0; i < data.runs.length; i++) {
                    position.set(data.runs[i], i);
                }
                for (const cell of cells.values()) {
                    cell.index = position.get(cell.run);
                }
            }
        }

        // addRun/removeRun draw glyph slots from a free list, so churn leaves each
        // run's glyphs scattered across the instance buffer. Lite uploads the union
        // of a run's slot range, so a 6-glyph edit can redraw thousands of instances.
        // A reset with no payload is a pure compaction pass: it relays every run
        // contiguously (preserving run objects and order) for one full upload, after
        // which same-length replaceRun edits upload only their own glyphs.
        if (structural) {
            lite.updateTextData(data, { update: "reset" });
            shared.stats.compactions++;
        }

        shared.stats.ingestMs += performance.now() - start;
        shared.stats.flushes++;
        if (--shared.pendingFlushes === 0) {
            const renderStart = performance.now();
            lite.renderFrame(shared.engine, 0);
            shared.stats.renderMs += performance.now() - renderStart;
            shared.stats.frames++;
        }
    }
}

async function initialize(canvases, fontUrl, fontSize, color, options) {
    if (!navigator.gpu) {
        throw new Error("Lite fillText facade requires WebGPU");
    }
    const tiles = options.tiles;
    if (!Array.isArray(canvases) || canvases.length !== tiles.length) {
        throw new Error("Lite fillText facade needs one canvas per tile");
    }
    const liteUrl = resolveBabylonLiteUrl();
    console.log(`Babylon Lite source: ${liteUrl}`);
    const lite = await import(liteUrl);
    const gpuMemoryTracker = options.trackGpuMemory ? trackNextWebGpuDevice() : undefined;
    const surfaceOptions = {
        alphaMode: "premultiplied",
        maxDevicePixelRatio: 1,
        msaaSamples: 1,
        srgb: false,
    };
    let engine;
    let surfaces;
    try {
        engine = await lite.createEngine(new OffscreenCanvas(1, 1), surfaceOptions);
        surfaces = canvases.map((canvas) => lite.createSurface(engine, canvas, surfaceOptions));
    } finally {
        gpuMemoryTracker?.stopIntercepting();
    }
    const font = await lite.loadFont(fontUrl);
    const textColor = toLinearRgba(color);

    // One DefaultTextData is kept purely as a shaper. Its storage is shared by every
    // tile, so glyph curves are extracted once and runs shaped through it are valid
    // against all of them. layoutText is not exported, so this is the public route to
    // shaping an arbitrary string. It is seeded with the warmup text (not " ", which
    // layout trims to zero glyphs) so the run metadata below comes from a real shaping.
    const scratch = lite.createDefaultTextData(font, fontSize, buildWarmupText(), textColor, { lineHeight: 1 });
    const pixelsPerFontUnit = scratch.runs[0].pixelsPerFontUnit;
    const curveSetId = scratch.runs[0].curveSet;

    // A space is shaped into a real glyph, but it draws nothing, so Lite parks its
    // instance slot at the tail of the buffer. Because an edit uploads the union of a
    // run's slot range, a single retained space stretches every edit's upload to the
    // end of the buffer. Shaping "x x" isolates the blank id so runs can drop it, which
    // is what a hand-tuned Lite caller does. (A lone " " layouts to zero glyphs.)
    lite.updateDefaultTextData(scratch, "x x", textColor);
    const probe = scratch.runs[0].glyphs;
    const blankGlyphId = probe.length === 3 ? probe[1].glyphId : -1;

    const shared = {
        lite,
        engine,
        gpuMemoryTracker,
        scratch,
        font,
        textColor,
        fontSize,
        pixelsPerFontUnit,
        curveSetId,
        blankGlyphId,
        scratchBySize: new Map([[fontSize, { scratch, pixelsPerFontUnit }]]),
        shapeCache: new Map(),
        pendingFlushes: 0,
        stats: newStats(),
    };

    const contexts = surfaces.map((surface, i) => {
        const data = lite.createTextData(scratch._storage, []);
        // Coordinates handed to fillText are already tile-local, so the layer sits at
        // the origin rather than compensating with a tile offset. That is what makes
        // (x, y) a stable key while the grid scrolls.
        const layer = lite.createTextLayer(data, { positionPx: { x: 0, y: 0 } });
        const renderer = lite.createTextRenderer(surface, {
            layers: [layer],
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
        });
        lite.registerTextRenderer(renderer);
        return { context: new LiteFillTextContext(shared, data), data, layer, renderer, tile: tiles[i] };
    });
    lite.renderFrame(engine, 0);

    state = {
        shared,
        contexts,
        callerMode: resolveCallerMode(),
        currentCharacter: ZOOM_CHARACTER,
        localizedCharacters: new Array(CELL_COUNT).fill(ZOOM_CHARACTER),
        localizedExpanded: new Array(CELL_COUNT).fill(false),
        localizedTexts: new Array(CELL_COUNT).fill(""),
        representation: "dynamic",
    };
    console.log(`Lite fillText facade caller mode: ${state.callerMode}`);
}

function newStats() {
    return {
        flushes: 0,
        frames: 0,
        unchanged: 0,
        replaced: 0,
        added: 0,
        removed: 0,
        shapeHits: 0,
        shapeMisses: 0,
        lengthChanges: 0,
        compactions: 0,
        ingestMs: 0,
        renderMs: 0,
    };
}

async function init(canvases, fontUrl = "./OpenSans-Regular.ttf", fontSize = 10, color = "black", options = {}) {
    if (!initPromise) {
        initPromise = initialize(canvases, fontUrl, fontSize, color, options).catch((error) => {
            initPromise = undefined;
            throw error;
        });
    }
    await initPromise;
}

function dispose() {
    if (state) {
        state.shared.lite.disposeEngine(state.shared.engine);
    }
    state = undefined;
    initPromise = undefined;
}

function requireState() {
    if (!state) {
        throw new Error("Lite fillText facade is not initialized");
    }
    return state;
}

// Drains every tile's batch immediately instead of waiting for the microtask. Used by
// setup paths that need the grid on screen before returning.
function flushAll() {
    for (const entry of state.contexts) {
        entry.context.flush();
    }
}

function resetContexts() {
    for (const entry of state.contexts) {
        entry.context.reset();
    }
    state.shared.pendingFlushes = 0;
}

function prepareDynamicGrid() {
    requireState();
    resetContexts();
    state.representation = "dynamic";
    state.currentCharacter = ZOOM_CHARACTER;
    drawDynamicGrid(ZOOM_CHARACTER);
    flushAll();
}

// Mirrors renderGridWithFillText in script.js exactly: per tile, tile-local coordinates,
// one fillText call per cell. Every cell's text changes when the character changes, so
// the diff finds 840 changes and there is no dirty/naive distinction to make here.
function drawDynamicGrid(char) {
    for (const { context, tile } of state.contexts) {
        context.clearRect(0, 0, tile.width, tile.height);
        for (let i = 0; i < tile.columnCount; i++) {
            const column = tile.column0 + i;
            for (let j = 0; j < tile.rowCount; j++) {
                const row = tile.row0 + j;
                context.fillText(`${char}: ${column}_${row}`, i * COLUMN_WIDTH, j * ROW_HEIGHT + TEXT_BASELINE);
            }
        }
    }
}

function renderGrid(char) {
    const current = requireState();
    if (current.representation !== "dynamic") {
        throw new Error("Lite fillText facade dynamic grid was not prepared");
    }
    current.currentCharacter = char;
    drawDynamicGrid(char);
}

function localizedCellText(index, character, expanded) {
    const column = index % COLUMNS;
    const row = Math.floor(index / COLUMNS);
    return expanded
        ? `${character}: ${column}_${row}${LENGTH_SUFFIX}`
        : `${character}: ${column}_${row}`;
}

function prepareLocalizedGrid() {
    requireState();
    resetContexts();
    state.localizedCharacters.fill(ZOOM_CHARACTER);
    state.localizedExpanded.fill(false);
    for (let index = 0; index < CELL_COUNT; index++) {
        state.localizedTexts[index] = localizedCellText(index, ZOOM_CHARACTER, false);
    }
    state.representation = "localized";

    const { context } = state.contexts[0];
    context.clearRect(0, 0, COLUMNS * COLUMN_WIDTH, ROWS * ROW_HEIGHT);
    for (let index = 0; index < CELL_COUNT; index++) {
        drawLocalizedCell(context, index);
    }
    flushAll();
    state.shared.stats = newStats();
}

// Reads the cell string from the same kind of precomputed array the fillText control arm
// uses (localizedFillTextCells in script.js). Rebuilding the template literal on every
// replay would charge this arm for string construction the control never pays, and would
// also defeat the reference-equality fast path on string compare.
function drawLocalizedCell(context, index) {
    const column = index % COLUMNS;
    const row = Math.floor(index / COLUMNS);
    if (FONT_VARIETY === "size") {
        context.font = `${cellFontSize(index)}px OpenSans, monospace`;
    }
    context.fillText(
        state.localizedTexts[index],
        column * COLUMN_WIDTH,
        row * ROW_HEIGHT + TEXT_BASELINE,
    );
}

function nextLocalizedCharacter(char) {
    return SUPPORTED_CHARACTERS[(SUPPORTED_CHARACTERS.indexOf(char) + 1) % SUPPORTED_CHARACTERS.length];
}

function updateLocalizedCell(index, varyLength = false) {
    const current = requireState();
    if (current.representation !== "localized") {
        throw new Error("Lite fillText facade localized grid was not prepared");
    }
    if (index < 0 || index >= CELL_COUNT) {
        throw new Error("Localized cell index is outside the grid");
    }

    current.localizedCharacters[index] = nextLocalizedCharacter(current.localizedCharacters[index]);
    current.localizedExpanded[index] = varyLength ? !current.localizedExpanded[index] : false;
    current.localizedTexts[index] = localizedCellText(
        index,
        current.localizedCharacters[index],
        current.localizedExpanded[index],
    );

    const { context } = current.contexts[0];
    if (current.callerMode === "naive") {
        // No invalidation tracking: clear and replay the whole grid. The facade has to
        // find the one changed cell out of 840 by itself.
        context.clearRect(0, 0, COLUMNS * COLUMN_WIDTH, ROWS * ROW_HEIGHT);
        for (let i = 0; i < CELL_COUNT; i++) {
            drawLocalizedCell(context, i);
        }
    } else if (current.callerMode === "excel") {
        scheduleExcelReplay(current);
    } else {
        drawLocalizedCell(context, index);
    }
}

// Excel's differential paint redraws every cell and lets the clip mask discard all but
// the dirty ones. The replay is per frame, not per edit: CanvasViewBlockRenderer.render
// is what drives it, so a burst of edits inside one frame costs a single replay. Doing it
// per edit would charge the facade 840x the ingest the canvas control arm pays, since
// that arm coalesces its redraw behind a scheduled flag the same way.
function scheduleExcelReplay(current) {
    const { context } = current.contexts[0];
    context.deferToFrame(() => {
        if (state !== current) {
            return;
        }
        // A differential frame must not arm the sweep. The 839 cells that were not
        // rewritten this frame are still live, not deleted.
        context.beginFrame("diff");
        for (let i = 0; i < CELL_COUNT; i++) {
            drawLocalizedCell(context, i);
        }
    });
}

function getEstimatedGpuBytes() {
    return state?.shared.gpuMemoryTracker?.getEstimatedBytes();
}

function getUploadedGpuBytes() {
    return state?.shared.gpuMemoryTracker?.getUploadedBytes();
}

function getStats() {
    if (!state) {
        return undefined;
    }
    return { ...state.shared.stats, callerMode: state.callerMode, cachedShapes: state.shared.shapeCache.size };
}

function resetStats() {
    if (state) {
        state.shared.stats = newStats();
    }
}

// Reports how each run's glyph slots are laid out in Lite's instance buffer. Lite
// uploads the union of a run's slot range, so a run whose slots are scattered forces
// a re-upload of everything in between. `nonContiguous: 0` and a small `maxSpan` mean
// edits upload only their own glyphs; a large `maxSpan` is the fragmentation trap.
function getDebug() {
    if (!state) {
        return undefined;
    }
    const data = state.contexts[0].context._data;
    let glyphs = 0;
    for (const run of data.runs) {
        glyphs += run.glyphs.length;
    }
    const records = data._runRecords;
    let nonContiguous = 0;
    let maxSpan = 0;
    for (const cell of state.contexts[0].context._cells.values()) {
        const record = records && records.get(cell.run);
        if (!record || !record._slots) {
            continue;
        }
        const slots = record._slots;
        let lo = Infinity;
        let hi = -Infinity;
        for (const slot of slots) {
            if (slot < lo) lo = slot;
            if (slot > hi) hi = slot;
        }
        const span = hi - lo + 1;
        if (span !== slots.length) {
            nonContiguous++;
        }
        if (span > maxSpan) {
            maxSpan = span;
        }
    }
    return { runs: data.runs.length, glyphs, nonContiguous, maxSpan };
}

export default {
    init,
    dispose,
    prepareDynamicGrid,
    renderGrid,
    prepareLocalizedGrid,
    updateLocalizedCell,
    getEstimatedGpuBytes,
    getUploadedGpuBytes,
    getStats,
    resetStats,
    getDebug,
};
