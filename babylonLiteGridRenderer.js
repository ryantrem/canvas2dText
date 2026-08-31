// Render the grid with Babylon Lite's standalone Slug TextRenderer.
// The published browser bundle includes TextShaper, glyph extraction, and the WebGPU
// renderer, so the default CDN path needs no package manager or bundler. ?lite=bundle
// instead loads the tree-shaken rollup build, which is what `npm run build` produces.

import { trackNextWebGpuDevice } from "./gpuMemoryTracker.js";
import { buildCellMap, COLUMNS, ROWS, COLUMN_WIDTH, ROW_HEIGHT } from "./canvasGrid.js";

const BABYLON_LITE_CDN_URL = "https://cdn.jsdelivr.net/npm/@babylonjs/lite@1.26.0/dist/index.js";
// A local Babylon Lite build can be dropped in vendor/babylon-lite/ and selected with
// ?lite=local, which keeps the published page on the CDN build while allowing engine
// changes to be benchmarked against it. ?lite=<url> loads an arbitrary build.
const BABYLON_LITE_LOCAL_URL = new URL("./vendor/babylon-lite/index.js", import.meta.url).href;
// ?lite=bundle loads the rollup output built by `npm run build`, which tree-shakes the
// npm package down to the exports this renderer calls and splits it into a Babylon Lite
// chunk and a text-shaper chunk. Unlike the CDN and vendor builds it is not the whole
// engine, so it shows what shipping Babylon Lite for text rendering actually costs.
// See rollup.config.js.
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
const SUPPORTED_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

const CELL_COUNT = COLUMNS * ROWS;
const TEXT_BASELINE = 12;
const ZOOM_CHARACTER = "A";
// Character appended to a cell in the variable-length scenario. Must match the
// suffix the fillText and gl-text renderers append so all three draw the same text.
const LENGTH_SUFFIX = "0";

let initPromise;
let state;

function buildGridText(char) {
    const lines = new Array(COLUMNS * ROWS);
    let index = 0;
    for (let i = 0; i < COLUMNS; i++) {
        for (let j = 0; j < ROWS; j++) {
            lines[index++] = `${char}: ${i}_${j}`;
        }
    }
    return lines.join("\n");
}

function buildCharacterProbeText() {
    return Array.from(SUPPORTED_CHARACTERS, (char) => `${char}: 0`).join("\n");
}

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

function groupGlyphsByLine(run, fontSize, lineCount) {
    const lines = Array.from({ length: lineCount }, () => []);
    for (const glyph of run.glyphs) {
        const lineIndex = Math.round(-glyph.y / fontSize);
        const line = lines[lineIndex];
        if (!line) {
            throw new Error(`Babylon Lite returned an unexpected line index: ${lineIndex}`);
        }
        line.push(glyph);
    }
    return lines;
}

function createCharacterTemplates(run, fontSize) {
    const lines = groupGlyphsByLine(run, fontSize, SUPPORTED_CHARACTERS.length);
    const baseSuffixX = lines[0][3]?.x;
    if (baseSuffixX === undefined) {
        throw new Error("Babylon Lite did not shape the expected character probe");
    }

    const templates = new Map();
    for (let i = 0; i < SUPPORTED_CHARACTERS.length; i++) {
        const line = lines[i];
        const character = line[0];
        const colon = line[1];
        const suffix = line[3];
        if (!character || !colon || !suffix) {
            throw new Error(`Babylon Lite did not shape the expected probe for ${SUPPORTED_CHARACTERS[i]}`);
        }
        templates.set(SUPPORTED_CHARACTERS[i], {
            characterGlyphId: character.glyphId,
            characterX: character.x,
            colonGlyphId: colon.glyphId,
            colonX: colon.x,
            suffixShift: suffix.x - baseSuffixX,
        });
    }
    return templates;
}

// Builds the whole-grid glyph template. Kept pure: the runs actually rendered are the
// per-tile ones derived from this, so nothing is installed into `textData` here.
function createGridTemplate(textData, fontSize) {
    const sourceRun = textData.runs[0];
    const lines = groupGlyphsByLine(sourceRun, fontSize, COLUMNS * ROWS);
    const cells = new Array(lines.length);
    const glyphs = [];

    for (let lineIndex = 0; lineIndex < lines.length; lineIndex++) {
        const column = Math.floor(lineIndex / ROWS);
        const row = lineIndex % ROWS;
        const line = lines[lineIndex];
        if (line.length < 4) {
            throw new Error(`Babylon Lite did not shape the expected grid cell: ${lineIndex}`);
        }

        const start = glyphs.length;
        for (let i = 0; i < line.length; i++) {
            // Spaces affect shaping but have no outline and should not consume GPU instances.
            if (i === 2) {
                continue;
            }
            glyphs.push({
                ...line[i],
                x: line[i].x + column * COLUMN_WIDTH,
                y: -(row * ROW_HEIGHT + TEXT_BASELINE),
            });
        }
        cells[lineIndex] = { start, end: glyphs.length, column, row };
    }

    return { baseRun: { ...sourceRun, glyphs }, cells };
}

// Split the whole-grid template into one run per canvas tile. Glyph coordinates stay
// global; each tile's layer shifts them into its own canvas via positionPx. Cells are
// taken in row-major order so a tile's run layout does not depend on the column-major
// order the grid was shaped in.
function createTileTemplates(baseRun, cells, tiles) {
    const { tileOf } = buildCellMap(tiles);
    const perTile = tiles.map(() => ({ glyphs: [], cells: [] }));
    const ordered = [...cells].sort((a, b) => a.row - b.row || a.column - b.column);

    for (const cell of ordered) {
        const entry = perTile[tileOf[cell.row * COLUMNS + cell.column]];
        const start = entry.glyphs.length;
        for (let i = cell.start; i < cell.end; i++) {
            entry.glyphs.push(baseRun.glyphs[i]);
        }
        entry.cells.push({ start, end: entry.glyphs.length, column: cell.column, row: cell.row });
    }

    return perTile.map((entry) => ({
        baseRun: { ...baseRun, glyphs: entry.glyphs },
        cells: entry.cells,
    }));
}

function createRunForCharacter(baseRun, cells, template) {
    const baseGlyphs = baseRun.glyphs;
    const glyphs = new Array(baseGlyphs.length);

    for (const cell of cells) {
        const first = baseGlyphs[cell.start];
        const colon = baseGlyphs[cell.start + 1];
        glyphs[cell.start] = {
            ...first,
            glyphId: template.characterGlyphId,
            x: cell.column * COLUMN_WIDTH + template.characterX,
        };
        glyphs[cell.start + 1] = {
            ...colon,
            glyphId: template.colonGlyphId,
            x: cell.column * COLUMN_WIDTH + template.colonX,
        };
        for (let i = cell.start + 2; i < cell.end; i++) {
            glyphs[i] = {
                ...baseGlyphs[i],
                x: baseGlyphs[i].x + template.suffixShift,
            };
        }
    }

    return {
        ...baseRun,
        glyphs,
    };
}

function createCellRunForCharacter(baseRun, cell, template) {
    const baseGlyphs = baseRun.glyphs;
    const glyphs = new Array(cell.end - cell.start);
    const first = baseGlyphs[cell.start];
    const colon = baseGlyphs[cell.start + 1];
    glyphs[0] = {
        ...first,
        glyphId: template.characterGlyphId,
        x: cell.column * COLUMN_WIDTH + template.characterX,
    };
    glyphs[1] = {
        ...colon,
        glyphId: template.colonGlyphId,
        x: cell.column * COLUMN_WIDTH + template.colonX,
    };
    for (let sourceIndex = cell.start + 2; sourceIndex < cell.end; sourceIndex++) {
        glyphs[sourceIndex - cell.start] = {
            ...baseGlyphs[sourceIndex],
            x: baseGlyphs[sourceIndex].x + template.suffixShift,
        };
    }
    return {
        ...baseRun,
        glyphs,
    };
}

// Mirrors createCellRunForCharacter but writes into the run that TextData
// already tracks, so a cell update allocates nothing. replaceRun only guards
// against duplicate references when previous !== run, so handing back the same
// object is legal and still re-emits the run's glyph instances.
function mutateCellRunForCharacter(run, baseRun, cell, template) {
    const baseGlyphs = baseRun.glyphs;
    const glyphs = run.glyphs;
    const columnOffset = cell.column * COLUMN_WIDTH;

    glyphs[0].glyphId = template.characterGlyphId;
    glyphs[0].x = columnOffset + template.characterX;
    glyphs[1].glyphId = template.colonGlyphId;
    glyphs[1].x = columnOffset + template.colonX;
    for (let sourceIndex = cell.start + 2; sourceIndex < cell.end; sourceIndex++) {
        glyphs[sourceIndex - cell.start].x = baseGlyphs[sourceIndex].x + template.suffixShift;
    }
}

function nextLocalizedCharacter(char) {
    return SUPPORTED_CHARACTERS[(SUPPORTED_CHARACTERS.indexOf(char) + 1) % SUPPORTED_CHARACTERS.length];
}

// Digits are tabular in OpenSans, so any two-digit row gives the exact advance
// used when appending a digit to a cell.
function measureDigitAdvance(baseRun, cells) {
    for (const cell of cells) {
        if (cell.row >= 10) {
            return baseRun.glyphs[cell.end - 1].x - baseRun.glyphs[cell.end - 2].x;
        }
    }
    throw new Error("Babylon Lite Slug renderer could not measure a digit advance");
}

// Grows or shrinks the run by one glyph, which is what a spreadsheet edit does
// whenever the new cell text is not the same length as the old text. Must run
// after mutateCellRunForCharacter so the trailing glyph is derived from an
// already-correct base layout.
function setCellRunExpanded(run, expanded, digitAdvance, suffixGlyphId) {
    const glyphs = run.glyphs;
    if (!expanded) {
        return;
    }
    const last = glyphs[glyphs.length - 1];
    glyphs.push({ ...last, glyphId: suffixGlyphId, x: last.x + digitAdvance });
}

async function initialize(canvases, fontUrl, fontSize, color, options) {
    if (!navigator.gpu) {
        throw new Error("Babylon Lite Slug renderer requires WebGPU");
    }
    const tiles = options.tiles;
    if (!Array.isArray(canvases) || canvases.length !== tiles.length) {
        throw new Error("Babylon Lite Slug renderer needs one canvas per tile");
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
        // One engine, one device, shared buffers/textures/pipelines, and a single
        // command encoder per frame for the whole split. The engine doubles as a
        // surface for whatever canvas it is created with, so it gets a throwaway 1x1
        // offscreen canvas and every real tile canvas becomes an explicit surface —
        // that keeps all tiles symmetric instead of making tile 0 a special case.
        engine = await lite.createEngine(new OffscreenCanvas(1, 1), surfaceOptions);
        surfaces = canvases.map((canvas) => lite.createSurface(engine, canvas, surfaceOptions));
    } finally {
        gpuMemoryTracker?.stopIntercepting();
    }
    const font = await lite.loadFont(fontUrl);
    const textColor = toLinearRgba(color);

    // Shape every dynamic prefix once so per-frame work only updates placed glyphs.
    const textData = lite.createDefaultTextData(
        font,
        fontSize,
        buildCharacterProbeText(),
        textColor,
        { lineHeight: 1 },
    );
    const characterTemplates = createCharacterTemplates(textData.runs[0], fontSize);
    lite.updateDefaultTextData(textData, buildGridText(SUPPORTED_CHARACTERS[0]), textColor);
    const { baseRun, cells } = createGridTemplate(textData, fontSize);
    const localizedCells = [...cells].sort((a, b) => a.row - b.row || a.column - b.column);

    // Every tile draws from the DefaultTextData's GlyphStorage, so the curve and band
    // atlases are allocated once for the whole split rather than once per canvas.
    const templates = createTileTemplates(baseRun, cells, tiles);
    const tileStates = templates.map((template, i) => {
        const data = lite.createTextData(textData._storage, [template.baseRun]);
        const layer = lite.createTextLayer(data, {
            positionPx: { x: -tiles[i].x, y: -tiles[i].y },
        });
        const renderer = lite.createTextRenderer(surfaces[i], {
            layers: [layer],
            clearValue: { r: 0, g: 0, b: 0, a: 0 },
        });
        lite.registerTextRenderer(renderer);
        return { baseRun: template.baseRun, cells: template.cells, data, layer, renderer, tile: tiles[i] };
    });
    lite.renderFrame(engine, 0);

    state = {
        baseRun,
        cells,
        characterTemplates,
        engine,
        gpuMemoryTracker,
        lite,
        fontSize,
        tiles: tileStates,
        // The scenarios that were never tiled always run with a single tile.
        textData: tileStates[0].data,
        currentCharacter: ZOOM_CHARACTER,
        localizedCharacters: new Array(CELL_COUNT).fill(ZOOM_CHARACTER),
        localizedCells,
        localizedExpanded: new Array(CELL_COUNT).fill(false),
        digitAdvance: measureDigitAdvance(baseRun, cells),
        suffixGlyphId: characterTemplates.get(LENGTH_SUFFIX).characterGlyphId,
        localizedFrameScheduled: false,
        representation: "dynamic",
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

// Changing the canvas split rebinds every surface, so the engine has to go with it.
function dispose() {
    if (state) {
        state.lite.disposeEngine(state.engine);
    }
    state = undefined;
    initPromise = undefined;
}

function setLayerScale(scale) {
    for (const tileState of state.tiles) {
        tileState.layer.scale = scale;
    }
}

function renderGrid(char) {
    if (!state) {
        throw new Error("Babylon Lite Slug renderer is not initialized");
    }

    setGridCharacter(char);
    setLayerScale(1);
    state.lite.renderFrame(state.engine, 0);
}

function prepareDynamicGrid() {
    if (!state) {
        throw new Error("Babylon Lite Slug renderer is not initialized");
    }

    const { lite } = state;
    for (const tileState of state.tiles) {
        lite.updateTextData(tileState.data, {
            update: "reset",
            runs: [tileState.baseRun],
        });
    }
    state.currentCharacter = ZOOM_CHARACTER;
    state.representation = "dynamic";
    state.localizedFrameScheduled = false;
    setLayerScale(1);
    lite.renderFrame(state.engine, 0);
}

function setGridCharacter(char) {
    if (state.representation !== "dynamic") {
        throw new Error("Babylon Lite Slug dynamic grid was not prepared");
    }
    if (state.currentCharacter === char) {
        return;
    }

    const { characterTemplates, lite } = state;
    const template = characterTemplates.get(char);
    if (!template) {
        throw new Error(`Babylon Lite Slug renderer does not support character: ${char}`);
    }

    for (const tileState of state.tiles) {
        const nextRun = createRunForCharacter(tileState.baseRun, tileState.cells, template);
        lite.updateTextData(tileState.data, {
            update: "replaceRun",
            previous: tileState.data.runs[0],
            run: nextRun,
        });
    }
    state.currentCharacter = char;
}

function prepareLocalizedGrid() {
    if (!state) {
        throw new Error("Babylon Lite Slug renderer is not initialized");
    }

    const { baseRun, characterTemplates, lite, localizedCells, textData } = state;
    const template = characterTemplates.get(ZOOM_CHARACTER);
    const runs = localizedCells.map((cell) => createCellRunForCharacter(baseRun, cell, template));
    lite.updateTextData(textData, {
        update: "reset",
        runs,
    });
    state.localizedCharacters.fill(ZOOM_CHARACTER);
    state.localizedExpanded.fill(false);
    state.representation = "localized";
    state.localizedFrameScheduled = false;
    setLayerScale(1);
    lite.renderFrame(state.engine, 0);
}

// Callers apply cell updates and never ask for a frame. Coalescing on the
// microtask queue collapses a burst of updates into a single renderFrame once
// the caller's synchronous work finishes, which is how an application batches
// edits into one frame.
function scheduleLocalizedFrame() {
    if (state.localizedFrameScheduled) {
        return;
    }
    state.localizedFrameScheduled = true;
    const scheduledState = state;
    queueMicrotask(() => {
        if (state !== scheduledState || !scheduledState.localizedFrameScheduled) {
            return;
        }
        scheduledState.localizedFrameScheduled = false;
        scheduledState.lite.renderFrame(scheduledState.engine, 0);
    });
}

function updateLocalizedCell(index, varyLength = false) {
    if (!state || state.representation !== "localized") {
        throw new Error("Babylon Lite Slug localized grid was not prepared");
    }
    if (index < 0 || index >= CELL_COUNT) {
        throw new Error("Localized cell index is outside the grid");
    }

    const {
        baseRun,
        characterTemplates,
        digitAdvance,
        lite,
        localizedCells,
        localizedCharacters,
        localizedExpanded,
        suffixGlyphId,
        textData,
    } = state;
    const nextCharacter = nextLocalizedCharacter(localizedCharacters[index]);
    // reset keeps our run objects and replaceRun hands the same reference back,
    // so runs[index] stays stable for the whole scenario.
    const run = textData.runs[index];

    // Drop any previously appended glyph so mutateCellRunForCharacter sees the
    // base-length run it expects.
    if (localizedExpanded[index]) {
        run.glyphs.pop();
    }
    mutateCellRunForCharacter(
        run,
        baseRun,
        localizedCells[index],
        characterTemplates.get(nextCharacter),
    );
    if (varyLength) {
        const expanded = !localizedExpanded[index];
        localizedExpanded[index] = expanded;
        setCellRunExpanded(run, expanded, digitAdvance, suffixGlyphId);
    } else {
        localizedExpanded[index] = false;
    }
    lite.updateTextData(textData, {
        update: "replaceRun",
        previous: index,
        run,
    });
    localizedCharacters[index] = nextCharacter;
    scheduleLocalizedFrame();
}

function prepareZoomGrid() {
    if (!state) {
        throw new Error("Babylon Lite Slug renderer is not initialized");
    }
    prepareDynamicGrid();
}

function renderZoomGrid(fontSize) {
    if (!state) {
        throw new Error("Babylon Lite Slug renderer is not initialized");
    }

    // TextLayer.scale is Babylon Lite's Slug MVP transform. It scales both glyph
    // outlines and grid positions while retaining the existing shaped run/curve atlas.
    setLayerScale(fontSize / state.fontSize);
    state.lite.renderFrame(state.engine, 0);
}

function getEstimatedGpuBytes() {
    return state?.gpuMemoryTracker?.getEstimatedBytes();
}

function getUploadedGpuBytes() {
    return state?.gpuMemoryTracker?.getUploadedBytes();
}

export default {
    init,
    dispose,
    prepareDynamicGrid,
    renderGrid,
    prepareLocalizedGrid,
    updateLocalizedCell,
    prepareZoomGrid,
    renderZoomGrid,
    getEstimatedGpuBytes,
    getUploadedGpuBytes,
};
