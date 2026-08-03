import Text from "https://esm.sh/gl-text@1.4.0";
import { trackWebGlAllocations } from "./gpuMemoryTracker.js";
import { COLUMNS, ROWS, COLUMN_WIDTH, ROW_HEIGHT } from "./canvasGrid.js";


// One entry per canvas tile. gl-text binds its buffers and glyph atlas to a single
// WebGL context, so tiles cannot share an instance: an NxN split means N^2 contexts
// and N^2 atlases. Only the dynamic scenario tiles; every other scenario runs with a
// single entry, which is exactly the pre-tiling arrangement.
let tileRenderers = [];
let gpuMemoryTracker;
const DEFAULT_FONT_SIZE = 10;
const SUPPORTED_CHARACTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,!? _:";
const LOCALIZED_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

const localizedCells = new Array(COLUMNS * ROWS);
const localizedExpanded = new Array(COLUMNS * ROWS).fill(false);
const LENGTH_SUFFIX = "0";
const localizedPositions = new Array(COLUMNS * ROWS);
let localizedDrawScheduled = false;

function getFont(fontSize) {
    return `${fontSize}px OpenSans, monospace`;
}

// The scenarios that were never tiled keep addressing a single renderer.
function primary() {
    const entry = tileRenderers[0];
    if (!entry) {
        throw new Error("WebGL text renderer is not initialized");
    }
    return entry;
}

function init(canvases, options = {}) {
    const tiles = options.tiles;
    if (!Array.isArray(canvases) || canvases.length !== tiles.length) {
        throw new Error("WebGL text renderer needs one canvas per tile");
    }
    // Reuse the existing contexts when the same canvases come back, so repeated runs
    // do not leak contexts or rebuild atlases.
    if (tileRenderers.length === canvases.length
        && tileRenderers.every((entry, i) => entry.gl.canvas === canvases[i])) {
        return;
    }
    dispose();

    // Allocation tracking wraps every tile's context so the reported total covers the
    // whole split, not just the first canvas.
    const trackers = [];
    tileRenderers = canvases.map((canvas, i) => {
        const gl = canvas.getContext("webgl");
        if (!gl) {
            throw new Error("WebGL text renderer requires WebGL");
        }
        if (options.trackGpuMemory) {
            trackers.push(trackWebGlAllocations(gl));
        }
        const glText = new Text(gl);
        glText.update({
            text: SUPPORTED_CHARACTERS,
            font: getFont(options.baseFontSize ?? DEFAULT_FONT_SIZE),
            kerning: false
        });
        return { gl, glText, tile: tiles[i] };
    });
    gpuMemoryTracker = trackers.length > 0 ? combineTrackers(trackers) : undefined;
}

function combineTrackers(trackers) {
    const sum = (read) => trackers.reduce((total, tracker) => {
        const value = read(tracker);
        return value === undefined ? total : total + value;
    }, 0);
    return {
        getEstimatedBytes: () => sum((tracker) => tracker.getEstimatedBytes()),
        getUploadedBytes: () => sum((tracker) => tracker.getUploadedBytes()),
    };
}

function renderGrid(char) {
    for (const { gl, glText, tile } of tileRenderers) {
        clearCanvas(gl);

        const positions = [];
        const cells = [];
        // Positions are tile-local, and gl-text's origin is the bottom-left of its own
        // canvas, so the row flip uses this tile's row count rather than the grid's.
        for (let i = 0; i < tile.columnCount; i++) {
            for (let j = 0; j < tile.rowCount; j++) {
                const column = tile.column0 + i;
                // `j` counts up from the tile's bottom edge; the cell label counts
                // down from the grid's top edge.
                const row = tile.row0 + (tile.rowCount - 1 - j);
                cells.push(`${char}: ${column}_${row}`);
                positions.push([i * COLUMN_WIDTH, j * ROW_HEIGHT]);
            }
        }

        glText.update({
            position: positions,
            text: cells,
            font: getFont(DEFAULT_FONT_SIZE),
            kerning: false,
        });

        glText.render();
    }
}

function nextLocalizedCharacter(char) {
    return LOCALIZED_CHARACTERS[(LOCALIZED_CHARACTERS.indexOf(char) + 1) % LOCALIZED_CHARACTERS.length];
}

function prepareLocalizedGrid() {
    let index = 0;
    localizedExpanded.fill(false);
    for (let row = 0; row < ROWS; row++) {
        for (let column = 0; column < COLUMNS; column++) {
            localizedCells[index] = `${LOCALIZED_CHARACTERS[0]}: ${column}_${row}`;
            localizedPositions[index] = [column * COLUMN_WIDTH, (ROWS - 1 - row) * ROW_HEIGHT];
            index++;
        }
    }
    drawLocalizedGrid();
}

function drawLocalizedGrid() {
    localizedDrawScheduled = false;
    const { gl, glText } = primary();
    // gl-text has one Text and one draw path here. Its normal update flattens the
    // stable cell/position arrays again, intentionally uploading the whole grid
    // even though only a few cells changed.
    glText.update({
        position: localizedPositions,
        text: localizedCells,
        font: getFont(DEFAULT_FONT_SIZE),
        kerning: false,
    });
    clearCanvas(gl);
    glText.render();
}

// Callers apply cell updates and never ask for a draw. Coalescing on the
// microtask queue collapses a burst of updates into a single draw once the
// caller's synchronous work finishes, which is how an application batches
// edits into one frame.
function scheduleLocalizedDraw() {
    if (localizedDrawScheduled) {
        return;
    }
    localizedDrawScheduled = true;
    queueMicrotask(() => {
        if (localizedDrawScheduled) {
            drawLocalizedGrid();
        }
    });
}

function updateLocalizedCell(index, varyLength = false) {
    if (index < 0 || index >= COLUMNS * ROWS) {
        throw new Error("Localized cell index is outside the grid");
    }
    const current = localizedCells[index];
    let next = `${nextLocalizedCharacter(current[0])}${current.slice(1)}`;
    if (varyLength) {
        const expanded = !localizedExpanded[index];
        localizedExpanded[index] = expanded;
        next = expanded ? `${next}${LENGTH_SUFFIX}` : next.slice(0, -1);
    }
    localizedCells[index] = next;
    scheduleLocalizedDraw();
}

function renderZoomGrid(fontSize, char = "A") {
    const { gl, glText } = primary();
    clearCanvas(gl);

    const scale = fontSize / DEFAULT_FONT_SIZE;
    const positions = [];
    const cells = [];
    for (let i = 0; i < COLUMNS; i++) {
        for (let j = 0; j < ROWS; j++) {
            cells.push(`${char}: ${i}_${j}`);
            positions.push([
                i * COLUMN_WIDTH * scale,
                gl.drawingBufferHeight - (j + 1) * ROW_HEIGHT * scale,
            ]);
        }
    }

    // gl-text keys atlases by the effective CSS font. Each new pixel size therefore
    // rasterizes and uploads an appropriately resolved atlas instead of stretching 10px.
    glText.update({
        position: positions,
        text: cells,
        font: getFont(fontSize),
        kerning: false,
    });
    glText.render();
}

function clearCanvas(gl) {
    // Set the clear color to black, fully opaque
    gl.clearColor(1.0, 1.0, 1.0, 1.0);
    // Clear the color buffer with specified clear color
    gl.clear(gl.COLOR_BUFFER_BIT);
}

function getEstimatedGpuBytes() {
    return gpuMemoryTracker?.getEstimatedBytes();
}

function getUploadedGpuBytes() {
    return gpuMemoryTracker?.getUploadedBytes();
}

function dispose() {
    for (const { gl, glText } of tileRenderers) {
        glText.regl.destroy();
        gl.getExtension("WEBGL_lose_context")?.loseContext();
    }
    tileRenderers = [];
    gpuMemoryTracker = undefined;
}

export default {
    init,
    renderGrid,
    prepareLocalizedGrid,
    updateLocalizedCell,
    renderZoomGrid,
    getEstimatedGpuBytes,
    getUploadedGpuBytes,
    dispose,
};