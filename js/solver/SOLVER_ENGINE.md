# Solver Engine

This document describes the solver engine architecture in detail. For a
higher-level overview of all solver files, see [README.md](README.md).

## Glossary

Canonical terms used throughout the solver. Where legacy synonyms exist
(older docs, branch names), they are listed so searches don't miss them.

| Term | Meaning | Legacy synonyms |
| --- | --- | --- |
| **value** | A displayed integer (e.g. 5). `valueOffset` maps displayed values to internal 1-based values. | — |
| **candidate** | A still-possible value for a cell. Each cell's candidates are stored as a 16-bit **mask** (one bit per value). | possibility |
| **domain** | The candidate values remaining for one cell, represented by its mask. | — |
| **mask** | A bitset over values (single- or multi-bit). | — |
| **cell** | In the solver, always a cell *index*: an integer offset into the grid state. Strings are always **cellIds**. | — |
| **cellId** | An "R1C1"-style string (or a var-cell id). `displayCellId` renders var cells in their `$`-prefixed display form. | — |
| **grid cells** | The 2D puzzle cells (`numGridCells`). | — |
| **var cells** | User-declared extra cells outside the grid, managed by `VarCellRegistry` and addressed uniformly with grid cells. | state cells |
| **search cells** | Grid cells + var cells — everything the search assigns (`numSearchCells`, from `CellGeometry.totalCells()`). | total cells |
| **geometry** (`CellGeometry`) | The structural descriptor of a puzzle: dimensions, value range/offset, grid type, cell id/index codec, var-cell groups, cell adjacency. Metadata only — it holds no candidates or state. | GridShape, shape |
| **shapeSpec** | The `"RxC[~range][~gridType]"` string form of a geometry (e.g. `4x4~9`, `9x9~0-8~Raw`). | gridSpec |
| **grid type** | The implicit constraints on the grid: `Sudoku` adds the latin row/column/box defaults; `Raw` adds none. Non-Sudoku grids reject `REQUIRES_SUDOKU_GRID` constraints and suppress the house-derived optimizations. | — |
| **`Shape`** | The *constraint* that declares a puzzle's geometry (serialized in URLs; distinct from `CellGeometry`). | — |
| **grid** (in `enforceConsistency`) | The per-frame `Uint16Array` holding candidate masks for all search cells *plus* handler state lanes. Also called grid state. | — |
| **handler** (`SudokuConstraintHandler`) | A constraint-enforcement object; the CSP-literature term is *propagator*. | — |
| **`enforceConsistency`** | A handler's propagation step: prune candidates, return `false` on conflict. | enforce |
| **`PropagationQueue`** (`pQueue`) | The queue of handlers run until it is empty or a conflict is found. | HandlerAccumulator, agenda |
| **queue exhaustion / propagation fixed point** | An empty queue means no handlers are scheduled. At a fixed point, another pass would make no further deductions or find a conflict. Queue exhaustion does not guarantee a fixed point. | — |
| **conflict** | A dead end: a cell with no candidates or a handler returning `false`. | contradiction, backtrack trigger |
| **`lastConflictCell`** | The first cell assigned in a failed attempt, remembered in the parent frame. On retry, its ordinary handlers are added to the queue. It need not have caused the conflict. | — |
| **conflict scores** | The cell-weighting search heuristic (decayed conflict counts, normalized by candidate count). **value scores** also influence branch selection. | backtrack triggers |
| **branch candidate** | The selector's unit of branching — a (cells, values) choice proposed by `CandidateSelector`/`candidateFinders`. Distinct from *candidate* (a value). | — |
| **essential** | `essential = false` marks optimizer-derived handlers: redundant for correctness, present for speed, skippable in some paths. | — |
| **aux handlers** | Handlers enqueued only when one of their cells becomes fixed (not on ordinary candidate changes). | — |
| **exclusion cells** (`exclusionCells()`) | Cells that must hold mutually distinct values; feeds `CellExclusions`. | — |
| **handler state lanes** | Per-branch backtrackable storage allocated via the state allocator; saved/restored automatically with the grid state. | extra state, state slots |
| **optimizer** | The init-time pass deriving implied handlers (innies/outies, combined sums, houses, …) that speed up propagation without changing the solution set. | — |
| **house** | A region that must contain every value exactly once (row, column, box, or equivalent). | — |
| **true candidates** | Candidates that appear in at least *threshold* solutions. Sandbox: `trueCandidates`; engine: `solveAllPossibilities`; UI mode: "all possibilities" — one concept, three surfaces. | — |
| **shard** (chaos) | A union-find fragment of a chaos-construction region tracked in `ChaosRegionShardState`. | — |
| **segment break** (`SEGMENT_BREAK`) | The synthetic symbol passed to an NFA `transition` between segments of a multi-segment line; occupies the symbol slot just past the real values. Distinct from the generic "sentinel" values used elsewhere (Lunchbox crust cells, dirty-score markers). | SENTINEL |

## Overview

The solver is a constraint-satisfaction problem (CSP) engine. It combines
**backtracking search** with **constraint propagation**: at each step it picks
a cell, tries a candidate value, and propagates the consequences through all
affected constraints until either a conflict is found (triggering
backtracking) or the propagation queue is empty (and selection continues).

All solving happens inside a Web Worker to avoid blocking the UI.

## Entry Point

`SudokuBuilder.build(constraint, debugOptions)` (in
[sudoku_builder.js](sudoku_builder.js)) is the entry point. It maps each
constraint type to one or more handler instances and creates a `SudokuSolver`.

`SudokuSolver` (in [engine.js](engine.js)) is the public API. It wraps
`InternalSolver`, which contains the actual search loop.

## Initialization

The `SudokuSolver` constructor runs the following setup sequence before any
solving occurs:

1. **Sort handlers** deterministically.
2. **Build `CellExclusions`** — tracks which cell pairs must have distinct
   values, derived from handlers that report `exclusionCells()`.
3. **Initialize default cell priorities** — priorities start at zero so the
  solver can run without optimizer-provided search hints.
4. **Run the optimizer** — `SudokuConstraintOptimizer.optimize()` (in
  [optimizer.js](optimizer.js)) analyzes the handler set, adds derived
  handlers, computes cell priorities, and may select handler metadata used
  during initialization. This doesn't change the solution set but makes
  propagation and search more effective.
5. **Add singleton value-exclusion handlers** — each search cell gets the
    fixed-value exclusion propagation used when a cell becomes known.
6. **Initialize all handlers** — each handler's `initialize()` method can
   modify the initial candidate bitmasks (e.g., a Given handler removes all
   but one candidate) and allocate extra state slots that will be
   saved/restored during backtracking.
7. **Run `postInitialize()` on all handlers** — handlers can inspect the full
   initialized state, but must not mutate it.
8. **Set up propagation, candidate selection, and the search stack** — these
  structures are reused across runs of the same solver.

## Cell Candidates as Bitmasks

Each cell's possible values are stored as a 16-bit integer where each bit
represents one value. By default (values 1–9), bit 0 is value 1, bit 1 is
value 2, and so on. In general, displayed value `v` maps to
`1 << (v - valueOffset - 1)`. For 1-based values, bit 0 is displayed value 1.
This enables fast set operations: AND to intersect, OR to union, popcount to
count remaining candidates.

`LookupTables` (in [lookup_tables.js](lookup_tables.js)) precomputes derived
values for every possible bitmask: `sum[mask]` gives the sum of values in a
bitmask, `rangeInfo[mask]` gives min/max/isFixed for a bitmask, and
`reverse[mask]` reflects values (e.g., 1↔9, 2↔8 in a 9-value grid).
Tables are created lazily per grid size via `LookupTables.get(numValues)`.

## Grid State

The full grid state is a `Uint16Array`. Indices 0 through
`numSearchCells - 1` hold cell candidate bitmasks; indices beyond that hold
handler-allocated state (see State Model below). All stack
frames share a single `ArrayBuffer`; each frame has a `Uint16Array` view into
its portion. When the engine recurses, it removes the tried value from the
branching cell in the current frame (so that value won't be retried on
backtrack), then copies the state into the next frame. When it backtracks, it
decrements the stack depth — the parent frame already has the tried value
removed, and all other cells are unchanged.

## Handlers

Every constraint is enforced by a handler — a subclass of
`SudokuConstraintHandler` (in [handlers.js](handlers.js)). The core
propagation loop is type-agnostic — it interacts with handlers through
this interface:

- **`enforceConsistency(grid, pQueue)`** — inspects the
  bitmasks for its cells, removes invalid candidates, and returns `false`
  if a conflict is detected. Can call `pQueue.addForCell(cell)` to queue
  other handlers watching a changed cell (the queue skips re-queuing the
  currently-active handler); calling it is optional and performance-driven,
  not required for soundness.
- **`initialize(initialGridCells, cellExclusions, geometry, stateAllocator)`** —
  one-time setup before search begins. Can modify initial candidates and
  allocate per-branch state (see below). All handlers share the same mutable
  `initialGridCells` array, so changes from earlier handlers are visible to
  later ones. Return `false` if the constraint is provably impossible.
- **`cells`** — the cell indices this handler constrains. Passed to `super()`
  in the constructor. Controls when the engine queues the handler (it is
  queued whenever any of these cells change), but does not restrict what the
  handler can access — handlers can read and write any index in `grid`.
  `cells` may contain duplicate cell indices (a multiset, e.g. in
  `NFAConstraint`, `SameValues`, and indexing handlers), so consumers that
  care about unique membership versus occurrence counts must distinguish them.
  Passing no cells means the handler is never triggered by propagation; this
  is used for information-only or initialize-only handlers (e.g.,
  `GivenCandidates`, `BoxInfo`).
- **`exclusionCells()`** — cells that must have distinct values. Used to build
  `CellExclusions` and by the optimizer.
- **`postInitialize(readonlyGridState, scratchPool)`** — optional hook after all
  handlers initialize. Do not write to `readonlyGridState`. `scratchPool`
  provides nesting-scoped scratch storage shared within one solver; composites
  that invoke children while holding scratch pass `scratchPool.nested()` to
  them.
- **`candidateFinders(geometry)`** — optional hook for handlers that can
  nominate branch choices that are better than a single cell/value guess.
  Finders are initialized once per `CandidateSelector` and reused across
  searches, so their cell sets must be purely structural (never filtered by a
  branch's transient grid domains).
- **`idStr`** — stable identity used by `HandlerSet` to deduplicate handlers.
  Equivalent handlers should share an ID; unrelated handlers must not collide.
- **`essential`** — defaults to `true`. Optimizer-added performance handlers
  can be marked non-essential and skipped in some fixed-value propagation.

Handler classes are defined across [handlers.js](handlers.js),
[sum_handler.js](sum_handler.js), [nfa_handler.js](nfa_handler.js),
[connected_handler.js](connected_handler.js), and
[chaos_handler.js](chaos_handler.js).

### State Model

Fields on `this` are constant across all search branches — set during
construction or `initialize`, unchanged during search. (The one exception is a
pure memo: a cache keyed on the handler's full input, checked against the
current grid before reuse, so results never depend on call history — see
`NFAConstraint`, [handler_docs/nfa.md](handler_docs/nfa.md) §8.) If a handler
needs per-branch state (state that should be saved and restored during
backtracking), it allocates slots via `stateAllocator.allocate(state)`
during `initialize`. This returns an offset into the grid state array.
During `enforceConsistency`, the allocated state is accessed via
`grid[offset]` — it is saved and restored automatically as the engine
pushes and pops stack frames.

A single boolean flag doesn't need a whole slot:
`stateAllocator.allocateBit()` returns `{ offset, mask }` for one
branch-state bit, packing bits from different handlers into shared
words. Read with `grid[offset] & mask`, set with
`grid[offset] |= mask`. Since the word is saved and restored like any
other state, a set bit clears again on backtrack — the idiom for
running an expensive step at most once per branch (see `ChaosArrow`'s
excluded flag).

`allocate(state, persistUnderOr)` takes one flag: whether an enclosing
`Or` should write the lanes back after running the handler on a scratch
grid. Leave it off (the default) unless the lanes hold refutations that
remain valid for the rest of the search subtree, as an `Or`'s own
eliminated-branch words do. Bits are never persisted.

### Composite safety (`Or` / `And` nesting)

`Or` acquires its temporary scratch/result buffers from the per-solver
`scratchPool` passed to `postInitialize`, shared by nesting depth within one
solver (0- and 1-branch `Or`s never enter the speculative path and do not
allocate scratch). Children receive `scratchPool.nested()`, so ancestors and
descendants use distinct levels while siblings finish before another uses the
same buffers. Every speculative call resets scratch from its input and seeds the
result from its first successful branch, so buffer contents never persist
between calls. Grid state and handler memos remain private.

`Or` speculatively enforces each branch on a scratch copy of the grid and
unions the surviving branches' cell lanes back. While more than one branch
is live, a branch's **handler state lanes are not committed**: they stay
in the scratch grid and are re-derived from their initial values on every
call. Only lanes the branch allocated with `persistUnderOr` (a nested
`Or`'s live-branch words) are written back; `Or` learns them by wrapping
the allocator it hands each branch. Once a single branch remains, `Or`
enforces it
directly on the real grid and everything persists as at top level. A
handler that already obeys the universal invariants — cell writes only
narrow, `false` only when unsatisfiable, a state lane written only by its
allocating handler — is safe to nest with no special effort; `Or` just
leans on those harder (the union assumes subset results, a branch `false`
becomes permanent for the subtree). Nesting adds only two rules beyond
ordinary correctness:

- **State lanes hold branch-scoped facts.** A lane written while enforcing
  branch `b` is only valid for solutions satisfying `b`, so it may be read
  only from *within* the same branch. A lane with an out-of-branch reader
  is **not** nestable — it is the one property the category allowlist
  below actually guards.
- **Re-derive each call; assume no persistence.** A previous call's cell
  writes may have been widened away by the union, so recompute from the
  current grid plus your own lanes. Under a multi-branch `Or`, a leaf's
  own lanes do not persist either, and they must not: a lane recording a
  conclusion drawn from the branch's own pruning (e.g. `SameValues`'
  "satisfied" flag, `Rellik`'s forced set) is only valid for grids that
  keep that pruning, and the union does not. Committing such lanes let a
  branch short-circuit to "satisfied" on a grid that violated it (fixed
  2026-09-20; regression test in `tests/handlers/or.test.js`). Nested
  `Or` eliminations are the exception because, with leaf state reset each
  call, a branch's propagation is a monotone function of a grid that only
  narrows along a search path.

**Declaring safety.** Nesting is gated at build time by
`CompositeConstraintBase._ALLOWED_CATEGORIES` in
[sudoku_constraint.js](../sudoku_constraint.js): a constraint whose
`CATEGORY` is not listed throws `Invalid constraint type` when placed in a
composite. This is the enforcement point — a handler that reads a state
lane from outside its own branch (today: the `ChaosConstruction` family,
whose shard state is shared with the top-level region handler) must keep
its category off that list.

| Handler shape | Nestable? |
| --- | --- |
| Cell-lane only, or private self-read state lane | yes (the common case) |
| Reads a state lane written by another handler / outside its branch | no — keep its category out of `_ALLOWED_CATEGORIES` |

The full soundness model covers invariants I1–I12, the `Sol(n, b)`
conditioning argument, and the per-handler census.
The Or-wrap test harness (`wrapInOr` / `assertOrWrapEquivalent` /
`assertOrWrapNoStateLeak` in
[tests/helpers/grid_test_utils.js](../../tests/helpers/grid_test_utils.js),
adopted in [tests/handlers/or_wrap.test.js](../../tests/handlers/or_wrap.test.js))
drives a bare handler through `Or`'s delta-replay, scratch, and writeback
paths so a broken state lane surfaces as a unit-test failure — add a case
there for any new state-allocating handler.

### Writing `enforceConsistency`

`enforceConsistency` is the hot loop of the solver — it runs millions of
times. Follow these rules:

- **No allocations; prefer lazy `static` typed-array scratch.** Never create
  arrays, objects, closures, or `.subarray()`/`.slice()` views inside
  `enforceConsistency`. For non-reentrant handlers, reuse `static` typed-array
  scratch buffers rather than per-instance buffers: start variable-length
  scratch empty (`new Uint16Array(0)`) and grow lazily in `initialize` rather
  than pre-allocating `GEOMETRY_MAX`. Re-entrant composites (`Or`) must use
  `scratchPool` from `postInitialize`.
- **Keep hot data flat and typed.** Preserve `this.cells` as a `Uint16Array`
  (never reassign it to a plain `Array`), and store hot internal cell/value
  lists as flat typed arrays or CSR (`offsets` + `entries`) rather than nested
  JS arrays. Prefer `stateAllocator.allocateBit()` over `allocate([0])` for
  single-bit branch flags.
- **Write V8-friendly hot loops.** Always iterate `this.cells` and typed arrays
  with indexed `for (let i = 0; i < len; i++)` — never `for...of`, `.forEach`,
  or `.reduce` (12×–30× slower on typed arrays). Hoist invariant `this.*` fields
  to locals, use `const tmp` swaps (not `[a, b] = [b, a]`), use
  `insertionSortInts` for tiny arrays instead of `Array.sort`, and operate
  directly on `Uint32Array` words instead of `BitSet` wrappers or `BigInt`.
- **Only call `addForCell` when the cell actually changed.** Gate every call.
  Unconditional `addForCell` causes cascading redundant handler invocations,
  and omitting `addForCell` is valid when extra propagation hurts search — add
  a brief comment when omitting it on only a subset of a handler's writes so
  intentional omissions stay distinct from oversights.
- **Separate correctness from pruning and speculative guards.** Correctness
  bugs are wrong answers (accepting invalid solutions, rejecting valid ones)
  or crashes/overflows on reachable states. Missing propagation is a
  performance tradeoff, not a bug; don't add defensive guards for states
  builders/callers cannot produce.
- **Use bitwise assignment to update and detect conflict in one step.**
  `if (!(grid[c] &= mask)) return false;` for AND-restriction.
  `if (!(grid[c] ^= value)) return false;` for removing a known single value
  (only when `grid[c] & value` is true).
- **Exit early when already satisfied.** Check for trivially-met conditions
  before doing expensive work (e.g., all values fixed, sum already in range).
- **Use `LookupTables`, `Math.clz32`, and `countOnes16bit`.** Index
  `LookupTables` directly for derived mask properties (`sum`, `rangeInfo`,
  `reverse`, binary keys); use `LookupTables.toIndex` (`31 - Math.clz32`) and
  SWAR `countOnes16bit` instead of loops or ad-hoc tables.

### Reference Implementations

- `House` — general reference for a propagating handler with `exclusionCells`.
- `BinaryConstraint` — simplest non-trivial handler that reads and writes
  only its own cells.
- `ConnectedValues` ([connected_handler.js](connected_handler.js)) — reference
  for lazy `static` scratch, flat sentinel neighbor tables, and branchless
  hot-loop scans.
- `GivenCandidates` — initialize-only handler (no `enforceConsistency`).

## Constraint Propagation

`PropagationQueue` (in [engine.js](engine.js)) is a linked-list queue of
handlers scheduled to run. Handlers notify the queue of candidate changes
through `addForCell`, which enqueues the affected ordinary handlers. The
propagation loop drains the queue until it is empty or a handler returns `false`
(conflict):

```
while queue is not empty:
    take next handler from queue
    call handler.enforceConsistency(gridState, queue)
    if conflict: return false
return true
```

The search loop seeds the queue via `addForFixedCell`, which pushes
the cell's singleton handler (e.g., `UniqueValueExclusion`) to the **front**
of the queue, then enqueues aux and ordinary handlers to the back. During
propagation itself, handlers call `addForCell`, which only enqueues ordinary
handlers — singleton and aux handlers are not triggered by mid-propagation
changes. Already queued handlers are not added again, and `addForCell` excludes
the currently active handler.

## Search Loop

`InternalSolver` uses an explicit stack rather than recursion. Each stack frame
records:

- **`cellDepth`** — how many cells have been fixed so far.
- **`gridState`** — the `Uint16Array` view for this depth.
- **`lastConflictCell`** — the first assigned cell from the failed child attempt;
  `addForCell` adds its ordinary handlers on retry.
- **`newNode`** — whether this is a fresh node or a retry after backtracking.

The loop:

1. `CandidateSelector.selectNextCandidate()` chooses the next assignment or
   assignments. Cells are ranked by conflict score divided by candidate count;
   when all scores are zero it falls back to minimum remaining values (MRV).
2. The values are set in the grid, and the `PropagationQueue` is seeded with
   handlers for the assigned cells.
3. Constraint propagation runs until a conflict or an empty queue.
4. If a conflict is found, `ConflictScores` records it (for future
   ordering), and the loop continues at the same stack depth to try the next
   value. If no values remain, the stack depth is decremented (backtrack).
5. If all cells are solved, a solution is yielded.
6. Otherwise the grid state is copied to the next frame and the stack depth
   is incremented (recurse).

## Conflict Scores & Candidate Selection

`ConflictScores` and `CandidateSelector` (in [candidate_selector.js](candidate_selector.js))
combine several tightly coupled signals:

- **Initial priorities**: seeded by `optimizer.js` (`Σ handler.priority(geometry)`
  per cell, plus linked-cell boosts) before handler initialization. Because scores
  are integer-decayed on conflict count, initial priority magnitudes affect both
  starting rank and responsiveness to early conflict increments.
- **Plain cell ranking**: maximizes
  `(conflictScore * (linkedCellFixed ? 4 : 1) + preferredDigitBonus) / candidateCount`,
  falling back to minimum remaining values (MRV) when all scores are zero. The
  global preferred-digit bonus feeds both ordinary cell ranking and the cutoff
  that gates custom placement branching (`CandidateFinderSet`).
- **Conflict attribution & decay**: when a cell/value assignment leads to a
  conflict, `ConflictScores.increment()` credits the first cell of the tried
  guess or forced-singleton batch (`cellOrder[cellDepth]`) and its value, with
  periodic right-shift decay.
- **Retained `_cellOrder`**: in-place swaps during selection and singleton
  sweeps persist across siblings and backtracks, acting as an implicit tie-breaker
  and forced-batch ordering.
- **Selection & counter invariants**: a final placement branch with one
  remaining location (`count === 1`) can still have multiple remaining values on
  its cell (distinct from a singleton domain). On an exhausted ordinary
  uniqueness proof with no ignored or zero-option branches,
  `guesses + 1 = conflicts + solutions` (guesses and conflicts are coupled by
  the same binary-split accounting, not independent signals).

## Optimization

`SudokuConstraintOptimizer` (in [optimizer.js](optimizer.js)) runs during
initialization. It inspects the existing handlers and adds derived handlers
that tighten propagation. Examples include:

- Adding an optimized `House` handler alongside `AllDifferent` handlers that
  cover a full row/column/box.
- Adding innie/outie sum handlers when a cage partially overlaps a house.
- Merging adjacent sum handlers into combined sums.
- Sharing exclusion sets between cells linked by equality constraints
  (if A=B and A≠C, then B≠C).

Derived handlers are marked as non-essential and can be disabled for debugging.

## Public API

`SudokuSolver` exposes these methods (called from
[solver_worker.js](../solver_worker.js) in response to worker messages):

| Method | Purpose |
|--------|---------|
| `countSolutions(limit)` | Count solutions up to `limit`. |
| `estimatedCountSolutions(maxSamples)` | Estimate solution count using random sampling (Knuth's estimator with exact tails); ends with an exact count once the tree becomes affordable. If `maxSamples` is omitted, sampling continues until the caller aborts. Progress state carries `estimate = { solutions, samples, tails, exact }`. See [ESTIMATION.md](ESTIMATION.md). |
| `nthSolution(n)` | Return the nth solution grid, or `null`. |
| `nthStep(n, stepGuides)` | Return the state at the nth branching point (for step-by-step UI). |
| `solveAllPossibilities(threshold)` | Find all candidate values that appear in at least `threshold` solutions. |
| `validateLayout()` | Check whether the layout constraints alone are solvable. |
| `state()` | Return current counters, elapsed time, and whether solving is done. |

Progress is reported via a callback set with `setProgressCallback(callback, logFrequency)`.
The callback fires every `2^logFrequency` iterations; the caller reads
`state()` to get current counters.

## Key Classes by File

| Class | File | Role |
|-------|------|------|
| `SudokuSolver` | [engine.js](engine.js) | Public API; wraps `InternalSolver`. |
| `InternalSolver` | [engine.js](engine.js) | Search loop, propagation, backtracking. |
| `PropagationQueue` | [engine.js](engine.js) | Linked-list queue for constraint propagation. |
| `HandlerSet` | [engine.js](engine.js) | Maps cells to their handlers; manages add/remove/replace. |
| `CellExclusions` | [engine.js](engine.js) | Tracks which cell pairs must differ. |
| `GridStateAllocator` | [engine.js](engine.js) | Manages the initial grid state buffer and extra handler state. |
| `SudokuConstraintHandler` | [handlers.js](handlers.js) | Base class for all constraint handlers. |
| `SudokuBuilder` | [sudoku_builder.js](sudoku_builder.js) | Maps constraint types to handlers; creates `SudokuSolver`. |
| `SudokuConstraintOptimizer` | [optimizer.js](optimizer.js) | Derives additional handlers during initialization. |
| `CandidateSelector` | [candidate_selector.js](candidate_selector.js) | Cell/value ordering (conflict score per candidate, MRV fallback). |
| `ConflictScores` | [candidate_selector.js](candidate_selector.js) | History heuristic for backtrack-aware ordering. |
| `SeenCandidateSet` | [candidate_selector.js](candidate_selector.js) | Tracks candidates across solutions for `solveAllPossibilities`. |
| `LookupTables` | [lookup_tables.js](lookup_tables.js) | Precomputed bitmask tables (sum, range, reverse). |
