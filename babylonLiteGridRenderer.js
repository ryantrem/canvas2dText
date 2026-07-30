// Render the grid with Babylon Lite's standalone Slug TextRenderer.
// The published browser bundle includes TextShaper, glyph extraction, and the
// WebGPU renderer, so this demo does not need a package manager or bundler.

import { trackNextWebGpuDevice } from "./gpuMemoryTracker.js";

const BABYLON_LITE_URL = "https://cdn.jsdelivr.net/npm/@babylonjs/lite@1.11.0/dist/index.js";
const SUPPORTED_CHARACTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

const COLUMNS = 30;
const ROWS = 28;
const COLUMN_WIDTH = 80;
const ROW_HEIGHT = 20;
const TEXT_BASELINE = 12;
const ZOOM_CHARACTER = "A";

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
        cells[lineIndex] = { start, end: glyphs.length, column };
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

async function initialize(canvas, fontUrl, fontSize, color, options) {
    if (!navigator.gpu) {
        throw new Error("Babylon Lite Slug renderer requires WebGPU");
    }
    const lite = await import(BABYLON_LITE_URL);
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

function setGridCharacter(char) {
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

function prepareZoomGrid() {
    if (!state) {
        throw new Error("Babylon Lite Slug renderer is not initialized");
    }
    setGridCharacter(ZOOM_CHARACTER);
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

export default {
    init,
    renderGrid,
    prepareZoomGrid,
    renderZoomGrid,
    getEstimatedGpuBytes,
};
