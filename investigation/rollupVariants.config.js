import { rmSync } from "node:fs";
import { nodeResolve } from "@rollup/plugin-node-resolve";
import terser from "@rollup/plugin-terser";

const variants = {
    unminified: undefined,
    mangle: terser({ compress: false, mangle: { toplevel: true }, format: { comments: false } }),
    safe: terser({ compress: { passes: 1 }, mangle: false, format: { comments: false } }),
    safeMangle: terser({ compress: { passes: 1 }, mangle: { toplevel: true }, format: { comments: false } }),
    aggressive: terser({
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
};

function cleanOutput(outputDir) {
    return {
        name: `clean-${outputDir}`,
        buildStart() {
            rmSync(outputDir, { recursive: true, force: true });
        },
    };
}

function manualChunks(id) {
    const path = id.replace(/\\/g, "/");
    if (!path.includes("node_modules/@babylonjs/lite/")) {
        return undefined;
    }
    return path.includes("/_chunks/vendor/text-shaper") ? "shape-builder" : "babylon-lite";
}

export default Object.entries(variants).map(([name, minifier]) => {
    const outputDir = `investigation/dist-${name}`;
    return {
        input: "investigation/babylonLiteNativeBundleEntry.js",
        output: {
            dir: outputDir,
            format: "es",
            entryFileNames: "bundle.js",
            chunkFileNames: "[name].js",
            manualChunks,
            generatedCode: "es2015",
        },
        treeshake: {
            preset: "smallest",
            moduleSideEffects: false,
        },
        plugins: [cleanOutput(outputDir), nodeResolve({ browser: true }), minifier].filter(Boolean),
    };
});
