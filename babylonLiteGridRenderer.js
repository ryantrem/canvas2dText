// Render the grid with Babylon Lite's standalone Slug TextRenderer.
// The published browser bundle includes TextShaper, glyph extraction, and the
// WebGPU renderer, so this demo does not need a package manager or bundler.

import { trackNextWebGpuDevice } from "./gpuMemoryTracker.js";

const BABYLON_LITE_CDN_URL = "https://cdn.jsdelivr.net/npm/@babylonjs/lite@1.11.0/dist/index.js";
// A local Babylon Lite build can be dropped in vendor/babylon-lite/ and selected with
// ?lite=local, which keeps the published page on the CDN build while allowing engine
// changes to be benchmarked against it. ?lite=<url> loads an arbitrary build.
const BABYLON_LITE_LOCAL_URL = new URL("./vendor/babylon-lite/index.js", import.meta.url).href;

function resolveBabylonLiteUrl() {
    const requested = new URLSearchParams(globalThis.location?.search ?? "").get("lite");
    if (!requested || requested === "cdn") {
        return BABYLON_LITE_CDN_URL;
    }
    return requested === "local" ? BABYLON_LITE_LOCAL_URL : requested;
}
const SUPPORTED_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

const COLUMNS = 30;
const ROWS = 28;
const CELL_COUNT = COLUMNS * ROWS;
const COLUMN_WIDTH = 80;
const ROW_HEIGHT = 20;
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

function createGridTemplate(lite, textData, fontSize) {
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

    const gridRun = {
        ...sourceRun,
        glyphs,
    };

    lite.updateTextData(textData, {
        update: "replaceRun",
        previous: sourceRun,
        run: gridRun,
    });
    return { baseRun: gridRun, cells };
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

async function initialize(canvas, fontUrl, fontSize, color, options) {
    if (!navigator.gpu) {
        throw new Error("Babylon Lite Slug renderer requires WebGPU");
    }
    const liteUrl = resolveBabylonLiteUrl();
    console.log(`Babylon Lite source: ${liteUrl}`);
    const lite = await import(liteUrl);
    const gpuMemoryTracker = options.trackGpuMemory ? trackNextWebGpuDevice() : undefined;
    let engine;
    try {
        engine = await lite.createEngine(canvas, {
            alphaMode: "premultiplied",
            maxDevicePixelRatio: 1,
            msaaSamples: 1,
            srgb: false,
        });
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
    const { baseRun, cells } = createGridTemplate(lite, textData, fontSize);
    const localizedCells = [...cells].sort((a, b) => a.row - b.row || a.column - b.column);

    const layer = lite.createTextLayer(textData);
    const renderer = lite.createTextRenderer(engine, {
        layers: [layer],
        clearValue: { r: 0, g: 0, b: 0, a: 0 },
    });
    lite.registerTextRenderer(renderer);
    lite.renderFrame(engine, 0);

    state = {
        baseRun,
        cells,
        characterTemplates,
        engine,
        gpuMemoryTracker,
        layer,
        lite,
        fontSize,
        textData,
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

async function init(canvas, fontUrl = "./OpenSans-Regular.ttf", fontSize = 10, color = "black", options = {}) {
    if (!initPromise) {
        initPromise = initialize(canvas, fontUrl, fontSize, color, options).catch((error) => {
            initPromise = undefined;
            throw error;
        });
    }
    await initPromise;
}

function renderGrid(char) {
    if (!state) {
        throw new Error("Babylon Lite Slug renderer is not initialized");
    }

    setGridCharacter(char);
    state.layer.scale = 1;
    state.lite.renderFrame(state.engine, 0);
}

function prepareDynamicGrid() {
    if (!state) {
        throw new Error("Babylon Lite Slug renderer is not initialized");
    }

    const { baseRun, layer, lite, textData } = state;
    lite.updateTextData(textData, {
        update: "reset",
        runs: [baseRun],
    });
    state.currentCharacter = ZOOM_CHARACTER;
    state.representation = "dynamic";
    state.localizedFrameScheduled = false;
    layer.scale = 1;
    lite.renderFrame(state.engine, 0);
}

function setGridCharacter(char) {
    if (state.representation !== "dynamic") {
        throw new Error("Babylon Lite Slug dynamic grid was not prepared");
    }
    if (state.currentCharacter === char) {
        return;
    }

    const { baseRun, cells, characterTemplates, lite, textData } = state;
    const template = characterTemplates.get(char);
    if (!template) {
        throw new Error(`Babylon Lite Slug renderer does not support character: ${char}`);
    }

    const nextRun = createRunForCharacter(baseRun, cells, template);
    lite.updateTextData(textData, {
        update: "replaceRun",
        previous: textData.runs[0],
        run: nextRun,
    });
    state.currentCharacter = char;
}

function prepareLocalizedGrid() {
    if (!state) {
        throw new Error("Babylon Lite Slug renderer is not initialized");
    }

    const { baseRun, characterTemplates, layer, lite, localizedCells, textData } = state;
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
    layer.scale = 1;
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
    state.layer.scale = fontSize / state.fontSize;
    state.lite.renderFrame(state.engine, 0);
}

function getEstimatedGpuBytes() {
    return state?.gpuMemoryTracker?.getEstimatedBytes();
}

function getUploadedGpuBytes() {
    return state?.gpuMemoryTracker?.getUploadedBytes();
}

function getLocalizedInstanceUtilization() {
    if (!state || state.representation !== "localized") {
        return undefined;
    }
    const liveSlots = state.textData.runs.reduce((total, run) => total + run.glyphs.length, 0);
    // Babylon Lite 1.11 has no public reserved-slot accessor. Keep the
    // version-sensitive TextData field isolated in this demo adapter.
    const reservedSlots = state.textData._instanceCount;
    return {
        liveSlots,
        reservedSlots,
        percent: reservedSlots === 0 ? 0 : liveSlots / reservedSlots * 100,
        runCount: state.textData.runs.length,
        drawCalls: state.engine.drawCallCount,
    };
}

export default {
    init,
    prepareDynamicGrid,
    renderGrid,
    prepareLocalizedGrid,
    updateLocalizedCell,
    prepareZoomGrid,
    renderZoomGrid,
    getEstimatedGpuBytes,
    getUploadedGpuBytes,
    getLocalizedInstanceUtilization,
};
