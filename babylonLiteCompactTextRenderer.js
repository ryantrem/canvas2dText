import { createEmptyUniformBuffer } from "./node_modules/@babylonjs/lite/lib/resource/gpu-buffers.js";
import { updateDefaultTextData as updateDefaultTextDataBase } from "./node_modules/@babylonjs/lite/lib/text/default-text-data.js";
import { updateTextData as updateTextDataBase } from "./node_modules/@babylonjs/lite/lib/text/text-data.js";
import { getOrCreateTextPipeline } from "./node_modules/@babylonjs/lite/lib/text/_gpu/text-pipeline.js";
import { ensureSharedAtlasGpu } from "./node_modules/@babylonjs/lite/lib/text/_gpu/text-textures.js";
import { createTextRenderer as createTextRendererBase } from "./node_modules/@babylonjs/lite/lib/text/text-renderer.js";

export const COMPACT_TEXT_INSTANCE_BYTES = 12;
export const DEAD_COMPACT_GLYPH_ID = 0xffffffff;

const COMPACT_TEXT_DATA = Symbol("compactTextData");
const GLYPH_METADATA_FLOATS = 12;
const GLYPH_METADATA_BYTES = GLYPH_METADATA_FLOATS * 4;
const TEXT_UBO_BYTES = 112;
const QUAD_CORNERS = [-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1];
const mvpScratch = new Float32Array(16);
const viewportScratch = new Float32Array(4);
const styleScratch = new Float32Array(4);
const colorScratch = new Float32Array(4);

const compactVertexShader = `
struct TextU {
    mvp: mat4x4<f32>,
    viewport: vec4<f32>,
    color: vec4<f32>,
    defaultColor: vec4<f32>,
};

struct GlyphMetadata {
    bounds: vec4<f32>,
    atlas: vec4<f32>,
    band: vec4<f32>,
};

@group(0) @binding(0) var<uniform> textU: TextU;
@group(0) @binding(3) var<storage, read> glyphMetadata: array<GlyphMetadata>;

struct VIn {
    @location(0) slugCorner: vec2<f32>,
    @location(1) slugAnchor: vec2<f32>,
    @location(2) glyphId: u32,
};

struct VOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) vTexcoord: vec2<f32>,
    @location(1) @interpolate(flat) vBanding: vec4<f32>,
    @location(2) @interpolate(flat) vGlyph: vec4<f32>,
    @location(3) @interpolate(flat) vColor: vec4<f32>,
};

@vertex
fn main(input: VIn) -> VOut {
    if (input.glyphId == 0xffffffffu) {
        var dead: VOut;
        dead.pos = vec4<f32>(-2.0, -2.0, -2.0, 1.0);
        dead.vTexcoord = vec2<f32>(0.0);
        dead.vBanding = vec4<f32>(0.0);
        dead.vGlyph = vec4<f32>(0.0);
        dead.vColor = vec4<f32>(0.0);
        return dead;
    }

    let metadata = glyphMetadata[input.glyphId];
    let isMax = vec2<f32>(step(0.0, input.slugCorner.x), step(0.0, input.slugCorner.y));
    let tex = mix(metadata.bounds.xy, metadata.bounds.zw, isMax);
    let invScale = textU.color.z;
    let scale = select(0.0, 1.0 / invScale, invScale != 0.0);
    let pos = input.slugAnchor + tex * scale;
    let normal = input.slugCorner;
    let jac = vec4<f32>(invScale, 0.0, 0.0, invScale);
    let mvp = textU.mvp;
    let row0 = vec4<f32>(mvp[0].x, mvp[1].x, mvp[2].x, mvp[3].x);
    let row1 = vec4<f32>(mvp[0].y, mvp[1].y, mvp[2].y, mvp[3].y);
    let row3 = vec4<f32>(mvp[0].w, mvp[1].w, mvp[2].w, mvp[3].w);
    let normalized = normalize(normal);
    let projection = dot(row3.xy, pos) + row3.w;
    let normalProjection = dot(row3.xy, normalized);
    let projectedX = (projection * dot(row0.xy, normalized) - normalProjection * (dot(row0.xy, pos) + row0.w)) * textU.viewport.x;
    let projectedY = (projection * dot(row1.xy, normalized) - normalProjection * (dot(row1.xy, pos) + row1.w)) * textU.viewport.y;
    let projection2 = projection * projection;
    let projectionNormal = projection * normalProjection;
    let projectedLength2 = projectedX * projectedX + projectedY * projectedY;
    let dilation = normal * (projection2 * (projectionNormal + sqrt(projectedLength2)) / (projectedLength2 - projectionNormal * projectionNormal));
    let dilatedPos = pos + dilation;
    let dilatedTex = vec2<f32>(tex.x + dot(dilation, jac.xy), tex.y + dot(dilation, jac.zw));

    var output: VOut;
    output.pos = mvp * vec4<f32>(dilatedPos, 0.0, 1.0);
    output.vTexcoord = dilatedTex;
    output.vBanding = metadata.band;
    output.vGlyph = metadata.atlas;
    output.vColor = vec4<f32>(textU.defaultColor.rgb, textU.defaultColor.a * textU.color.a);
    return output;
}
`;

let pipelineCaches;

function nextPowerOfTwo(value) {
    let result = 1;
    while (result < value) {
        result *= 2;
    }
    return result;
}

function buildLayerMvp(layer, targetWidth, targetHeight, output) {
    const scale = layer.scale;
    const rotation = layer.rotationRad;
    const cosine = Math.cos(rotation);
    const sine = Math.sin(rotation);
    const scaleX = 2 * scale / targetWidth;
    const scaleY = 2 * scale / targetHeight;
    output.fill(0);
    output[0] = scaleX * cosine;
    output[1] = -scaleY * sine;
    output[4] = scaleX * sine;
    output[5] = scaleY * cosine;
    output[10] = 1;
    output[12] = 2 * layer.positionPx.x / targetWidth - 1;
    output[13] = 1 - 2 * layer.positionPx.y / targetHeight;
    output[15] = 1;
}

function getCompactPipeline(engine, format) {
    pipelineCaches ??= new WeakMap();
    let cache = pipelineCaches.get(engine._device);
    if (!cache) {
        const device = engine._device;
        const baseCache = getOrCreateTextPipeline(engine, format, 1, null, false).cache;
        const bindGroupLayout = device.createBindGroupLayout({
            label: "compact-text-bind-group-layout",
            entries: [
                { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: "uniform" } },
                { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
                { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: "unfilterable-float" } },
                { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: "read-only-storage" } },
            ],
        });
        cache = {
            baseCache,
            bindGroupLayout,
            pipelines: new Map(),
            vertexModule: device.createShaderModule({ label: "compact-text-vert", code: compactVertexShader }),
        };
        pipelineCaches.set(device, cache);
    }

    let pipeline = cache.pipelines.get(format);
    if (!pipeline) {
        pipeline = engine._device.createRenderPipeline({
            label: "compact-text-pipeline",
            layout: engine._device.createPipelineLayout({ bindGroupLayouts: [cache.bindGroupLayout] }),
            vertex: {
                module: cache.vertexModule,
                entryPoint: "main",
                buffers: [
                    {
                        arrayStride: 8,
                        stepMode: "vertex",
                        attributes: [{ shaderLocation: 0, offset: 0, format: "float32x2" }],
                    },
                    {
                        arrayStride: COMPACT_TEXT_INSTANCE_BYTES,
                        stepMode: "instance",
                        attributes: [
                            { shaderLocation: 1, offset: 0, format: "float32x2" },
                            { shaderLocation: 2, offset: 8, format: "uint32" },
                        ],
                    },
                ],
            },
            fragment: {
                module: cache.baseCache.fragModule,
                entryPoint: "main",
                targets: [{
                    format,
                    blend: {
                        color: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
                        alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha", operation: "add" },
                    },
                }],
            },
            primitive: { topology: "triangle-list", cullMode: "none", frontFace: "ccw" },
            multisample: { count: 1 },
        });
        cache.pipelines.set(format, pipeline);
    }
    return { ...cache, pipeline };
}

function ensureCompactInstanceCapacity(compact, instanceCount) {
    if (compact.instanceCapacity >= instanceCount) {
        return;
    }
    const instanceCapacity = nextPowerOfTwo(Math.max(instanceCount, 8));
    compact.instanceBuffer = new ArrayBuffer(instanceCapacity * COMPACT_TEXT_INSTANCE_BYTES);
    compact.instanceFloats = new Float32Array(compact.instanceBuffer);
    compact.instanceWords = new Uint32Array(compact.instanceBuffer);
    compact.instanceCapacity = instanceCapacity;
}

function ensureMetadataCapacity(compact, requiredFloats) {
    if (compact.metadata.length >= requiredFloats) {
        return;
    }
    const metadata = new Float32Array(nextPowerOfTwo(Math.max(requiredFloats, GLYPH_METADATA_FLOATS)));
    metadata.set(compact.metadata);
    compact.metadata = metadata;
}

export function beginCompactTextUpdate(data, instanceCount) {
    let compact = data[COMPACT_TEXT_DATA];
    if (!compact) {
        compact = data[COMPACT_TEXT_DATA] = {
            enabled: false,
            instanceBuffer: undefined,
            instanceCapacity: 0,
            instanceCount: 0,
            instanceFloats: undefined,
            instanceWords: undefined,
            instanceVersion: 0,
            layoutVersion: 0,
            metadata: new Float32Array(0),
            metadataByteLength: 0,
            metadataIndexByGlyphId: new Map(),
            metadataGlyphIds: new Set(),
            metadataVersion: 0,
            curveSet: undefined,
            defaultColor: [1, 1, 1, 1],
            invScale: 1,
        };
    }
    compact.enabled = false;
    const curveSet = data._storage._curveSets.get(data._curveSetId);
    if (compact.curveSet !== curveSet) {
        compact.curveSet = curveSet;
        compact.metadataIndexByGlyphId.clear();
        compact.metadataGlyphIds.clear();
        compact.metadataByteLength = 0;
        compact.metadataVersion++;
    }
    ensureCompactInstanceCapacity(compact, instanceCount);
    if (compact.instanceCount !== instanceCount) {
        compact.instanceCount = instanceCount;
        compact.layoutVersion++;
    }
    return compact;
}

export function getCompactGlyphIndex(compact, glyphId) {
    let index = compact.metadataIndexByGlyphId.get(glyphId);
    if (index === undefined) {
        index = compact.metadataIndexByGlyphId.size;
        compact.metadataIndexByGlyphId.set(glyphId, index);
    }
    return index;
}

export function commitCompactTextUpdate(data, compact, glyphIds, defaultColor, pixelsPerFontUnit) {
    const curveSet = data._storage._curveSets.get(data._curveSetId);
    if (!curveSet) {
        return false;
    }

    let metadataChanged = false;
    for (const glyphId of glyphIds) {
        const glyph = curveSet.curves.get(glyphId);
        const atlasSlot = curveSet.atlas.glyphSlots.get(glyphId);
        if (!glyph || !atlasSlot) {
            return false;
        }
        if (compact.metadataGlyphIds.has(glyphId)) {
            continue;
        }
        const metadataIndex = compact.metadataIndexByGlyphId.get(glyphId);
        if (metadataIndex === undefined) {
            return false;
        }
        const requiredFloats = (metadataIndex + 1) * GLYPH_METADATA_FLOATS;
        ensureMetadataCapacity(compact, requiredFloats);
        const { xMin, yMin, xMax, yMax } = glyph.bounds;
        const width = xMax - xMin;
        const height = yMax - yMin;
        const bandScaleX = width > 0 ? atlasSlot.vBandCount / width : 0;
        const bandScaleY = height > 0 ? atlasSlot.hBandCount / height : 0;
        const offset = metadataIndex * GLYPH_METADATA_FLOATS;
        compact.metadata.set([
            xMin, yMin, xMax, yMax,
            atlasSlot.glyphLocX, atlasSlot.glyphLocY, atlasSlot.bandMaxX, atlasSlot.bandMaxY,
            bandScaleX, bandScaleY, -xMin * bandScaleX, -yMin * bandScaleY,
        ], offset);
        compact.metadataGlyphIds.add(glyphId);
        compact.metadataByteLength = Math.max(compact.metadataByteLength, requiredFloats * 4);
        metadataChanged = true;
    }
    if (metadataChanged) {
        compact.metadataVersion++;
    }
    compact.defaultColor = defaultColor ?? compact.defaultColor;
    compact.invScale = pixelsPerFontUnit !== 0 ? 1 / pixelsPerFontUnit : 0;
    compact.instanceVersion++;
    compact.enabled = true;
    return true;
}

function disableCompactTextData(data) {
    const compact = data?.[COMPACT_TEXT_DATA];
    if (compact) {
        compact.enabled = false;
    }
}

export function updateDefaultTextData(data, text, textColor) {
    disableCompactTextData(data);
    updateDefaultTextDataBase(data, text, textColor);
}

export function updateTextData(data, update) {
    disableCompactTextData(data);
    updateTextDataBase(data, update);
}

function disposeStandardLayerGpu(renderer) {
    for (const gpu of renderer._layerGpu.values()) {
        gpu.textU.destroy();
        gpu.instanceBuf.destroy();
    }
    renderer._layerGpu.clear();
}

function disposeCompactLayerGpu(renderer) {
    for (const gpu of renderer._compactLayerGpu.values()) {
        gpu.textU.destroy();
        gpu.instanceBuf.destroy();
        gpu.metadataBuf.destroy();
    }
    renderer._compactLayerGpu.clear();
}

function ensureGpuBufferCapacity(device, gpu, compact) {
    if (gpu.instanceCapacity < compact.instanceCount) {
        gpu.instanceBuf.destroy();
        gpu.instanceCapacity = nextPowerOfTwo(Math.max(compact.instanceCount, 8));
        gpu.instanceBuf = device.createBuffer({
            label: "compact-text-instances",
            size: gpu.instanceCapacity * COMPACT_TEXT_INSTANCE_BYTES,
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        });
        gpu.uploadedInstanceVersion = -1;
        gpu.renderBundle = null;
    }
    if (gpu.metadataCapacity < compact.metadataByteLength) {
        gpu.metadataBuf.destroy();
        gpu.metadataCapacity = nextPowerOfTwo(Math.max(compact.metadataByteLength, GLYPH_METADATA_BYTES));
        gpu.metadataBuf = device.createBuffer({
            label: "compact-text-glyph-metadata",
            size: gpu.metadataCapacity,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        });
        gpu.uploadedMetadataVersion = -1;
        gpu.bindGroup = null;
        gpu.renderBundle = null;
    }
}

function ensureCompactLayerGpu(renderer, layer) {
    let gpu = renderer._compactLayerGpu.get(layer);
    if (gpu) {
        return gpu;
    }
    const device = renderer._surface.engine._device;
    const compact = layer.data[COMPACT_TEXT_DATA];
    const instanceCapacity = nextPowerOfTwo(Math.max(compact.instanceCount, 8));
    const metadataCapacity = nextPowerOfTwo(Math.max(compact.metadataByteLength, GLYPH_METADATA_BYTES));
    gpu = {
        textU: createEmptyUniformBuffer(renderer._surface.engine, TEXT_UBO_BYTES, "compact-text-ubo"),
        instanceBuf: device.createBuffer({
            label: "compact-text-instances",
            size: instanceCapacity * COMPACT_TEXT_INSTANCE_BYTES,
            usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
        }),
        instanceCapacity,
        metadataBuf: device.createBuffer({
            label: "compact-text-glyph-metadata",
            size: metadataCapacity,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
        }),
        metadataCapacity,
        uploadedInstanceVersion: -1,
        uploadedMetadataVersion: -1,
        uploadedAtlasVersion: -1,
        bindGroup: null,
        renderBundle: null,
        bundleLayoutVersion: -1,
        lastMvpInputs: new Float32Array(6),
        mvpUploaded: false,
        uploadedViewportW: 0,
        uploadedViewportH: 0,
        lastStyle: new Float32Array(4).fill(Number.NaN),
        lastColor: new Float32Array(4).fill(Number.NaN),
    };
    renderer._compactLayerGpu.set(layer, gpu);
    return gpu;
}

function uploadCompactLayer(renderer, layer, pipelineCache) {
    const device = renderer._surface.engine._device;
    const compact = layer.data[COMPACT_TEXT_DATA];
    const gpu = ensureCompactLayerGpu(renderer, layer);
    ensureGpuBufferCapacity(device, gpu, compact);
    const { rebuilt, gpu: atlasGpu } = ensureSharedAtlasGpu(device, compact.curveSet.atlas);

    if (gpu.uploadedMetadataVersion !== compact.metadataVersion && compact.metadataByteLength > 0) {
        const metadata = compact.metadata.subarray(0, compact.metadataByteLength / 4);
        device.queue.writeBuffer(gpu.metadataBuf, 0, metadata.buffer, metadata.byteOffset, metadata.byteLength);
        gpu.uploadedMetadataVersion = compact.metadataVersion;
    }
    if (gpu.uploadedInstanceVersion !== compact.instanceVersion && compact.instanceCount > 0) {
        const instances = new Uint8Array(compact.instanceBuffer, 0, compact.instanceCount * COMPACT_TEXT_INSTANCE_BYTES);
        device.queue.writeBuffer(gpu.instanceBuf, 0, instances.buffer, instances.byteOffset, instances.byteLength);
        gpu.uploadedInstanceVersion = compact.instanceVersion;
    }
    if (!gpu.bindGroup || rebuilt || gpu.uploadedAtlasVersion !== atlasGpu.uploadedVersion) {
        gpu.bindGroup = device.createBindGroup({
            label: "compact-text-bind-group",
            layout: pipelineCache.bindGroupLayout,
            entries: [
                { binding: 0, resource: { buffer: gpu.textU } },
                { binding: 1, resource: atlasGpu.curveTex.createView() },
                { binding: 2, resource: atlasGpu.bandTex.createView() },
                { binding: 3, resource: { buffer: gpu.metadataBuf } },
            ],
        });
        gpu.uploadedAtlasVersion = atlasGpu.uploadedVersion;
        gpu.renderBundle = null;
    }

    const targetWidth = renderer._targetWidth;
    const targetHeight = renderer._targetHeight;
    const mvpInputs = gpu.lastMvpInputs;
    if (!gpu.mvpUploaded
        || mvpInputs[0] !== layer.positionPx.x
        || mvpInputs[1] !== layer.positionPx.y
        || mvpInputs[2] !== layer.rotationRad
        || mvpInputs[3] !== layer.scale
        || mvpInputs[4] !== targetWidth
        || mvpInputs[5] !== targetHeight) {
        buildLayerMvp(layer, targetWidth, targetHeight, mvpScratch);
        device.queue.writeBuffer(gpu.textU, 0, mvpScratch.buffer, mvpScratch.byteOffset, 64);
        mvpInputs.set([
            layer.positionPx.x,
            layer.positionPx.y,
            layer.rotationRad,
            layer.scale,
            targetWidth,
            targetHeight,
        ]);
        gpu.mvpUploaded = true;
    }
    if (gpu.uploadedViewportW !== targetWidth || gpu.uploadedViewportH !== targetHeight) {
        viewportScratch.set([targetWidth, targetHeight, 0, 0]);
        device.queue.writeBuffer(gpu.textU, 64, viewportScratch.buffer, viewportScratch.byteOffset, 16);
        gpu.uploadedViewportW = targetWidth;
        gpu.uploadedViewportH = targetHeight;
    }
    const nextStyle = [
        layer.coverageGamma > 0 ? 1 / layer.coverageGamma : 1,
        1,
        compact.invScale,
        layer.opacity,
    ];
    if (nextStyle.some((value, index) => value !== gpu.lastStyle[index])) {
        styleScratch.set(nextStyle);
        device.queue.writeBuffer(gpu.textU, 80, styleScratch.buffer, styleScratch.byteOffset, 16);
        gpu.lastStyle.set(nextStyle);
    }
    if (compact.defaultColor.some((value, index) => value !== gpu.lastColor[index])) {
        colorScratch.set(compact.defaultColor);
        device.queue.writeBuffer(gpu.textU, 96, colorScratch.buffer, colorScratch.byteOffset, 16);
        gpu.lastColor.set(compact.defaultColor);
    }
    return gpu;
}

function compactRendererUpdate(renderer) {
    const canvas = renderer._surface.canvas;
    renderer._targetWidth = canvas.width;
    renderer._targetHeight = canvas.height;
    if (renderer._layers.length > 1) {
        renderer._layers.sort((left, right) => left.order - right.order);
    }
    const pipelineCache = getCompactPipeline(renderer._surface.engine, renderer._surface.format);
    renderer._compactPipeline = pipelineCache;
    for (const layer of renderer._layers) {
        if (layer.visible) {
            uploadCompactLayer(renderer, layer, pipelineCache);
        }
    }
}

function compactRendererRecord(renderer) {
    const engine = renderer._surface.engine;
    const pass = engine._currentEncoder.beginRenderPass({
        colorAttachments: [{
            view: renderer._surface.scRT._colorView,
            clearValue: renderer.clearColor,
            loadOp: renderer._clear ? "clear" : "load",
            storeOp: "store",
        }],
    });
    const visibleBundles = renderer._visibleBundles;
    visibleBundles.length = 0;
    let drawCalls = 0;
    for (const layer of renderer._layers) {
        if (!layer.visible) {
            continue;
        }
        const compact = layer.data[COMPACT_TEXT_DATA];
        if (!compact?.enabled || compact.instanceCount === 0) {
            continue;
        }
        const gpu = renderer._compactLayerGpu.get(layer);
        if (!gpu.renderBundle || gpu.bundleLayoutVersion !== compact.layoutVersion) {
            const encoder = engine._device.createRenderBundleEncoder({
                colorFormats: [renderer._surface.format],
                sampleCount: 1,
            });
            encoder.setPipeline(renderer._compactPipeline.pipeline);
            encoder.setVertexBuffer(0, renderer._compactPipeline.baseCache.quadVertexBuffer);
            encoder.setVertexBuffer(1, gpu.instanceBuf);
            encoder.setBindGroup(0, gpu.bindGroup);
            encoder.draw(6, compact.instanceCount, 0, 0);
            gpu.renderBundle = encoder.finish();
            gpu.bundleLayoutVersion = compact.layoutVersion;
        }
        visibleBundles.push(gpu.renderBundle);
        drawCalls++;
    }
    if (visibleBundles.length > 0) {
        pass.executeBundles(visibleBundles);
    }
    pass.end();
    return drawCalls;
}

function shouldUseCompactRenderer(renderer) {
    const visibleLayers = renderer._layers.filter((layer) => layer.visible);
    return visibleLayers.length > 0
        && visibleLayers.every((layer) => layer.data[COMPACT_TEXT_DATA]?.enabled);
}

export function createTextRenderer(surface, options) {
    const renderer = createTextRendererBase(surface, options);
    const standardUpdate = renderer._update;
    const standardRecord = renderer._record;
    renderer._compactLayerGpu = new Map();
    renderer._compactMode = false;
    renderer._update = () => {
        const compactMode = shouldUseCompactRenderer(renderer);
        if (compactMode !== renderer._compactMode) {
            renderer._visibleBundles.length = 0;
            if (compactMode) {
                disposeStandardLayerGpu(renderer);
            } else {
                disposeCompactLayerGpu(renderer);
            }
            renderer._compactMode = compactMode;
        }
        if (compactMode) {
            compactRendererUpdate(renderer);
        } else {
            standardUpdate();
        }
    };
    renderer._record = () => renderer._compactMode
        ? compactRendererRecord(renderer)
        : standardRecord();
    return renderer;
}