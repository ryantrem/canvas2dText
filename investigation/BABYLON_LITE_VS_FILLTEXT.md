# Why Babylon Lite was faster in the original dynamic grid benchmark

Investigation date: 2026-08-10

> **Status:** This report analyzes the original prefix-template benchmark. The
> dynamic scenario has since been corrected: each iteration now uses 840 unique,
> deterministic six-character strings shared by both renderers, and Babylon's
> measured path includes `updateDefaultTextData()` shaping plus grid repacking.
> The historical measurements below explain the former result; they do not
> describe the corrected benchmark's current performance.

## Executive summary

The observed result is real and reproducible, but its meaning is narrower than
"Babylon renders text 2.5x faster than Canvas2D."

The displayed number measures main-thread CPU recording and submission. It does
not wait for either Canvas rasterization or WebGPU execution to finish. In that
CPU producer benchmark:

- Canvas receives 840 independent, generic `fillText()` calls every iteration.
  Each call resolves Canvas text state, looks up or creates text-layout cache
  entries, computes bounds, builds an `SkTextBlob`, updates dirty bounds, and
  records a paint operation.
- The Babylon adapter is specialized for this exact workload. It shapes every
  allowed leading character once during initialization, reuses the stable cell
  suffixes, packs all 5,300 drawable glyphs into one instance buffer, and makes
  one WebGPU submission containing one cached instanced draw.
- Both implementations cache glyph-level work. Canvas does not rerasterize the
  OpenSans outlines from scratch on every `fillText()` call, and Babylon still
  performs substantial CPU packing and a 424,000-byte instance upload on every
  changed frame.

Most of the gap is the fixed cost of 840 generic API calls versus one batched
submission. A static-content control measured 1.02 ms for Canvas and 0.18 ms for
Babylon. For deterministically changing content the same test measured 1.35 ms
and 0.60 ms. Changing content adds work to both paths; it is not the source of
Babylon's advantage.

The strongest qualification is preprocessing. Babylon Lite's ordinary
`layoutText()` took 1.70 ms just to shape/place the same 840 strings, and
`updateDefaultTextData()` took 2.60 ms before rendering. The benchmark avoids
that work with a custom 62-character template cache. Therefore the result does
not generalize to arbitrary Unicode strings, fallback fonts, or unconstrained
cell edits.

## Environment

- Application package: `@babylonjs/lite@1.11.0`
- Browser used for measurements: Chrome 148.0.7778.280 in Electron 42.7.1
- Device pixel ratio: 1
- GPU adapter: NVIDIA Pascal, with WebGPU timestamp queries
- Chromium source inspected: `/workspace/chromium/src` at `b4eb52659283`
- Chromium source version: 153.0.7993.0

The CDN request failed in the integrated browser, so measurements used the
repository's `?lite=bundle` mode after `npm ci && npm run build`. That bundle is
tree-shaken from the same pinned package version.

Representative clean runs were:

| input | iterations | Canvas | Babylon Lite | ratio |
| --- | ---: | ---: | ---: | ---: |
| normal random input | 50 | 1.42 ms | 0.50 ms | 2.84x |
| normal random input | 100 | 1.27 ms | 0.49 ms | 2.59x |
| deterministic changing input | 30 | 1.35 ms | 0.60 ms | 2.25x |
| deterministic constant input | 30 | 1.02 ms | 0.18 ms | 5.67x |

The deterministic control removes accidental consecutive repeats from
`getRandomCharacter()`. The exact ratio varies with profiling, browser load,
and random repeats, but the ordering is stable.

## What the UI timer includes

`measureRenderTime()` in `script.js` performs these steps:

1. Wait for `requestAnimationFrame()`.
2. Call the renderer's clear function.
3. Start `performance.now()`.
4. Await the renderer function.
5. Stop `performance.now()`.
6. Wait for another `requestAnimationFrame()`.

The dynamic Canvas clear is `canvas.width = canvas.width`. It happens before
the start timestamp, so Canvas reset/clear is excluded. A focused measurement
put that reset and state restoration near 0.08 ms on this machine.

Babylon's clear callback is empty. Its `renderFrame()` encodes a render pass
with `loadOp: "clear"`, so the small CPU cost of encoding that clear is inside
its timer. Actual GPU clear execution is outside the timer.

Neither path has an explicit completion fence:

- Canvas paint-record flushing, Skia raster, and compositing occur after the
  JavaScript call returns.
- Babylon calls `GPUQueue.submit()` but not `GPUQueue.onSubmittedWorkDone()`.

The trailing animation frame gives the browser an opportunity to consume the
work and limits unbounded queueing. It does not retroactively add that work to
the displayed duration. Backpressure can still affect later iterations.

The accurate label for the UI value is therefore "CPU update/record/submit
time," not frame latency or GPU render time.

## Canvas2D call path

The relevant Chromium path is:

```text
CanvasRenderingContext2D.fillText()
  BaseRenderingContext2D::fillText()
    BaseRenderingContext2D::DrawTextInternal()
      UpdateStyleAndLayoutTreeForElement()
      AccessFont()
      PlainTextPainter::ComputeInlineSize()
        PlainTextPainter::CreateNode()
          FrameShapeCache lookup or PlainTextNode creation
      Canvas2DRecorderContext::Draw()
        compute dirty rectangle and call WillDraw()
        PlainTextPainter::DrawWithBidiReorder()
          PlainTextPainter::CreateNode()
          ShapeResultBloberizer::Blobs()
          DrawTextBlobs()
            RecordPaintCanvas::drawTextBlob()
              record DrawTextBlobOp

Later, outside the JavaScript timer:
  BaseRenderingContext2D::FlushCanvasInternal()
    Canvas2DResourceProvider::RasterRecord()
      Skia GPU text/atlas work
      compositing and presentation
```

Owning source files in the supplied Chromium checkout:

- `third_party/blink/renderer/modules/canvas/canvas2d/base_rendering_context_2d.cc`
- `third_party/blink/renderer/modules/canvas/canvas2d/canvas_2d_recorder_context.h`
- `third_party/blink/renderer/platform/fonts/plain_text_painter.cc`
- `third_party/blink/renderer/platform/fonts/plain_text_node.cc`
- `third_party/blink/renderer/platform/fonts/shaping/frame_shape_cache.cc`
- `third_party/blink/renderer/platform/fonts/shaping/shape_result_bloberizer.cc`
- `cc/paint/record_paint_canvas.cc`
- `cc/paint/paint_op.cc`

### What Canvas caches

Each Canvas owns a `PlainTextPainter`. It keeps a `FrameShapeCache` per font
fallback list, keyed by text and direction. Entries touched in the current or
previous frame remain available; initial-frame entries receive special
retention. Node and shape caches are each capped at 32,768 entries.

`PlainTextNode` also splits shapeable text at spaces. A cell such as
`"A: 29_27"` becomes approximately these reusable shape items:

```text
"A:"  " "  "29_27"
```

The coordinate suffixes are stable and become shape-cache hits. Within one
frame, only the first occurrence of a new two-character prefix needs its
HarfBuzz result; the other 839 cells reuse it. Canvas is therefore not shaping
all 6,140 input characters from scratch on every frame.

Changing the prefix still changes all 840 complete-string node keys. Canvas
must normalize/segment and create 840 new `PlainTextNode` entries, compute the
width and ink bounds for every call, build 840 text blobs, and record 840 draw
operations. Keeping all cell strings constant avoids those full-node misses,
but it does not remove the 840 API, bounds, blob, dirty-region, and recording
operations.

The Chromium trace showed the expected topology: thousands of
`SkCanvas::drawTextBlob`, `SkCanvas::convertBlobToSlug`, and `SkCanvas::drawSlug`
events, plus `AtlasTextOp`, Canvas shared-image production, and
`RasterCHROMIUM`. Absolute timings from the trace were not used because enabling
the disabled Skia and Dawn trace categories heavily perturbed both pipelines.

Skia's internal `sktext::gpu::Slug` is its GPU text object. It should not be
confused with Babylon Lite's Eric Lengyel-style analytical Slug renderer.

### Canvas scaling controls

A visible-Canvas control consumed each paint record after the timed region so
deferred work could not be discarded. At 840 calls:

- One repeated shaped string: about 0.60 ms median.
- 840 distinct cell strings: about 1.50 ms median.
- Repeated strings of 1 and 80 characters: about 0.50 and 0.90 ms median.

This supports two conclusions:

1. Per-call/node/blob overhead is substantial for these short labels.
2. String diversity and cache misses matter, but JavaScript template-literal
   creation does not. Precomputing the same changing strings did not improve
   the result.

## Babylon Lite call path

Initialization, excluded from measured iterations:

```text
initialize()
  loadFont()
  createDefaultTextData(character probe)
    shape all 62 supported prefixes
    extract and cache outline curves
  updateDefaultTextData(base grid)
    shape the 840 base strings once
  createGridTemplate()
    move lines into grid coordinates
    omit spaces from drawable instances
  createTextLayer()
  createTextRenderer()
  renderFrame()
    create curve/band textures, pipeline, bind groups, buffers and bundle
```

One changed dynamic iteration:

```text
renderGrid(character)
  setGridCharacter(character)
    createRunForCharacter()
      clone and modify 5,300 placed-glyph objects
    updateTextData(replaceRun)
      applyReplaceRun()
      writeRunToSlots()
        packGlyphAtSlot() x 5,300
  renderFrame()
    acquire the current swapchain texture
    uploadLayer()
      queue.writeBuffer(424,000-byte instance range)
      queue.writeBuffer(16-byte color/gamma uniform)
    begin render pass with clear
    execute the cached render bundle
      one draw(6 vertices, 5,300 instances)
    finish command buffer
    queue.submit()
```

The 5,300 drawable instances are exact:

```text
840 * 3                         fixed character, colon and underscore
+ 28 * digits(0..29) = 1,400   column digits repeated for each row
+ 30 * digits(0..27) = 1,380   row digits repeated for each column
= 5,300
```

Spaces affect shaping and suffix position, but have no outline and are omitted
from the GPU instances. Each instance is five `vec4<f32>` attributes, or 80
bytes, so a fully changed frame uploads:

```text
5,300 * 80 = 424,000 bytes
```

The UI reported about 671.8 KiB of tracked persistent GPU allocation. That
excludes the swapchain and driver/browser overhead. Its random-input upload
average can be below 424,016 bytes because `setGridCharacter()` skips the
instance update when the random character repeats consecutively.

### What Babylon caches

The stable resources are:

- Shaped prefix templates for all 62 accepted letters and digits.
- Stable coordinate-suffix glyph IDs and base positions.
- Extracted quadratic outline curves.
- Curve and band data in two persistent `rgba32float` textures. This is a data
  atlas, not a bitmap/MSDF glyph atlas.
- Pipeline, bind groups, instance-buffer allocation and uniform buffer.
- A render bundle containing pipeline/buffer bindings and the one instanced
  draw. It is reused because the glyph count and draw-group layout do not
  change.

The dynamic adapter accepts only
`ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789`. Arbitrary text
requires another shaping/update path.

### CPU decomposition

`investigation/babylonLiteTrace.js` wraps the exact pinned bundle and records
only `updateTextData()` and `renderFrame()`. A deterministic 100-iteration run
measured 0.64 ms total with the instrumentation enabled:

| component | mean | share |
| --- | ---: | ---: |
| app-side `createRunForCharacter()` and surrounding work, inferred | 0.152 ms | 24% |
| `updateTextData()` and 5,300-instance packing | 0.280 ms | 44% |
| `renderFrame()`, upload, encode and submit | 0.208 ms | 33% |

The wrapper adds several `performance.now()` calls, so its 0.64 ms total is
slightly above the clean 0.60 ms deterministic result. The decomposition is
still useful: instance packing is the largest CPU component, not the shader.
Source-map resolution of a sampled CPU profile independently identified
`packGlyphAtSlot()`, `writeRunToSlots()`, and `applyReplaceRun()` as the dominant
Lite functions.

### GPU time

WebGPU timestamp writes around the Babylon render pass produced these results
over 61 clean frames:

| statistic | Slug render pass |
| --- | ---: |
| median | 0.728 ms |
| mean | 0.752 ms |
| p10 | 0.668 ms |
| p90 | 0.818 ms |

This is GPU render-pass execution, not the displayed CPU time. It does not make
an end-to-end Canvas comparison because Canvas2D exposes no equivalent page-level
timestamp query for its later Skia raster pass. CPU and GPU work also overlap,
so adding 0.60 and 0.73 ms would not be a valid steady-state frame time.

## Why the optimized Babylon path wins

Ordered by importance for this scenario:

1. **One batched submission replaces 840 generic API calls.** Canvas must honor
   full `fillText()` semantics independently for every cell. Babylon presents
   one already-resolved instance array to one draw.
2. **The adapter moves shaping out of the measured loop.** It pre-shapes the 62
   legal changing prefixes and the stable grid suffixes. Canvas has good
   word-level caching, but still creates full-string nodes and blobs per call.
3. **Stable layout makes GPU state reusable.** The atlas textures, pipeline,
   bind groups, buffer allocation, and render bundle survive every frame.
4. **CPU and GPU are pipelined.** `queue.submit()` returns without waiting for
   the approximately 0.73 ms GPU pass.
5. **Analytical outlines avoid bitmap glyph rasterization and resolution-specific
   atlases.** This is especially valuable for the zoom scenario. In this
   dynamic benchmark it is less important than batching and preprocessing,
   because the displayed number does not include GPU completion and Skia's
   glyph atlas is already warm.

## The arbitrary-text control

Two controls used Babylon Lite's normal shaping APIs on the same 840 strings:

| operation | median | p10-p90 | rendering included? |
| --- | ---: | ---: | --- |
| `layoutText()` | 1.70 ms | 1.40-2.10 ms | no |
| `updateDefaultTextData()` | 2.60 ms | 2.20-3.00 ms | no |

The `updateDefaultTextData()` control preloaded the supported outline curves, so
the result is not dominated by first-use curve extraction. It includes normal
layout, run creation, glyph-storage checks, and text-data packing. Its 2.60 ms
median is already slower than Canvas's complete CPU recording time before any
WebGPU frame is encoded.

This does not mean Canvas is generally faster than Babylon either. It means the
application-level cache and update model determine the result. The current
Babylon adapter is an effective optimized spreadsheet renderer, not a generic
drop-in equivalent of 840 arbitrary `fillText()` calls.

## Caveats in the current comparison

- The changing value is only the first character. Cell coordinate suffixes are
  stable. The test does not rewrite arbitrary complete strings.
- Canvas and Babylon each call `getRandomCharacter()` independently, so paired
  iterations do not necessarily draw the same character. Deterministic controls
  preserve the conclusion.
- Canvas reset/clear is outside its timer. Babylon render-pass clear encoding is
  inside its timer.
- Canvas may batch recorded text blobs during later Skia GPU rasterization. It
  has 840 CPU API/recording operations, not necessarily 840 final GPU draw calls.
- Babylon's analytical outline coverage and Canvas/Skia's hinted or atlas-raster
  text are not guaranteed to be pixel-identical at 10 px.
- Canvas's internal GPU allocations and uploads are not measured, so the GPU
  memory column cannot support a cross-renderer memory conclusion.
- The result says little about fallback fonts, complex scripts, bidi, ligatures,
  emoji, accessibility text extraction, printing, or arbitrary edits. Canvas
  implements those generic semantics; the custom template adapter does not.

## Recommended benchmark extensions

To answer distinct product questions without mixing them, add separate modes:

1. **CPU producer throughput:** keep the existing metric, but describe it as
   update/record/submit time.
2. **Serialized latency:** optionally await `queue.onSubmittedWorkDone()` for
   WebGPU. Label it clearly; it disables normal CPU/GPU pipelining and is not a
   throughput metric.
3. **GPU pass time:** use timestamp queries for Babylon. Canvas needs browser
   tracing rather than a page API, so do not place incomparable values in one
   UI column.
4. **Constant content:** separates per-frame/per-call overhead from update cost.
5. **Arbitrary full-string updates:** call the normal shaping path, including
   varied lengths and unsupported-before-now characters.
6. **Pre-shaped/incremental updates:** preserve the current optimized adapter
   as its own realistic spreadsheet architecture scenario.
7. **Deterministic input:** cycle through a fixed character sequence so repeats
   and glyph complexity are reproducible.
8. **Scale by cells and glyphs independently:** this exposes whether cost follows
   API-call count, shaped text length, packed instance count, or pixels covered.

## Optimization implications

For a Canvas-based spreadsheet, the largest opportunity is avoiding 840 full
generic calls when only prefixes change. Possible designs include a static
suffix layer plus a dynamic prefix layer, dirty-cell rendering, pre-rendered
cell/glyph images, or a GPU text layer. Merely preconstructing JavaScript strings
does not address the dominant work.

For the Babylon adapter, `createRunForCharacter()` still allocates and copies
5,300 glyph objects each changed frame. Mutating a stable run in place, as the
localized-update path already does, should remove roughly the inferred 0.15 ms
and reduce garbage collection. The renderer also allocates and uploads the
unchanged 16-byte color uniform every frame.

## Reproducing the Lite CPU decomposition

Build the local pinned bundle:

```bash
npm ci
npm run build
```

Open:

```text
http://localhost:8000/?lite=/investigation/babylonLiteTrace.js
```

After Babylon Lite finishes initialization, run this in DevTools before
clicking **Run**:

```js
__babylonLiteTrace.reset();
__babylonLiteTrace.enabled = true;
```

After the run, inspect:

```js
__babylonLiteTrace.updateDefaultTextDataMs;
__babylonLiteTrace.updateTextDataMs;
__babylonLiteTrace.renderFrameMs;
__babylonLiteTrace.glyphCounts;
```

`updateDefaultTextDataMs` is the corrected dynamic scenario's shaping and first
packing pass. The wrapper is opt-in and does not alter the default CDN or
`?lite=bundle` benchmark paths.