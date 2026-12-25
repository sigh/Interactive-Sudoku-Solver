# Sequential Constraints via NFAs (regex / line constraints)

This document specifies the constraint-propagation algorithm implemented by the
`NFAConstraint` handler in [nfa_handler.js](../nfa_handler.js). For the solver
engine that drives the handler, see [SOLVER_ENGINE.md](../SOLVER_ENGINE.md); for
the handler interface in general, see [README.md](../README.md). The NFA itself is
built and reduced by [nfa_builder.js](../../nfa_builder.js).

The presentation is self-contained and aimed at a reader comfortable with finite
automata and bitmask manipulation. The handler achieves **generalized arc
consistency (GAC)**: for each cell it removes every value that cannot appear at
that position in *any* sequence the automaton accepts, given the other cells'
current candidates. This is the classic layered-graph `regular` propagator
, specialised to an NFA and to bitset-packed value sets.

## 1. Problem Statement

An `NFAConstraint` applies to an **ordered** list of cells `cell_0 … cell_{k-1}`.
Reading one value from each cell in order yields a sequence

```text
v_0 v_1 … v_{k-1}      with each v_i a value in 1 … numValues
```

and the constraint holds iff that sequence is **accepted** by a fixed
nondeterministic finite automaton (NFA) over the alphabet of grid values.

The goal is GAC pruning: keep a value `v` in `cell_i` iff some accepted sequence
puts `v` at position `i` while every other position stays inside its cell's
current candidate set.

## 2. From Constraint to NFA

The automaton is produced once, at construction, by
[nfa_builder.js](../../nfa_builder.js):

- `regexToNFA` parses a regex (literals, `.`, character classes, `()`, `|`, and
  the `*` `+` `?` `{n,m}` quantifiers) into an NFA by Thompson construction, which
  introduces ε-transitions.
- `javascriptSpecToNFA` builds an NFA from a `(startState, transition, accept)`
  state machine by breadth-first state exploration.
- `optimizeNFA` then **closes over ε-transitions**, **removes dead states** (those
  that cannot lie on any start→accept path within the cell count), and **merges
  simulation-equivalent states** (`reduceBySimulation`). Shrinking the state count
  here directly bounds the handler's per-call work (§7).

A **symbol** corresponds to a grid value: value `v` is symbol index `v − 1`, the
same bit position used in the solver's candidate bitsets. (Any `valueOffset` for
0-based grids is folded in during compilation, so the handler works in unshifted
value space.) A segmented constraint adds one further symbol — the *sentinel*, at
index `numValues` — read at the boundaries between segments (§6). `compressNFA`
finally `seal`s the automaton and converts it to the runtime representation below.

## 3. Representation: `CompressedNFA`

States are numbered `0 … numStates−1` (at most `2^16`, so a state id fits in 16
bits). The compressed form holds three things:

- `startingStates`, `acceptingStates` — `BitSet`s over the state space.
- `transitionEntries` + `transitionOffsets` — a flat CSR `Uint32Array` of the
  outgoing transitions of each state `s` (at indices `transitionOffsets[s] …
  transitionOffsets[s+1]`), with the targets **grouped**: one entry per distinct
  target, carrying the combined set of symbols that lead there.

### 3.1 The packed transition entry

Each entry packs a target and a symbol mask into one 32-bit word:

```text
entry = (target << 16) | symbolMask
```

- the low 16 bits are a **symbol mask** — bit `v−1` is set iff value `v` labels a
  transition `s → target`;
- the high 16 bits are the **target** state.

Two lookups fall out for free, and they are the core trick of the inner loop:

- **Does this transition fire under the cell's candidates?** A candidate set
  `values` is itself a ≤16-bit mask, so `values & entry` keeps only the low 16
  bits (the target in the high bits is masked away because `values < 2^16`). The
  result is non-zero iff some still-possible value labels the transition, and the
  result *is* the set of such values.
- **What is the target?** `entry >>> 16`.

Packing all transitions into one flat `Uint32Array` indexed by offsets gives
cache locality and avoids per-state subarray view indirection in the hot loops.

### 3.2 State-set scratch (allocated once)

A propagation needs the reachable **set** of states at each of the `k+1` cell
boundaries. The constructor allocates one flat `Uint32Array` (`_layerWords`)
holding all `k+1` bitset layers — `layer[i]` is words `[i * layerSize, (i+1) *
layerSize)` — plus a one-layer `_scratchWords` buffer for the forward pass. Both
are reused on every call — propagation allocates nothing — and between calls
`_layerWords` also serves as a memo (§8).

## 4. The Propagation Algorithm

Each call makes two sweeps over the layers. `layer[i]` denotes the `i`-th layer, the
set of NFA states the automaton might be in after reading the first `i` cells. Each
sweep is a double loop — over the states in a layer, and over each state's
transition list — so a call costs `O(k × |active states| × |transitions per
state|)` (§7). A transition `s → t` carries a set of `symbols` (the values that
take `s` to `t`); it **fires** at position `i` when `symbols` intersects
`cell_i`'s candidate set.

```text
function enforceConsistency(grid):
    layer[0] ← startingStates

    # Forward pass: states reachable over a consistent prefix.
    for i in 0 … k-1:
        candidates ← grid[cell_i]
        layer[i+1] ← ∅
        for each state s in layer[i]:
            for each (target, symbols) in transitionLists[s]:
                if symbols ∩ candidates ≠ ∅:           # transition fires
                    add target to layer[i+1]
        if layer[i+1] is empty: return CONFLICT

    # Restrict the final layer to accepting states.
    layer[k] ← layer[k] ∩ acceptingStates
    if layer[k] is empty: return CONFLICT

    # Backward pass: drop states that lie on no accepting path; prune values.
    for i in k-1 … 0:
        candidates ← grid[cell_i]
        support ← ∅
        for each state s in layer[i]:
            kept ← false
            for each (target, symbols) in transitionLists[s]:
                fired ← symbols ∩ candidates
                if fired ≠ ∅ and target ∈ layer[i+1]:
                    support ← support ∪ fired
                    kept ← true
            if not kept: remove s from layer[i]
        if support is empty: return CONFLICT
        if support ≠ candidates:
            grid[cell_i] ← support                     # prune; notify accumulator
    return OK
```

The inner test `symbols ∩ candidates` and the membership test `target ∈ layer[i+1]`
are each a single bitwise operation at runtime — see §3.1 for the packing that makes
them so.

**What the layers mean.** After the forward pass, `layer[i]` is the set of states
reachable from a start state over some value sequence consistent with the first `i`
cells — the *prefix-feasible* states. The backward pass walks right-to-left and
overwrites each `layer[i]` in place, keeping a state only if one of its transitions
fires into the *already-pruned* `layer[i+1]`. Because the pass moves leftward,
`layer[i+1]` by then holds only states that can still reach an accepting state over
a consistent suffix. So afterwards `layer[i]` holds exactly the states that are both
reachable from the start and able to reach an accepting state.

## 5. Soundness and GAC

Consider value `v` kept in `cell_i`. It survives only as a support label: there is
a state `s ∈ layer[i]` with a transition `s → t` labelled by `v` where
`t ∈ layer[i+1]` (the pruned, accepting-path version). Unfolding the layer
meanings:

- `s ∈ layer[i]` ⇒ there is a start→`s` run on values consistent with cells
  `0 … i−1`;
- `t ∈ layer[i+1]` (post-prune) ⇒ there is a `t`→accept run on values consistent
  with cells `i+1 … k−1`;
- the edge `s →_v t` places `v` at position `i`.

Concatenating gives a full accepting sequence that uses `v` at position `i` with
every other position inside its domain — so `v` genuinely has support. Conversely,
any value with no such triple is in no cell's support and is removed. That is
exactly generalized arc consistency for the sequence constraint, and the
conflict checks (an empty `layer[i+1]` in the forward pass, an empty accepting
intersection, or an empty support) fire precisely when no accepting sequence
remains.

Tracking reachable *sets* of states (an on-the-fly subset construction, one set per
layer) is what makes this correct for a *nondeterministic* automaton: ambiguity in
which state the machine is in never loses a supporting path, because every
reachable state is carried.

## 6. Segments

A single `NFAConstraint` can cover several **segments** of cells rather than one
flat sequence — for example one arm per direction of an arrow, all judged by the
same automaton. Segments let the automaton reset or carry state across a boundary
under its own control, instead of the boundary being implicit in the cell order.

A boundary is modelled as one extra symbol, the **sentinel**, read between
segments. The builder ([nfa_builder.js](../../nfa_builder.js)) emits sentinel
transitions when a state machine is compiled with `multiSegment` set; the sentinel
takes symbol index `numValues` (bit `numValues`), one past the real values.
Because the packed transition entry keeps its symbol mask in 16 bits (§3.1), the
sentinel only fits when `numValues ≤ 15`; segmented constraints on larger grids
are rejected when the constraint is built.

### 6.1 Steps

The handler flattens the segments into a single **step** list — the real cells
with a boundary marker (`−1`) inserted between segments:

```text
segments [c_0 c_1] [c_2]      →      steps  c_0  c_1  (−1)  c_2
```

Propagation (§4) runs over the steps instead of the raw cells, with one change to
how each step's value set is chosen:

- a real step contributes its cell's candidate set, `grid[step]`, as before;
- a boundary step (`step < 0`) contributes the singleton **sentinel mask**
  `1 << numValues`, so the only transitions that can fire are sentinel ones.

The layered state pool (§3.2) therefore gains one extra layer per boundary. Both
sweeps are otherwise unchanged: a boundary is just a position whose sole forced
"value" is the sentinel.

### 6.2 Pruning and boundaries

The backward pass narrows a step's cell to its supported values, but a boundary is
not a cell — it has no candidate set to shrink, and its sentinel mask is fixed. So
the write-back is skipped for boundary steps: they still filter the state sets like
any other layer, they just never prune the grid. Everything else in §4 and the GAC
argument of §5 carries over verbatim.

## 7. Implementation Notes

- **16-bit packing.** `(target << 16) | symbolMask` and the `values & entry` /
  `entry >>> 16` pair (§3.1) are the whole reason a transition test is two integer
  ops with no branches on symbols. It relies on candidate sets and symbol masks
  both fitting in the low 16 bits.
- **No per-call allocation.** Both the transition lists and the `k+1`-layer state
  pool are single flat `Uint32Array`s built once; each call only reads and
  writes words.
- **Inlined hot loops.** The forward and backward passes operate directly on the
  bitsets' `.words` arrays — the bit iteration *and* the `add` / `has` / `bitIndex`
  operations are inlined rather than called as `BitSet` methods, because the method
  call overhead was significant. On NFA-heavy puzzles this handler is frequently
  the dominant cost in the whole solve, so the inner loop is kept as tight as
  possible.
- **Small automata.** The compile-time reductions in `optimizeNFA` (dead-state
  removal and simulation merging) keep `numStates` down, which bounds both the
  memory of the state pool and the work per layer.
- **Single-word fast path.** When `numStates ≤ 32` (`_layerSize === 1`),
  `_enforceSingleWord` runs both passes on scalar 32-bit registers directly,
  avoiding inner word loops, `_scratchWords` traffic, `entry >>> 21` shifts,
  and `i * layerSize` multiplies.
- **Incremental between calls.** A full call is `O(k × activeStates ×
  avgTransitions)`. Most calls see a line that barely changed, so the handler
  memoizes the last successful call and redoes only the part that can differ
  (§8).

## 8. Memoization Between Calls

Many calls see a line that is unchanged or only slightly narrowed since the
last call. So after each successful call the handler keeps `_memoValues`, each
step's candidates on return; the layers then hold exactly the states on an
accepted path under those candidates (§4, "What the layers mean").

If no cell has gained a value since, every state on an accepted path now was on
one then, so each stored layer still contains all of them. The next call
therefore reuses the layers:

- **Forward**, a step whose candidates and incoming layer are both unchanged
  leaves its outgoing layer unchanged, so it is skipped. Each recomputed layer
  is intersected with the stored one, which can't lose a needed state.
- **Backward** starts after the last recomputed step, since every later step
  already filters to itself, and stops once the layer at or left of the first
  recomputed step is unchanged, since every layer further left then is too.

If nothing was recomputed, the line is already at its fixpoint. Extra states
that survive the forward pass can't reach acceptance and are removed by the
backward pass, so the result is identical to a from-scratch call.

The memo is not used before the first successful call, after a failed one
(which can leave layers half-written), or when a cell gained a value (e.g.
after a backtrack); the call then runs a full pass. It is keyed only on the
line's candidates, so it is safe under backtracking and `Or`'s scratch grids.
Lines that visit a cell twice are never memoized: pruning one visit changes
what the other sees partway through a pass, so a pass is not idempotent.
