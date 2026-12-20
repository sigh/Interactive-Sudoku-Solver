import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, runTestCases, logSuiteComplete } from '../helpers/test_runner.js';

ensureGlobalEnvironment();

const { SudokuBuilder } = await import('../../js/solver/sudoku_builder.js');
const { SudokuParser } = await import('../../js/sudoku_parser.js');
const { SudokuConstraint } = await import('../../js/sudoku_constraint.js');
const { CellGeometry } = await import('../../js/cell_geometry.js');
const { SudokuSolver, HandlerSet } = await import('../../js/solver/engine.js');
const { SamplingCandidateSelector } = await import('../../js/solver/candidate_selector.js');
const { BitSet } = await import('../../js/util.js');
const {
  SudokuConstraintHandler,
  AllDifferent,
  SearchPriority,
  UniqueValueExclusion,
} = await import('../../js/solver/handlers.js');
const { Sum } = await import('../../js/solver/sum_handler.js');

// ============================================================================
// Test Data
// ============================================================================

// Easy classic 9x9 with unique solution.
const makeEasyClassicConstraint = () => {
  const givens = [
    ['R1C1', 5], ['R1C2', 3], ['R1C5', 7],
    ['R2C1', 6], ['R2C4', 1], ['R2C5', 9], ['R2C6', 5],
    ['R3C2', 9], ['R3C3', 8], ['R3C8', 6],
    ['R4C1', 8], ['R4C5', 6], ['R4C9', 3],
    ['R5C1', 4], ['R5C4', 8], ['R5C6', 3], ['R5C9', 1],
    ['R6C1', 7], ['R6C5', 2], ['R6C9', 6],
    ['R7C2', 6], ['R7C7', 2], ['R7C8', 8],
    ['R8C4', 4], ['R8C5', 1], ['R8C6', 9], ['R8C9', 5],
    ['R9C5', 8], ['R9C8', 7], ['R9C9', 9],
  ];
  return new SudokuConstraint.Container(
    givens.map(([cell, value]) => new SudokuConstraint.Given(cell, value))
  );
};

const EASY_SOLUTION = [5, 3, 4, 6, 7, 8, 9, 1, 2, 6, 7, 2, 1, 9, 5, 3, 4, 8, 1, 9, 8, 3, 4, 2, 5, 6, 7, 8, 5, 9, 7, 6, 1, 4, 2, 3, 4, 2, 6, 8, 5, 3, 7, 9, 1, 7, 1, 3, 9, 2, 4, 8, 5, 6, 9, 6, 1, 5, 3, 7, 2, 8, 4, 2, 8, 7, 4, 1, 9, 6, 3, 5, 3, 4, 5, 2, 8, 6, 1, 7, 9];

const makeEmptyGridConstraint = (shape) => {
  return new SudokuConstraint.Container([new SudokuConstraint.Shape(shape)]);
};

// 4x4 with one given — has multiple solutions.
const makeMultiSolutionConstraint = () => {
  return new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.Given('R1C1', 1),
  ]);
};

// Contradictory puzzle: two givens in same cell.
const makeContradictoryConstraint = () => {
  return new SudokuConstraint.Container([
    new SudokuConstraint.Given('R1C1', 1),
    new SudokuConstraint.Given('R1C2', 1),
    new SudokuConstraint.Given('R1C3', 1),
  ]);
};

const buildSolver = (constraint, debugOptions) => {
  return SudokuBuilder.build(constraint, debugOptions);
};

class ExtraStateHandler extends SudokuConstraintHandler {
  constructor() {
    super([0]);
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    stateAllocator.allocate([0]);
    return true;
  }
}

class FixedPriorityHandler extends SudokuConstraintHandler {
  constructor(cells, priority) {
    super(cells);
    this._priority = priority;
  }

  priority() {
    return this._priority;
  }
}

class LinkedCellsHandler extends SudokuConstraintHandler {
  constructor(links) {
    super([]);
    this._links = Uint16Array.from(links);
  }

  linkedSearchCells() {
    return this._links;
  }
}

class WatchedCellExpandingHandler extends FixedPriorityHandler {
  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    this.cells = Uint8Array.from([0, 2]);
    return true;
  }
}
// ============================================================================
// countSolutions
// ============================================================================

await runTest('countSolutions returns 1 for unique puzzle', () => {
  const solver = buildSolver(makeEasyClassicConstraint());
  assert.equal(solver.countSolutions(), 1);
});

await runTest('countSolutions returns 0 for contradictory puzzle', () => {
  const solver = buildSolver(makeContradictoryConstraint());
  assert.equal(solver.countSolutions(), 0);
});

await runTest('countSolutions returns multiple for under-constrained puzzle', () => {
  const solver = buildSolver(makeMultiSolutionConstraint());
  const count = solver.countSolutions();
  assert.ok(count > 1, `Expected multiple solutions, got ${count}`);
});

await runTest('countSolutions respects limit', () => {
  const solver = buildSolver(makeMultiSolutionConstraint());
  const count = solver.countSolutions(2);
  assert.equal(count, 2);
});

await runTest('countSolutions with limit=1 stops after first', () => {
  const solver = buildSolver(makeMultiSolutionConstraint());
  assert.equal(solver.countSolutions(1), 1);
});

// ============================================================================
// nthSolution
// ============================================================================

await runTest('nthSolution(0) returns first solution', () => {
  const solver = buildSolver(makeEasyClassicConstraint());
  const solution = solver.nthSolution(0);
  assert.ok(solution);
  assert.deepEqual([...solution], EASY_SOLUTION);
});

await runTest('nthSolution returns null for contradictory puzzle', () => {
  const solver = buildSolver(makeContradictoryConstraint());
  assert.equal(solver.nthSolution(0), null);
});

await runTest('nthSolution sequential: n=0 then n=1 on unique puzzle', () => {
  const solver = buildSolver(makeMultiSolutionConstraint());
  const s0 = solver.nthSolution(0);
  const s1 = solver.nthSolution(1);
  assert.ok(s0);
  assert.ok(s1);
  // Different solutions (multi-solution puzzle).
  assert.notDeepEqual([...s0], [...s1]);
});

await runTest('nthSolution(0) can be called multiple times', () => {
  const solver = buildSolver(makeEasyClassicConstraint());
  const s1 = solver.nthSolution(0);
  const s2 = solver.nthSolution(0);
  assert.deepEqual([...s1], [...s2]);
});

// ============================================================================
// solveAllPossibilities
// ============================================================================

await runTest('solveAllPossibilities returns Uint8Array', () => {
  const solver = buildSolver(makeEasyClassicConstraint());
  const result = solver.solveAllPossibilities();
  assert.ok(result instanceof Uint8Array);
});

await runTest('solveAllPossibilities unique puzzle has exactly one candidate per cell', () => {
  const solver = buildSolver(makeEasyClassicConstraint());
  const result = solver.solveAllPossibilities();
  const numValues = 9;
  // Each cell should have exactly one non-zero entry.
  for (let cell = 0; cell < 81; cell++) {
    let nonZeroCount = 0;
    for (let v = 0; v < numValues; v++) {
      if (result[cell * numValues + v] > 0) nonZeroCount++;
    }
    assert.equal(nonZeroCount, 1, `Cell ${cell} should have exactly 1 candidate`);
  }
});

await runTest('solveAllPossibilities multi-solution puzzle has multiple candidates', () => {
  const solver = buildSolver(makeMultiSolutionConstraint());
  const result = solver.solveAllPossibilities();
  const numValues = 4;
  // At least one cell should have multiple candidates.
  let foundMultiple = false;
  for (let cell = 0; cell < 16; cell++) {
    let nonZeroCount = 0;
    for (let v = 0; v < numValues; v++) {
      if (result[cell * numValues + v] > 0) nonZeroCount++;
    }
    if (nonZeroCount > 1) { foundMultiple = true; break; }
  }
  assert.ok(foundMultiple, 'Expected at least one cell with multiple candidates');
});

await runTest('three arrows complete true candidates without exploring redundant subtrees', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Arrow('R3C3', 'R2C2', 'R1C2', 'R2C1'),
    new SudokuConstraint.Arrow('R2C6', 'R3C7', 'R3C8', 'R3C9'),
    new SudokuConstraint.Arrow('R4C3', 'R5C2', 'R5C1', 'R6C1'),
  ]);
  const solver = buildSolver(constraint);
  solver.setProgressCallback(() => {
    assert.ok(solver.state().counters.guesses < 50000,
      'required shaft digits should prune subtrees before candidate search stalls');
  }, 10);
  const counts = solver.solveAllPossibilities();
  // Independently checked by pinning all 729 cell/value pairs in the original
  // solver. These two witnesses appear after the original search first stalls.
  assert.equal([...counts].filter(Boolean).length, 687);
  assert.equal(counts[14 * 9 + 8], 1, 'R2C6=9 is supported');
  assert.equal(counts[6 * 9], 1, 'R1C7=1 is supported');
  assert.equal(solver.state().done, true);
});

await runTest('solveAllPossibilities matches exhaustive counts with parent-frame pruning across thresholds, custom branches, and var cells', () => {
  const cases = [
    // Ordinary multi-solution 4x4 (k=1 and k=2)
    { input: '.Shape~4x4.~R1C1_1', thresholds: [1, 2, 5] },
    // 0-indexed 4x4 with cages and thermo
    { input: '.Shape~4x4~0-3.Cage~3~R1C1~R1C2.Thermo~R3C3~R3C4~R4C4', thresholds: [1, 2] },
    // FullRank exercises RequiredValue custom candidate branches
    { input: '.Shape~4x4.FullRank~R1~3', thresholds: [1, 2] },
    // Partial 6x6 Yin-Yang exercises variable search cells
    { input: '.Shape~6x6~2~YinYang.~R1C1_1~R1C2_1~R2C2_2~R4C4_1~R5C5_2', thresholds: [1, 2] },
    // Partial 6x6 Killer exercises House custom candidate branches
    { input: '.Shape~6x6.Cage~10~R1C1~R1C2~R2C1.Cage~9~R1C3~R1C4~R2C4.Cage~11~R3C1~R3C2~R4C1.Cage~12~R4C4~R5C4~R5C5.Cage~7~R6C5~R6C6.~R1C1_4~R6C1_1', thresholds: [1, 2] },
  ];

  for (const { input, thresholds } of cases) {
    const solver = SudokuBuilder.build(SudokuParser.parseText(input));
    const internal = solver._internalSolver;
    const numSearchCells = internal._numSearchCells;
    const numValues = internal._geometry.numValues;
    const valueOffset = internal._geometry.valueOffset;

    // Collect all solutions via exhaustive search (SeenCandidateSet disabled).
    const allSolutions = [];
    internal.reset();
    internal.run(null, (grid) => {
      allSolutions.push(Array.from(grid, v => Math.clz32(1) - Math.clz32(v)));
    });
    const allowedKeys = new Set(allSolutions.map(s => s.join(',')));

    for (const threshold of thresholds) {
      const expected = new Uint8Array(numSearchCells * numValues);
      for (const sol of allSolutions) {
        for (let i = 0; i < numSearchCells; i++) {
          const idx = i * numValues + sol[i];
          if (expected[idx] < threshold) expected[idx]++;
        }
      }

      const deliveredKeys = new Set();
      const observed = new Uint8Array(numSearchCells * numValues);
      solver.setProgressCallback((data) => {
        for (const sol of data?.solutions ?? []) {
          const indices = Array.from(sol, v => v - 1 - valueOffset);
          const key = indices.join(',');
          assert.ok(allowedKeys.has(key), `${input} k=${threshold}: invalid witness`);
          assert.ok(!deliveredKeys.has(key), `${input} k=${threshold}: duplicate witness`);
          deliveredKeys.add(key);
          for (let i = 0; i < numSearchCells; i++) {
            const idx = i * numValues + indices[i];
            if (observed[idx] < threshold) observed[idx]++;
          }
        }
      }, 4);

      const actual = solver.solveAllPossibilities(threshold);
      solver.setProgressCallback(null, 0);

      assert.deepEqual(actual, expected, `${input} k=${threshold}: counts mismatch`);
      assert.deepEqual(observed, expected, `${input} k=${threshold}: witness counts mismatch`);

      const { counters } = solver.state();
      assert.equal(deliveredKeys.size, counters.solutions,
        `${input} k=${threshold}: delivered witness count mismatch`);
      assert.ok(Math.abs((counters.progressRatio + counters.branchesIgnored) - 1) < 1e-6,
        `${input} k=${threshold}: progressRatio + branchesIgnored = ${counters.progressRatio + counters.branchesIgnored}`);
    }

    assert.equal(solver.countSolutions(), allSolutions.length,
      `${input}: countSolutions after solveAllPossibilities`);
  }
});

// ============================================================================
// validateLayout
// ============================================================================

await runTest('validateLayout returns solution for valid standard layout', () => {
  // Empty 9x9 (no givens) should be a valid layout.
  const constraint = new SudokuConstraint.Container([]);
  const solver = buildSolver(constraint);
  const result = solver.validateLayout();
  assert.ok(result, 'Standard 9x9 should be a valid layout');
});

// ============================================================================
// estimatedCountSolutions
// ============================================================================

await runTest('estimatedCountSolutions returns a positive estimate for a valid puzzle', () => {
  const solver = buildSolver(makeEasyClassicConstraint());
  const estimate = solver.estimatedCountSolutions(50);
  assert.equal(typeof estimate, 'number');
  assert.ok(estimate > 0, `Expected positive estimate, got ${estimate}`);
});

await runTest('estimatedCountSolutions returns 0 for a contradictory puzzle', () => {
  const solver = buildSolver(makeContradictoryConstraint());
  const estimate = solver.estimatedCountSolutions(50);
  assert.equal(estimate, 0);
});

await runTest('estimation throttles progress across short samples and always sends final state', () => {
  const run = (solver, logFrequency) => {
    const updates = [];
    solver.setProgressCallback(() => updates.push(solver.state()), logFrequency);
    const result = solver.estimatedCountSolutions(50);
    assert.equal(solver.state().estimate.samples, 50);
    assert.equal(solver.state().estimate.exact, false);
    assert.deepEqual(updates.at(-1), solver.state());
    return { result, updates };
  };

  const solver = buildSolver(makeEmptyGridConstraint('4x4'));
  const frequent = run(solver, 8);
  assert.ok(frequent.updates.length > 1, 'short samples must accumulate toward periodic updates');
  assert.ok(frequent.updates[0].estimate.samples > 1, 'updates must not fire after every sample');

  const sparse = run(solver, 25);
  assert.equal(sparse.updates.length, 1, 'below the interval, only the final update is sent');
  assert.equal(sparse.result, frequent.result, 'reporting frequency must not affect the estimate');

  const disabled = run(solver, 0);
  assert.equal(disabled.updates.length, 1, 'disabling periodic updates must still send final stats');
  assert.equal(disabled.result, frequent.result);

  const repeated = run(solver, 8);
  assert.deepEqual(
    repeated.updates.map(state => state.estimate.samples),
    frequent.updates.map(state => state.estimate.samples),
    'a new solve must reset the progress interval');
});

await runTestCases('estimation leaves the registered progress callback unchanged', [
  ['after completion', false],
  ['after a reporting error', true],
], (throwOnReport) => {
  const solver = buildSolver(makeEmptyGridConstraint('4x4'));
  const internal = solver._internalSolver;
  let callback;
  solver.setProgressCallback(() => {
    assert.equal(internal._progress.callback, callback);
    if (throwOnReport) throw new Error('reporting failed');
  }, 1);
  callback = internal._progress.callback;

  if (throwOnReport) {
    assert.throws(() => solver.estimatedCountSolutions(50), /reporting failed/);
  } else {
    solver.estimatedCountSolutions(50);
  }

  assert.equal(internal._progress.callback, callback);
});

await runTestCases('estimation completion describes the whole puzzle', [
  ['solution without guesses', makeEasyClassicConstraint, 1, true, 1, false],
  ['contradiction without guesses', makeContradictoryConstraint, 1, true, 0, false],
  ['exact root tail', makeMultiSolutionConstraint, 1000, true, 72, true],
  ['sample cap after a plain path', () => makeEmptyGridConstraint('4x4'), 1, false, null, false],
  ['sample cap after a completed tail', () => makeEmptyGridConstraint('4x4'), 192, false, null, true],
], (constraint, maxSamples, exact, expectedCount, countedTail) => {
  const solver = buildSolver(constraint());
  const internal = solver._internalSolver;
  const estimateSample = internal._estimateSample;
  let lastSample;
  internal._estimateSample = function (...args) {
    return lastSample = estimateSample.apply(this, args);
  };
  const updates = [];
  solver.setProgressCallback(() => updates.push(solver.state()), 1);
  const result = solver.estimatedCountSolutions(maxSamples);
  const finalState = solver.state();
  assert.equal(lastSample.countedTail, countedTail, 'the last sample must exercise the intended exit');
  assert.equal(finalState.done, exact);
  assert.equal(finalState.estimate.exact, exact);
  assert.equal(finalState.estimate.solutions, result);
  if (expectedCount !== null) assert.equal(result, expectedCount);
  if (!exact) assert.equal(finalState.estimate.samples, maxSamples);
  assert.deepEqual(updates.at(-1).estimate, finalState.estimate);
  assert.equal(updates.at(-1).done, finalState.done);
  for (const state of updates) {
    assert.equal(state.done, state.estimate.exact, 'progress must not expose subtree completion');
  }
});

await runTest('internal estimation creates a fresh, fully initialized result on each call', () => {
  const internal = buildSolver(makeMultiSolutionConstraint())._internalSolver;
  internal.estimatedCountSolutions(1000);
  const previous = internal.estimationState;
  const saved = { ...previous };
  assert.equal(previous.exact, true);

  let initial;
  internal.setProgressCallback(() => { initial ??= { ...internal.estimationState }; }, 1);
  internal.estimatedCountSolutions(1);
  assert.deepEqual(initial, { solutions: 0, samples: 0, tails: 0, exact: false });
  assert.notEqual(internal.estimationState, previous);
  assert.deepEqual(previous, saved);
  assert.equal(internal.estimationState.samples, 1);
  assert.equal(internal.estimationState.exact, false);
});

await runTest('state retains an estimate after completion and resets it for another operation', () => {
  const solver = buildSolver(makeMultiSolutionConstraint());
  const updates = [];
  solver.setProgressCallback(() => updates.push(solver.state()), 13);

  assert.equal(solver.estimatedCountSolutions(1000), 72);
  const finalState = solver.state();
  assert.equal(finalState.estimate.solutions, 72);
  assert.equal(finalState.estimate.exact, true);
  assert.deepEqual(finalState.estimate, updates.at(-1).estimate);
  assert.notEqual(finalState.estimate, updates.at(-1).estimate, 'snapshots own their estimate');
  assert.equal(updates[0].estimate.exact, false, 'earlier snapshots must not change');

  solver.estimatedCountSolutions(1);
  assert.equal(solver.state().estimate.exact, false);
  assert.equal(solver.state().estimate.samples, 1);
  solver._internalSolver.reset();
  assert.equal(solver.state().estimate, undefined, 'the internal solver owns the estimate lifecycle');
  solver.estimatedCountSolutions(1);
  solver.countSolutions();
  assert.equal(solver.state().estimate, undefined, 'other operations must not carry an old estimate');
  assert.equal(finalState.estimate.exact, true, 'later runs must not change saved snapshots');
});

await runTest('estimatedCountSolutions counts a small tree exactly', () => {
  const solver = buildSolver(makeMultiSolutionConstraint());
  const estimate = solver.estimatedCountSolutions(1000);
  const { estimate: counters, done } = solver.state();
  assert.equal(estimate, 72);
  assert.equal(done, true);
  assert.equal(counters.exact, true);
  assert.equal(counters.solutions, 72);
  assert.ok(counters.samples > 0 && counters.samples < 1000, `samples=${counters.samples}`);
});

await runTest('estimatedCountSolutions samples a large tree', () => {
  const solver = buildSolver(makeEmptyGridConstraint('6x6'));
  const estimate = solver.estimatedCountSolutions(100);
  const { estimate: counters, done } = solver.state();
  const truth = 28200960;
  assert.equal(counters.exact, false);
  assert.equal(done, false);
  assert.equal(counters.samples, 100);
  assert.equal(counters.solutions, estimate);
  // Deterministic (fixed seed); a loose bound catches a broken estimator.
  assert.ok(Math.abs(estimate / truth - 1) < 0.5, `Expected within 50% of ${truth}, got ${estimate}`);
});

// Replays a choice sequence and advances it like an odometer, so a sample
// can be run once per possible sequence of random choices.
class EnumeratingOptionSelector {
  constructor() { this.choices = []; this.counts = []; this.i = 0; }
  selectValue(values, count) {
    const i = this.i++;
    if (i >= this.choices.length) this.choices.push(0);
    this.counts[i] = count;
    let n = this.choices[i];
    while (n--) values &= values - 1;
    return values & -values;
  }
  probability() { return this.counts.slice(0, this.i).reduce((p, c) => p / c, 1); }
  advance() {
    let j = this.i - 1;
    while (j >= 0 && this.choices[j] + 1 >= this.counts[j]) j--;
    if (j < 0) return false;
    this.choices[j]++;
    this.choices.length = j + 1;
    this.i = 0;
    return true;
  }
}

await runTestCases('estimatedCountSolutions sample rule is exactly unbiased', [
  ['plain path', Infinity, 1],
  ['tail at root, ample budget', 0, 1e9],
  ['tail at depth 1, budget 4 (some tails fail and retry)', 1, 4],
  ['tail at depth 2, budget 2', 2, 2],
  ['tail at depth 3, budget 1 (fails, retries once, then plain)', 3, 1],
], (tailDepth, budget) => {
  const solver = buildSolver(makeMultiSolutionConstraint());
  const internal = solver._internalSolver;
  const exactSelector = internal._candidateSelector;
  const sampler = new SamplingCandidateSelector(
    internal._geometry, internal._numSearchCells, internal._handlerSet, internal._debugLogger);
  const options = new EnumeratingOptionSelector();
  sampler._optionSelector = options;
  let expectation = 0, runs = 0;
  do {
    internal.reset();  // Same starting state (conflict scores) every run.
    const sample = internal._estimateSample(
      sampler, exactSelector, tailDepth, budget, { observePath() { } });
    expectation += options.probability() * sample.solutions;
    assert.equal(sample.exact, tailDepth === 0);
    assert.equal(sampler.hasTail, false, 'no exact search remains pending');
    if (tailDepth === 0) assert.equal(sample.countedTail, true);
    if (tailDepth === Infinity) assert.equal(sample.countedTail, false);
    runs++;
  } while (options.advance());
  if (tailDepth === 0) {
    assert.equal(runs, 1, 'a root tail must not consume a random choice');
  } else {
    assert.ok(runs > 1, 'the sampled prefix must branch');
  }
  assert.ok(Math.abs(expectation - 72) < 1e-9, `E[sample] = ${expectation} over ${runs} runs, expected 72`);
});

await runTest('estimatedCountSolutions aggregation remains finite across many levels', () => {
  const internal = buildSolver(makeMultiSolutionConstraint())._internalSolver;
  internal._estimateSample = () => {
    internal.counters.backtracks++;
    return { solutions: 1, exact: false, countedTail: false };
  };
  const estimate = internal.estimatedCountSolutions(66000);
  assert.equal(estimate, 1);
});

await runTest('estimatedCountSolutions weights successive levels even with a partial final level', () => {
  const internal = buildSolver(makeMultiSolutionConstraint())._internalSolver;
  const samples = [...Array(64).fill(10), ...Array(64).fill(20), 30];
  let sampleIndex = 0;
  internal._estimateSample = () => ({
    solutions: samples[sampleIndex++], exact: false, countedTail: false,
  });
  // 64 samples at weight 1, 64 at weight 2, and one at weight 4.
  const expected = (64 * 10 + 128 * 20 + 4 * 30) / (64 + 128 + 4);
  assert.equal(internal.estimatedCountSolutions(129), expected);
});

await runTest('estimatedCountSolutions restores solver state when a nested run throws', () => {
  const internal = buildSolver(makeMultiSolutionConstraint())._internalSolver;
  const initialGridState = internal._initialGridState;
  const candidateSelector = internal._candidateSelector;
  const sampler = new SamplingCandidateSelector(
    internal._geometry, internal._numSearchCells, internal._handlerSet, internal._debugLogger);
  const tailState = initialGridState.slice();
  const run = internal.run;
  internal.run = () => {
    assert.equal(internal._candidateSelector, sampler);
    assert.equal(internal._initialGridState, tailState);
    throw new Error('test error');
  };
  try {
    assert.throws(
      () => internal._runFrom(tailState, sampler, 1, () => {}),
      /test error/);
    assert.equal(internal._initialGridState, initialGridState);
    assert.equal(internal._candidateSelector, candidateSelector);
  } finally {
    internal.run = run;
  }
});

await runTestCases('solution operations clear their progress producer on failure',
  ['countSolutions', 'estimatedCountSolutions', 'solveAllPossibilities'].flatMap(method =>
    ['search', 'progress', 'final progress'].map(stage => [`${method}: ${stage}`, method, stage])),
  (method, stage) => {
    const solver = buildSolver(stage === 'progress'
      ? makeMultiSolutionConstraint() : makeEasyClassicConstraint());
    const error = new Error('test operation failure');
    if (stage === 'search') {
      solver._internalSolver.run = () => { throw error; };
    } else {
      solver.setProgressCallback(() => {
        assert.notEqual(solver._progressExtraStateFn, null);
        assert.equal(solver.state().done, stage === 'final progress');
        throw error;
      }, stage === 'progress' ? 1 : undefined);
    }
    assert.throws(() => solver[method](), e => e === error);
    assert.equal(solver._progressExtraStateFn, null);
  });

await runTest('estimatedCountSolutions with a frozen budget is plain Knuth sampling', () => {
  const solver = buildSolver(makeEmptyGridConstraint('6x6'));
  const InternalSolver = solver._internalSolver.constructor;
  const saved = InternalSolver.ESTIMATE_SAMPLES_PER_LEVEL;
  InternalSolver.ESTIMATE_SAMPLES_PER_LEVEL = Infinity;
  try {
    const estimate = solver.estimatedCountSolutions(200);
    const counters = solver.state().estimate;
    assert.equal(counters.tails, 0);
    assert.equal(counters.samples, 200);
    const replay = buildSolver(makeEmptyGridConstraint('6x6'))._internalSolver;
    const sampler = new SamplingCandidateSelector(
      replay._geometry, replay._numSearchCells, replay._handlerSet, replay._debugLogger);
    replay._candidateSelector = sampler;
    let sum = 0;
    for (let i = 0; i < 200; i++) {
      replay._resetRun();
      sampler.startSample(Infinity);
      let found = false;
      replay.run({ maxBacktracks: replay.counters.backtracks + 1 }, () => { found = true; });
      if (found) sum += sampler.getPathWeight();
    }
    assert.equal(estimate, sum / 200);
  } finally {
    InternalSolver.ESTIMATE_SAMPLES_PER_LEVEL = saved;
  }
});

await runTest('estimatedCountSolutions propagates the root once and reuses it across samples', () => {
  const cases = [
    // Large enough to stay in plain sampling (zero tails): exact 1 propagation total.
    { input: '.Shape~6x6~2~YinYang.', expectZeroTails: true },
    // Exercises custom candidate finders and exact tails alongside root reuse.
    { input: '.Shape~4x4.FullRank~R1~3', expectZeroTails: false },
    // Exercises composite Or handler state lanes across cached root samples.
    { input: '.Shape~6x6.XSum~R1~10', expectZeroTails: true },
  ];
  for (const { input, expectZeroTails } of cases) {
    const solver = SudokuBuilder.build(SudokuParser.parseText(input));
    const internal = solver._internalSolver;
    let totalPropCalls = 0;
    let rootPropCalls = 0;
    const origPropagate = internal._propagateAllCells.bind(internal);
    internal._propagateAllCells = (gridState) => {
      totalPropCalls++;
      if (gridState !== internal._recStack[0].gridState) rootPropCalls++;
      return origPropagate(gridState);
    };

    const est = solver.estimatedCountSolutions(32, 3);
    const { estimate, counters } = solver.state();
    assert.equal(rootPropCalls, 1, `${input}: root must propagate exactly once`);
    if (expectZeroTails) {
      assert.equal(estimate.samples, 32, `${input}: expected 32 samples`);
      assert.equal(estimate.tails, 0, `${input}: expected no tails`);
      assert.equal(totalPropCalls, 1, `${input}: expected no repeated root propagation`);
    }
    assert.ok(counters.nodesSearched >= 1);

    // Cancellation mid-estimation must not leave stale state for later calls.
    solver.setProgressCallback(() => { throw new Error('cancel'); }, 1);
    assert.throws(() => solver.estimatedCountSolutions(64, 5), /cancel/);
    solver.setProgressCallback(null, 0);

    const fresh = SudokuBuilder.build(SudokuParser.parseText(input));
    assert.equal(solver.estimatedCountSolutions(32, 3), est, `${input}: repeatable after cancel`);
    assert.equal(solver.countSolutions(2), fresh.countSolutions(2), `${input}: countSolutions after estimate`);
  }
});

await runTest('estimatedCountSolutions handles root contradictions cleanly', () => {
  for (const input of ['.Shape~4x4.~R1C1_1~R1C2_1', '.Shape~4x4.Skyscraper~R1~5']) {
    const solver = SudokuBuilder.build(SudokuParser.parseText(input));
    const est = solver.estimatedCountSolutions(64, 1);
    const { done, estimate, counters } = solver.state();
    assert.equal(est, 0, `${input}: expected 0`);
    assert.equal(done, true, `${input}: expected done`);
    assert.equal(estimate.exact, true, `${input}: expected exact`);
    assert.equal(estimate.samples, 0, `${input}: expected 0 samples`);
    assert.equal(counters.nodesSearched, 1, `${input}: expected 1 node searched`);
    assert.equal(counters.progressRatio, 1, `${input}: expected progressRatio 1`);
  }
});

await runTest('estimatedCountSolutions seeds give different, deterministic sequences', () => {
  const constraint = makeEmptyGridConstraint('6x6');
  const run = (seed) => buildSolver(constraint)._internalSolver.estimatedCountSolutions(30, seed);
  assert.equal(run(1), run(1));
  assert.notEqual(run(1), run(2));
});

await runTest('estimatedCountSolutions is deterministic (fixed seed)', () => {
  const constraint = makeEmptyGridConstraint('6x6');
  const estimate1 = buildSolver(constraint).estimatedCountSolutions(20);
  const estimate2 = buildSolver(constraint).estimatedCountSolutions(20);
  assert.equal(estimate1, estimate2);
});

// ============================================================================
// nthStep
// ============================================================================

await runTest('nthStep(0) returns initial state', () => {
  const solver = buildSolver(makeEasyClassicConstraint());
  const step = solver.nthStep(0, new Map());
  assert.ok(step);
  assert.ok(step.pencilmarks);
  assert.ok('isSolution' in step);
  assert.ok('hasConflict' in step);
  assert.ok(step.branchCells);
});

await runTest('nthStep returns null for contradictory puzzle', () => {
  const solver = buildSolver(makeContradictoryConstraint());
  const step = solver.nthStep(0, new Map());
  // Step 0 should still return something (initial propagation may find conflict).
  if (step) {
    assert.equal(step.hasConflict, true);
  }
});

// Rejects the lowest value in one cell. That value is in some solutions of an
// empty grid, so a complete search must reach it and backtrack: the search has
// conflict steps whatever order it takes.
class RejectLowestValueHandler extends SudokuConstraintHandler {
  constructor(cell) {
    super([cell]);
    this._cell = cell;
  }

  dedupId() {
    return `RejectLowestValue-${this._cell}`;
  }

  enforceConsistency(grid) {
    return grid[this._cell] !== 1;
  }
}

// A small search with guess, conflict and solution steps.
const makeStepSolver = () => {
  const { geometry, constraintMap } = SudokuBuilder.buildGeometry(
    makeEmptyGridConstraint('4x4'));
  return new SudokuSolver([
    ...SudokuBuilder._handlers(constraintMap, geometry),
    new RejectLowestValueHandler(0),
  ], geometry);
};

const stepKind = (step) =>
  step.isSolution ? 'solution' : step.hasConflict ? 'conflict' : 'guess';

const countResets = (solver) => {
  const counter = { resets: 0 };
  const internal = solver._internalSolver;
  const reset = internal.reset.bind(internal);
  internal.reset = () => { counter.resets++; reset(); };
  return counter;
};

await runTest('nthStep continuing forward matches a replay at every kind of step', () => {
  const solver = makeStepSolver();
  const reference = makeStepSolver();
  const kinds = new Set();
  for (let n = 0; n < 30; n++) {
    const step = solver.nthStep(n, new Map());
    reference._reset();
    assert.deepEqual(step, reference.nthStep(n, new Map()), `step ${n}`);
    kinds.add(stepKind(step));
  }
  assert.deepEqual([...kinds].sort(), ['conflict', 'guess', 'solution'],
    'the walk must continue from each kind of step');
});

await runTest('step pauses preserve the progress reporting interval', () => {
  const run = (pause) => {
    const solver = makeStepSolver();
    const updates = [];
    solver.setProgressCallback(() => updates.push(solver.state().counters), 3);
    if (pause) {
      for (let n = 0; n < 29; n++) solver.nthStep(n, new Map());
    }
    const result = solver.nthStep(29, new Map());
    assert.ok(updates.length > 0);
    return { result, updates, counters: solver.state().counters };
  };

  assert.deepEqual(run(true), run(false));
});

await runTest('nthStep continues forward, including skipping ahead', () => {
  const solver = makeStepSolver();
  const counter = countResets(solver);
  for (let n = 0; n < 10; n++) solver.nthStep(n, new Map());
  solver.nthStep(20, new Map());
  assert.equal(counter.resets, 1);
});

await runTestCases('nthStep restarts, and matches a replay', [
  ['going back', (solver) => solver.nthStep(5, new Map())],
  ['same step again', (solver) => solver.nthStep(10, new Map())],
  ['a changed guide', (solver, step) => {
    const cell = step.pencilmarks.findIndex(v => v instanceof Set);
    const guides = new Map([[10, { cell, depth: step.branchCells.length - 1 }]]);
    return solver.nthStep(11, guides);
  }],
  ['after the search ended', (solver) => {
    assert.equal(solver.nthStep(1e6, new Map()), null);
    return solver.nthStep(12, new Map());
  }],
], (move) => {
  const solver = makeStepSolver();
  const step10 = solver.nthStep(10, new Map());
  const counter = countResets(solver);

  const step = move(solver, step10);

  assert.equal(counter.resets, 1);
  const reference = makeStepSolver();
  const guides = solver._internalSolver._stepState.stepGuides;
  const n = solver._internalSolver._stepState.stepTarget - 1;
  assert.deepEqual(step, reference.nthStep(n, guides));
});

await runTest('a guess step continues with the selection it already made', () => {
  const solver = makeStepSolver();
  const internal = solver._internalSolver;
  let n = 0;
  while (stepKind(solver.nthStep(n, new Map())) !== 'guess') n++;
  const { recDepth, selection } = internal._resumePosition;
  assert.ok(selection, 'a guess stop saves its selection');
  const pausedDepth = internal._recStack[recDepth - 1].cellDepth;

  const selector = internal._candidateSelector;
  const calls = [];
  const select = selector.selectNextCandidate.bind(selector);
  selector.selectNextCandidate = (cellDepth, gridState, stepState, isNewNode) => {
    calls.push({ cellDepth, isNewNode });
    return select(cellDepth, gridState, stepState, isNewNode);
  };
  solver.nthStep(n + 1, new Map());

  assert.ok(!calls.some(c => c.cellDepth === pausedDepth && c.isNewNode),
    'the paused node must not be selected again');
});

await runTest('nthStep debug logs support extra solver state', () => {
  const geometry = CellGeometry.fromGridSize(9);
  const solver = new SudokuSolver([new ExtraStateHandler()], geometry, { logLevel: 1 });
  const step = solver.nthStep(0, new Map());
  assert.ok(step);
});

// ============================================================================
// state()
// ============================================================================

await runTest('state() returns correct geometry before solving', () => {
  const solver = buildSolver(makeEasyClassicConstraint());
  const state = solver.state();
  assert.ok(state);
  assert.ok('counters' in state);
  assert.ok('timeMs' in state);
  assert.ok('done' in state);
  assert.equal(state.done, false);
  assert.equal(state.counters.solutions, 0);
});

await runTest('state() reflects completion after counting', () => {
  const solver = buildSolver(makeEasyClassicConstraint());
  solver.countSolutions();
  const state = solver.state();
  assert.equal(state.done, true);
  assert.equal(state.counters.solutions, 1);
  assert.ok(state.timeMs >= 0);
});

await runTest('state() counters include expected fields', () => {
  const solver = buildSolver(makeEasyClassicConstraint());
  solver.countSolutions();
  const { counters } = solver.state();
  assert.equal(typeof counters.valuesTried, 'number');
  assert.equal(typeof counters.nodesSearched, 'number');
  assert.equal(typeof counters.backtracks, 'number');
  assert.equal(typeof counters.guesses, 'number');
  assert.equal(typeof counters.solutions, 'number');
  assert.equal(typeof counters.constraintsProcessed, 'number');
});

// ============================================================================
// Cell priorities
// ============================================================================

await runTest('cell priorities sum handler priorities and apply explicit overrides', () => {
  const geometry = CellGeometry.fromGridSize(2);
  const solver = new SudokuSolver([
    new FixedPriorityHandler([0, 1], 4),
    new FixedPriorityHandler([1, 2], 3),
    new SearchPriority([1, 3], 12),
  ], geometry);

  const priorities = solver._internalSolver._cellPriorities;
  assert.equal(priorities[0], 4);
  assert.equal(priorities[1], 12);
  assert.equal(priorities[2], 3);
  assert.equal(priorities[3], 12);
});

await runTest('cell priorities are computed before initialization expands watched cells', () => {
  const geometry = CellGeometry.fromGridSize(2);
  const solver = new SudokuSolver([
    new WatchedCellExpandingHandler([0], 5),
  ], geometry);

  const priorities = solver._internalSolver._cellPriorities;
  assert.equal(priorities[0], 5);
  assert.equal(priorities[2], 0);
});

await runTest('cell priorities boost linked cell pairs', () => {
  const geometry = CellGeometry.fromGridSize(2);
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
  const regionCells = geometry.varCellsForGroup('CC');

  const solver = new SudokuSolver([
    new LinkedCellsHandler([
      0, regionCells[0],
      1, regionCells[1],
      2, regionCells[2],
      3, regionCells[3],
    ]),
    new FixedPriorityHandler([0, regionCells[0]], 10),
    new FixedPriorityHandler([1, regionCells[2]], 11),
    new FixedPriorityHandler([3, regionCells[3]], 7),
  ], geometry);
  const priorities = solver._internalSolver._cellPriorities;

  assert.equal(priorities[0], 20);
  assert.equal(priorities[regionCells[0]], 20);
  assert.equal(priorities[1], 11);
  assert.equal(priorities[regionCells[2]], 11);
  assert.equal(priorities[3], 7);
  assert.equal(priorities[regionCells[3]], 7);
});

await runTest('max valid SearchPriority on linked cells does not overflow cell selection', () => {
  const puzzle = '.Shape~3x3.ChaosConstruction.SearchPriority~536870911~R1C1~R1C2~R3C3~CC5~CC8~CC9';
  const solver = buildSolver(SudokuParser.parseText(puzzle));
  assert.equal(solver.countSolutions(), 72);
  assert.ok(solver.nthSolution(71));
  assert.equal(solver.nthSolution(72), null);
  assert.ok(solver.solveAllPossibilities(2));
  const estimate = solver.estimatedCountSolutions(16, 0);
  assert.ok(Number.isFinite(estimate) && estimate > 0);
});

await runTest('_setUpHandlers sorts by cell count, ASCII class name, and numeric cells', () => {
  class BHandler extends SudokuConstraintHandler { }
  class aHandler extends SudokuConstraintHandler { }
  const geometry = CellGeometry.fromGridSize(4);
  const h10 = new BHandler([10]);
  const h2 = new BHandler([2]);
  const hLower = new aHandler([0]);
  const hTwo = new BHandler([0, 1]);

  const solver = new SudokuSolver([hTwo, h10, hLower, h2], geometry);
  const ordered = [...solver._internalSolver._handlerSet].slice(0, 4);

  // 1-cell handlers before 2-cell; ASCII 'B' (66) before 'a' (97); numeric 2 before 10.
  assert.deepEqual(ordered, [h2, h10, hLower, hTwo]);
});

// ============================================================================
// setProgressCallback
// ============================================================================

await runTest('setProgressCallback is called during countSolutions', () => {
  const solver = buildSolver(makeMultiSolutionConstraint());
  let callCount = 0;
  solver.setProgressCallback(() => { callCount++; }, 0);
  solver.countSolutions();
  // Should have been called at least once (final send).
  assert.ok(callCount >= 1, `Expected callback calls, got ${callCount}`);
});

await runTest('solution pauses preserve the progress reporting interval', () => {
  const run = (pause) => {
    const solver = buildSolver(makeMultiSolutionConstraint());
    const updates = [];
    solver.setProgressCallback(() => updates.push(solver.state().counters), 3);
    if (pause) {
      for (let n = 0; n < 9; n++) solver.nthSolution(n);
    }
    const result = solver.nthSolution(9);
    assert.ok(updates.length > 0);
    return { result, updates, counters: solver.state().counters };
  };

  assert.deepEqual(run(true), run(false));
});

await runTest('setProgressCallback is called during solveAllPossibilities', () => {
  const solver = buildSolver(makeMultiSolutionConstraint());
  let callCount = 0;
  solver.setProgressCallback(() => { callCount++; }, 0);
  solver.solveAllPossibilities();
  assert.ok(callCount >= 1, `Expected callback calls, got ${callCount}`);
});

// ============================================================================
// Cell limit (MAX_SEARCH_CELLS)
// ============================================================================

// 9x9 grid (81 cells) + var cells. The limit is on grid + var cells together.
const withVarCells = (numVars) => new SudokuConstraint.Container([
  new SudokuConstraint.Var('X', '', numVars),
]);

await runTest('build accepts exactly MAX_SEARCH_CELLS (1000) cells', () => {
  // 81 + 919 = 1000.
  assert.doesNotThrow(() => buildSolver(withVarCells(919)));
});

await runTest('build rejects more than MAX_SEARCH_CELLS cells', () => {
  // 81 + 920 = 1001. The geometry throws when the var cells are registered (before
  // the solver is built); the error bubbles up to the caller (and the UI).
  assert.throws(() => buildSolver(withVarCells(920)), /would exceed the .*-cell limit/);
});

await runTest('build accepts AntiTaxicab combined with Cage (clones sealed CellExclusions)', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.AntiTaxicab(),
    new SudokuConstraint.Cage(10, 'R1C1', 'R1C2'),
  ]);
  assert.doesNotThrow(() => buildSolver(constraint));
});

await runTest('nthSolution returns null for out-of-range or negative index', () => {
  const solver = buildSolver(makeEasyClassicConstraint());
  assert.equal(solver.nthSolution(-1), null);
  assert.equal(solver.nthSolution(5), null);
  assert.equal(solver.nthSolution(5), null);
  assert.ok(solver.nthSolution(0) !== null);
  assert.equal(solver.nthSolution(1), null);
});

await runTest('nthSolution resets cleanly after other solver operations', () => {
  const constraint = makeMultiSolutionConstraint();
  const solver = buildSolver(constraint);
  const expected0 = solver.nthSolution(0);
  const expected1 = solver.nthSolution(1);
  assert.ok(expected0 && expected1);

  // After nthStep (including a value guide that previously could infinite-loop).
  const step0 = solver.nthStep(0, new Map());
  assert.ok(step0);
  const guided = solver.nthStep(1, new Map([[0, { depth: 0, value: expected0[0] }]]));
  assert.ok(guided);
  assert.deepEqual(solver.nthSolution(0), expected0);
  assert.deepEqual(solver.nthSolution(1), expected1);

  // After non-exact estimatedCountSolutions (leaves STATE_INCOMPLETE).
  solver.estimatedCountSolutions(1);
  assert.deepEqual(solver.nthSolution(0), expected0);

  // After validateLayout (leaves STATE_EXHAUSTED with solutions=1).
  solver.validateLayout();
  assert.deepEqual(solver.nthSolution(1), expected1);

  // After solveAllPossibilities (leaves STATE_EXHAUSTED with witness count < total solutions).
  solver.solveAllPossibilities();
  assert.deepEqual(solver.nthSolution(1), expected1);
});

await runTest('InternalSolver.run rejects switching modes from paused state', () => {
  const solver = buildSolver(makeMultiSolutionConstraint());
  const internal = solver._internalSolver;

  // Paused in step mode -> cannot resume with maxSolutions.
  solver.nthStep(0, new Map());
  assert.throws(
    () => internal.run({ maxSolutions: 1 }, () => { }),
    /paused step state requires step mode/);

  // Paused in solution mode -> cannot resume with step mode.
  solver.nthSolution(0);
  assert.throws(
    () => internal.run({ step: { n: 1, stepGuides: new Map(), onStep: () => { } } }, () => { }),
    /cannot switch to step mode/);
});

await runTest('InternalSolver marks STATE_EXHAUSTED when final leaf lands on maxBacktracks', () => {
  const solver = buildSolver(makeEasyClassicConstraint());
  const internal = solver._internalSolver;
  const InternalSolver = internal.constructor;
  internal.reset();
  let solutions = 0;
  internal.run({ maxBacktracks: 1 }, () => { solutions++; });
  assert.equal(solutions, 1);
  assert.equal(internal.counters.backtracks, 1);
  assert.equal(internal.state, InternalSolver.STATE_EXHAUSTED);
});

await runTest('validateLayout gives each house its own SEARCH_LIMIT budget', () => {
  const solver = buildSolver(makeEmptyGridConstraint('4x4'));
  const internal = solver._internalSolver;
  const InternalSolver = internal.constructor;
  const origRun = internal.run.bind(internal);
  const budgets = [];
  internal.run = (mode, onSolution) => {
    if (mode?.maxBacktracks) {
      budgets.push(mode.maxBacktracks - internal.counters.backtracks);
      // Simulate hitting SEARCH_LIMIT without exhausting on the first house,
      // then exhausting with no solution on the second house.
      if (budgets.length === 1) {
        internal.counters.backtracks = mode.maxBacktracks;
        internal._state = InternalSolver.STATE_INCOMPLETE;
        return;
      }
      internal.counters.backtracks += 5;
      internal._state = InternalSolver.STATE_EXHAUSTED;
      return;
    }
    return origRun(mode, onSolution);
  };
  assert.equal(solver.validateLayout(), null);
  assert.deepEqual(budgets, [200, 200]);
});

await runTest('canContinueSteps compares stepGuides regardless of insertion or property order', () => {
  const solver = buildSolver(makeMultiSolutionConstraint());
  const internal = solver._internalSolver;
  const g1 = new Map([
    [1, { cell: 2, depth: 0 }],
    [3, { value: 1, depth: 2 }],
  ]);
  solver.nthStep(0, g1);

  // Compare directly against internal._stepState.stepGuides with reversed key & property order.
  const stored = internal._stepState.stepGuides;
  const reordered = new Map();
  for (const [k, v] of [...stored.entries()].reverse()) {
    reordered.set(k, { depth: v.depth, value: v.value, cell: v.cell });
  }
  assert.equal(internal.canContinueSteps(2, reordered), true);

  reordered.get(1).cell = 3;
  assert.equal(internal.canContinueSteps(2, reordered), false);
});

await runTest('setProgressCallback enforces internal progress invariants', () => {
  const solver = buildSolver(makeEasyClassicConstraint());
  const progress = solver._internalSolver._progress;

  // Periodic updates enabled: both callback and frequencyMask are set.
  solver.setProgressCallback(() => { }, 10);
  assert.notEqual(progress.callback, null);
  assert.equal(progress.frequencyMask, (1 << 10) - 1);

  // Final-only (logFrequency=0): internal periodic state is fully cleared.
  solver.setProgressCallback(() => { }, 0);
  assert.equal(progress.callback, null);
  assert.equal(progress.frequencyMask, -1);

  // Clearing with null disables both internal state and _progressExtraStateFn work.
  solver.setProgressCallback(null, 10);
  assert.equal(progress.callback, null);
  assert.equal(progress.frequencyMask, -1);
  let extraCalled = false;
  solver._progressExtraStateFn = () => { extraCalled = true; return {}; };
  solver._sendProgress();
  assert.equal(extraCalled, false);
});

await runTest('solveAllPossibilities clears enabledInSolver on exit and validateLayout restores initialGridState on throw', () => {
  const solver = buildSolver(makeMultiSolutionConstraint());
  const internal = solver._internalSolver;
  solver.solveAllPossibilities();
  assert.equal(internal._seenCandidateSet.enabledInSolver, false);

  const before = internal._initialGridState.slice();
  const origRun = internal.run.bind(internal);
  internal.run = () => { throw new Error('boom'); };
  assert.throws(() => internal.validateLayout(), /boom/);
  internal.run = origRun;
  assert.deepEqual(internal._initialGridState, before);
});

await runTest('PropagationQueue does not mutate HandlerSet._allHandlers and filters no-op handlers', () => {
  // AntiTaxicab adds a second singleton handler per cell; HandlerSet should not be mutated in place.
  const solver = buildSolver(new SudokuConstraint.Container([
    new SudokuConstraint.AntiTaxicab(),
  ]));
  const internal = solver._internalSolver;
  const hsAll = internal._handlerSet.getAll();
  const pqAll = internal._propagationQueue._allHandlers;
  assert.notEqual(hsAll, pqAll);
  assert.equal(hsAll.some(h => h.constructor.name === 'And'), false);

  // JigsawPiece inherits base no-op enforceConsistency and should not be in PropagationQueue maps.
  const jigsawSolver = buildSolver(new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.Jigsaw('4x4', 'R1C1', 'R1C2', 'R2C1', 'R2C2'),
    new SudokuConstraint.Jigsaw('4x4', 'R1C3', 'R1C4', 'R2C3', 'R2C4'),
    new SudokuConstraint.Jigsaw('4x4', 'R3C1', 'R3C2', 'R4C1', 'R4C2'),
    new SudokuConstraint.Jigsaw('4x4', 'R3C3', 'R3C4', 'R4C3', 'R4C4'),
  ]));
  const pq = jigsawSolver._internalSolver._propagationQueue;
  assert.equal(
    jigsawSolver._internalSolver._handlerSet.getAll().some(h => h.constructor.name === 'JigsawPiece'),
    true);
  const allOrd = pq._ordinaryHandlersByEssential[0];
  for (const list of allOrd) {
    for (const idx of list) {
      assert.notEqual(pq._allHandlers[idx].constructor.name, 'JigsawPiece');
    }
  }
});

await runTest('failed handler initialization finishes cleanly without dispatching uninitialized handlers', () => {
  const buildText = (text) => buildSolver(SudokuParser.parseString(text));

  for (const [puzzle, invalidatedCells] of [
    ['.Shape~4x4.Skyscraper~R1~5', [0, 1, 2, 3]],
    ['.Shape~4x4.Lunchbox~9~R1C1~R1C2~R2C2', [0, 1, 5]],
  ]) {
    const solver = buildText(puzzle);
    const initial = solver._internalSolver._initialGridState;
    for (const c of invalidatedCells) {
      assert.equal(initial[c], 0, `${puzzle} should retain invalidated cell ${c}`);
    }

    assert.equal(solver.countSolutions(), 0, `${puzzle} countSolutions`);
    assert.equal(solver.state().done, true);
    assert.equal(solver.state().counters.progressRatio, 1);
    assert.equal(solver.nthStep(0, new Map()), null, `${puzzle} nthStep`);
    assert.equal(
      solver.solveAllPossibilities().reduce((a, b) => a + b, 0),
      0,
      `${puzzle} solveAllPossibilities`);
    assert.equal(solver.estimatedCountSolutions(10, 1), 0, `${puzzle} estimatedCountSolutions`);
    assert.equal(solver.state().estimate.exact, true);
    assert.equal(solver.validateLayout(), null, `${puzzle} validateLayout`);
  }

  // Inside Or, a failing alternative eliminates only that branch.
  const orSolver = buildText('.Shape~4x4.Or.Skyscraper~R1~5.Skyscraper~R1~2.End');
  const viableOnly = buildText('.Shape~4x4.Skyscraper~R1~2');
  assert.equal(orSolver.countSolutions(), viableOnly.countSolutions());
});

await runTest('solveAllPossibilities returns an isolated snapshot and validates thresholds', () => {
  const solver = buildSolver(makeMultiSolutionConstraint());
  const first = solver.solveAllPossibilities();
  const snapshot = Array.from(first);

  // Subsequent solves and caller mutations must not corrupt earlier/later results.
  solver.countSolutions(1);
  assert.deepEqual(Array.from(first), snapshot);

  first.fill(99);
  const second = solver.solveAllPossibilities();
  assert.deepEqual(Array.from(second), snapshot);

  // Reject invalid thresholds including 0 and non-integers; accept 255.
  for (const bad of [0, -1, 1.5, NaN, 256]) {
    assert.throws(
      () => solver.solveAllPossibilities(bad),
      /candidateSupportThreshold must be between 1 and 255/,
      `threshold=${bad}`);
  }
  assert.deepEqual(Array.from(solver.solveAllPossibilities(255)).length, first.length);
});

await runTest('estimatedCountSolutions avoids numerator overflow on representable large counts', () => {
  const buildText = (text) => buildSolver(SudokuParser.parseString(text));
  const expected = 16 ** 255;
  assert.equal(Number.isFinite(expected), true);

  assert.equal(buildText('.Shape~17x15~16~Raw').estimatedCountSolutions(1), expected);
  assert.equal(buildText('.Shape~17x15~16~Raw').estimatedCountSolutions(16), expected);
  assert.equal(buildText('.Shape~17x15~16~Raw').estimatedCountSolutions(70), expected);
});

await runTest('estimatedCountSolutions avoids NaN when overflowing paths fail or update subtree estimates', () => {
  const buildText = (text) => buildSolver(SudokuParser.parseString(text));
  // 289 cells: first 256+ unconstrained cells push path weight to Infinity
  // before the low-priority contradiction on row 17 fails with solutionCount=0.
  const solver = buildText(
    '.Shape~17x17~16~Raw.Palindrome~RHCE~RHCF.Palindrome~RHCF~RHCG' +
    '.AllDifferent~RHCE~RHCG.SearchPriority~0~RHCE~RHCF~RHCG');
  const internal = solver._internalSolver;
  let observedSizes = null;
  const origEstimateSample = internal._estimateSample;
  internal._estimateSample = function (...args) {
    observedSizes = args[4];
    return origEstimateSample.apply(this, args);
  };

  assert.equal(solver.estimatedCountSolutions(8, 1), 0);
  assert.equal(solver.state().estimate.solutions, 0);
  assert.ok(observedSizes, 'expected SubtreeSizeEstimates to be observed');
  for (let g = 0; g < observedSizes._sum.length; g++) {
    assert.equal(Number.isNaN(observedSizes._sum[g]), false, `NaN in sizes._sum[${g}]`);
  }
});

await runTest('estimatedCountSolutions does not underflow sampleWeight to NaN after an Infinity sample', () => {
  const solver = buildSolver(makeEmptyGridConstraint('4x4'));
  const internal = solver._internalSolver;
  let call = 0;
  internal._estimateSample = () => {
    const solutions = (call === 0 || call === 1150) ? Infinity : 0;
    call++;
    return { solutions, exact: false, countedTail: false };
  };

  assert.equal(solver.estimatedCountSolutions(1152, 1), Infinity);
  assert.equal(solver.state().estimate.solutions, Infinity);
});

await runTest('immediate domain wipeout reports progressRatio 1 without inflating sampler progress', () => {
  const buildText = (text) => buildSolver(SudokuParser.parseString(text));

  const unsat = buildText('.Shape~4x4.Thermo~R1C1~R1C2~R1C1');
  assert.equal(unsat.countSolutions(), 0);
  assert.equal(unsat.state().done, true);
  assert.equal(unsat.state().counters.progressRatio, 1);

  // An incomplete sampling run must not count abandoned sampler branches as searched progress.
  const open = buildText('.Shape~4x4');
  open.estimatedCountSolutions(1, 0);
  assert.equal(open.state().done, false);
  assert.ok(open.state().counters.progressRatio < 1);
});

await runTest('nthStep restores enableStepLogs, clones branchCells, and includes var cells in diffPencilmarks', () => {
  // With logLevel: 1, enableStepLogs starts false and must be restored after nthStep.
  const solver = SudokuBuilder.build(makeMultiSolutionConstraint(), { logLevel: 1 });
  assert.equal(solver.debugLogger().enableStepLogs, false);
  const step0 = solver.nthStep(0, new Map());
  assert.equal(solver.debugLogger().enableStepLogs, false);
  const step1 = solver.nthStep(1, new Map());
  assert.equal(solver.debugLogger().enableStepLogs, false);

  // branchCells from step1 must not be mutated when the solver resets.
  const savedBranch = Array.from(step1.branchCells);
  solver.countSolutions(1);
  assert.deepEqual(Array.from(step1.branchCells), savedBranch);

  // diffPencilmarks includes var cells (same length as pencilmarks).
  const varSolver = buildSolver(new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.ChaosConstruction(),
  ]));
  const varStep = varSolver.nthStep(1, new Map());
  assert.equal(varStep.diffPencilmarks.length, varStep.pencilmarks.length);
  assert.ok(varStep.diffPencilmarks.length > varSolver.geometry().numGridCells);
  assert.ok(step0);
});

logSuiteComplete('SudokuSolver Engine');

// ============================================================================
// HandlerSet
// ============================================================================

const NUM_SEARCH_CELLS = 81;

await runTest('HandlerSet.addNonEssential marks handlers as non-essential', () => {
  const hs = new HandlerSet([], NUM_SEARCH_CELLS);
  const h = new AllDifferent([0, 1, 2]);
  hs.addNonEssential(h);

  const all = hs.getAll();
  assert.equal(all.length, 1);
  assert.equal(all[0].essential, false);
});

await runTest('HandlerSet.addSingletonHandlers adds to singleton map', () => {
  const hs = new HandlerSet([], NUM_SEARCH_CELLS);
  const h = new UniqueValueExclusion(0);
  hs.addSingletonHandlers(h);

  const all = hs.getAll();
  assert.equal(all.length, 1);
});

// Only handlers that opt in take part in dedup, so tests need a class that does.
class DedupingHandler extends SudokuConstraintHandler {
  static DEDUPES = true;
  constructor(cells, id) {
    super(cells);
    this._id = id;
  }
  // dedupId must distinguish classes too, hence the class name.
  dedupId() { return `${this.constructor.name}:${this._id}`; }
}

class DedupingSingleton extends DedupingHandler {
  static SINGLETON_HANDLER = true;
}

await runTest('HandlerSet.addSingletonHandlers throws on duplicate', () => {
  const hs = new HandlerSet([], NUM_SEARCH_CELLS);
  const h1 = new DedupingSingleton([0], 'duplicate-singleton');
  const h2 = new DedupingSingleton([0], 'duplicate-singleton');

  hs.addSingletonHandlers(h1);
  assert.throws(
    () => hs.addSingletonHandlers(h2),
    /Singleton handlers must be unique/);
});

await runTest('HandlerSet should not dedupe handlers which do not opt in', () => {
  const hs = new HandlerSet([], NUM_SEARCH_CELLS);
  // Two identical-looking handlers both survive.
  const h1 = new SudokuConstraintHandler([0, 1, 2]);
  const h2 = new SudokuConstraintHandler([0, 1, 2]);
  assert.equal(SudokuConstraintHandler.DEDUPES, false);

  hs.add(h1, h2);
  assert.equal(hs.numHandlers(), 2);
});

await runTest('HandlerSet should dedupe handlers sharing a dedupId', () => {
  const hs = new HandlerSet([], NUM_SEARCH_CELLS);
  const h1 = new DedupingHandler([0, 1, 2], 'same-content');
  const h2 = new DedupingHandler([0, 1, 2], 'same-content');

  hs.add(h1, h2);
  assert.equal(hs.numHandlers(), 1);
  assert.equal(hs.getAll()[0], h1);
});

await runTest('HandlerSet dedup should keep the handler essential if either is', () => {
  const hs = new HandlerSet([], NUM_SEARCH_CELLS);
  const h1 = new DedupingHandler([0, 1, 2], 'same-content');
  const h2 = new DedupingHandler([0, 1, 2], 'same-content');

  // The kept handler is the non-essential one, so the merge has to upgrade it.
  hs.addNonEssential(h1);
  assert.equal(h1.essential, false);
  hs.add(h2);

  assert.equal(hs.numHandlers(), 1);
  assert.equal(hs.getAll()[0].essential, true);
});

await runTest('HandlerSet should keep same-cell handlers with different ids', () => {
  const hs = new HandlerSet([], NUM_SEARCH_CELLS);
  // Identical class and cells, so these share a hash bucket: only the exact
  // dedupId separates them.
  const h1 = new DedupingHandler([0, 1, 2], 'first');
  const h2 = new DedupingHandler([0, 1, 2], 'second');
  const h3 = new DedupingHandler([0, 1, 2], 'first');

  hs.add(h1, h2, h3);
  assert.equal(hs.numHandlers(), 2);
  assert.deepEqual(hs.getAll().map(h => h._id), ['first', 'second']);
});

await runTest('HandlerSet should not confuse a subclass with its parent', () => {
  const hs = new HandlerSet([], NUM_SEARCH_CELLS);
  // Same cells and same content, so these collide and are separated only by
  // dedupId including the class name.
  class Subclass extends DedupingHandler { }
  const parent = new DedupingHandler([0, 1, 2], 'shared-id');
  const child = new Subclass([0, 1, 2], 'shared-id');

  hs.add(parent, child);
  assert.equal(hs.numHandlers(), 2);
});

await runTest('HandlerSet should dedupe Sum handlers regardless of cell order', () => {
  const hs = new HandlerSet([], NUM_SEARCH_CELLS);
  const s1 = new Sum([2, 1, 0], 6);
  const s2 = new Sum([0, 1, 2], 6);

  hs.add(s1, s2);
  assert.equal(hs.numHandlers(), 1);
  assert.equal(hs.getAll()[0], s1);
});

await runTest('HandlerSet.addAux does not suppress a subsequent ordinary handler with same dedupId', () => {
  const hs = new HandlerSet([], NUM_SEARCH_CELLS);
  const aux = new DedupingHandler([0, 1, 2], 'same-id');
  const ord = new DedupingHandler([0, 1, 2], 'same-id');

  hs.addAux(aux);
  hs.add(ord);
  assert.equal(hs.getIndex(ord) !== undefined, true);
  assert.equal(ord.essential, true);

  // Subsequent duplicate (aux or ordinary) dedupes against the ordinary handler.
  const dup = new DedupingHandler([0, 1, 2], 'same-id');
  hs.add(dup);
  assert.equal(hs.getIndex(dup), undefined);
});

await runTest('HandlerSet.replace updates _ordinaryIndexLookup and getIntersectingIndexes preserves bit 0', () => {
  const hs = new HandlerSet([], NUM_SEARCH_CELLS);
  const h0 = new DedupingHandler([0, 1], 'h0');
  const h1 = new DedupingHandler([0, 2], 'h1');
  hs.add(h0, h1);

  const h2 = new DedupingHandler([0, 2], 'h2');
  hs.replace(h1, h2);
  assert.equal(hs.getIndex(h1), undefined);
  assert.equal(hs.getIndex(h2), 1);

  const intersecting = hs.getIntersectingIndexes(h2);
  assert.equal(intersecting.has(0), true);
  assert.equal(intersecting.has(1), false);

  const nonMember = new DedupingHandler([0, 3], 'outside');
  assert.equal(hs.getIntersectingIndexes(nonMember).has(0), true);
});

await runTest('HandlerSet.replace keeps _seen in sync with live DEDUPES handlers', () => {
  const hs = new HandlerSet([], NUM_SEARCH_CELLS);
  const oldH = new DedupingHandler([0, 1], 'old-id');
  const existing = new DedupingHandler([0, 1], 'existing-id');
  hs.add(oldH);
  hs.addNonEssential(existing);

  const newH = new DedupingHandler([0, 1], 'new-id');
  hs.replace(oldH, newH);

  // Old dedupId is no longer suppressed in _seen (for either aux or ordinary).
  const oldAuxDup = new DedupingHandler([0, 1], 'old-id');
  hs.addAux(oldAuxDup);
  assert.equal(hs.getAll().includes(oldAuxDup), true);

  // Replacement handler IS registered in _seen, so duplicates are suppressed.
  const newDup = new DedupingHandler([0, 1], 'new-id');
  hs.add(newDup);
  assert.equal(hs.getIndex(newDup), undefined);

  // Replacing with a handler that duplicates an existing live handler upgrades
  // the existing handler's essentialness and installs a True no-op in the slot.
  assert.equal(existing.essential, false);
  const dupReplacement = new DedupingHandler([0, 1], 'existing-id');
  hs.replace(newH, dupReplacement);
  assert.equal(existing.essential, true);
  assert.equal(hs.getIndex(dupReplacement), undefined);
  assert.equal(hs.getHandler(0).constructor.name, 'True');
});

logSuiteComplete('HandlerSet');
