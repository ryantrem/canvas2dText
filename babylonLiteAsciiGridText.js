import { extractGlyphCurves } from "./node_modules/@babylonjs/lite/lib/text/glyph-extraction.js";
import { updateGlyphStorage } from "./node_modules/@babylonjs/lite/lib/text/glyph-storage.js";
import { updateTextData } from "./node_modules/@babylonjs/lite/lib/text/text-data.js";
import {
    L as shapeText,
    p as UnicodeBuffer,
} from "./node_modules/@babylonjs/lite/lib/_chunks/vendor/text-shaper-CsjRQ393.js";

const TRANSPARENT_COLOR = [0, 0, 0, 0];

function hasOnlySimpleAscii(cellTexts) {
    for (const text of cellTexts) {
        let previousWasSpace = false;
        for (let index = 0; index < text.length; index++) {
            const code = text.charCodeAt(index);
            if (code === 0x20) {
                if (index === 0 || index === text.length - 1 || previousWasSpace) {
                    return false;
                }
                previousWasSpace = true;
                continue;
            }
            if (code < 0x21 || code > 0x7e) {
                return false;
            }
            previousWasSpace = false;
        }
    }
    return true;
}


export function updateAsciiGridTextData(data, cellTexts, textColor, grid) {
    if (data._options?.maxWidth !== undefined
        || (data._options?.align !== undefined && data._options.align !== "left")
        || !hasOnlySimpleAscii(cellTexts)) {
        return false;
    }

    const rawFont = data._font._font;
    const scale = rawFont.scaleForSize(data._fontSizePx);
    const letterSpacing = data._options?.letterSpacing ?? 0;
    const text = cellTexts.join("\n");
    const buffer = new UnicodeBuffer();
    buffer.addStr(text);
    const shaped = shapeText(rawFont, buffer);
    const targetGlyphCount = text.length - cellTexts.length + 1;
    const glyphs = new Array(targetGlyphCount);
    const glyphIds = new Set();

    let cellIndex = 0;
    let cellEnd = cellTexts[0].length;
    let cursorX = 0;
    let column = 0;
    let row = 0;
    let glyphCount = 0;
    let maxWidth = 0;
    for (const { info, position } of shaped) {
        while (cellIndex < cellTexts.length - 1 && info.cluster > cellEnd) {
            maxWidth = Math.max(maxWidth, cursorX);
            cellIndex++;
            cellEnd += cellTexts[cellIndex].length + 1;
            cursorX = 0;
            row++;
            if (row === grid.rowCount) {
                row = 0;
                column++;
            }
        }
        if (cellIndex < cellTexts.length - 1 && info.cluster === cellEnd) {
            maxWidth = Math.max(maxWidth, cursorX);
            cellIndex++;
            cellEnd += cellTexts[cellIndex].length + 1;
            cursorX = 0;
            row++;
            if (row === grid.rowCount) {
                row = 0;
                column++;
            }
            continue;
        }

        if (text.charCodeAt(info.cluster) !== 0x20) {
            glyphs[glyphCount++] = {
                glyphId: info.glyphId,
                x: column * grid.columnWidth + cursorX + position.xOffset * scale,
                y: -(row * grid.rowHeight + grid.baseline) + position.yOffset * scale,
            };
            glyphIds.add(info.glyphId);
        }
        cursorX += (position.xAdvance + letterSpacing) * scale;
    }
    maxWidth = Math.max(maxWidth, cursorX);
    if (glyphCount > targetGlyphCount) {
        return false;
    }
    if (glyphCount < targetGlyphCount) {
        const paddingGlyphId = glyphs[0].glyphId;
        const paddingGlyph = { glyphId: paddingGlyphId, x: 0, y: 0, color: TRANSPARENT_COLOR };
        glyphs.fill(paddingGlyph, glyphCount);
        glyphIds.add(paddingGlyphId);
    }

    const innerCurves = new Map();
    extractGlyphCurves(data._font, glyphIds, innerCurves);
    updateGlyphStorage(data._storage, data._curveSetId, innerCurves);

    const previousRun = data.runs[0];
    const run = {
        curveSet: data._curveSetId,
        glyphs,
        pixelsPerFontUnit: scale,
        defaultColor: textColor ?? previousRun.defaultColor,
    };
    updateTextData(data, { update: "replaceRun", previous: previousRun, run });
    Object.assign(data, {
        width: maxWidth,
        height: cellTexts.length * data._fontSizePx * (data._options?.lineHeight ?? 1.2),
    });
    return true;
}