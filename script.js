import putImageGlyphRenderer from './putImageDataGlyphRenderer.js';
import drawImageGlyphRenderer from './drawImageGlyphRenderer.js';
import atlasDrawImageGlyphRenderer from './atlasDrawImageGlyphRenderer.js';
import openTypeGlyphRenderer from './openTypeGlyphRenderer.js';
import parallelGridRenderer from './parallelGridRenderer.js';
import webglGridRenderer from './webglGridRenderer.js';
import babylonGridRenderer from './babylonGridRenderer.js';
import babylonLiteGridRenderer from './babylonLiteGridRenderer.js';

const DEFAULT_FONT_SIZE = 10;
const FILL_TEXT_FONT = `${DEFAULT_FONT_SIZE}px OpenSans, monospace`;
const GPU_MEMORY_TRACKING_KEY = "gpu-memory-tracking";
const ZOOM_SCENARIO = "zoom";
const ZOOM_CHARACTER = "A";
const WARMUP_ITERATIONS = 10;
const ZOOM_RENDERERS = new Set(["webgl", "babylonLite"]);
const targetCanvases = new Map();
let fillTextCtx;

// Add your JavaScript code here
console.log("JavaScript file is linked successfully.");

// Helper function to get a random character
function getRandomCharacter() {
    const characters = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
    return characters[Math.floor(Math.random() * characters.length)];
}

// Render text
function getTargetCanvas(rendererName, fresh = false) {
    const contextType = rendererName === "babylonLite"
        ? "webgpu"
        : rendererName === "webgl" ? "webgl" : "2d";
    let canvas = targetCanvases.get(contextType);
    const currentCanvas = document.getElementById("myCanvas");
    if (fresh) {
        canvas = currentCanvas.cloneNode(false);
        targetCanvases.set(contextType, canvas);
    } else if (!canvas) {
        canvas = targetCanvases.size === 0 ? currentCanvas : currentCanvas.cloneNode(false);
        targetCanvases.set(contextType, canvas);
    }
    if (canvas !== currentCanvas) {
        currentCanvas.replaceWith(canvas);
    }
    return canvas;
}

function renderGridWithPutImage() {
    const char = getRandomCharacter();
    for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 28; j++) {
            putImageGlyphRenderer.render(`${char}: ${i}_${j}`, i * 80, j * 20);
        }
    }
}

function renderGridWithDrawImage() {
    const char = getRandomCharacter();
    for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 28; j++) {
            drawImageGlyphRenderer.render(`${char}: ${i}_${j}`, i * 80, j * 20);
        }
    }
}

function renderGridWithAtlasDrawImage() {
    const char = getRandomCharacter();
    for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 28; j++) {
            atlasDrawImageGlyphRenderer.render(`${char}: ${i}_${j}`, i * 80, j * 20);
        }
    }
}

function renderGridWithOpenType() {
    const char = getRandomCharacter();
    for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 28; j++) {
            openTypeGlyphRenderer.render(`${char}: ${i}_${j}`, i * 80, j * 20);
        }
    }
}

async function renderGridInParallel() {
    const char = getRandomCharacter();
    await parallelGridRenderer.renderGrid(char);
}

async function renderGridWithWebGL() {
    const char = getRandomCharacter();
    webglGridRenderer.renderGrid(char);
}

function renderZoomGridWithWebGL(fontSize) {
    webglGridRenderer.renderZoomGrid(fontSize, ZOOM_CHARACTER);
}

async function renderGridWithBabylon() {
    const char = getRandomCharacter();
    babylonGridRenderer.renderGrid(char);
}

async function renderGridWithBabylonLite() {
    const char = getRandomCharacter();
    babylonLiteGridRenderer.renderGrid(char);
}

function renderZoomGridWithBabylonLite(fontSize) {
    babylonLiteGridRenderer.renderZoomGrid(fontSize);
}

function getFont(fontSize) {
    return `${fontSize}px OpenSans, monospace`;
}

function initFillTextRenderer(canvas, fontSize = DEFAULT_FONT_SIZE) {
    fillTextCtx = canvas.getContext("2d");
    fillTextCtx.font = getFont(fontSize);
    fillTextCtx.fillStyle = "black";
}

function clearFillTextRenderer() {
    clearCanvas(fillTextCtx.canvas);
}

function renderGridWithFillText() {
    fillTextCtx.font = FILL_TEXT_FONT;
    fillTextCtx.fillStyle = "black";
    const char = getRandomCharacter();
    for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 28; j++) {
            fillTextCtx.fillText(`${char}: ${i}_${j}`, i * 80, j * 20 + 12);
        }
    }
}

function renderZoomGridWithFillText(fontSize) {
    const scale = fontSize / DEFAULT_FONT_SIZE;
    fillTextCtx.font = getFont(fontSize);
    fillTextCtx.fillStyle = "black";
    for (let i = 0; i < 30; i++) {
        for (let j = 0; j < 28; j++) {
            fillTextCtx.fillText(
                `${ZOOM_CHARACTER}: ${i}_${j}`,
                i * 80 * scale,
                (j * 20 + 12) * scale,
            );
        }
    }
}

function yieldToNextFrame() {
    return new Promise((resolve) => requestAnimationFrame(resolve));
}

function clearCanvas(canvas) {
    canvas.width = canvas.width;
}

async function measureRenderTime(clearFunction, renderFunction, stepValue) {
    await yieldToNextFrame();
    clearFunction();
    const startRender = performance.now();
    await renderFunction(stepValue);
    const endRender = performance.now();

    await yieldToNextFrame();
    return endRender - startRender;
}

function updateAverageTimes(glyphRenderTimes, fillTextRenderTimes, iteration, totalIterations) {
    const glyphText = glyphRenderTimes.length
        ? `${(glyphRenderTimes.reduce((a, b) => a + b, 0) / glyphRenderTimes.length).toFixed(2)} ms`
        : "Pending";
    const fillText = fillTextRenderTimes.length
        ? `${(fillTextRenderTimes.reduce((a, b) => a + b, 0) / fillTextRenderTimes.length).toFixed(2)} ms`
        : "Pending";

    const currentIterationElem = document.getElementById("currentIteration");
    if (currentIterationElem) {
        currentIterationElem.textContent = `${iteration} / ${totalIterations}`;
        updateAverageTimesText(glyphText, fillText);
    }
}

function updateAverageTimesText(glyphRenderText, fillTextRenderText, iteration, totalIterations) {
    const glyphRenderTimeElem = document.getElementById("glyphRenderTime");
    const fillTextRenderTimeElem = document.getElementById("fillTextRenderTime");

    if (glyphRenderTimeElem && fillTextRenderTimeElem) {
        glyphRenderTimeElem.textContent = glyphRenderText;
        fillTextRenderTimeElem.textContent = fillTextRenderText;
    }
}

function formatBytes(bytes) {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    if (bytes < 1024 * 1024) {
        return `${(bytes / 1024).toFixed(1)} KiB`;
    }
    return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function updateGpuMemoryUsage(selectedTest, trackingEnabled) {
    const gpuMemoryElem = document.getElementById("gpuMemoryUsage");
    if (!trackingEnabled) {
        gpuMemoryElem.textContent = "Disabled";
        return;
    }

    let estimatedBytes;
    if (selectedTest === "webgl") {
        estimatedBytes = webglGridRenderer.getEstimatedGpuBytes();
    } else if (selectedTest === "babylonLite") {
        estimatedBytes = babylonLiteGridRenderer.getEstimatedGpuBytes();
    } else {
        gpuMemoryElem.textContent = "N/A";
        return;
    }
    gpuMemoryElem.textContent = estimatedBytes === undefined ? "Measuring..." : formatBytes(estimatedBytes);
}

let abortController = new AbortController();

function getPositiveNumber(inputId, fallback) {
    const input = document.getElementById(inputId);
    const value = Number.parseFloat(input.value);
    return Number.isFinite(value) && value > 0 ? value : fallback;
}

function getZoomFontSize(iteration, iterations, baseFontSize, maxZoom) {
    const zoom = iterations === 1
        ? maxZoom
        : 1 + (maxZoom - 1) * iteration / (iterations - 1);
    return Math.max(1, Math.round(baseFontSize * zoom));
}

async function renderTests(iterations, { preview = false } = {}) {
    abortController = new AbortController();
    const signal = abortController.signal;

    const selectedTest = document.querySelector('input[name="renderer"]:checked').value;
    const scenario = document.getElementById("scenarioSelect").value;
    const isZoomScenario = scenario === ZOOM_SCENARIO;
    if (isZoomScenario && !ZOOM_RENDERERS.has(selectedTest)) {
        throw new Error(`Renderer ${selectedTest} does not support the high-quality zoom scenario`);
    }

    const baseFontSize = isZoomScenario
        ? getPositiveNumber("baseFontSizeInput", DEFAULT_FONT_SIZE)
        : DEFAULT_FONT_SIZE;
    const maxZoom = isZoomScenario ? getPositiveNumber("maxZoomInput", 8) : 1;
    const trackGpuMemory = document.getElementById("gpuMemoryTracking").checked;
    const useFreshWebGlContext = isZoomScenario && selectedTest === "webgl";
    if (useFreshWebGlContext) {
        webglGridRenderer.dispose();
    }
    const canvas = getTargetCanvas(selectedTest, useFreshWebGlContext);
    const fillTextCanvas = document.getElementById("fillTextCanvas");

    await document.fonts.load(getFont(baseFontSize));
    initFillTextRenderer(fillTextCanvas, baseFontSize);
    updateGpuMemoryUsage(selectedTest, trackGpuMemory);

    if (selectedTest !== "babylonLite" && selectedTest !== "webgl") {
        putImageGlyphRenderer.init(canvas, FILL_TEXT_FONT, "black");
        drawImageGlyphRenderer.init(canvas, FILL_TEXT_FONT, "black");
        await atlasDrawImageGlyphRenderer.init(canvas, FILL_TEXT_FONT, "black");
        await openTypeGlyphRenderer.init(canvas, './OpenSans-Regular.ttf', 10, "black");
        parallelGridRenderer.init(canvas);
    }

    let glyphRenderTimes = [];
    let fillTextRenderTimes = [];

    // select render test function based on the selected radio button
    let renderFunction = undefined;
    if (isZoomScenario) {
        renderFunction = selectedTest === "webgl"
            ? renderZoomGridWithWebGL
            : renderZoomGridWithBabylonLite;
    } else {
        switch(selectedTest) {
            case "putImage":
                renderFunction = renderGridWithPutImage;
                break;
            case "drawImage":
                renderFunction = renderGridWithDrawImage;
                break;
            case "atlasDrawImage":
                renderFunction = renderGridWithAtlasDrawImage;
                break;
            case "openType":
                renderFunction = renderGridWithOpenType;
                break;
            case "parallel":
                renderFunction = renderGridInParallel;
                break;
            case "webgl":
                renderFunction = renderGridWithWebGL;
                break;
            case "babylon":
                renderFunction = renderGridWithBabylon;
                break;
            case "babylonLite":
                renderFunction = renderGridWithBabylonLite;
                break;
            default:
                throw new Error("Invalid test selected");
        }
    }

    if (selectedTest === "webgl") {
        webglGridRenderer.init(canvas, { trackGpuMemory, baseFontSize });
    } else if (selectedTest === "babylon") {
        updateAverageTimesText("Loading babylon.js", "Loading babylon.js");
        await babylonGridRenderer.init(canvas, FILL_TEXT_FONT, "black");
    } else if (selectedTest === "babylonLite") {
        updateAverageTimesText("Loading Babylon Lite", "Loading Babylon Lite");
        await babylonLiteGridRenderer.init(
            canvas,
            "./OpenSans-Regular.ttf",
            10,
            "black",
            { trackGpuMemory },
        );
        if (isZoomScenario) {
            babylonLiteGridRenderer.prepareZoomGrid();
        }
    }

    if (signal.aborted) {
        updateAverageTimesText("Aborted", "Aborted");
        return;
    }

    const clearFunction = selectedTest === "babylonLite" || selectedTest === "webgl"
        ? () => {}
        : () => clearCanvas(canvas);
    const fillTextRenderFunction = isZoomScenario
        ? renderZoomGridWithFillText
        : renderGridWithFillText;

    // warmup iterations
    updateAverageTimesText("Warmup", "Warmup");
    for (let i = 0; i < WARMUP_ITERATIONS; i++) {
        if (signal.aborted) {
            updateAverageTimesText("Aborted", "Aborted");
            return;
        }
        await measureRenderTime(clearFunction, renderFunction, baseFontSize);
        await measureRenderTime(clearFillTextRenderer, fillTextRenderFunction, baseFontSize);
    }
    updateGpuMemoryUsage(selectedTest, trackGpuMemory);

    // run tests
    for (let i = 0; i < iterations; i++) {
        if (signal.aborted) {
            updateAverageTimesText("Aborted", "Aborted");
            return;
        }
        const stepValue = isZoomScenario
            ? preview
                ? baseFontSize
                : getZoomFontSize(i, iterations, baseFontSize, maxZoom)
            : undefined;
        const fillTextRenderTime = await measureRenderTime(
            clearFillTextRenderer,
            fillTextRenderFunction,
            stepValue,
        );
        fillTextRenderTimes.push(fillTextRenderTime);
        updateAverageTimes(glyphRenderTimes, fillTextRenderTimes, i + 1, iterations);
    }

    for (let i = 0; i < iterations; i++) {
        if (signal.aborted) {
            updateAverageTimesText("Aborted", "Aborted");
            return;
        }
        const stepValue = isZoomScenario
            ? preview
                ? baseFontSize
                : getZoomFontSize(i, iterations, baseFontSize, maxZoom)
            : undefined;
        const glyphRenderTime = await measureRenderTime(clearFunction, renderFunction, stepValue);
        glyphRenderTimes.push(glyphRenderTime);
        updateGpuMemoryUsage(selectedTest, trackGpuMemory);
        updateAverageTimes(glyphRenderTimes, fillTextRenderTimes, i + 1, iterations);
    }

    console.log("done");
}

window.addEventListener('load', function() {
    const iterationsInput = document.getElementById("iterationsInput");
    const scenarioSelect = document.getElementById("scenarioSelect");
    const baseFontSizeInput = document.getElementById("baseFontSizeInput");
    const maxZoomInput = document.getElementById("maxZoomInput");
    const gpuMemoryTracking = document.getElementById("gpuMemoryTracking");
    const savedGpuMemoryTracking = sessionStorage.getItem(GPU_MEMORY_TRACKING_KEY);
    if (savedGpuMemoryTracking !== null) {
        gpuMemoryTracking.checked = savedGpuMemoryTracking === "true";
    }
    gpuMemoryTracking.addEventListener("change", () => {
        sessionStorage.setItem(GPU_MEMORY_TRACKING_KEY, String(gpuMemoryTracking.checked));
        location.reload();
    });
    renderTests(1);

    const rerenderButton = document.getElementById("rerenderButton");
    rerenderButton.addEventListener("click", () => {
        abortController.abort();
        const iterations = parseInt(iterationsInput.value, 10) || 50;
        renderTests(iterations);
    });

    const rendererInputs = Array.from(document.querySelectorAll('input[name="renderer"]'));
    const updateSelectedRenderer = (value) => {
        document.getElementById('selectedRenderer').textContent = value;
    };
    const updateScenarioControls = () => {
        const isZoomScenario = scenarioSelect.value === ZOOM_SCENARIO;
        baseFontSizeInput.disabled = !isZoomScenario;
        maxZoomInput.disabled = !isZoomScenario;
        for (const input of rendererInputs) {
            input.disabled = isZoomScenario && !ZOOM_RENDERERS.has(input.value);
        }
        const selectedInput = document.querySelector('input[name="renderer"]:checked');
        if (selectedInput.disabled) {
            const webGlInput = document.querySelector('input[name="renderer"][value="webgl"]');
            webGlInput.checked = true;
            updateSelectedRenderer(webGlInput.value);
        }
    };

    scenarioSelect.addEventListener("change", () => {
        abortController.abort();
        updateScenarioControls();
        renderTests(1, { preview: true });
    });
    baseFontSizeInput.addEventListener("input", () => {
        abortController.abort();
        renderTests(1, { preview: true });
    });
    rendererInputs.forEach((input) => {
        input.addEventListener('change', (event) => {
            abortController.abort();
            updateSelectedRenderer(event.target.value);
            renderTests(1, { preview: true });
        });
    });
    updateScenarioControls();
});
