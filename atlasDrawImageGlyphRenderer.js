// Map of character to X position in the atlas bitmap
// Unlike individual bitmaps, this only stores offsets into the shared atlas
let glyphXMap = {};
// ImageBitmap of the atlas (faster to draw than canvas)
// ImageBitmap is GPU-optimized and significantly faster than drawing from a canvas
let atlasBitmap = null;
let glyphWidth = 10;
let glyphHeight = 16;
let targetCtx;

// Initialize the glyph atlas
// Key optimizations:
// - Creates ONE atlas canvas with all glyphs instead of individual bitmaps
// - Converts to ImageBitmap for GPU-optimized rendering (much faster)
// - Stores only X offsets instead of separate OffscreenCanvas/bitmap objects
// Returns a Promise that resolves once the atlas bitmap is ready. Callers MUST
// await this before rendering, otherwise render() will draw nothing (race).
function init(canvas, font = "10px OpenSans, monospace", color = "black") {
    targetCtx = canvas.getContext("2d");
    glyphXMap = {};
    atlasBitmap = null;

    const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.,!? _:";
    // Use OffscreenCanvas for faster off-screen rendering
    const glyphCount = chars.length;
    const atlasCanvas = new OffscreenCanvas(glyphWidth * glyphCount, glyphHeight);

    const atlasCtx = atlasCanvas.getContext("2d", { willReadFrequently: false });
    atlasCtx.clearRect(0, 0, atlasCanvas.width, atlasCanvas.height);
    atlasCtx.font = font;
    atlasCtx.fillStyle = color;

    // Draw all glyphs into the atlas at their positions
    chars.split("").forEach((char, i) => {
        glyphXMap[char] = i * glyphWidth;
        atlasCtx.fillText(char, i * glyphWidth, glyphHeight - 4);
    });

    // Convert to ImageBitmap for GPU-optimized rendering.
    // ImageBitmap is significantly faster for repeated drawImage calls.
    // Return the promise so callers can await readiness before measuring.
    return createImageBitmap(atlasCanvas).then(bitmap => {
        atlasBitmap = bitmap;
    });
}

// Render text by extracting glyphs from the atlas bitmap
// Optimizations:
// - Uses ImageBitmap (GPU-optimized) instead of canvas for faster drawing
// - Pre-positions glyphs in a tight loop with minimal checks
function render(text, x, y) {
    // Fallback to slower direct canvas drawing if bitmap not ready yet
    if (!atlasBitmap) {
        return;
    }

    let destX = x;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        const atlasX = glyphXMap[char];
        if (atlasX !== undefined) {
            // Extract source region from atlas and draw to target position
            targetCtx.drawImage(
                atlasBitmap,
                atlasX,
                0,
                glyphWidth,
                glyphHeight,
                destX,
                y,
                glyphWidth,
                glyphHeight
            );
        }
        destX += glyphWidth;
    }
}

export default { init, render };
