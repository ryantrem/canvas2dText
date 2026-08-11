import putImageGlyphRenderer from './putImageDataGlyphRenderer.js';
import drawImageGlyphRenderer from './drawImageGlyphRenderer.js';
import atlasDrawImageGlyphRenderer from './atlasDrawImageGlyphRenderer.js';
import openTypeGlyphRenderer from './openTypeGlyphRenderer.js';
import parallelGridRenderer from './parallelGridRenderer.js';
import webglGridRenderer from './webglGridRenderer.js';
import babylonGridRenderer from './babylonGridRenderer.js';
import babylonLiteGridRenderer from './babylonLiteGridRenderer.js?v=5';

const DEFAULT_FONT_SIZE = 10;
const FILL_TEXT_FONT = `${DEFAULT_FONT_SIZE}px OpenSans, monospace`;
const GPU_MEMORY_TRACKING_KEY = "gpu-memory-tracking";
const ZOOM_SCENARIO = "zoom";
const LOCALIZED_SCENARIO = "localized";
// Same per-cell sweep as LOCALIZED_SCENARIO, but each edit also adds or removes a
// trailing character so the cell's glyph count changes. Real spreadsheet edits do
// this constantly; the fixed-length scenario never exercises that path.
const LOCALIZED_VARIABLE_SCENARIO = "localizedVariable";
// Same number of update calls as the sweep scenarios, but every edit targets one
// cell. Separates cost-per-update from cost-per-changed-cell: a renderer whose
// redraw is proportional to grid size rather than to what changed sees no benefit.
const SINGLE_CELL_SCENARIO = "singleCell";
const LENGTH_SUFFIX = "0";
const ZOOM_CHARACTER = "A";
const WARMUP_ITERATIONS = 10;
const ZOOM_RENDERERS = new Set(["webgl", "babylonLite"]);
const LOCALIZED_RENDERERS = new Set(["webgl", "babylonLite"]);
const LOCALIZED_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const DYNAMIC_TEXT_ALPHABET = LOCALIZED_CHARACTERS;
const DYNAMIC_TEXT_LENGTH = 6;
const COLUMNS = 30;
const ROWS = 28;
const CELL_COUNT = COLUMNS * ROWS;
const COLUMN_WIDTH = 80;
const ROW_HEIGHT = 20;
const TEXT_BASELINE = 12;
const targetCanvases = new Map();
let fillTextCtx;
const localizedFillTextCells = new Array(CELL_COUNT);
const localizedFillTextExpanded = new Array(CELL_COUNT).fill(false);
const SINGLE_CELL_INDEX = Math.floor(CELL_COUNT / 2);

function isLocalizedScenarioValue(scenario) {
    return scenario === LOCALIZED_SCENARIO
        || scenario === LOCALIZED_VARIABLE_SCENARIO
        || scenario === SINGLE_CELL_SCENARIO;
}

const SCENARIO_INFO = {
    [ZOOM_SCENARIO]: {
        title: "High-quality zoom",
        body: `Keeps the grid content fixed and re-renders it at growing pixel sizes, from Base px up to
            Max zoom. Measures what it costs to stay sharp while scaling: a renderer has to either
            re-rasterize glyphs for every new size or draw from resolution-independent outlines.`,
    },
    dynamic: {
        title: "Dynamic text update",
        body: `Replaces all ${CELL_COUNT} cells with unique deterministic six-character strings and
            redraws the whole grid each iteration. The workload is generated outside the timers and
            shared by both renderers, so the result includes each renderer's shaping, update and CPU
            recording or submission work for identical text. GPU completion is not included.`,
    },
    [LOCALIZED_SCENARIO]: {
        title: "Localized cell updates",
        body: `Sweeps the grid left to right, top to bottom, changing one character in every cell and
            handing the renderer one cell at a time. Cell text length never changes. Each renderer
            coalesces its own draw, so the whole sweep collapses into one frame, and the number
            reflects incremental update cost rather than draw cost.`,
    },
    [LOCALIZED_VARIABLE_SCENARIO]: {
        title: "Localized cell updates (variable length)",
        body: `The same sweep, except every edit also appends or removes a trailing character, so the
            cell's glyph count changes each time. Fixed-length edits can be overwritten in place;
            length changes force the renderer to grow or shrink that cell's storage, which is what
            actually happens as a user types.`,
    },
    [SINGLE_CELL_SCENARIO]: {
        title: "Single cell updates",
        body: `The same number of edits as a full sweep (${CELL_COUNT}), but all of them hit one cell,
            and each edit is presented on its own frame: one keystroke, one frame. This separates
            cost-per-edit from cost-per-changed-cell and exposes fixed per-frame cost, which the
            batched scenarios hide.`,
    },
};

const RENDERER_INFO = {
    webgl: {
        title: "WebGL (gl-text)",
        scenarios: {
            dynamic: {
                points: [
                    `One bitmap glyph atlas is rasterized for the 10px font, and all ${CELL_COUNT} cells
                        are drawn in a single pass.`,
                    `Each iteration re-flattens the full text and position arrays and re-uploads them,
                        which is honest work here because every cell really did change.`,
                ],
                compare: `Faster. fillText pays a Canvas2D call per cell, while gl-text pays one upload
                    plus one draw. Whole-grid rewrites are gl-text's best case.`,
            },
            [ZOOM_SCENARIO]: {
                points: [
                    `Each zoom step rasterizes and uploads a freshly resolved atlas keyed by the CSS
                        font instead of stretching the 10px one, so quality stays high.`,
                    `But every size keeps its own atlas, so GPU allocations grow through the sweep:
                        roughly 14 MiB at the default 8x, about 20x Babylon Lite.`,
                ],
                compare: `Slower. Canvas2D also rasterizes at the new size, but it does so through the
                    browser's internal glyph cache with no texture to build and upload.`,
            },
            [LOCALIZED_SCENARIO]: {
                points: [
                    `The sweep coalesces into one frame, so gl-text does ${CELL_COUNT} cheap string writes
                        followed by a single repack.`,
                    `That repack re-flattens and re-uploads all ${CELL_COUNT} cells, so its cost tracks
                        grid size rather than how much actually changed.`,
                ],
                compare: `Faster. fillText redraws only the changed cell rectangles, but there are
                    ${CELL_COUNT} of them, and one bulk upload still wins at this batch size.`,
            },
            [LOCALIZED_VARIABLE_SCENARIO]: {
                points: [
                    `Cell text is just a JavaScript string, so growing or shrinking it costs nothing
                        extra: gl-text rebuilds every cell either way.`,
                    `This is the one scenario where "rebuild everything" is an advantage, because
                        length changes need no special path.`,
                ],
                compare: `Faster, and by a wider margin than the fixed-length sweep, because fillText has
                    to clear and redraw a wider rectangle whenever a cell grows.`,
            },
            [SINGLE_CELL_SCENARIO]: {
                points: [
                    `All ${CELL_COUNT} cells are still re-flattened and re-uploaded, but now on every one
                        of the ${CELL_COUNT} frames.`,
                    `Cost scales with grid size multiplied by frame count, so the work is roughly
                        ${CELL_COUNT}x what the edits actually required.`,
                ],
                compare: `Dramatically slower, by far the worst result in the benchmark. fillText touches
                    only the one changed cell rectangle per frame, which is exactly what this scenario
                    rewards.`,
            },
        },
    },
    babylonLite: {
        title: "Babylon Lite Slug",
        scenarios: {
            dynamic: {
                points: [
                    `The local bundle batches eligible left-to-right ASCII cells into one TextShaper
                        buffer. Ligatures and kerning are still shaped, but final grid positions are
                        emitted directly and packed once. Other text uses Lite's normal layout path.`,
                    `Dynamic instances contain only x, y and a dense glyph-metadata index (12 bytes,
                        down from 80). Bounds and atlas data live in a static storage buffer; ligature
                        slack uses a dead index, so the run and render bundle remain fixed.`,
                ],
                compare: `Faster for this Latin/numeric block workload while still including shaping.
                    This does not establish an arbitrary-text win: mixed scripts, bidi text, wrapping
                    and unsupported spacing fall back to the slower general layout path.`,
            },
            [ZOOM_SCENARIO]: {
                points: [
                    `The same shaped curve data is reused at every zoom step under a TextLayer.scale
                        transform. Nothing is re-shaped, re-rasterized or re-uploaded.`,
                    `Outlines are evaluated analytically in the shader, so text stays sharp at any scale
                        and GPU allocations stay flat (~672 KiB) at any font size.`,
                ],
                compare: `Fastest result in this scenario. Canvas2D has to rasterize glyphs again at each
                    new size, whereas Lite only changes a transform.`,
            },
            [LOCALIZED_SCENARIO]: {
                points: [
                    `The grid is ${CELL_COUNT} independently editable GlyphRuns sharing one TextData,
                        layer, instance buffer and draw group.`,
                    `An edit mutates the glyphs of the run TextData already holds and hands the same
                        reference back, so nothing is allocated per update and only the changed cell's
                        instance data is uploaded.`,
                ],
                compare: `Faster, roughly 2x. Both sides are genuinely incremental here, since fillText
                    also redraws only the changed cell rectangle, so the gap reflects update cost rather
                    than redraw scope.`,
            },
            [LOCALIZED_VARIABLE_SCENARIO]: {
                points: [
                    `A changed glyph count means the run can no longer be overwritten in place: the
                        cell's storage has to grow or shrink and slot bookkeeping runs.`,
                    `This is Lite's weakest sweep; expect it to lose ground relative to the fixed-length
                        sweep, where edits land in place.`,
                ],
                compare: `The closest race of the sweep scenarios. The gap is set by the grow and shrink
                    path, not by drawing.`,
            },
            [SINGLE_CELL_SCENARIO]: {
                points: [
                    `Lite presents a real WebGPU frame per edit: acquire the swapchain texture, encode,
                        submit. That fixed cost of roughly 8 microseconds is paid ${CELL_COUNT} times no
                        matter how little changed.`,
                    `Each frame uploads only about 500 bytes, the edited cell's glyphs, so data volume is
                        negligible. The cost is the submission itself, which already sits at the WebGPU
                        floor.`,
                ],
                compare: `Slower, and this is the only scenario where fillText wins. Canvas2D never
                    presents, since the browser composites once per real frame, so fillText's cost scales
                    with cells changed while Lite's scales with frames presented. The crossover is near
                    8 changed cells per frame.`,
            },
        },
    },
};

function collapseInfoText(text) {
    return text.replace(/\s+/g, " ").trim();
}

function updateInfoPanel() {
    const scenario = document.getElementById("scenarioSelect").value;
    const renderer = document.querySelector('input[name="renderer"]:checked').value;
    const scenarioInfo = SCENARIO_INFO[scenario];
    document.getElementById("scenarioInfoTitle").textContent = scenarioInfo?.title ?? "";
    document.getElementById("scenarioInfoBody").textContent = collapseInfoText(scenarioInfo?.body ?? "");

    const section = document.getElementById("rendererInfoSection");
    const rendererInfo = RENDERER_INFO[renderer];
    const details = rendererInfo?.scenarios[scenario];
    section.hidden = !details;
    if (!details) {
        return;
    }
    document.getElementById("rendererInfoTitle").textContent = rendererInfo.title;
    const points = document.getElementById("rendererInfoPoints");
    points.replaceChildren(...details.points.map((point) => {
        const item = document.createElement("li");
        item.textContent = collapseInfoText(point);
        return item;
    }));
    document.getElementById("rendererInfoCompare").textContent = collapseInfoText(details.compare);
}

// Add your JavaScript code here
console.log("JavaScript file is linked successfully.");

function mixDynamicTextId(value) {
    value ^= value >>> 16;
    value = Math.imul(value, 0x7feb352d);
    value ^= value >>> 15;
    value = Math.imul(value, 0x846ca68b);
    return (value ^ (value >>> 16)) >>> 0;
}

function encodeDynamicText(value) {
    let remaining = mixDynamicTextId(value);
    let text = "";
    for (let i = 0; i < DYNAMIC_TEXT_LENGTH; i++) {
        text = DYNAMIC_TEXT_ALPHABET[remaining % DYNAMIC_TEXT_ALPHABET.length] + text;
        remaining = Math.floor(remaining / DYNAMIC_TEXT_ALPHABET.length);
    }
    return text;
}

function createDynamicGridWorkload(sequence) {
    const texts = new Array(CELL_COUNT);
    const firstId = sequence * CELL_COUNT;
    for (let index = 0; index < CELL_COUNT; index++) {
        texts[index] = encodeDynamicText((firstId + index) >>> 0);
    }
    return texts;
}

// Render text
function getTargetCanvas(rendererName, fresh = false) {
    const contextType = rendererName === "babylonLite"
        ? "webgpu"
        : rendererName === "webgl" ? "webgl" : "2d";
    let canvas = targetCanvases.get(contextType);
    const currentCanvas = document.getElementById("myCanvas");
    if (fresh) {
        canvas = currentCanvas.cloneNode(false);
        targetCanvases.set(contextType, canvas);
    } else if (!canvas) {
        canvas = targetCanvases.size === 0 ? currentCanvas : currentCanvas.cloneNode(false);
        targetCanvases.set(contextType, canvas);
    }
    if (canvas !== currentCanvas) {
        currentCanvas.replaceWith(canvas);
    }
    return canvas;
}

function renderGridWithPutImage(cellTexts) {
    let index = 0;
    for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 28; j++) {
            putImageGlyphRenderer.render(cellTexts[index++], i * 80, j * 20);
        }
    }
}

function renderGridWithDrawImage(cellTexts) {
    let index = 0;
    for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 28; j++) {
            drawImageGlyphRenderer.render(cellTexts[index++], i * 80, j * 20);
        }
    }
}

function renderGridWithAtlasDrawImage(cellTexts) {
    let index = 0;
    for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 28; j++) {
            atlasDrawImageGlyphRenderer.render(cellTexts[index++], i * 80, j * 20);
        }
    }
}

function renderGridWithOpenType(cellTexts) {
    let index = 0;
    for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 28; j++) {
            openTypeGlyphRenderer.render(cellTexts[index++], i * 80, j * 20);
        }
    }
}

async function renderGridInParallel(cellTexts) {
    await parallelGridRenderer.renderGrid(cellTexts);
}

async function renderGridWithWebGL(cellTexts) {
    webglGridRenderer.renderGrid(cellTexts);
}

function renderZoomGridWithWebGL(fontSize) {
    webglGridRenderer.renderZoomGrid(fontSize, ZOOM_CHARACTER);
}

function updateLocalizedCellWithWebGL(index, varyLength) {
    webglGridRenderer.updateLocalizedCell(index, varyLength);
}

async function renderGridWithBabylon(cellTexts) {
    babylonGridRenderer.renderGrid(cellTexts);
}

async function renderGridWithBabylonLite(cellTexts) {
    babylonLiteGridRenderer.renderGrid(cellTexts);
}

function renderZoomGridWithBabylonLite(fontSize) {
    babylonLiteGridRenderer.renderZoomGrid(fontSize);
}

function updateLocalizedCellWithBabylonLite(index, varyLength) {
    babylonLiteGridRenderer.updateLocalizedCell(index, varyLength);
}

function getFont(fontSize) {
    return `${fontSize}px OpenSans, monospace`;
}

function initFillTextRenderer(canvas, fontSize = DEFAULT_FONT_SIZE) {
    fillTextCtx = canvas.getContext("2d");
    fillTextCtx.font = getFont(fontSize);
    fillTextCtx.fillStyle = "black";
}

function clearFillTextRenderer() {
    clearCanvas(fillTextCtx.canvas);
}

function renderGridWithFillText(cellTexts) {
    fillTextCtx.font = FILL_TEXT_FONT;
    fillTextCtx.fillStyle = "black";
    let index = 0;
    for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 28; j++) {
            fillTextCtx.fillText(cellTexts[index++], i * 80, j * 20 + 12);
        }
    }
}

function renderZoomGridWithFillText(fontSize) {
    const scale = fontSize / DEFAULT_FONT_SIZE;
    fillTextCtx.font = getFont(fontSize);
    fillTextCtx.fillStyle = "black";
    for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 28; j++) {
            fillTextCtx.fillText(
                `${ZOOM_CHARACTER}: ${i}_${j}`,
                i * 80 * scale,
                (j * 20 + 12) * scale,
            );
        }
    }
}

function nextLocalizedCharacter(char) {
    return LOCALIZED_CHARACTERS[(LOCALIZED_CHARACTERS.indexOf(char) + 1) % LOCALIZED_CHARACTERS.length];
}

function drawLocalizedFillTextCell(index) {
    const column = index % COLUMNS;
    const row = Math.floor(index / COLUMNS);
    fillTextCtx.fillText(
        localizedFillTextCells[index],
        column * COLUMN_WIDTH,
        row * ROW_HEIGHT + TEXT_BASELINE,
    );
}

function prepareLocalizedFillTextGrid() {
    clearFillTextRenderer();
    fillTextCtx.font = FILL_TEXT_FONT;
    fillTextCtx.fillStyle = "black";
    localizedFillTextExpanded.fill(false);
    localizedFillTextDirty.fill(false);
    localizedFillTextDirtyList.length = 0;
    localizedFillTextDrawScheduled = false;
    let index = 0;
    for (let row = 0; row < ROWS; row++) {
        for (let column = 0; column < COLUMNS; column++) {
            localizedFillTextCells[index] = `${LOCALIZED_CHARACTERS[0]}: ${column}_${row}`;
            drawLocalizedFillTextCell(index);
            index++;
        }
    }
}

// A cell update marks the cell dirty and does not draw. The sweep scenarios let a
// burst of edits collapse into one redraw of the distinct dirty cells; the
// single-cell scenario presents after every edit, because 840 sequential user
// edits happen across 840 frames, not within one.
const localizedFillTextDirty = new Array(CELL_COUNT).fill(false);
const localizedFillTextDirtyList = [];
let localizedFillTextDrawScheduled = false;

function drawDirtyLocalizedFillTextCells() {
    localizedFillTextDrawScheduled = false;
    for (const index of localizedFillTextDirtyList) {
        localizedFillTextDirty[index] = false;
        const column = index % COLUMNS;
        const row = Math.floor(index / COLUMNS);
        fillTextCtx.clearRect(column * COLUMN_WIDTH, row * ROW_HEIGHT, COLUMN_WIDTH, ROW_HEIGHT);
        drawLocalizedFillTextCell(index);
    }
    localizedFillTextDirtyList.length = 0;
}

function scheduleLocalizedFillTextDraw() {
    if (localizedFillTextDrawScheduled) {
        return;
    }
    localizedFillTextDrawScheduled = true;
    queueMicrotask(() => {
        if (localizedFillTextDrawScheduled) {
            drawDirtyLocalizedFillTextCells();
        }
    });
}

function updateLocalizedFillTextCell(index, varyLength) {
    const current = localizedFillTextCells[index];
    let next = `${nextLocalizedCharacter(current[0])}${current.slice(1)}`;
    if (varyLength) {
        const expanded = !localizedFillTextExpanded[index];
        localizedFillTextExpanded[index] = expanded;
        next = expanded ? `${next}${LENGTH_SUFFIX}` : next.slice(0, -1);
    }
    localizedFillTextCells[index] = next;
    if (!localizedFillTextDirty[index]) {
        localizedFillTextDirty[index] = true;
        localizedFillTextDirtyList.push(index);
    }
    scheduleLocalizedFillTextDraw();
}

function yieldToNextFrame() {
    return new Promise((resolve) => requestAnimationFrame(resolve));
}

function clearCanvas(canvas) {
    canvas.width = canvas.width;
}

async function measureRenderTime(clearFunction, renderFunction, stepValue) {
    await yieldToNextFrame();
    const startRender = performance.now();
    clearFunction();
    await renderFunction(stepValue);
    const endRender = performance.now();

    await yieldToNextFrame();
    return endRender - startRender;
}

function updateAverageTimes(glyphRenderTimes, fillTextRenderTimes, iteration, totalIterations) {
    const glyphText = glyphRenderTimes.length
        ? `${(glyphRenderTimes.reduce((a, b) => a + b, 0) / glyphRenderTimes.length).toFixed(2)} ms`
        : "Pending";
    const fillText = fillTextRenderTimes.length
        ? `${(fillTextRenderTimes.reduce((a, b) => a + b, 0) / fillTextRenderTimes.length).toFixed(2)} ms`
        : "Pending";

    const currentIterationElem = document.getElementById("currentIteration");
    if (currentIterationElem) {
        currentIterationElem.textContent = `${iteration} / ${totalIterations}`;
        updateAverageTimesText(glyphText, fillText);
    }
}

function updateAverageTimesText(glyphRenderText, fillTextRenderText, iteration, totalIterations) {
    const glyphRenderTimeElem = document.getElementById("glyphRenderTime");
    const fillTextRenderTimeElem = document.getElementById("fillTextRenderTime");

    if (glyphRenderTimeElem && fillTextRenderTimeElem) {
        glyphRenderTimeElem.textContent = glyphRenderText;
        fillTextRenderTimeElem.textContent = fillTextRenderText;
    }
}

function formatBytes(bytes) {
    if (bytes < 1024) {
        return `${Math.round(bytes)} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KiB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function updateGpuMemoryUsage(selectedTest, trackingEnabled) {
    const gpuMemoryElem = document.getElementById("gpuMemoryUsage");
    if (!trackingEnabled) {
        gpuMemoryElem.textContent = "Disabled";
        return;
    }

    let estimatedBytes;
    if (selectedTest === "webgl") {
        estimatedBytes = webglGridRenderer.getEstimatedGpuBytes();
    } else if (selectedTest === "babylonLite") {
        estimatedBytes = babylonLiteGridRenderer.getEstimatedGpuBytes();
    } else {
        gpuMemoryElem.textContent = "N/A";
        return;
    }
    gpuMemoryElem.textContent = estimatedBytes === undefined ? "Measuring..." : formatBytes(estimatedBytes);
}

function getUploadedGpuBytes(selectedTest) {
    if (selectedTest === "webgl") {
        return webglGridRenderer.getUploadedGpuBytes();
    }
    if (selectedTest === "babylonLite") {
        return babylonLiteGridRenderer.getUploadedGpuBytes();
    }
    return undefined;
}

function updateGpuUploadUsage(selectedTest, trackingEnabled, averageBytes) {
    const gpuUploadElem = document.getElementById("gpuUploadPerFrame");
    if (selectedTest !== "webgl" && selectedTest !== "babylonLite") {
        gpuUploadElem.textContent = "N/A";
    } else if (!trackingEnabled) {
        gpuUploadElem.textContent = "Disabled";
    } else if (averageBytes === undefined) {
        gpuUploadElem.textContent = "Measuring...";
    } else {
        gpuUploadElem.textContent = formatBytes(averageBytes);
    }
}

let abortController = new AbortController();

function getPositiveNumber(inputId, fallback) {
    const input = document.getElementById(inputId);
    const value = Number.parseFloat(input.value);
    return Number.isFinite(value) && value > 0 ? value : fallback;
}

function getZoomFontSize(iteration, iterations, baseFontSize, maxZoom) {
    const zoom = iterations === 1
        ? maxZoom
        : 1 + (maxZoom - 1) * iteration / (iterations - 1);
    return Math.max(1, Math.round(baseFontSize * zoom));
}

// The driver owns the update loop so it controls update timing; it hands the
// renderer one cell at a time. GPU renderers coalesce their own draw onto the
// microtask queue, so a burst of updates collapses into a single frame. The
// await in measureRenderTime drains that draw before the end timestamp is taken.
function sweepLocalizedCells(updateCell, varyLength) {
    for (let index = 0; index < CELL_COUNT; index++) {
        updateCell(index, varyLength);
    }
}

// Models a user making CELL_COUNT edits to one cell over time. Each edit is its own
// frame, so the driver drains the microtask queue between edits and lets each
// renderer's own coalesced draw fire, exactly as it would between two keystrokes.
// Coalescing all 840 edits into one frame would instead charge the renderers for
// wildly different amounts of work.
async function hammerSingleCell(updateCell) {
    for (let i = 0; i < CELL_COUNT; i++) {
        updateCell(SINGLE_CELL_INDEX, false);
        await Promise.resolve();
    }
}

async function renderTests(iterations, { preview = false } = {}) {
    abortController = new AbortController();
    const signal = abortController.signal;

    const selectedTest = document.querySelector('input[name="renderer"]:checked').value;
    const scenario = document.getElementById("scenarioSelect").value;
    const isZoomScenario = scenario === ZOOM_SCENARIO;
    const isLocalizedScenario = isLocalizedScenarioValue(scenario);
    const varyCellLength = scenario === LOCALIZED_VARIABLE_SCENARIO;
    const isSingleCellScenario = scenario === SINGLE_CELL_SCENARIO;
    if (isZoomScenario && !ZOOM_RENDERERS.has(selectedTest)) {
        throw new Error(`Renderer ${selectedTest} does not support the high-quality zoom scenario`);
    }
    if (isLocalizedScenario && !LOCALIZED_RENDERERS.has(selectedTest)) {
        throw new Error(`Renderer ${selectedTest} does not support the localized cell updates scenario`);
    }

    const baseFontSize = isZoomScenario
        ? getPositiveNumber("baseFontSizeInput", DEFAULT_FONT_SIZE)
        : DEFAULT_FONT_SIZE;
    const maxZoom = isZoomScenario ? getPositiveNumber("maxZoomInput", 8) : 1;
    const trackGpuMemory = document.getElementById("gpuMemoryTracking").checked;
    const useFreshWebGlContext = isZoomScenario && selectedTest === "webgl";
    if (useFreshWebGlContext) {
        webglGridRenderer.dispose();
    }
    const canvas = getTargetCanvas(selectedTest, useFreshWebGlContext);
    const fillTextCanvas = document.getElementById("fillTextCanvas");

    await document.fonts.load(getFont(baseFontSize));
    initFillTextRenderer(fillTextCanvas, baseFontSize);
    updateGpuMemoryUsage(selectedTest, trackGpuMemory);
    updateGpuUploadUsage(selectedTest, trackGpuMemory);

    if (selectedTest !== "babylonLite" && selectedTest !== "webgl") {
        putImageGlyphRenderer.init(canvas, FILL_TEXT_FONT, "black");
        drawImageGlyphRenderer.init(canvas, FILL_TEXT_FONT, "black");
        await atlasDrawImageGlyphRenderer.init(canvas, FILL_TEXT_FONT, "black");
        await openTypeGlyphRenderer.init(canvas, './OpenSans-Regular.ttf', 10, "black");
        parallelGridRenderer.init(canvas);
    }

    let glyphRenderTimes = [];
    let fillTextRenderTimes = [];

    // select render test function based on the selected radio button
    let renderFunction = undefined;
    if (isZoomScenario) {
        renderFunction = selectedTest === "webgl"
            ? renderZoomGridWithWebGL
            : renderZoomGridWithBabylonLite;
    } else if (isLocalizedScenario) {
        renderFunction = selectedTest === "webgl"
            ? updateLocalizedCellWithWebGL
            : updateLocalizedCellWithBabylonLite;
    } else {
        switch(selectedTest) {
            case "putImage":
                renderFunction = renderGridWithPutImage;
                break;
            case "drawImage":
                renderFunction = renderGridWithDrawImage;
                break;
            case "atlasDrawImage":
                renderFunction = renderGridWithAtlasDrawImage;
                break;
            case "openType":
                renderFunction = renderGridWithOpenType;
                break;
            case "parallel":
                renderFunction = renderGridInParallel;
                break;
            case "webgl":
                renderFunction = renderGridWithWebGL;
                break;
            case "babylon":
                renderFunction = renderGridWithBabylon;
                break;
            case "babylonLite":
                renderFunction = renderGridWithBabylonLite;
                break;
            default:
                throw new Error("Invalid test selected");
        }
    }

    if (selectedTest === "webgl") {
        webglGridRenderer.init(canvas, { trackGpuMemory, baseFontSize });
        if (isLocalizedScenario) {
            webglGridRenderer.prepareLocalizedGrid();
        }
    } else if (selectedTest === "babylon") {
        updateAverageTimesText("Loading babylon.js", "Loading babylon.js");
        await babylonGridRenderer.init(canvas, FILL_TEXT_FONT, "black");
    } else if (selectedTest === "babylonLite") {
        updateAverageTimesText("Loading Babylon Lite", "Loading Babylon Lite");
        await babylonLiteGridRenderer.init(
            canvas,
            "./OpenSans-Regular.ttf",
            10,
            "black",
            { trackGpuMemory },
        );
        if (isZoomScenario) {
            babylonLiteGridRenderer.prepareZoomGrid();
        } else if (isLocalizedScenario) {
            babylonLiteGridRenderer.prepareLocalizedGrid();
        } else {
            babylonLiteGridRenderer.prepareDynamicGrid();
        }
    }

    if (signal.aborted) {
        updateAverageTimesText("Aborted", "Aborted");
        return;
    }

    const clearFunction = selectedTest === "babylonLite" || selectedTest === "webgl"
        ? () => {}
        : () => clearCanvas(canvas);
    const fillTextRenderFunction = isZoomScenario
        ? renderZoomGridWithFillText
        : isLocalizedScenario
            ? isSingleCellScenario
                ? () => hammerSingleCell(updateLocalizedFillTextCell)
                : () => sweepLocalizedCells(updateLocalizedFillTextCell, varyCellLength)
            : renderGridWithFillText;
    const glyphRenderFunction = isLocalizedScenario
        ? isSingleCellScenario
            ? () => hammerSingleCell(renderFunction)
            : () => sweepLocalizedCells(renderFunction, varyCellLength)
        : renderFunction;
    const fillTextClearFunction = isLocalizedScenario ? () => {} : clearFillTextRenderer;
    const warmupIterations = preview ? 0 : WARMUP_ITERATIONS;
    const dynamicWorkloads = !isZoomScenario && !isLocalizedScenario
        ? Array.from(
            { length: warmupIterations + iterations },
            (_, sequence) => createDynamicGridWorkload(sequence),
        )
        : undefined;
    const getStepValue = (iteration, warmup = false) => {
        if (isZoomScenario) {
            return preview || warmup
                ? baseFontSize
                : getZoomFontSize(iteration, iterations, baseFontSize, maxZoom);
        }
        if (isLocalizedScenario) {
            return undefined;
        }
        const workloadIndex = warmup ? iteration : warmupIterations + iteration;
        return dynamicWorkloads[workloadIndex];
    };

    if (isLocalizedScenario) {
        prepareLocalizedFillTextGrid();
    }

    // warmup iterations
    if (warmupIterations > 0) {
        updateAverageTimesText("Warmup", "Warmup");
    }
    for (let i = 0; i < warmupIterations; i++) {
        if (signal.aborted) {
            updateAverageTimesText("Aborted", "Aborted");
            return;
        }
        const stepValue = getStepValue(i, true);
        await measureRenderTime(fillTextClearFunction, fillTextRenderFunction, stepValue);
        await measureRenderTime(clearFunction, glyphRenderFunction, stepValue);
    }
    if (isLocalizedScenario && warmupIterations > 0) {
        if (selectedTest === "webgl") {
            webglGridRenderer.prepareLocalizedGrid();
        } else {
            babylonLiteGridRenderer.prepareLocalizedGrid();
        }
        prepareLocalizedFillTextGrid();
    }
    updateGpuMemoryUsage(selectedTest, trackGpuMemory);

    const uploadStart = getUploadedGpuBytes(selectedTest);
    for (let i = 0; i < iterations; i++) {
        if (signal.aborted) {
            updateAverageTimesText("Aborted", "Aborted");
            return;
        }
        const stepValue = getStepValue(i);
        const fillTextRenderTime = await measureRenderTime(
            fillTextClearFunction,
            fillTextRenderFunction,
            stepValue,
        );
        fillTextRenderTimes.push(fillTextRenderTime);
        const glyphRenderTime = await measureRenderTime(clearFunction, glyphRenderFunction, stepValue);
        glyphRenderTimes.push(glyphRenderTime);
        updateGpuMemoryUsage(selectedTest, trackGpuMemory);
        const uploadedBytes = getUploadedGpuBytes(selectedTest);
        const averageUpload = uploadStart === undefined || uploadedBytes === undefined
            ? undefined
            : (uploadedBytes - uploadStart) / (i + 1);
        updateGpuUploadUsage(selectedTest, trackGpuMemory, averageUpload);
        updateAverageTimes(glyphRenderTimes, fillTextRenderTimes, i + 1, iterations);
    }

    console.log("done");
}

window.addEventListener('load', function() {
    const iterationsInput = document.getElementById("iterationsInput");
    const scenarioSelect = document.getElementById("scenarioSelect");
    const baseFontSizeInput = document.getElementById("baseFontSizeInput");
    const maxZoomInput = document.getElementById("maxZoomInput");
    const iterationsLabel = document.getElementById("iterationsLabel");
    const gpuMemoryTracking = document.getElementById("gpuMemoryTracking");
    const savedGpuMemoryTracking = sessionStorage.getItem(GPU_MEMORY_TRACKING_KEY);
    if (savedGpuMemoryTracking !== null) {
        gpuMemoryTracking.checked = savedGpuMemoryTracking === "true";
    }
    gpuMemoryTracking.addEventListener("change", () => {
        sessionStorage.setItem(GPU_MEMORY_TRACKING_KEY, String(gpuMemoryTracking.checked));
        location.reload();
    });
    renderTests(1, { preview: true });

    const rerenderButton = document.getElementById("rerenderButton");
    rerenderButton.addEventListener("click", () => {
        abortController.abort();
        const iterations = parseInt(iterationsInput.value, 10) || 50;
        renderTests(iterations);
    });

    const rendererInputs = Array.from(document.querySelectorAll('input[name="renderer"]'));
    const updateSelectedRenderer = (value) => {
        document.getElementById('selectedRenderer').textContent = value;
        updateInfoPanel();
    };
    const updateScenarioControls = () => {
        const isZoomScenario = scenarioSelect.value === ZOOM_SCENARIO;
        const isLocalizedScenario = scenarioSelect.value === LOCALIZED_SCENARIO;
        baseFontSizeInput.disabled = !isZoomScenario;
        maxZoomInput.disabled = !isZoomScenario;
        iterationsLabel.textContent = isLocalizedScenario ? "Sweeps:" : "#:";
        for (const input of rendererInputs) {
            input.disabled = (isZoomScenario && !ZOOM_RENDERERS.has(input.value))
                || (isLocalizedScenario && !LOCALIZED_RENDERERS.has(input.value));
        }
        const selectedInput = document.querySelector('input[name="renderer"]:checked');
        if (selectedInput.disabled) {
            const webGlInput = document.querySelector('input[name="renderer"][value="webgl"]');
            webGlInput.checked = true;
            updateSelectedRenderer(webGlInput.value);
        }
        updateInfoPanel();
    };

    scenarioSelect.addEventListener("change", () => {
        abortController.abort();
        updateScenarioControls();
        renderTests(1, { preview: true });
    });
    baseFontSizeInput.addEventListener("input", () => {
        abortController.abort();
        renderTests(1, { preview: true });
    });
    maxZoomInput.addEventListener("input", () => {
        abortController.abort();
        renderTests(1, { preview: true });
    });
    rendererInputs.forEach((input) => {
        input.addEventListener('change', (event) => {
            abortController.abort();
            updateSelectedRenderer(event.target.value);
            renderTests(1, { preview: true });
        });
    });
    updateScenarioControls();
});
