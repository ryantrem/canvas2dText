import Text from "https://esm.sh/gl-text@1.4.0";
import { trackWebGlAllocations } from "./gpuMemoryTracker.js";


let glText;
let gl;
let gpuMemoryTracker;
const DEFAULT_FONT_SIZE = 10;
const SUPPORTED_CHARACTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,!? _:";
const LOCALIZED_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const COLUMNS = 30;
const ROWS = 28;
const COLUMN_WIDTH = 80;
const ROW_HEIGHT = 20;

const localizedCells = new Array(COLUMNS * ROWS);
const localizedExpanded = new Array(COLUMNS * ROWS).fill(false);
const LENGTH_SUFFIX = "0";
const localizedPositions = new Array(COLUMNS * ROWS);
let localizedDrawScheduled = false;

function getFont(fontSize) {
    return `${fontSize}px OpenSans, monospace`;
}

function init(canvas, options = {}) {
    const nextGl = canvas.getContext('webgl');
    if (!nextGl) {
        throw new Error("WebGL text renderer requires WebGL");
    }
    if (glText && nextGl === gl) {
        return;
    }
    gl = nextGl;
    gpuMemoryTracker = options.trackGpuMemory ? trackWebGlAllocations(gl) : undefined;
    glText = new Text(gl);

    glText.update({
        text: SUPPORTED_CHARACTERS,
        font: getFont(options.baseFontSize ?? DEFAULT_FONT_SIZE),
        kerning: false
    });
}

function renderGrid(cellTexts) {
    clearCanvas(gl);

    const positions = [];
    const cells = [];

    for (let i = 0; i < COLUMNS; i++) {
        for (let j = 0; j < ROWS; j++) {
            cells.push(cellTexts[i * ROWS + (ROWS - 1 - j)]);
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
    if (!glText) {
        return;
    }
    glText.regl.destroy();
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    glText = undefined;
    gl = undefined;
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