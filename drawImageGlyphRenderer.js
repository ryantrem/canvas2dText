let glyphMap = {}; // Holds pre-rendered glyphs
let glyphWidth = 10; // Width of each glyph (assuming fixed width)
let glyphHeight = 16; // Height of each glyph
let targetCtx;

// Initialize glyph renderer
function init(canvas, font = "10px OpenSans, monospace", color = "black") {
    targetCtx = canvas.getContext("2d");
    const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,!? _:"; // Supported chars
    const offscreen = document.createElement("canvas");
    const glyphCount = chars.length;

    offscreen.width = glyphWidth * glyphCount;
    offscreen.height = glyphHeight;

    const offCtx = offscreen.getContext("2d", { willReadFrequently: true });
    offCtx.font = font;
    offCtx.fillStyle = color;

    chars.split("").forEach((char, i) => {
        offCtx.fillText(char, i * glyphWidth, glyphHeight - 4); // Render to offscreen
        const imageData = offCtx.getImageData(i * glyphWidth, 0, glyphWidth, glyphHeight);
        const offscreenBitmap = new OffscreenCanvas(glyphWidth, glyphHeight);
        const offscreenBitmapCtx = offscreenBitmap.getContext("2d");
        offscreenBitmapCtx.putImageData(imageData, 0, 0);
        const bitmap = offscreenBitmap.transferToImageBitmap();
        glyphMap[char] = bitmap;
    });
}

// Render text using drawImage
function render(text, x, y) {
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (glyphMap[char]) {
            targetCtx.drawImage(glyphMap[char], x + i * glyphWidth, y);
        }
    }
}

export default { init, render };
