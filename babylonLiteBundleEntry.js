// Rollup entry point for the tree-shaken Babylon Lite bundle.
//
// The CDN and vendor builds load Babylon Lite's prebundled dist/index.js, which carries
// the whole engine. This entry instead imports the npm package's unbundled ESM (lib/),
// naming only the exports the grid renderer actually calls, so rollup can tree-shake
// everything else away. rollup.config.js then splits what survives into a Babylon Lite
// chunk and a text-shaper chunk, which separates Lite's own cost from the cost of the
// shaping library it depends on.
//
// The re-exported names must stay in sync with the lite.* calls in babylonLiteGridRenderer.js,
// which consumes this module through the same dynamic import it uses for the other builds.

export {
    createDefaultTextData,
    createEngine,
    createTextLayer,
    loadFont,
    registerTextRenderer,
    renderFrame,
} from "@babylonjs/lite";

export {
    createTextRenderer,
    updateDefaultTextData,
    updateTextData,
} from "./babylonLiteCompactTextRenderer.js";
export { updateAsciiGridTextData } from "./babylonLiteAsciiGridText.js";
