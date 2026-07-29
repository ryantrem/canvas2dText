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

The renderers use OpenSans Regular at 10px where supported. The Babylon.js MSDF renderer uses Roboto at 10px because its font texture and metrics are pre-baked.

Try the POC here:

https://nhelfman.github.io/canvas2dText/

![alt text](image.png)
