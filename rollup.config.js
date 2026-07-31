import { rmSync } from "node:fs";
import { brotliCompressSync, gzipSync } from "node:zlib";
import { nodeResolve } from "@rollup/plugin-node-resolve";
import terser from "@rollup/plugin-terser";

const BABYLON_LITE_CHUNK = "babylon-lite";
const SHAPE_BUILDER_CHUNK = "shape-builder";
const OUTPUT_DIR = "dist";

// Rollup does not clear its output directory, so a chunk that a previous build emitted
// under a name this one no longer uses would linger and be counted as bundle cost.
function cleanOutputDir() {
    return {
        name: "clean-output-dir",
        buildStart() {
            rmSync(OUTPUT_DIR, { recursive: true, force: true });
        },
    };
}

function formatBytes(bytes) {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    const units = ["KiB", "MiB"];
    let value = bytes / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
        value /= 1024;
        unit++;
    }
    return `${value.toFixed(1)} ${units[unit]}`;
}

// Rollup only reports that it wrote the directory, but the point of this build is the
// size of the Babylon Lite chunk, so print raw/gzip/brotli per chunk. Gzip and brotli
// are what a real deployment ships, so they are the numbers worth quoting.
function reportChunkSizes() {
    return {
        name: "report-chunk-sizes",
        generateBundle(_options, bundle) {
            const rows = Object.values(bundle)
                .filter((chunk) => chunk.type === "chunk")
                .map((chunk) => {
                    const raw = Buffer.from(chunk.code, "utf8");
                    return {
                        file: chunk.fileName,
                        raw: formatBytes(raw.byteLength),
                        gzip: formatBytes(gzipSync(raw, { level: 9 }).byteLength),
                        brotli: formatBytes(brotliCompressSync(raw).byteLength),
                    };
                })
                .sort((a, b) => a.file.localeCompare(b.file));
            console.log("\nBundle cost:");
            console.table(rows);
        },
    };
}

export default {
    input: "babylonLiteBundleEntry.js",
    output: {
        dir: OUTPUT_DIR,
        format: "es",
        // Stable import target for ?lite=bundle. The entry module is nothing but re-exports,
        // so this stays a tiny facade and the two chunks below carry the real weight.
        entryFileNames: "bundle.js",
        chunkFileNames: "[name].js",
        // Two chunks, so the cost of Babylon Lite text rendering splits into its two real
        // parts. text-shaper is the glyph shaping and outline library Lite builds text on:
        // a third-party dependency vendored into the package rather than Lite's own code,
        // and it dominates the total. Everything else Lite pulls in goes to the engine
        // chunk, including modules Lite dynamically imports, which would otherwise each
        // land in a separate file and fragment the measurement. The vendored shaper file
        // name carries a content hash, so match only its stable prefix. Module ids are
        // native paths, so normalize before matching or this never fires on Windows.
        manualChunks(id) {
            const path = id.replace(/\\/g, "/");
            if (!path.includes("node_modules/@babylonjs/lite/")) {
                return undefined;
            }
            return path.includes("/_chunks/vendor/text-shaper")
                ? SHAPE_BUILDER_CHUNK
                : BABYLON_LITE_CHUNK;
        },
        generatedCode: "es2015",
        sourcemap: false,
    },
    treeshake: {
        preset: "smallest",
        // The package declares sideEffects: false, so unreferenced modules can be dropped
        // wholesale rather than retained for their evaluation.
        moduleSideEffects: false,
    },
    plugins: [
        cleanOutputDir(),
        nodeResolve({ browser: true }),
        terser({
            ecma: 2020,
            module: true,
            compress: {
                passes: 3,
                unsafe_arrows: true,
                unsafe_methods: true,
                booleans_as_integers: true,
                drop_console: true,
                drop_debugger: true,
                pure_getters: true,
            },
            mangle: { toplevel: true },
            format: { comments: false },
        }),
        reportChunkSizes(),
    ],
};
