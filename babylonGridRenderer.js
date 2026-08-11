// Render the grid using the babylon.js MSDF text renderer
// (https://doc.babylonjs.com/addons/msdfText/).
// Glyphs come from a pre-baked MSDF (multi-channel signed distance field) atlas and
// every character of the grid is drawn as one instance of a single instanced draw
// call, so the whole grid is submitted to the GPU at once and stays crisp at any scale.
// Babylon renders on its own WebGL canvas which is then blitted to the target
// canvas2d element (same approach as the WebGL renderer).

const BABYLON_URL = 'https://cdn.babylonjs.com/babylon.js';
const BABYLON_ADDONS_URL = 'https://cdn.babylonjs.com/addons/babylonjs.addons.min.js';
const FONT_DEFINITION_URL = 'https://assets.babylonjs.com/fonts/roboto-regular.json';
const FONT_TEXTURE_URL = 'https://assets.babylonjs.com/fonts/roboto-regular.png';

// Grid layout (same as the other renderers)
const COLUMNS = 30;
const ROWS = 28;
const COLUMN_WIDTH = 80;
const ROW_HEIGHT = 20;
const TEXT_BASELINE = 12; // baseline offset within a row, as used by the fillText renderer
const DEFAULT_FONT_SIZE = 10;

// The atlas is baked at 80px per em, so drawing 10px text minifies it 8x and thin stems
// fade away. Rendering the scene larger and downscaling on the blit keeps them readable.
const SUPERSAMPLE = 2;
// Compensates for the coverage lost by such small glyphs
const THICKNESS = 0.15;

// Anchor every paragraph on its own top left corner instead of its center
const PARAGRAPH_OPTIONS = { textAlign: 'left', translate: { x: 0, y: 0 } };

let babylon;
let addons;
let engine;
let scene;
let camera;
let textRenderer;
let baselineRatio = 0;
let paragraphMatrices = [];
let babylonCanvas;
let targetCtx;

function loadScript(url) {
    return new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = url;
        script.onload = () => resolve();
        script.onerror = () => reject(new Error(`Failed to load ${url}`));
        document.head.appendChild(script);
    });
}

// Load babylon.js and its addons bundle (which holds the MSDF text renderer) from the
// CDN once. Already available globals are reused as is.
async function loadBabylon() {
    if (!globalThis.BABYLON) {
        await loadScript(BABYLON_URL);
    }

    // The addons bundle is a UMD module expecting the BABYLON global, so it can only
    // be loaded once babylon.js itself is available
    if (!globalThis.ADDONS) {
        await loadScript(BABYLON_ADDONS_URL);
    }

    if (!globalThis.BABYLON || !globalThis.ADDONS) {
        throw new Error('babylon.js loaded but the BABYLON / ADDONS globals are missing');
    }

    return { babylon: globalThis.BABYLON, addons: globalThis.ADDONS };
}

// The MSDF atlas is pre-baked so only the em size of the css font is relevant. It is
// resolved through the canvas2d parser so that invalid shorthands fall back to the same
// default size the other renderers end up drawing with.
function parseFontSize(font) {
    const probe = document.createElement('canvas').getContext('2d');
    probe.font = font;
    const match = /(\d+(?:\.\d+)?)px/.exec(probe.font);
    return match ? parseFloat(match[1]) : DEFAULT_FONT_SIZE;
}

// Normalize any css color through the canvas2d parser before handing it to babylon
function toColor4(cssColor) {
    const probe = document.createElement('canvas').getContext('2d');
    probe.fillStyle = cssColor;
    const hex = probe.fillStyle;
    return babylon.Color4.FromHexString(hex.length === 7 ? `${hex}ff` : hex);
}

async function createFontAsset() {
    const response = await fetch(FONT_DEFINITION_URL);
    if (!response.ok) {
        throw new Error(`Failed to load the MSDF font definition (${response.status})`);
    }

    const definition = await response.text();
    const { common, info } = JSON.parse(definition);
    baselineRatio = common.base / info.size;

    const fontAsset = new addons.FontAsset(definition, FONT_TEXTURE_URL, scene);

    // Mip maps average the 3 distance channels which destroys the median the msdf shader
    // relies on, so the heavily minified atlas is sampled without them
    for (const texture of fontAsset.textures) {
        texture.updateSamplingMode(babylon.Texture.BILINEAR_SAMPLINGMODE);
        texture.anisotropicFilteringLevel = 1;
    }

    // The atlas texture is fetched asynchronously and nothing is drawn until it is ready
    await new Promise((resolve) => babylon.BaseTexture.WhenAllReady(fontAsset.textures, resolve));

    return fontAsset;
}

async function init(canvas, font = "10px OpenSans, monospace", color = "black") {
    targetCtx = canvas.getContext('2d');

    if (engine) {
        return;
    }

    ({ babylon, addons } = await loadBabylon());

    babylonCanvas = document.createElement('canvas');
    babylonCanvas.width = canvas.width * SUPERSAMPLE;
    babylonCanvas.height = canvas.height * SUPERSAMPLE;

    // preserveDrawingBuffer keeps the rendered frame readable by drawImage
    engine = new babylon.Engine(babylonCanvas, false, { preserveDrawingBuffer: true, stencil: false }, false);

    scene = new babylon.Scene(engine);
    scene.clearColor = new babylon.Color4(1, 1, 1, 1);
    scene.skipPointerMovePicking = true;
    scene.autoClear = true;

    // Orthographic camera mapping one world unit to one rendered (supersampled) pixel
    camera = new babylon.FreeCamera('camera', new babylon.Vector3(0, 0, -10), scene);
    camera.mode = babylon.Camera.ORTHOGRAPHIC_CAMERA;
    camera.orthoLeft = 0;
    camera.orthoRight = babylonCanvas.width;
    camera.orthoBottom = 0;
    camera.orthoTop = babylonCanvas.height;
    camera.setTarget(babylon.Vector3.Zero());

    const fontAsset = await createFontAsset();
    textRenderer = await addons.TextRenderer.CreateTextRendererAsync(fontAsset, engine);
    textRenderer.color = toColor4(color);
    textRenderer.ignoreDepthBuffer = true;
    textRenderer.thicknessControl = THICKNESS;

    // The text renderer is not part of the scene graph, it has to be drawn explicitly
    scene.onAfterRenderObservable.add(() => {
        textRenderer.render(camera.getViewMatrix(), camera.getProjectionMatrix());
    });

    // One world matrix per cell, they never change so they are built once
    const fontSize = parseFontSize(font);
    // fillText draws on the alphabetic baseline while a paragraph grows down from the
    // top of its em box
    const originY = TEXT_BASELINE - fontSize * baselineRatio;
    paragraphMatrices = [];
    for (let i = 0; i < COLUMNS; i++) {
        for (let j = 0; j < ROWS; j++) {
            // Canvas coordinates are top-left based, world coordinates are bottom-left based
            paragraphMatrices.push(
                babylon.Matrix.Scaling(fontSize * SUPERSAMPLE, fontSize * SUPERSAMPLE, 1).multiply(
                    babylon.Matrix.Translation(
                        i * COLUMN_WIDTH * SUPERSAMPLE,
                        babylonCanvas.height - (j * ROW_HEIGHT + originY) * SUPERSAMPLE,
                        0
                    )
                )
            );
        }
    }
}

function renderGrid(cellTexts) {
    if (!textRenderer) {
        return;
    }

    textRenderer.clearParagraphs();

    let index = 0;
    for (let i = 0; i < COLUMNS; i++) {
        for (let j = 0; j < ROWS; j++) {
            textRenderer.addParagraph(cellTexts[index], PARAGRAPH_OPTIONS, paragraphMatrices[index++]);
        }
    }

    scene.render();

    targetCtx.drawImage(
        babylonCanvas,
        0, 0, babylonCanvas.width, babylonCanvas.height,
        0, 0, targetCtx.canvas.width, targetCtx.canvas.height
    );
}

export default { init, renderGrid };
