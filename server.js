// Static dev server that compresses the way a production deployment does.
//
// `npx serve` is easier to reach for, but it compresses through the `compression`
// middleware, which pins brotli to quality 4 and exposes no way to change it. That
// makes it useless for this repo: the whole point of the ?lite=bundle mode is to see
// what shipping Babylon Lite costs on the wire, and quality 4 brotli is both far from
// what a CDN serves and, on this bundle, actually worse than gzip.
//
// So compress with the same settings rollup.config.js reports (brotli quality 11, gzip
// level 9). The sizes in the browser's network panel then match the build's size table
// and the README, and reflect what a real deployment would transfer.

import { createReadStream, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { extname, join, normalize, resolve, sep } from "node:path";
import { brotliCompressSync, gzipSync } from "node:zlib";

const ROOT = resolve(import.meta.dirname);
const PORT = Number(process.env.PORT) || 8000;
const HOST = process.env.HOST || "127.0.0.1";

// Below this, compression heaers cost more than they save. Matches the conventional
// 1 KiB production threshold, so small files are served identity here too.
const COMPRESS_MIN_BYTES = 1024;

const MIME_TYPES = {
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".ico": "image/x-icon",
    ".jpeg": "image/jpeg",
    ".jpg": "image/jpeg",
    ".js": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".map": "application/json; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".otf": "font/otf",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".ttf": "font/ttf",
    ".txt": "text/plain; charset=utf-8",
    ".wasm": "application/wasm",
    ".woff": "font/woff",
    ".woff2": "font/woff2",
};

// Already-compressed formats only grow when run through brotli or gzip.
const COMPRESSIBLE = new Set([
    ".css",
    ".html",
    ".ico",
    ".js",
    ".json",
    ".map",
    ".mjs",
    ".svg",
    ".txt",
    ".wasm",
]);

// The GPU memory metrics need cross-origin isolation, so the COOP/COEP headers are
// load-bearing rather than boilerplate. Read them from serve.json instead of repeating
// them, so running through `npx serve` and running through this server stay in step.
function loadConfiguredHeaders() {
    let config;
    try {
        config = JSON.parse(readFileSync(join(ROOT, "serve.json"), "utf8"));
    } catch {
        return [];
    }
    const headers = [];
    for (const entry of config.headers ?? []) {
        if (entry.source !== "**/*") {
            // Only the match-everything form is implemented, since that is all this repo
            // uses. Anything narrower would silently not apply, so say so.
            console.warn(`serve.json: ignoring headers for unsupported source "${entry.source}"`);
            continue;
        }
        for (const header of entry.headers ?? []) {
            headers.push([header.key, header.value]);
        }
    }
    return headers;
}

const CONFIGURED_HEADERS = loadConfiguredHeaders();

// Brotli at quality 11 is slow enough to notice on a 674 KiB chunk, so never pay for the
// same bytes twice. Keying on mtime means a rebuild invalidates the entry on its own.
const compressedCache = new Map();

function compress(contents, encoding) {
    return encoding === "br" ? brotliCompressSync(contents) : gzipSync(contents, { level: 9 });
}

function getCompressed(filePath, mtimeMs, encoding, contents) {
    const key = `${filePath}|${mtimeMs}|${encoding}`;
    const cached = compressedCache.get(key);
    if (cached) {
        return cached;
    }
    const started = performance.now();
    const compressed = compress(contents, encoding);
    const elapsed = performance.now() - started;
    // Surface the one-time cost so a slow first paint is explainable rather than mysterious.
    if (elapsed >= 100) {
        console.log(
            `  compressed ${filePath.slice(ROOT.length + 1)} with ${encoding} in ${elapsed.toFixed(0)}ms`
        );
    }
    compressedCache.set(key, compressed);
    return compressed;
}

// Prefer brotli, which every browser running this benchmark supports. q=0 explicitly
// refuses an encoding, so honor that rather than just substring matching.
function negotiateEncoding(acceptEncoding) {
    const accepted = new Map();
    for (const part of (acceptEncoding || "").split(",")) {
        const [name, ...params] = part.trim().split(";");
        if (!name) {
            continue;
        }
        const q = params
            .map((p) => p.trim())
            .find((p) => p.startsWith("q="));
        accepted.set(name.toLowerCase(), q ? Number(q.slice(2)) : 1);
    }
    for (const encoding of ["br", "gzip"]) {
        if ((accepted.get(encoding) ?? accepted.get("*") ?? 0) > 0) {
            return encoding;
        }
    }
    return null;
}

// Resolve inside ROOT only, so a crafted path cannot read the rest of the disk.
function resolveRequestPath(urlPath) {
    let decoded;
    try {
        decoded = decodeURIComponent(urlPath.split("?")[0]);
    } catch {
        return null;
    }
    const candidate = resolve(join(ROOT, normalize(decoded)));
    if (candidate !== ROOT && !candidate.startsWith(ROOT + sep)) {
        return null;
    }
    let stats;
    try {
        stats = statSync(candidate);
    } catch {
        return null;
    }
    if (stats.isDirectory()) {
        const index = join(candidate, "index.html");
        try {
            return { path: index, stats: statSync(index) };
        } catch {
            return null;
        }
    }
    return { path: candidate, stats };
}

function send(res, status, body, headers) {
    res.writeHead(status, headers);
    res.end(body);
}

const server = createServer(async (req, res) => {
    for (const [key, value] of CONFIGURED_HEADERS) {
        res.setHeader(key, value);
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
        send(res, 405, "Method Not Allowed", { "Content-Type": "text/plain; charset=utf-8", Allow: "GET, HEAD" });
        return;
    }

    const resolved = resolveRequestPath(req.url ?? "/");
    if (!resolved) {
        send(res, 404, "Not Found", { "Content-Type": "text/plain; charset=utf-8" });
        return;
    }

    const { path: filePath, stats } = resolved;
    const ext = extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] ?? "application/octet-stream";
    const etag = `"${stats.size.toString(16)}-${Math.trunc(stats.mtimeMs).toString(16)}"`;

    // Dev server: always revalidate, so a rebuilt dist/ is picked up without a hard reload.
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("ETag", etag);
    res.setHeader("Content-Type", contentType);

    if (req.headers["if-none-match"] === etag) {
        send(res, 304, null, {});
        return;
    }

    const compressible = COMPRESSIBLE.has(ext) && stats.size >= COMPRESS_MIN_BYTES;
    const encoding = compressible ? negotiateEncoding(req.headers["accept-encoding"]) : null;

    if (compressible) {
        // Caches must key on the encoding, and must do so even when this particular
        // response ended up uncompressed.
        res.setHeader("Vary", "Accept-Encoding");
    }

    if (!encoding) {
        res.setHeader("Content-Length", String(stats.size));
        if (req.method === "HEAD") {
            res.writeHead(200);
            res.end();
            return;
        }
        res.writeHead(200);
        createReadStream(filePath).pipe(res);
        return;
    }

    let body;
    try {
        body = getCompressed(filePath, stats.mtimeMs, encoding, await readFile(filePath));
    } catch {
        send(res, 500, "Internal Server Error", { "Content-Type": "text/plain; charset=utf-8" });
        return;
    }

    res.setHeader("Content-Encoding", encoding);
    res.setHeader("Content-Length", String(body.byteLength));
    res.writeHead(200);
    res.end(req.method === "HEAD" ? undefined : body);
});

server.listen(PORT, HOST, () => {
    console.log(`Serving ${ROOT}`);
    console.log(`  http://${HOST}:${PORT}`);
    console.log("  brotli quality 11, gzip level 9 (production quality, matches `npm run build` sizes)");
    if (CONFIGURED_HEADERS.length > 0) {
        console.log(`  headers from serve.json: ${CONFIGURED_HEADERS.map(([k]) => k).join(", ")}`);
    }
});
