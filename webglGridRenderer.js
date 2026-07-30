import Text from "https://esm.sh/gl-text@1.4.0";
import { trackWebGlAllocations } from "./gpuMemoryTracker.js";


let glText;
let gl;
let gpuMemoryTracker;
const DEFAULT_FONT_SIZE = 10;
const SUPPORTED_CHARACTERS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,!? _:";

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

function renderGrid(char) {
    clearCanvas(gl);

    const positions = [];
    const cells = [];

    for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 28; j++) {
            cells.push(`${char}: ${i}_${27-j}`);
            positions.push([i * 80, j * 20]);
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

function renderZoomGrid(fontSize, char = "A") {
    clearCanvas(gl);

    const scale = fontSize / DEFAULT_FONT_SIZE;
    const positions = [];
    const cells = [];
    for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 28; j++) {
            cells.push(`${char}: ${i}_${j}`);
            positions.push([
                i * 80 * scale,
                gl.drawingBufferHeight - (j + 1) * 20 * scale,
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

export default { init, renderGrid, renderZoomGrid, getEstimatedGpuBytes, dispose };