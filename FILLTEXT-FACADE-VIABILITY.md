# Implementing Excel's `fillText` wrapper with Babylon Lite — does the abstraction hold?

**Status:** POC complete for the simple path. Findings below are measured, not estimated.
**Scope:** `ooui/packages/excel-online-grid-renderer/src/drawing/fillText.ts`.

## Bottom line

**The abstraction mostly holds. Call sites do not need to change.** The Canvas2D-shaped
signature can be backed by Lite for the common path, and a working POC renders an
840-cell grid pixel-correct through it.

What strains is **not the signature** — it's two contracts underneath it: **ambient
clip state** and **synchronous text metrics**. Those need solving regardless of how
the API is shaped, so they are capability gaps, not abstraction gaps.

Recommendation: **keep the abstraction, swap the implementation, add a metrics
contract.** Change call sites later, only as an optimization.

## Which Canvas2D assumptions survive contact with Lite

| Assumption baked into `fillText` | Holds? | Notes |
|---|---|---|
| **Immediate mode** — draw, pixels appear | **Yes** | Bridged at the frame boundary that already exists (`CanvasViewBlockRenderer.render`). The mismatch is *productive*: retained mode is what lets Lite discard redundant redraws. |
| **Implicit identity** — draws are anonymous | **Yes, free** | Retained mode needs stable IDs; `fillTextUnclipped` **already takes `cell`**. No signature change. |
| **Side-channel for a renderer handle** | **Yes, free** | `ExtendedRenderingContext` is already an extension point. |
| **Ambient style state** (`font`, `fillStyle`) | **Yes** | Mirrored in the facade and verified. Bonus: `ctx.font` — Excel's documented #1 canvas cost — stops being a cost at all. |
| **Ambient clip state** (`ctx.clip`) | **No** | **Lite has no clipping.** `fillTextClipped` calls `applyClipping` on every call. Biggest functional gap. |
| **Synchronous metrics** (`measureText`) | **No** | Callers branch on metrics mid-pass (truncation, spill hints, decoration geometry). Lite must supply metrics that *match Canvas2D*, or layout shifts. |
| **One surface, interleaved z-order** | **Workaround** | Solvable by layering: 2D background / Lite text / 2D decorations+borders. Preserves z-order and keeps the change scoped to text. |

## The wrapper is a dispatcher, not a shim

`fillTextClipped` branches into vertical text, rich text, spill-hint drawing,
alignment-fill, formula display, and header models — plus bidi, rotated text,
custom fonts, and rich-value icons. The POC implements the innermost simple path only.

**Implication:** the realistic design is **hybrid** — Lite for the fast path,
Canvas2D fallback for exotic branches, selected *inside* the wrapper. This is
precisely why keeping the abstraction is the right call: it's the natural place to
put that switch, and it keeps call sites untouched.

**Key unknown, and it caps the whole idea:** what fraction of real cells take the
simple path? That's a telemetry question for the Excel team.

## Performance context (why this is worth doing at all)

Measured on an 840-cell block replicating Excel's real differential-render caller:

| Condition | Canvas2D | Lite | Ratio |
|---|---|---|---|
| Uniform font | 0.32 ms/frame | 0.10 ms/frame | **3.2×** |
| Varied font sizes | 0.67 ms/frame | 0.11 ms/frame | **6.1×** |

The structural result matters more than the ratio: **Lite's cost is near-flat**
where Canvas2D scales with redundancy (96× vs 4× degradation) and with style churn
(+106% vs +10%). Lite discarded **99.88%** of redundant per-cell redraws.

**Read this as headroom, not speed.** Honest caveats:
- Absolute saving is ~0.2–0.6 ms/frame per block — a small slice of 16.7 ms.
- Much of the win is that Excel replays 840 cells to repaint 1. Making
  `isCellAreaDirty` actually narrow the loop is a **far cheaper competing fix that
  beats Lite ~7.8×** on that scenario.
- Where all cells genuinely change (scroll, recalc), Lite wins only **~1.6–1.8×**.

## Would we ever want to change the abstraction?

Only as a follow-on. Preserving the Canvas2D signature costs ~30 ns per call to
re-parse a call shape Lite doesn't need — roughly **27% of the measured win** at
Excel's call volume. A declarative/retained API would recover it. That's an
optimization, not a prerequisite.

**What *would* force an abstraction change:** if per-glyph clip fidelity turns out
to be required and can't be met by truncating the string (Excel's existing
`LastVisibleCharIndexHint` suggests it often can), or if `measureText` parity proves
unachievable.

## Open risks, cheapest first

1. **Frame sync** — untested whether a WebGPU layer and a 2D layer composite
   atomically. Shear between text and borders during scroll would be fatal. Cheapest
   test, highest information.
2. **`measureText` parity** — must match Canvas2D or truncation and underlines shift.
3. **Clipping strategy** — truncate-to-fit vs. adding clip support to Lite.
4. **Font weight/family variety** — a second face needs its own curve-set and atlas;
   may break batching. Measurement in progress.
5. **Differential rendering across layers** — two dirty-region sets must stay in
   lockstep or stale borders paint over fresh text.
6. Complex text (RTL, shaping, emoji) and per-glyph font fallback, which Canvas2D
   gets from the OS for free.

## Next steps

Ordered by information gained per unit of effort. The first three are the ones that
could still change the answer.

1. **Frame-sync test** *(cheapest, highest information)*
   Stack a WebGPU canvas and a 2D canvas, scroll them together, look for shear.
   If the two layers don't present atomically, the layered composition plan dies and
   with it the "don't touch the other passes" story. Do this before anything else —
   it's a couple hours and it gates the whole architecture.

2. **Font weight/family variety** *(in progress)*
   Size variety made Lite look better (shared curve-set, shared atlas). Weight/family
   is the opposite case: a second face needs its own curve-set and atlas, and a
   `GlyphRun` names exactly one curve-set, so mixed weights within a block may force
   multiple runs and break batching. This is the measurement most likely to *hurt*
   Lite, which is exactly why it should be finished before the result is circulated
   widely.

3. **`measureText` parity**
   Implement metrics on the facade and diff them against Canvas2D across a realistic
   string corpus. Excel branches on these mid-pass, so a mismatch doesn't degrade
   gracefully — it moves underlines and changes truncation. Cheap to test, and a bad
   result forces an abstraction change (callers would need to stop asking for metrics
   synchronously).

4. **Clipping strategy — decide, then prototype**
   Two candidates: (a) truncate the string to the visible width and skip clipping
   entirely, which Excel's existing `LastVisibleCharIndexHint` suggests is often
   viable; (b) add scissor/clip support to Lite. Pick based on whether partial-glyph
   clipping at the cell edge is actually required.

5. **Quantify the competing fix**
   Measure what Excel would get from simply making `isCellAreaDirty` narrow the loop.
   Our own data says it beats Lite ~7.8× on the headline scenario. Anyone evaluating
   this proposal will ask; better to bring the number than to be handed it. Note the
   two are not mutually exclusive — a caller that skips *and* a renderer that's flat
   is strictly better than either.

6. **Get the simple-path fraction from telemetry**
   The share of real cells that avoid rich text, vertical text, spill hints, and
   exotic fonts sets the ceiling on the entire idea. This is an Excel-team question
   and needs no code from us; it should be asked early because a low number ends the
   investigation cheaply.

7. **Rung-A spike in real Excel** *(only after 1–3 pass)*
   Monkey-patch `ctx.fillText` in a real build to validate the win in situ, on real
   content, before committing to a change inside `fillText.ts`.

**What would end this line of work:** frame sync shows unavoidable tearing;
`measureText` parity proves unachievable; weight variety breaks batching badly; or
telemetry shows the simple path is a minority of cells.
