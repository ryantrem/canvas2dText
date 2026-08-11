# canvas2dText
POC to test performance differences between rendering grid with native `fillText` API vs. other rendering options.

The custom renderers are very simplistic and only renders some mono-space chars

The test renders on on 2 `canvas` elements a grid of 30x28 cells with different text in each cell. The resulting average timing is tracked and displayed.

Results depend on the update pattern. Canvas2D remains strong for isolated edits,
while the retained GPU renderers benefit from full-block batching, incremental
run updates, and resolution-independent zoom.

The UI enables selecting different glyph rendering methods:
- using `putImageData` - precache glyphs as `ImageData` and draw them on the canvas using `putImageData` API
- using `drawImage` - precache glyphs as `BitmapImage` and draw them on the canvas using `drawImage` API
- using `opentype.js` library (hacked version) - precache glyphs drawing path and use opentype to draw on canvas
- using `parallel workers` - multiple Web Worker that use `fillText` to draw parts of the grid in parallel
- using `webgl` - draw text directly to the target WebGL context using [gl-text](https://github.com/gl-vis/gl-text)
- using `babylon.js` - draw the text with the [MSDF text renderer](https://doc.babylonjs.com/addons/msdfText/) addon (one instanced draw call for the whole grid) on an offscreen scene and `drawImage` to target canvas
- using `Babylon Lite` - shape the text with TextShaper and draw the resulting outlines with the WebGPU Slug `TextRenderer`, loaded from the pinned jsDelivr browser bundle

The renderers use OpenSans Regular at 10px where supported. The Babylon.js MSDF renderer uses Roboto at 10px because its font texture and metrics are pre-baked.

The **Dynamic text update** scenario gives every cell a unique deterministic six-character alphanumeric string on every iteration. The driver creates one workload outside the timed regions and passes the same 840 strings to `fillText` and the selected renderer, avoiding both accidental cache-friendly repetition and different random input on the two sides. The local Babylon Lite bundle shapes the 840 eligible ASCII cells in one TextShaper buffer, preserving ligatures, kerning, advances, and offsets. It emits final grid positions directly and keeps one instance slot per input character. Each changing instance is 12 bytes (`x`, `y`, dense glyph index), down from Lite's 80-byte record; glyph bounds and atlas transforms live in a static storage buffer, and ligature slack uses a dead index. Unsupported text falls back to Lite's normal per-line `updateDefaultTextData` path and renderer. Both paths keep shaping, update, and CPU submission inside the timer. Glyph curves and GPU resources stay warm just as browser font and glyph caches do. **High-quality zoom** keeps the 30x28 grid content fixed and measures increasing effective pixel sizes from **Base px** through **Max zoom**. It compares the Canvas2D `fillText` baseline with gl-text (a correctly sized bitmap atlas per zoom step) and Babylon Lite Slug (the same shaped curve data under a `TextLayer.scale` transform). Automatic previews render at Base px; Run performs the configured sweep.

**Localized cell updates** performs a complete left-to-right, top-to-bottom grid sweep per iteration, changing one character in every cell. The driver hands the renderer one cell update at a time so it controls update timing and never asks for a draw; the GPU renderers coalesce their own draw onto the microtask queue, so a burst of updates collapses into a single frame the way an application batches edits, and the timing reflects text update cost rather than one GPU submission per update. `fillText` clears and redraws only the changed cell rectangle. gl-text retains one grid and draw path but repacks and re-uploads all 840 flattened cells for the coalesced draw. Babylon Lite retains one `TextData`, layer, renderer, storage, instance buffer, curve set, and draw group while representing the 840 independently editable cells as 840 `GlyphRun`s and replacing only changed runs. Because `replaceRun` only rejects duplicate references when `previous !== run`, a cell update mutates the glyphs of the run `TextData` already holds and passes that same reference back, so no run or glyph objects are allocated per update.

**Localized cell updates (variable length)** repeats that sweep but each edit also appends or removes a trailing `0`, so the cell's glyph count changes on every update. Fixed-length edits let a renderer overwrite existing storage in place; length changes force it to grow or shrink the cell's allocation, which is what a spreadsheet actually does as a user types. The fixed-length scenario never exercises that path, so it hides the cost.

**Single cell updates (all edits to one cell)** performs the same number of update calls as a full sweep, but every edit targets one cell. Comparing it against the sweep separates cost-per-update from cost-per-changed-cell: a renderer whose redraw is proportional to grid size rather than to what actually changed sees no benefit. Each edit is presented on its own frame, because a user typing into a cell produces one frame per keystroke; the scenario simply compresses that timeline to make the cumulative cost measurable. The driver awaits a microtask between edits so each renderer's own deferred draw fires before the next edit, which keeps the draw policy in the renderers rather than adding a benchmark-only flush entry point. `fillText` is therefore charged for 840 separate clear-and-redraw pairs instead of collapsing them into one, and the GPU renderers are charged for 840 submissions. This is the scenario where per-frame submission cost dominates: it is the only one where `fillText` beats Babylon Lite, and gl-text collapses because it repacks and re-uploads all 840 cells on every one of those frames.

Enable **GPU metrics** before running the WebGL or Babylon Lite renderer to report estimated allocations and average bytes uploaded per measured renderer frame; initialization and warmups are excluded from the upload average. Estimates exclude the canvas surface, driver allocations, and browser-managed overhead. Timings cover CPU-side clear/reset, shaping, update, recording, and submission, not GPU completion.

The panel beside the controls explains what the selected scenario measures, and for the gl-text and Babylon Lite renderers it also summarizes how that renderer behaves in that scenario and how it compares with the `fillText` baseline.

The Babylon Lite renderer loads the published `@babylonjs/lite` bundle from jsDelivr by default. To benchmark an engine change, build the dist in a Babylon Lite checkout with `pnpm --filter babylon-lite build`, copy `packages/babylon-lite/build/dist/index.js` (and its `.map`) to `vendor/babylon-lite/`, then load the page with `?lite=local`. `?lite=cdn` forces the published build and `?lite=<url>` loads an arbitrary one, so the same page can A/B two engine builds. `vendor/` is gitignored, which keeps the published page on the CDN build.

## Running locally

The page needs to be served over HTTP rather than opened from disk, and `serve.json` sets the COOP/COEP headers that cross-origin isolation, and therefore the GPU memory metrics, depend on.

`npm start` runs `server.js`, which reads those headers from `serve.json` and compresses responses with brotli quality 11 and gzip level 9. That matters for the bundle numbers below: `npx serve` also compresses, but it goes through the `compression` middleware, which pins brotli to quality 4 with no way to override it. On the `shape-builder.js` chunk that costs 46 KiB, and it is bad enough that its brotli output is *larger* than its own gzip output, which inverts the comparison. Serving at production quality instead means the transfer sizes in the browser's network panel match the table below. Compression settings do not affect render timings, so the choice of server only changes what the network panel reports.

## Bundle cost

The CDN and `vendor/` builds are Babylon Lite's prebundled `dist/index.js`, which carries the whole engine and is therefore useless for judging what text rendering costs to ship. `npm run build` answers that instead: rollup consumes the npm package's unbundled ESM (`lib/`), tree-shakes it against the exports `babylonLiteBundleEntry.js` names, applies Terser name mangling without compression, and splits the result into two chunks. Compression was intentionally disabled after a controlled build matrix found that it made the hot shaping path 20-45% slower while saving only about 1.5 KiB Brotli. `dist/bundle.js` is a re-export facade with no app code in it, so the chunk sizes are attributable entirely to Babylon Lite and the grid-text extension.

| chunk | raw | gzip | brotli |
| --- | --- | --- | --- |
| `shape-builder.js` — vendored `text-shaper` | 686.5 KiB | 138.7 KiB | 113.3 KiB |
| `babylon-lite.js` — Lite and the grid fast paths | 45.5 KiB | 14.5 KiB | 12.8 KiB |
| `bundle.js` — entry facade | 282 B | 178 B | 150 B |
| *(for reference)* prebundled `dist/index.js` that `?lite=cdn` loads | 4.44 MiB | | |

The split is the interesting part. Lite and the grid extensions contribute about 46 KiB, while **94% of the bundle is `text-shaper`**, the third-party glyph shaping and outline library vendored into the package. Tree-shaking still pays off, but the floor is set by the shaper, not by Lite. Babylon Lite is structured with that in mind: `glyph-extraction` is a separate module specifically so an application that shapes text elsewhere, or ships pre-extracted outlines, can keep `text-shaper` out of its bundle entirely and pay closer to the engine-only figure.

Load the page with `?lite=bundle` to run the benchmark against this build. The ASCII grid fast path is intentionally local because it uses internals from the pinned Lite version; CDN and arbitrary builds without `updateAsciiGridTextData` automatically use the public general-layout API. `dist/` and `node_modules/` are gitignored, so `?lite=bundle` is a local mode and the published page stays on the CDN build.

Try the POC here:

https://nhelfman.github.io/canvas2dText/

![alt text](image.png)
