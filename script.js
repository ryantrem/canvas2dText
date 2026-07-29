import putImageGlyphRenderer from './putImageDataGlyphRenderer.js';
import drawImageGlyphRenderer from './drawImageGlyphRenderer.js';
import atlasDrawImageGlyphRenderer from './atlasDrawImageGlyphRenderer.js';
import openTypeGlyphRenderer from './openTypeGlyphRenderer.js';
import parallelGridRenderer from './parallelGridRenderer.js';
import webglGridRenderer from './webglGridRenderer.js';
import babylonGridRenderer from './babylonGridRenderer.js';
import babylonLiteGridRenderer from './babylonLiteGridRenderer.js';

const FILL_TEXT_FONT = "10px OpenSans, monospace";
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
function getTargetCanvas(rendererName) {
    const contextType = rendererName === "babylonLite"
        ? "webgpu"
        : rendererName === "webgl" ? "webgl" : "2d";
    let canvas = targetCanvases.get(contextType);
    const currentCanvas = document.getElementById("myCanvas");
    if (!canvas) {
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

async function renderGridWithBabylon() {
    const char = getRandomCharacter();
    babylonGridRenderer.renderGrid(char);
}

async function renderGridWithBabylonLite() {
    const char = getRandomCharacter();
    babylonLiteGridRenderer.renderGrid(char);
}

function initFillTextRenderer(canvas) {
    fillTextCtx = canvas.getContext("2d");
    fillTextCtx.font = FILL_TEXT_FONT;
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

function yieldToNextFrame() {
    return new Promise((resolve) => requestAnimationFrame(resolve));
}

function clearCanvas(canvas) {
    canvas.width = canvas.width;
}

async function measureRenderTime(clearFunction, renderFunction) {
    await yieldToNextFrame();
    clearFunction();
    const startRender = performance.now();
    await renderFunction();
    const endRender = performance.now();

    await yieldToNextFrame();
    return endRender - startRender;
}

function updateAverageTimes(glyphRenderTimes, fillTextRenderTimes, iteration, totalIterations) {
    const avgGlyphRenderTime = glyphRenderTimes.reduce((a, b) => a + b, 0) / glyphRenderTimes.length;
    const avgFillTextRenderTime = fillTextRenderTimes.reduce((a, b) => a + b, 0) / fillTextRenderTimes.length;

    const currentIterationElem = document.getElementById("currentIteration");
    if (currentIterationElem) {
        currentIterationElem.textContent = `${iteration} / ${totalIterations}`;
        updateAverageTimesText(`${avgGlyphRenderTime.toFixed(2)} ms`, `${avgFillTextRenderTime.toFixed(2)} ms`);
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

let abortController = new AbortController();

async function renderTests(iterations) {
    abortController = new AbortController();
    const signal = abortController.signal;

    const selectedTest = document.querySelector('input[name="renderer"]:checked').value;
    const canvas = getTargetCanvas(selectedTest);
    const fillTextCanvas = document.getElementById("fillTextCanvas");

    await document.fonts.load(FILL_TEXT_FONT);
    initFillTextRenderer(fillTextCanvas);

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

    if (selectedTest === "webgl") {
        webglGridRenderer.init(canvas);
    } else if (selectedTest === "babylon") {
        updateAverageTimesText("Loading babylon.js", "Loading babylon.js");
        await babylonGridRenderer.init(canvas, FILL_TEXT_FONT, "black");
    } else if (selectedTest === "babylonLite") {
        updateAverageTimesText("Loading Babylon Lite", "Loading Babylon Lite");
        await babylonLiteGridRenderer.init(canvas, "./OpenSans-Regular.ttf", 10, "black");
    }

    if (signal.aborted) {
        updateAverageTimesText("Aborted", "Aborted");
        return;
    }

    const clearFunction = selectedTest === "babylonLite" || selectedTest === "webgl"
        ? () => {}
        : () => clearCanvas(canvas);

    // warmup iterations
    updateAverageTimesText("Warmup", "Warmup");
    for (let i = 0; i < 10; i++) {
        if (signal.aborted) {
            updateAverageTimesText("Aborted", "Aborted");
            return;
        }
        await measureRenderTime(clearFunction, renderFunction);
        await measureRenderTime(clearFillTextRenderer, renderGridWithFillText);
    }

    // run tests
    for (let i = 0; i < iterations; i++) {
        if (signal.aborted) {
            updateAverageTimesText("Aborted", "Aborted");
            return;
        }
        const fillTextRenderTime = await measureRenderTime(clearFillTextRenderer, renderGridWithFillText);
        fillTextRenderTimes.push(fillTextRenderTime);
        await updateAverageTimes(glyphRenderTimes, fillTextRenderTimes, i + 1, iterations);
    }

    for (let i = 0; i < iterations; i++) {
        if (signal.aborted) {
            updateAverageTimesText("Aborted", "Aborted");
            return;
        }
        const glyphRenderTime = await measureRenderTime(clearFunction, renderFunction);
        glyphRenderTimes.push(glyphRenderTime);
        await updateAverageTimes(glyphRenderTimes, fillTextRenderTimes, i + 1, iterations);
    }

    console.log("done");
}

window.addEventListener('load', function() {
    const iterationsInput = document.getElementById("iterationsInput");
    renderTests(1);

    const rerenderButton = document.getElementById("rerenderButton");
    rerenderButton.addEventListener("click", () => {
        abortController.abort();
        const iterations = parseInt(iterationsInput.value, 10) || 50;
        renderTests(iterations);
    });

    document.querySelectorAll('input[name="renderer"]').forEach((input) => {
        input.addEventListener('change', (event) => {
            abortController.abort();
            document.getElementById('selectedRenderer').textContent = event.target.value;
        });
    });
});
