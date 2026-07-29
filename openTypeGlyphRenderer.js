import opentype from './opentype.js';

let font, fontSize, fontColor, targetCtx, charCache, advanceWidthCache;

async function init(canvas, fontUrl, size, color) {
    font = await opentype.load(fontUrl);
    fontSize = size;
    fontColor = color;
    targetCtx = canvas.getContext("2d");
    charCache = new Map();
    advanceWidthCache = new Map();
    targetCtx.fillStyle = color;
    cacheCharacterPaths();
}

function cacheCharacterPaths() {
    const characters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,!? _:"; // Supported chars
    for (const char of characters) {
        const path = font.getPath(char, 0, 0, fontSize);
        const advanceWidth = font.getAdvanceWidth(char, fontSize);
        charCache.set(char, path);
        advanceWidthCache.set(char, advanceWidth);
    }
}

function render(text, x, y) {
    if (!font) {
        console.error("Font not loaded");
        return;
    }
    if (charCache.size === 0) {
        cacheCharacterPaths();
    }

    targetCtx.fillStyle = "black";
    let offsetX = x;
    for (const char of text) {
        const path = charCache.get(char);
        const advanceWidth = 10; //this.advanceWidthCache.get(char);
        if (path && advanceWidth !== undefined) {
            path.fill = fontColor;
            path.draw2(targetCtx, offsetX, y);
            offsetX += advanceWidth;
        }
    }
}

export default { init, render };
