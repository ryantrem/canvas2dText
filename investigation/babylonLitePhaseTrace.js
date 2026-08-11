import * as lite from "../dist/bundle.js";
import { extractGlyphCurves } from "../node_modules/@babylonjs/lite/lib/text/glyph-extraction.js";
import { updateGlyphStorage } from "../node_modules/@babylonjs/lite/lib/text/glyph-storage.js";
import { layoutText } from "../node_modules/@babylonjs/lite/lib/text/layout.js";
import { updateTextData as updateTextDataInternal } from "../node_modules/@babylonjs/lite/lib/text/text-data.js";

const trace = globalThis.__babylonLitePhaseTrace = {
    enabled: false,
    layoutMs: [],
    collectGlyphIdsMs: [],
    extractGlyphCurvesMs: [],
    updateGlyphStorageMs: [],
    firstPackMs: [],
    secondPackMs: [],
    renderFrameMs: [],
    reset() {
        for (const value of Object.values(this)) {
            if (Array.isArray(value)) {
                value.length = 0;
            }
        }
    },
};

export const createDefaultTextData = lite.createDefaultTextData;
export const createEngine = lite.createEngine;
export const createTextLayer = lite.createTextLayer;
export const createTextRenderer = lite.createTextRenderer;
export const loadFont = lite.loadFont;
export const registerTextRenderer = lite.registerTextRenderer;

export function updateDefaultTextData(data, text, textColor) {
    let start = performance.now();
    const laid = layoutText(data._font, text, data._fontSizePx, data._options);
    const layoutEnd = performance.now();

    const innerCurves = new Map();
    const ids = new Set();
    for (const glyph of laid.glyphs) {
        ids.add(glyph.glyphId);
    }
    const collectEnd = performance.now();

    extractGlyphCurves(data._font, ids, innerCurves);
    const extractEnd = performance.now();
    updateGlyphStorage(data._storage, data._curveSetId, innerCurves);
    const storageEnd = performance.now();

    const previousRun = data.runs[0];
    const newRun = {
        curveSet: data._curveSetId,
        glyphs: laid.glyphs,
        pixelsPerFontUnit: laid.pixelsPerFontUnit,
        defaultColor: textColor ?? previousRun.defaultColor,
    };
    updateTextDataInternal(data, { update: "replaceRun", previous: previousRun, run: newRun });
    const packEnd = performance.now();
    Object.assign(data, { width: laid.width, height: laid.height });

    if (trace.enabled) {
        trace.layoutMs.push(layoutEnd - start);
        trace.collectGlyphIdsMs.push(collectEnd - layoutEnd);
        trace.extractGlyphCurvesMs.push(extractEnd - collectEnd);
        trace.updateGlyphStorageMs.push(storageEnd - extractEnd);
        trace.firstPackMs.push(packEnd - storageEnd);
    }
}


export function updateTextData(data, update) {
    const start = performance.now();
    updateTextDataInternal(data, update);
    if (trace.enabled) {
        trace.secondPackMs.push(performance.now() - start);
    }
}

export function renderFrame(engine, delta) {
    const start = performance.now();
    lite.renderFrame(engine, delta);
    if (trace.enabled) {
        trace.renderFrameMs.push(performance.now() - start);
    }
}