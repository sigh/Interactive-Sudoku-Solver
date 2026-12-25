import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import {
  GridTestContext,
  addVarCells,
  createAccumulator,
  assertTouched,
  valueMask,
} from '../helpers/grid_test_utils.js';

ensureGlobalEnvironment();

const { CellGeometry } = await import('../../js/cell_geometry.js');
const { NFA, regexToNFA, javascriptSpecToNFA, SEGMENT_BREAK } = await import('../../js/nfa_builder.js');
const { compressNFA, NFAConstraint } = await import('../../js/solver/nfa_handler.js');
const { RandomIntGenerator } = await import('../../js/util.js');

const makeNfaContext = (numCells, numValues, stateSlack = 256) => {
  const cols = Math.min(numCells, numValues);
  const geometry = CellGeometry.fromGridSize(1, cols, numValues);
  if (numCells > cols) {
    addVarCells(geometry, 'VN', numCells - cols);
  }
  return new GridTestContext({ geometry, stateSlack });
};

const initNfa = (segments, cnfa, numCells, numValues) => {
  const context = makeNfaContext(numCells, numValues);
  const handler = new NFAConstraint(segments, cnfa);
  assert.equal(context.initializeHandler(handler), true);
  return { context, handler, grid: context.grid };
};

const findStartingStateIndex = (cnfa) => {
  for (let i = 0; i < cnfa.numStates; i++) {
    if (cnfa.startingStates.has(i)) {
      return i;
    }
  }
  throw new Error('No starting state found');
};

const getTransitions = (cnfa, stateIndex) => cnfa.transitionEntries.subarray(
  cnfa.transitionOffsets[stateIndex], cnfa.transitionOffsets[stateIndex + 1]);

const getNextStates = (cnfa, stateIndex, value) => {
  const transitionMask = valueMask(value);
  const transitions = getTransitions(cnfa, stateIndex);
  const nextStates = [];
  for (let i = 0; i < transitions.length; i++) {
    const entry = transitions[i];
    if (entry & transitionMask) {
      nextStates.push(entry >>> 16);
    }
  }
  return nextStates;
};

// =============================================================================
// compressNFA tests
// =============================================================================

await runTest('compressNFA should preserve transitions and states', () => {
  const nfa = regexToNFA('(1|2)3', 3);
  const cnfa = compressNFA(nfa);

  const start = findStartingStateIndex(cnfa);
  const statesAfter1 = getNextStates(cnfa, start, 1);
  const statesAfter2 = getNextStates(cnfa, start, 2);
  assert.ok(statesAfter1.length > 0, '1 should transition from start');
  assert.ok(statesAfter2.length > 0, '2 should transition from start');
  assert.deepEqual(getNextStates(cnfa, start, 3), [], '3 is not valid from the start state');

  // Follow path through to accepting state.
  const stateAfter1 = statesAfter1[0];
  const acceptingStates = getNextStates(cnfa, stateAfter1, 3);
  assert.ok(acceptingStates.length > 0, '3 should transition after 1');
  assert.ok(cnfa.acceptingStates.has(acceptingStates[0]), 'final state must be accepting');
});

await runTest('compressNFA should track starting states', () => {
  const nfa = regexToNFA('12', 2);
  const cnfa = compressNFA(nfa);

  let startCount = 0;
  for (let i = 0; i < cnfa.numStates; i++) {
    if (cnfa.startingStates.has(i)) startCount++;
  }
  assert.ok(startCount >= 1, 'should have at least one starting state');
});

await runTest('compressNFA should track accepting states', () => {
  const nfa = regexToNFA('12', 2);
  const cnfa = compressNFA(nfa);

  let acceptCount = 0;
  for (let i = 0; i < cnfa.numStates; i++) {
    if (cnfa.acceptingStates.has(i)) acceptCount++;
  }
  assert.ok(acceptCount >= 1, 'should have at least one accepting state');
});

await runTest('compressNFA should combine symbol masks for same target state', () => {
  // [12] transitions to the same state on either symbol
  const nfa = regexToNFA('[12]', 2);
  const cnfa = compressNFA(nfa);

  const start = findStartingStateIndex(cnfa);
  const transitions = getTransitions(cnfa, start);

  // Should have a single transition entry with mask covering both 1 and 2
  assert.equal(transitions.length, 1, 'should combine into single transition');
  const entry = transitions[0];
  const entryMask = entry & 0xFFFF;
  assert.equal(entryMask, valueMask(1, 2), 'mask should cover both symbols');
});

await runTest('compressNFA should use compact transition entry format', () => {
  const nfa = regexToNFA('12', 2);
  const cnfa = compressNFA(nfa);

  const start = findStartingStateIndex(cnfa);
  const transitions = getTransitions(cnfa, start);

  // Verify entry format: [state: 16 bits, mask: 16 bits]
  const entry = transitions[0];
  const entryMask = entry & 0xFFFF;
  const targetState = entry >>> 16;

  assert.ok(entryMask > 0, 'mask should be non-zero');
  assert.ok(targetState < cnfa.numStates, 'target state should be valid');
});

await runTest('compressNFA should reject NFAs with more than 16 symbols', () => {
  const nfa = new NFA();
  nfa.addStartId(0);
  nfa.addAcceptId(1);
  nfa.addTransition(0, 1, new NFA.Symbol(17));
  assert.throws(() => compressNFA(nfa), /too many symbols/i);
});

// =============================================================================
// NFAConstraint basic enforcement tests
// =============================================================================

await runTest('NFAConstraint should prune cells to supported values', () => {
  const nfa = regexToNFA('12', 4);
  const cnfa = compressNFA(nfa);
  const { handler, grid } = initNfa([[4, 7]], cnfa, 8, 4);
  const accumulator = createAccumulator();

  const result = handler.enforceConsistency(grid, accumulator);
  assert.equal(result, true);
  assert.equal(grid[4], valueMask(1), 'first cell forced to 1');
  assert.equal(grid[7], valueMask(2), 'second cell forced to 2');
  assertTouched(accumulator, [4, 7]);
});

await runTest('NFAConstraint should return false when no valid path exists', () => {
  const nfa = regexToNFA('12', 4);
  const cnfa = compressNFA(nfa);
  const { handler, grid } = initNfa([[0, 1]], cnfa, 2, 4);

  grid[0] = valueMask(2);
  grid[1] = valueMask(2);
  const accumulator = { addForCell() { throw new Error('should not be called'); } };

  const result = handler.enforceConsistency(grid, accumulator);
  assert.equal(result, false);
});

await runTest('NFAConstraint should not touch cells already at supported values', () => {
  const nfa = regexToNFA('12', 4);
  const cnfa = compressNFA(nfa);
  const { handler, grid } = initNfa([[0, 1]], cnfa, 2, 4);

  grid[0] = valueMask(1);
  grid[1] = valueMask(2);
  const accumulator = createAccumulator();

  const result = handler.enforceConsistency(grid, accumulator);
  assert.equal(result, true);
  assertTouched(accumulator, []);
});

await runTest('NFAConstraint should report only changed cells', () => {
  const nfa = regexToNFA('12', 4);
  const cnfa = compressNFA(nfa);
  const { handler, grid } = initNfa([[0, 1]], cnfa, 2, 4);

  grid[0] = valueMask(1); // Already constrained
  const accumulator = createAccumulator();

  handler.enforceConsistency(grid, accumulator);
  assertTouched(accumulator, [1]);
});

// =============================================================================
// NFAConstraint forward pass tests
// =============================================================================

await runTest('NFAConstraint forward pass should fail when first cell has no valid transition', () => {
  const nfa = regexToNFA('12', 2);
  const cnfa = compressNFA(nfa);
  const { handler, grid } = initNfa([[0, 1]], cnfa, 2, 2);

  // First cell only allows 2, but NFA requires 1 first
  grid[0] = valueMask(2);
  grid[1] = valueMask(1, 2);
  const accumulator = createAccumulator();

  const result = handler.enforceConsistency(grid, accumulator);
  assert.equal(result, false);
});

await runTest('NFAConstraint forward pass should fail when middle cell blocks path', () => {
  const nfa = regexToNFA('123', 3);
  const cnfa = compressNFA(nfa);
  const { handler, grid } = initNfa([[0, 1, 2]], cnfa, 3, 3);

  grid[0] = valueMask(1);
  grid[1] = valueMask(3); // Should be 2
  grid[2] = valueMask(1, 2, 3);
  const accumulator = createAccumulator();

  const result = handler.enforceConsistency(grid, accumulator);
  assert.equal(result, false);
});

await runTest('NFAConstraint forward pass tracks reachable states through NFA', () => {
  // With alternation, multiple states may be reachable
  const nfa = regexToNFA('(12|13)', 3);
  const cnfa = compressNFA(nfa);
  const { handler, grid } = initNfa([[0, 1]], cnfa, 2, 3);

  grid[0] = valueMask(1);
  grid[1] = valueMask(2, 3);
  const accumulator = createAccumulator();

  const result = handler.enforceConsistency(grid, accumulator);
  assert.equal(result, true);
  // Both 2 and 3 should remain valid
  assert.equal(grid[1], valueMask(2, 3));
});

// =============================================================================
// NFAConstraint backward pass tests
// =============================================================================

await runTest('NFAConstraint backward pass should fail when final states are not accepting', () => {
  const nfa = regexToNFA('123', 3);
  const cnfa = compressNFA(nfa);
  const { handler, grid } = initNfa([[0, 1, 2]], cnfa, 3, 3);

  // Path 121 - reaches a state but not an accepting one
  grid[0] = valueMask(1);
  grid[1] = valueMask(2);
  grid[2] = valueMask(1); // Should be 3 to reach accepting
  const accumulator = createAccumulator();

  const result = handler.enforceConsistency(grid, accumulator);
  assert.equal(result, false);
});

await runTest('NFAConstraint backward pass should drop non-accepting final states', () => {
  // After `11` the automaton is in the (non-accepting) `1*` loop, which reaches
  // the final layer; only `12` is accepted.
  const cnfa = compressNFA(regexToNFA('1*2', 2));
  const { handler, grid } = initNfa([[0, 1]], cnfa, 2, 2);

  grid[0] = valueMask(1, 2);
  grid[1] = valueMask(1, 2);
  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  assert.deepEqual([...grid.subarray(0, 2)], [valueMask(1), valueMask(2)]);
});

await runTest('NFAConstraint backward pass should prune values not reaching accepting state', () => {
  const nfa = regexToNFA('(12|34)', 4);
  const cnfa = compressNFA(nfa);
  const { handler, grid } = initNfa([[0, 1]], cnfa, 2, 4);

  // Last cell is 2, so first cell must be 1 (not 3)
  grid[0] = valueMask(1, 3);
  grid[1] = valueMask(2);
  const accumulator = createAccumulator();

  const result = handler.enforceConsistency(grid, accumulator);
  assert.equal(result, true);
  assert.equal(grid[0], valueMask(1));
});

await runTest('NFAConstraint backward pass should prune unreachable states', () => {
  const nfa = regexToNFA('1[23]', 3);
  const cnfa = compressNFA(nfa);
  const { handler, grid } = initNfa([[0, 1]], cnfa, 2, 3);

  // Second cell only allows 2
  grid[0] = valueMask(1, 2, 3);
  grid[1] = valueMask(2);
  const accumulator = createAccumulator();

  const result = handler.enforceConsistency(grid, accumulator);
  assert.equal(result, true);
  assert.equal(grid[0], valueMask(1));
});

await runTest('NFAConstraint keeps filtering states after all values have support', () => {
  // Many first-cell paths support both final values. Later states, including
  // ones in another bitset word, must still be kept or rejected individually.
  // Build directly so automaton reduction does not merge the equivalent states.
  const nfa = new NFA();
  const symbols = [1, 2, 3, 4].map(v => new NFA.Symbol(v));
  nfa.addStartId(0);
  nfa.addAcceptId(43);
  nfa.addAcceptId(44);
  for (let state = 1; state <= 41; state++) {
    nfa.addTransition(0, state, symbols[state === 41 ? 1 : 0]);
    nfa.addTransition(state, 43, symbols[0], symbols[1]);
    nfa.addTransition(state, 44, symbols[0], symbols[1]);
  }
  nfa.addTransition(0, 42, symbols[2]);
  nfa.addTransition(42, 43, symbols[2], symbols[3]);
  const cnfa = compressNFA(nfa);
  assert.ok(cnfa.numStates > 32, 'exercise more than one state-set word');
  const { handler, grid } = initNfa([[0, 1]], cnfa, 2, 4);
  const both = valueMask(1, 2);
  grid[0] = valueMask(1, 2, 3, 4);
  grid[1] = both;
  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  assert.deepEqual([...grid.subarray(0, 2)], [both, both]);

  // Reuse the filtered layers with only the later supported path left.
  grid[0] = valueMask(2);
  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  assert.deepEqual([...grid.subarray(0, 2)], [valueMask(2), both]);
});

// =============================================================================
// NFAConstraint with different cell configurations
// =============================================================================

await runTest('NFAConstraint should work with non-contiguous cell indices', () => {
  const nfa = regexToNFA('12', 4);
  const cnfa = compressNFA(nfa);
  const { handler, grid } = initNfa([[5, 10]], cnfa, 15, 4);
  const accumulator = createAccumulator();

  const result = handler.enforceConsistency(grid, accumulator);
  assert.equal(result, true);
  assert.equal(grid[5], valueMask(1));
  assert.equal(grid[10], valueMask(2));
  // Other cells should be untouched
  assert.equal(grid[0], valueMask(1, 2, 3, 4));
});

await runTest('NFAConstraint should handle single cell', () => {
  const nfa = regexToNFA('[12]', 4);
  const cnfa = compressNFA(nfa);
  const { handler, grid } = initNfa([[0]], cnfa, 1, 4);
  const accumulator = createAccumulator();

  const result = handler.enforceConsistency(grid, accumulator);
  assert.equal(result, true);
  assert.equal(grid[0], valueMask(1, 2));
});

await runTest('NFAConstraint should check acceptance on zero-step lines', () => {
  const rejecting = new NFAConstraint([[]], compressNFA(regexToNFA('12', 4)));
  assert.equal(rejecting.enforceConsistency([], createAccumulator()), false);
  assert.equal(rejecting.enforceConsistency([], createAccumulator()), false);

  const accepting = new NFAConstraint([[]], compressNFA(regexToNFA('1*', 4)));
  assert.equal(accepting.enforceConsistency([], createAccumulator()), true);
  assert.equal(accepting.enforceConsistency([], createAccumulator()), true);
});

await runTest('NFAConstraint should handle longer cell sequences', () => {
  const nfa = regexToNFA('1234', 4);
  const cnfa = compressNFA(nfa);
  const { handler, grid } = initNfa([[0, 1, 2, 3]], cnfa, 4, 4);
  const accumulator = createAccumulator();

  const result = handler.enforceConsistency(grid, accumulator);
  assert.equal(result, true);
  assert.equal(grid[0], valueMask(1));
  assert.equal(grid[1], valueMask(2));
  assert.equal(grid[2], valueMask(3));
  assert.equal(grid[3], valueMask(4));
});

// =============================================================================
// NFAConstraint state reuse
// =============================================================================

await runTest('NFAConstraint should be reusable across multiple calls', () => {
  const nfa = regexToNFA('12', 4);
  const cnfa = compressNFA(nfa);
  const { context, handler } = initNfa([[0, 1]], cnfa, 2, 4);

  // First call
  const grid1 = context.grid.slice();
  assert.equal(handler.enforceConsistency(grid1, createAccumulator()), true);
  assert.equal(grid1[0], valueMask(1));

  // Second call with different grid
  const grid2 = context.grid.slice();
  grid2[0] = valueMask(1, 2);
  grid2[1] = valueMask(2, 3);
  assert.equal(handler.enforceConsistency(grid2, createAccumulator()), true);
  assert.equal(grid2[0], valueMask(1));

  // Third call that fails
  const grid3 = context.grid.slice();
  grid3[0] = valueMask(2);
  grid3[1] = valueMask(2);
  assert.equal(handler.enforceConsistency(grid3, createAccumulator()), false);

  // Fourth call should still work after failure
  const grid4 = context.grid.slice();
  grid4[0] = valueMask(1, 2);
  grid4[1] = valueMask(1, 2);
  assert.equal(handler.enforceConsistency(grid4, createAccumulator()), true);
  assert.equal(grid4[0], valueMask(1));
});

await runTest('NFAConstraint should not be affected by earlier calls', () => {
  const nfa = regexToNFA('(12|21)', 2);
  const cnfa = compressNFA(nfa);
  const { context, handler } = initNfa([[0, 1]], cnfa, 2, 2);

  // First call with specific values
  const grid1 = context.grid.slice();
  grid1[0] = valueMask(1);
  grid1[1] = valueMask(2);
  assert.equal(handler.enforceConsistency(grid1, createAccumulator()), true);

  // Second call with different valid values - should not be affected by first
  const grid2 = context.grid.slice();
  grid2[0] = valueMask(2);
  grid2[1] = valueMask(1);
  assert.equal(handler.enforceConsistency(grid2, createAccumulator()), true);
});

// =============================================================================
// NFAConstraint memoization
// =============================================================================

const randomSubset = (rng, mask) => {
  let subset = 0;
  for (let v = mask; v; v &= v - 1) {
    if (rng() < 0.5) subset |= v & -v;
  }
  return subset;
};

// A random nondeterministic automaton over values 1..numValues. Sum-like
// specs give many states (multi-word layers); table specs give irregular
// nondeterminism.
const randomSpec = (rng, numValues, multiSegment) => {
  if (rng() < 0.5) {
    const limit = 20 + Math.floor(rng() * 60);
    const modulus = 2 + Math.floor(rng() * 5);
    return {
      startState: 0,
      transition: (s, v) => {
        if (v === SEGMENT_BREAK) return s % modulus === 0 ? 0 : [];
        return s + v <= limit ? s + v : [];
      },
      accept: (s) => s % modulus === 0,
    };
  }
  const numStates = 3 + Math.floor(rng() * 40);
  const table = [];
  for (let s = 0; s < numStates; s++) {
    const row = [];
    for (let v = 0; v <= numValues; v++) {
      const targets = [];
      const count = Math.floor(rng() * 3);
      for (let k = 0; k < count; k++) targets.push(Math.floor(rng() * numStates));
      row.push(targets);
    }
    table.push(row);
  }
  const accepting = new Set();
  for (let s = 0; s < numStates; s++) if (rng() < 0.4) accepting.add(s);
  return {
    startState: 0,
    transition: (s, v) => table[s][v === SEGMENT_BREAK ? numValues : v - 1],
    accept: (s) => accepting.has(s) || !multiSegment && s === numStates - 1,
  };
};

const recordingAccumulator = () => {
  const calls = [];
  return { calls, addForCell(cell) { calls.push(cell); } };
};

await runTest('NFAConstraint memoized calls match a fresh handler', () => {
  const prng = new RandomIntGenerator(12345);
  const rng = () => prng.randomInt(0x7fffffff) / 0x80000000;
  const numValues = 6;
  const allValues = (1 << numValues) - 1;
  let callsCompared = 0;
  let successes = 0;

  for (let trial = 0; trial < 150; trial++) {
    const multiSegment = rng() < 0.3;
    const cnfa = compressNFA(javascriptSpecToNFA(
      randomSpec(rng, numValues, multiSegment), numValues, { multiSegment }));

    // Split cells 0..numCells-1 into segments. Some lines revisit a cell.
    const numCells = 2 + Math.floor(rng() * 12);
    const segments = [[0]];
    for (let c = 1; c < numCells; c++) {
      if (multiSegment && rng() < 0.3) segments.push([]);
      segments[segments.length - 1].push(c);
    }
    if (rng() < 0.2) segments[segments.length - 1].push(0);
    const makeContext = () => makeNfaContext(numCells, numValues, 0);
    const memoContext = makeContext();
    const memoHandler = new NFAConstraint(segments, cnfa);
    assert.equal(memoContext.initializeHandler(memoHandler), true);

    // Simulate a search: narrow cells, re-run, and sometimes jump back to an
    // earlier grid (widening) or an unrelated one.
    const history = [memoContext.grid.slice()];
    let grid = history[0].slice();
    for (let step = 0; step < 60; step++) {
      const r = rng();
      if (r < 0.15 && history.length) {
        grid = history[Math.floor(rng() * history.length)].slice();
      } else if (r < 0.2) {
        for (let c = 0; c < numCells; c++) {
          grid[c] = randomSubset(rng, allValues) || allValues;
        }
      } else if (r < 0.9) {
        // Narrow a few cells, so some calls see several separate changes.
        const numNarrowed = 1 + Math.floor(rng() * 3);
        for (let k = 0; k < numNarrowed; k++) {
          const cell = Math.floor(rng() * numCells);
          grid[cell] = randomSubset(rng, grid[cell]) || grid[cell];
        }
      }
      // Otherwise re-run on an identical grid.

      const freshContext = makeContext();
      const freshHandler = new NFAConstraint(segments, cnfa);
      freshContext.initializeHandler(freshHandler);
      const expectedGrid = grid.slice();
      const expectedAcc = recordingAccumulator();
      const expected = freshHandler.enforceConsistency(expectedGrid, expectedAcc);

      const actualAcc = recordingAccumulator();
      const actual = memoHandler.enforceConsistency(grid, actualAcc);

      const context = `trial ${trial}, step ${step}`;
      assert.equal(actual, expected, context);
      assert.deepEqual(actualAcc.calls, expectedAcc.calls, context);
      if (expected) {
        assert.deepEqual(grid, expectedGrid, context);
        history.push(grid.slice());
        successes++;
      } else {
        grid = history[Math.floor(rng() * history.length)].slice();
      }
      callsCompared++;
    }
  }
  // Guard against a generator that only produces failing grids.
  assert.ok(successes > callsCompared / 4,
    `only ${successes} of ${callsCompared} calls succeeded`);
});

await runTest('NFAConstraint recomputes after a cell regains values', () => {
  // `(12|34)`: fixing cell 1 to 2 forces cell 0 to 1. Widening cell 1 again
  // must restore cell 0's support for 3, even though the memo says otherwise.
  const cnfa = compressNFA(regexToNFA('(12|34)', 4));
  const { context, handler } = initNfa([[0, 1]], cnfa, 2, 4);
  const allValues = valueMask(1, 2, 3, 4);

  const grid1 = context.grid.slice();
  grid1[1] = valueMask(2);
  assert.equal(handler.enforceConsistency(grid1, createAccumulator()), true);
  assert.deepEqual([...grid1.subarray(0, 2)], [valueMask(1), valueMask(2)]);

  const grid2 = context.grid.slice();
  grid2[0] = allValues;
  grid2[1] = valueMask(2, 4);
  assert.equal(handler.enforceConsistency(grid2, createAccumulator()), true);
  assert.deepEqual([...grid2.subarray(0, 2)], [valueMask(1, 3), valueMask(2, 4)]);
});

await runTest('NFAConstraint memo reuse handles 31/32/33/63/64-state bit-31 boundaries', () => {
  // Build an NFA with `numStates` states where state `numStates - 1` (bit 31
  // of word 0 or word 1 for 32/64 states) is reachable at every middle step
  // and participates in accepting paths. Repeated narrow/widen sequences must
  // match a freshly constructed handler.
  const numCells = 6;
  const all = valueMask(1, 2, 3);
  const sequences = [
    [all, all, all, all, all, all],
    [valueMask(1, 2), all, all, all, all, all],
    [valueMask(1), all, valueMask(1, 2), all, all, all],
    [valueMask(1), valueMask(1), valueMask(1, 2), all, valueMask(1, 3), all],
    [valueMask(1), valueMask(1), valueMask(2), all, valueMask(1, 3), all],
    // Widen back to force full recomputation after narrowing.
    [all, all, valueMask(1, 2), all, all, all],
    [all, all, all, all, valueMask(3), all],
  ];

  for (const numStates of [31, 32, 33, 63, 64]) {
    const nfa = new NFA();
    const highState = numStates - 1;
    nfa.addStartId(0);
    // Symbol 1 moves along the full chain so all states exist; symbol 2 jumps
    // directly to `highState` and self-loops there; symbol 3 moves from
    // `highState` back to state 1.
    for (let s = 0; s < highState; s++) {
      nfa.addTransition(s, s + 1, new NFA.Symbol(1));
      nfa.addTransition(s, highState, new NFA.Symbol(2));
    }
    nfa.addTransition(highState, highState, new NFA.Symbol(1));
    nfa.addTransition(highState, highState, new NFA.Symbol(2));
    nfa.addTransition(highState, 1, new NFA.Symbol(3));
    nfa.addAcceptId(highState);
    nfa.addAcceptId(1);

    const cnfa = compressNFA(nfa);
    assert.equal(cnfa.numStates, numStates);
    const cells = Array.from({ length: numCells }, (_, i) => i);
    const { context: reusedCtx, handler: reused } = initNfa([cells], cnfa, numCells, 3);

    for (const seq of sequences) {
      const gReused = reusedCtx.grid.slice();
      gReused.set(seq, 0);
      const { context: freshCtx, handler: fresh } = initNfa([cells], cnfa, numCells, 3);
      const gFresh = freshCtx.grid.slice();
      gFresh.set(seq, 0);

      const okReused = reused.enforceConsistency(gReused, createAccumulator());
      const okFresh = fresh.enforceConsistency(gFresh, createAccumulator());
      assert.equal(okReused, okFresh, `ok mismatch for ${numStates} states`);
      assert.deepEqual([...gReused.subarray(0, numCells)], [...gFresh.subarray(0, numCells)],
        `grid mismatch for ${numStates} states`);
    }
  }
});

// =============================================================================
// NFAConstraint initialize symbol check
// =============================================================================

await runTest('initialize accepts a single-segment NFA over a subset of digits', () => {
  // `[1-5]*` only references symbols 1-5, so numSymbols (5) is below numValues
  // (9). The unused digits just get pruned, so this must not throw.
  const cnfa = compressNFA(regexToNFA('[1-5]*', 9));
  assert.equal(cnfa.numSymbols, 5);
  const context = new GridTestContext({ gridSize: [1, 9], numValues: 9 });
  const handler = new NFAConstraint([[0]], cnfa);

  assert.equal(context.initializeHandler(handler), true);
});

await runTest('initialize accepts a single-segment NFA regardless of symbol count', () => {
  const cnfa = compressNFA(regexToNFA('12', 9));
  const context = new GridTestContext({ gridSize: [1, 9], numValues: 9 });
  const handler = new NFAConstraint([[0, 1]], cnfa);

  assert.equal(context.initializeHandler(handler), true);
});

await runTest('initialize rejects a multi-segment NFA lacking the segment-break symbol', () => {
  // A plain regex has no segment-break symbol, so numSymbols (2) < numValues + 1.
  // Assembling it across two segments must be rejected.
  const cnfa = compressNFA(regexToNFA('12', 9));
  const context = new GridTestContext({ gridSize: [1, 9], numValues: 9 });
  const handler = new NFAConstraint([[0], [1]], cnfa);

  assert.throws(
    () => context.initializeHandler(handler),
    /multiSegment/);
});

await runTest('initialize accepts a correctly compiled multi-segment NFA', () => {
  const spec = {
    startState: 0,
    transition: (s, v) => (v === SEGMENT_BREAK ? 0 : (v > s ? v : [])),
    accept: () => true,
  };
  // multiSegment adds the segment-break symbol at index numValues, so
  // numSymbols == numValues + 1.
  const cnfa = compressNFA(javascriptSpecToNFA(spec, 4, { multiSegment: true }));
  assert.equal(cnfa.numSymbols, 5);
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const handler = new NFAConstraint([[0], [1]], cnfa);

  assert.equal(context.initializeHandler(handler), true);
});

// =============================================================================
// NFAConstraint getNFA
// =============================================================================

await runTest('NFAConstraint getNFA should return the compressed NFA', () => {
  const nfa = regexToNFA('12', 4);
  const cnfa = compressNFA(nfa);
  const handler = new NFAConstraint([[0, 1]], cnfa);

  assert.strictEqual(handler.getNFA(), cnfa);
});

await runTest('NFAConstraint single-word (32-state) path matches multi-word (33-state) path', () => {
  const buildNfa = (addDummyState) => {
    const nfa = new NFA();
    nfa.addStartId(0);
    nfa.addStartId(31);
    for (let s = 0; s < 31; s++) {
      nfa.addTransition(s, s + 1, new NFA.Symbol(1));
      nfa.addTransition(s, 31, new NFA.Symbol(2));
    }
    nfa.addTransition(31, 31, new NFA.Symbol(1));
    nfa.addTransition(31, 1, new NFA.Symbol(3));
    nfa.addTransition(31, 0, new NFA.Symbol(4));  // segment break
    nfa.addTransition(1, 0, new NFA.Symbol(4));   // segment break
    nfa.addAcceptId(31);
    nfa.addAcceptId(1);
    if (addDummyState) {
      // Unreachable state 32 forces layerSize === 2 without changing accepted language.
      nfa.addTransition(32, 32, new NFA.Symbol(1));
    }
    return compressNFA(nfa);
  };

  const cnfa32 = buildNfa(false);
  const cnfa33 = buildNfa(true);
  assert.equal(cnfa32.numStates, 32);
  assert.equal(cnfa33.numStates, 33);

  const all = valueMask(1, 2, 3);
  const sequences = [
    [all, all, all, all, all, all],
    [valueMask(1, 2), all, all, all, all, all],
    [valueMask(1, 2), valueMask(2), all, valueMask(1, 3), all, all],
    [valueMask(2), valueMask(2), valueMask(3), valueMask(1), all, all],
    // Widen back to invalidate the memo and force a full recomputation.
    [all, all, all, all, valueMask(1, 2), all],
    [valueMask(2), valueMask(2), valueMask(2), valueMask(2), valueMask(2), valueMask(2)],
  ];

  // Test both memoized multi-segment and non-memoized repeated-cell lines.
  for (const segments of [[[0, 1, 2], [3, 4, 5]], [[0, 1, 2], [1, 3, 4]]]) {
    const { context: ctx32, handler: h32 } = initNfa(segments, cnfa32, 6, 3);
    const { context: ctx33, handler: h33 } = initNfa(segments, cnfa33, 6, 3);
    assert.equal(h32._layerSize, 1);
    assert.equal(h33._layerSize, 2);

    for (const seq of sequences) {
      const g32 = ctx32.grid.slice();
      const g33 = ctx33.grid.slice();
      g32.set(seq, 0);
      g33.set(seq, 0);
      const q32 = createAccumulator();
      const q33 = createAccumulator();

      assert.equal(h32.enforceConsistency(g32, q32), h33.enforceConsistency(g33, q33));
      assert.deepEqual([...g32.subarray(0, 6)], [...g33.subarray(0, 6)]);
      assert.deepEqual([...q32.touched].sort((a, b) => a - b), [...q33.touched].sort((a, b) => a - b));
    }
  }
});

logSuiteComplete('NFA handler');
