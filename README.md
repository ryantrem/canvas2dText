# canvas2dText
POC to test performance differences between rendering grid with native `fillText` API vs. other rendering options.

The custom renderers are very simplistic and only renders some mono-space chars

The test renders on on 2 `canvas` elements a grid of 30x28 cells with different text in each cell. The resulting average timing is tracked and displayed.

We can see from the test page that `fillText` is much more performant than any other options when using `canvas2d`.
It is unclear if there is a more optimize way to improve rendering of the grid on `canvas2d`.
The WebGL renderer is the much faster.

The UI enables selecting different glyph rendering methods:
- using `putImageData` - precache glyphs as `ImageData` and draw them on the canvas using `putImageData` API
- using `drawImage` - precache glyphs as `BitmapImage` and draw them on the canvas using `drawImage` API
- using `opentype.js` library (hacked version) - precache glyphs drawing path and use opentype to draw on canvas
- using `parallel workers` - multiple Web Worker that use `fillText` to draw parts of the grid in parallel
- using `webgl` - draw text directly to the target WebGL context using [gl-text](https://github.com/gl-vis/gl-text)
- using `babylon.js` - draw the text with the [MSDF text renderer](https://doc.babylonjs.com/addons/msdfText/) addon (one instanced draw call for the whole grid) on an offscreen scene and `drawImage` to target canvas
- using `Babylon Lite` - shape the text with TextShaper and draw the resulting outlines with the WebGPU Slug `TextRenderer`, loaded from the pinned jsDelivr browser bundle
- using `Lite fillText facade` - the same Babylon Lite renderer, but driven through a Canvas2D-shaped `fillText(text, x, y)` surface instead of a cell-indexed API, to measure what preserving the `fillText` abstraction costs

The renderers use OpenSans Regular at 10px where supported. The Babylon.js MSDF renderer uses Roboto at 10px because its font texture and metrics are pre-baked.

The **Dynamic text update** scenario preserves the original whole-grid changing-content benchmark. **High-quality zoom** keeps the 30x28 grid content fixed and measures increasing effective pixel sizes from **Base px** through **Max zoom**. It compares the Canvas2D `fillText` baseline with gl-text (a correctly sized bitmap atlas per zoom step) and Babylon Lite Slug (the same shaped curve data under a `TextLayer.scale` transform). Automatic previews render at Base px; Run performs the configured sweep.

**Localized cell updates** performs a complete left-to-right, top-to-bottom grid sweep per iteration, changing one character in every cell. The driver hands the renderer one cell update at a time so it controls update timing and never asks for a draw; the GPU renderers coalesce their own draw onto the microtask queue, so a burst of updates collapses into a single frame the way an application batches edits, and the timing reflects text update cost rather than one GPU submission per update. `fillText` clears and redraws only the changed cell rectangle. gl-text retains one grid and draw path but repacks and re-uploads all 840 flattened cells for the coalesced draw. Babylon Lite retains one `TextData`, layer, renderer, storage, instance buffer, curve set, and draw group while representing the 840 independently editable cells as 840 `GlyphRun`s and replacing only changed runs. Because `replaceRun` only rejects duplicate references when `previous !== run`, a cell update mutates the glyphs of the run `TextData` already holds and passes that same reference back, so no run or glyph objects are allocated per update.

**Localized cell updates (variable length)** repeats that sweep but each edit also appends or removes a trailing `0`, so the cell's glyph count changes on every update. Fixed-length edits let a renderer overwrite existing storage in place; length changes force it to grow or shrink the cell's allocation, which is what a spreadsheet actually does as a user types. The fixed-length scenario never exercises that path, so it hides the cost.

**Single cell updates (all edits to one cell)** performs the same number of update calls as a full sweep, but every edit targets one cell. Comparing it against the sweep separates cost-per-update from cost-per-changed-cell: a renderer whose redraw is proportional to grid size rather than to what actually changed sees no benefit. Each edit is presented on its own frame, because a user typing into a cell produces one frame per keystroke; the scenario simply compresses that timeline to make the cumulative cost measurable. The driver awaits a microtask between edits so each renderer's own deferred draw fires before the next edit, which keeps the draw policy in the renderers rather than adding a benchmark-only flush entry point. `fillText` is therefore charged for 840 separate clear-and-redraw pairs instead of collapsing them into one, and the GPU renderers are charged for 840 submissions. This is the scenario where per-frame submission cost dominates: it is the only one where `fillText` beats Babylon Lite, and gl-text collapses because it repacks and re-uploads all 840 cells on every one of those frames.

Enable **GPU metrics** before running the WebGL or Babylon Lite renderer to report estimated allocations and average bytes uploaded per measured renderer frame; initialization and warmups are excluded from the upload average. Estimates exclude the canvas surface, driver allocations, and browser-managed overhead. Timings cover CPU-side update and submission, not GPU completion.

The panel beside the controls explains what the selected scenario measures, and for the gl-text and Babylon Lite renderers it also summarizes how that renderer behaves in that scenario and how it compares with the `fillText` baseline.

The Babylon Lite renderer loads the published `@babylonjs/lite` bundle from jsDelivr by default. To benchmark an engine change, build the dist in a Babylon Lite checkout with `pnpm --filter babylon-lite build`, copy `packages/babylon-lite/build/dist/index.js` (and its `.map`) to `vendor/babylon-lite/`, then load the page with `?lite=local`. `?lite=cdn` forces the published build and `?lite=<url>` loads an arbitrary one, so the same page can A/B two engine builds. `vendor/` is gitignored, which keeps the published page on the CDN build.

## Lite fillText facade

The **Lite fillText facade** renderer asks a different question from the others. Every other renderer is handed a cell index and can mutate a known glyph template; a real `fillText` call site provides only an opaque string and a pixel position. The facade accepts exactly that, recovers cell identity itself, and drives the same retained Babylon Lite renderer underneath. The gap between it and the `Babylon Lite Slug` arm is the cost of keeping the `fillText` abstraction, which is what decides whether adopting Lite in an application like Excel is an implementation change or a call-site migration. `liteFillTextRenderer.js` documents the design; [FILLTEXT-FACADE-VIABILITY.md](FILLTEXT-FACADE-VIABILITY.md) records what was measured, what it implies, and what remains unknown.

It is a measurement POC, not a drop-in `fillText` replacement: it implements `font`, `beginFrame`, `clearRect`, and `fillText`, and does not implement clipping, `measureText`, rich or vertical text, or per-glyph font fallback.

Two query parameters configure it, and both apply to the `fillText` control arm as well so the two are always compared under the same caller:

- `?callerMode=` selects how the caller behaves when one cell changes. `dirty` (the default) replays only the changed cell, which is what a caller with its own invalidation tracking does. `naive` replays all 840 cells. `excel` models what Excel's differential render actually does: it builds a clip mask from the dirty cells and then runs the text pass over every cell anyway, letting the mask discard the writes, so a one-cell edit still issues 840 `fillText` calls. `excel` is the mode that distinguishes the arms, and it only changes anything in the **Single cell updates** scenario — the sweep scenarios already touch every cell.
- `?fontVariety=` selects font handling. `none` (the default) uses one font for the whole grid, which is the most Lite-favorable assumption available. `size` rotates the font size per cell, which makes both arms pay whatever font variety costs them; the control arm models Excel's `CanvasContextState` font dirty-check so it is not straw-manned.

## Running locally

The page needs to be served over HTTP rather than opened from disk, and `serve.json` sets the COOP/COEP headers that cross-origin isolation, and therefore the GPU memory metrics, depend on.

`npm start` runs `server.js`, which reads those headers from `serve.json` and compresses responses with brotli quality 11 and gzip level 9. That matters for the bundle numbers below: `npx serve` also compresses, but it goes through the `compression` middleware, which pins brotli to quality 4 with no way to override it. On the `shape-builder.js` chunk that costs 46 KiB, and it is bad enough that its brotli output is *larger* than its own gzip output, which inverts the comparison. Serving at production quality instead means the transfer sizes in the browser's network panel match the table below. Compression settings do not affect render timings, so the choice of server only changes what the network panel reports.

## Bundle cost

The CDN and `vendor/` builds are Babylon Lite's prebundled `dist/index.js`, which carries the whole engine and is therefore useless for judging what text rendering costs to ship. `npm run build` answers that instead: rollup consumes the npm package's unbundled ESM (`lib/`), tree-shakes it against the nine exports `babylonLiteBundleEntry.js` names, minifies with terser, and splits the result into two chunks. `dist/bundle.js` is a re-export facade with no app code in it, so the chunk sizes are attributable entirely to Babylon Lite.

| chunk | raw | gzip | brotli |
| --- | --- | --- | --- |
| `shape-builder.js` — vendored `text-shaper` | 675.8 KiB | 137.6 KiB | 112.7 KiB |
| `babylon-lite.js` — Lite's own engine and text code | 33.6 KiB | 12.3 KiB | 11.0 KiB |
| `bundle.js` — entry facade | 311 B | 185 B | 145 B |
| *(for reference)* prebundled `dist/index.js` that `?lite=cdn` loads | 5.10 MiB | | |

The split is the interesting part. Babylon Lite's own contribution is about 34 KiB, while **95% of the bundle is `text-shaper`**, the third-party glyph shaping and outline library vendored into the package. Tree-shaking still pays off — 5.10 MiB down to 710 KiB — but the floor is set by the shaper, not by Lite. Babylon Lite is structured with that in mind: `glyph-extraction` is a separate module specifically so an application that shapes text elsewhere, or ships pre-extracted outlines, can keep `text-shaper` out of its bundle entirely and pay closer to the 34 KiB figure.

Load the page with `?lite=bundle` to run the benchmark against this build. It renders identically to the CDN build and measures the same across all five scenarios, so it is a drop-in substitute rather than a reduced-functionality one. `dist/` and `node_modules/` are gitignored, so `?lite=bundle` is a local mode and the published page stays on the CDN build.

Try the POC here:

https://nhelfman.github.io/canvas2dText/

![alt text](image.png)
