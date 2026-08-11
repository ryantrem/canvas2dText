# Babylon Lite grid-text optimization results

## Scope

The goal was to improve the corrected dynamic benchmark without moving shaping
outside the timer or changing the 840 strings passed to Canvas2D and Babylon.
The metric remains CPU producer time: clear/reset, shaping, update, recording,
and submission. It does not wait for GPU completion or display presentation.

## Corrected baseline

A clean 50-iteration run of the original corrected path measured:

| renderer | mean CPU time |
| --- | ---: |
| Canvas2D `fillText` | 2.45 ms |
| Babylon Lite bundle | 4.91 ms |

Source-level timing of 100 iterations split the native Babylon update into:

| phase | mean |
| --- | ---: |
| per-line layout and shaping | 1.656 ms |
| collect glyph IDs | 0.120 ms |
| curve lookup/storage update | 0.009 ms |
| first instance pack | 0.437 ms |
| adapter repositioning and second pack | about 0.44 ms |
| WebGPU upload/encode/submit | 0.191 ms |

The default layout splits the joined text on newlines and creates a shaper
buffer for each paragraph, so this grid invokes TextShaper 840 times.

## Experiments

### One-pass adapter positioning

The original adapter grouped all glyphs into 840 temporary arrays and then
walked them again. Positioning directly from each glyph's line coordinate
removed those arrays and one traversal. The observed total moved from 4.29 to
4.12 ms, but shaping varied by 0.19 ms between those runs, so the isolated gain
is small relative to noise. The allocation-free implementation was retained.

### Terser build matrix

Terser compression deoptimized the shaping code. Two alternating 50-iteration
runs per variant produced:

| build | Babylon run 1 | Babylon run 2 | Brotli |
| --- | ---: | ---: | ---: |
| unminified | 2.71 ms | 2.83 ms | 129.6 KiB |
| mangle only | 2.72 ms | 2.80 ms | 123.0 KiB |
| one compression pass | 3.43 ms | 3.38 ms | 127.0 KiB |
| compression plus mangle | 4.03 ms | 3.52 ms | 122.0 KiB |
| previous aggressive settings | 3.70 ms | 3.35 ms | 121.5 KiB |

Canvas stayed between 2.24 and 2.30 ms in that matrix. Mangle-only therefore
retains unminified runtime and costs only 1.5 KiB Brotli over the aggressive
build. The production Rollup config now uses that setting.

### Generic pre-pack transform

A generic callback was added between `layoutText` and `updateTextData` to place
glyphs before the first pack. Although it removed the second pack, exposing the
fresh glyph array through another call site changed V8 optimization behavior;
the total remained 4.0-4.4 ms. A data-only variation had the same result. Both
were removed.

### Batched ASCII shaping

The successful path validates simple left-to-right ASCII cells and shapes all
840 strings in one buffer separated by newline characters. Newlines interrupt
cross-cell substitutions, while cluster offsets identify cell boundaries. The
loop emits final grid coordinates directly, so there is no generic line-layout
pass and no second instance pack.

This remains full shaping inside each cell. Tests containing `office`, `ffi`,
`AVATAR`, kerning pairs, and the benchmark workload preserved glyph IDs,
ligatures, advances, and offsets. Unsupported text returns before mutating the
`TextData`, and the adapter uses Lite's public `updateDefaultTextData` path.

### Fixed-capacity instance storage

Six input characters do not always produce six glyphs because OpenSans enables
ligatures. Across frames, the 5,040 characters produced about 5,033-5,039
visible glyphs. That changing run length forced `TextData` through remove/add
slot allocation.

The optimized run retains one slot per input character. Any unused slots are
valid glyph instances with zero alpha. A validation workload produced:

| property | count |
| --- | ---: |
| native visible glyphs | 5,031 |
| optimized visible glyphs | 5,031 |
| total retained instances | 5,040 |
| transparent slack instances | 9 |
| glyph/coordinate mismatches | 0 |

This reduced measured packing from 0.61 to 0.31 ms and keeps the render-bundle
layout stable.

### Compact GPU instances

Lite's standard instance record stores 20 floats (80 bytes): glyph bounds,
anchor and scale, atlas coordinates, band transforms, and color. Only the
anchor and glyph identity change in this uniform-color workload. The compact
path therefore uploads a 12-byte record containing `x`, `y`, and a dense glyph
metadata index. A read-only storage buffer holds 12 static metadata floats per
unique glyph; the vertex shader reconstructs the original inputs before running
the same Slug dilation and fragment shader.

The compact renderer is guarded by the same ASCII-grid path. Calls to Lite's
general update APIs disable compact data, so zoom, localized updates, Unicode,
bidi text, wrapping, and unsupported spacing use the original renderer.

Measured results:

| property | standard | compact | change |
| --- | ---: | ---: | ---: |
| bytes per dynamic instance | 80 B | 12 B | -85% |
| steady-state GPU upload/frame | 393.8 KiB | 59.1 KiB | -85% |
| tracked persistent allocation | 671.8 KiB | 292.2 KiB | -57% |
| isolated update median (hidden-tab A/B) | 3.2 ms | 2.0 ms | -38% |

The timing A/B ran both update algorithms in the same browser process; absolute
times are inflated by the hidden test host, so only the relative result is
meaningful. CDP screenshots of the compact and standard deterministic previews
were byte-for-byte identical (411,544 base64 bytes each). All fallback previews
completed and compact mode could be re-entered after them.

## Final result

Five complete paired 100-iteration runs of the clean local bundle measured:

| run | Canvas2D | Babylon Lite |
| ---: | ---: | ---: |
| 1 | 2.63 ms | 1.83 ms |
| 2 | 2.59 ms | 1.93 ms |
| 3 | 2.66 ms | 2.24 ms |
| 4 | 2.66 ms | 1.70 ms |
| 5 | 2.63 ms | 1.97 ms |
| **mean** | **2.63 ms** | **1.93 ms** |

The optimized Babylon path reduced CPU producer time by about 27% relative to
Canvas2D for this Latin/numeric full-block rewrite. A clean first run measured
1.59 versus 2.30 ms; repeated-run means above are the more conservative result.

## Excel implications

The result supports a hybrid architecture, not replacing every `fillText` call
with one universal Babylon path:

1. Partition visible cells into batches with compatible font, direction,
   script, language, and shaping features.
2. Batch common numeric, formula, identifier, and simple Latin cells while
   retaining the general shaper for mixed-script and bidi content.
3. Give retained cell or block storage modest slack so common edits do not move
   instance slots when glyph counts change.
4. Keep dirty-cell runs for edits; use full-block batching for initial display,
   scroll reveals, and large recalculation updates.

The next decisive experiment is replaying anonymized Excel viewport text and
edit traces. Measure fast-path hit rate, script/font batch fragmentation,
variable-length capacity waste, CPU percentiles, GPU upload bytes, and missed
display frames. Worker shaping is worth testing only as a pipelined throughput
design; synchronous `postMessage` latency is unlikely to improve one-frame
response time.

## Reproducibility

Use `?lite=bundle`. During iterative builds, Chromium retained stale compiled
modules for unchanged URLs even after source files changed. The app module URLs
are versioned, and controlled experiments used fresh bundle paths or a cleared
browser cache. Comparing generated files confirmed byte identity before any
runtime conclusion was accepted.
