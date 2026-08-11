import * as lite from "../dist/bundle.js";

const trace = globalThis.__babylonLiteTrace = {
    enabled: false,
    updateDefaultTextDataMs: [],
    updateTextDataMs: [],
    renderFrameMs: [],
    glyphCounts: [],
    reset() {
        this.updateDefaultTextDataMs.length = 0;
        this.updateTextDataMs.length = 0;
        this.renderFrameMs.length = 0;
        this.glyphCounts.length = 0;
    },
};

export const createDefaultTextData = lite.createDefaultTextData;
export const createEngine = lite.createEngine;
export const createTextLayer = lite.createTextLayer;
export const createTextRenderer = lite.createTextRenderer;
export const loadFont = lite.loadFont;
export const registerTextRenderer = lite.registerTextRenderer;

export function updateDefaultTextData(data, text, textColor) {
    const start = performance.now();
    lite.updateDefaultTextData(data, text, textColor);
    if (trace.enabled) {
        trace.updateDefaultTextDataMs.push(performance.now() - start);
    }
}

export function updateTextData(data, update) {
    const start = performance.now();
    lite.updateTextData(data, update);
    if (trace.enabled) {
        trace.updateTextDataMs.push(performance.now() - start);
        trace.glyphCounts.push(update.run?.glyphs.length ?? 0);
    }
}

export function renderFrame(engine, delta) {
    const start = performance.now();
    lite.renderFrame(engine, delta);
    if (trace.enabled) {
        trace.renderFrameMs.push(performance.now() - start);
    }
}