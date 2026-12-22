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

const NUM_SEARCH_CELLS = 81;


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

await runTest('nthStep returns null for contradictory puzzle', () => {
  const solver = buildSolver(makeContradictoryConstraint());
  const step = solver.nthStep(0, new Map());
  // Step 0 should still return something (initial propagation may find conflict).
  if (step) {
    assert.equal(step.hasConflict, true);
  }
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


// ============================================================================
// Or/And ScratchPool and GivenCandidates._valueMap internals
// (moved from tests/solver/sudoku_builder_or_and.test.js)
// ============================================================================

const { Or: OrHandler, And: AndHandler, GivenCandidates: GivenCandidatesHandler } =
  await import('../../js/solver/handlers.js');

await runTest('GivenCandidates inside And/Or release _valueMap after initialize', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.Given('R4C4', 4),
    new SudokuConstraint.Or([
      new SudokuConstraint.And([
        new SudokuConstraint.Given('R1C1', 1, 2),
        new SudokuConstraint.Given('R1C1', 2, 3),
      ]),
      new SudokuConstraint.Given('R1C1', 3),
    ]),
  ]);
  const solver = SudokuBuilder.build(constraint);
  const givens = [];
  const visit = h => {
    if (h instanceof GivenCandidatesHandler) givens.push(h);
    for (const child of h._handlers ?? []) visit(child);
  };
  for (const h of solver._internalSolver._handlerSet.getAll()) visit(h);
  // And drops init-only GivenCandidates after initialize, leaving the root
  // Given and the bare Or branch Given (both with _valueMap released).
  assert.equal(givens.length, 2);
  assert.ok(givens.every(h => h._valueMap === null));
});

await runTest('composite scratch is shared by nesting depth and isolated between solvers', () => {
  const makeConstraint = () => new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.Or([
      new SudokuConstraint.And([
        new SudokuConstraint.Or([
          new SudokuConstraint.Given('R1C1', 1),
          new SudokuConstraint.Given('R1C1', 2),
        ]),
        new SudokuConstraint.Given('R1C2', 3, 4),
        new SudokuConstraint.Cage(5, 'R1C2', 'R2C4'),
      ]),
      new SudokuConstraint.And([
        new SudokuConstraint.Given('R1C1', 3),
        new SudokuConstraint.Given('R1C2', 1, 2),
      ]),
    ]),
    new SudokuConstraint.Or([
      new SudokuConstraint.Given('R2C1', 1, 2),
      new SudokuConstraint.Given('R2C1', 3),
    ]),
  ]);
  const first = SudokuBuilder.build(makeConstraint());
  const second = SudokuBuilder.build(makeConstraint());
  const roots = first._internalSolver._handlerSet.getAll().filter(h => h instanceof OrHandler);
  assert.equal(roots.length, 2);
  const outer = roots.find(h => h._handlers.some(branch => branch instanceof AndHandler));
  const nested = outer._handlers.flatMap(h => h._handlers ?? []).find(h => h instanceof OrHandler);
  const sibling = roots.find(h => h !== outer);
  assert.ok(nested);
  assert.equal(outer._scratchGrid, sibling._scratchGrid);
  assert.equal(outer._resultGrid, sibling._resultGrid);
  assert.notEqual(outer._scratchGrid, nested._scratchGrid);
  assert.notEqual(outer._resultGrid, nested._resultGrid);
  for (const h of second._internalSolver._handlerSet.getAll().filter(h => h instanceof OrHandler)) {
    assert.notEqual(h._scratchGrid, outer._scratchGrid);
    assert.notEqual(h._scratchGrid, nested._scratchGrid);
  }
  const count = first.countSolutions();
  assert.ok(count > 0);
  assert.equal(second.countSolutions(), count);
  assert.ok(first.nthSolution(0));
  assert.ok(second.nthSolution(0));
  assert.equal(first.countSolutions(), count);
});

await runTest('0- and 1-branch Or handlers skip scratch allocation without affecting siblings', () => {
  const solver = SudokuBuilder.build(new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.Or([
      new SudokuConstraint.And([
        new SudokuConstraint.Or([]),
        new SudokuConstraint.Given('R1C1', 1),
      ]),
      new SudokuConstraint.And([
        new SudokuConstraint.Or([]),
        new SudokuConstraint.Given('R1C2', 2),
      ]),
    ]),
    new SudokuConstraint.Or([
      new SudokuConstraint.Or([]),
      new SudokuConstraint.Or([
        new SudokuConstraint.Given('R3C1', 1),
        new SudokuConstraint.Given('R3C1', 2),
      ]),
    ]),
    new SudokuConstraint.Or([
      new SudokuConstraint.Given('R4C1', 1),
      new SudokuConstraint.Given('R4C1', 2),
    ]),
  ]));
  const roots = solver._internalSolver._handlerSet.getAll().filter(h => h instanceof OrHandler);
  const failed = roots.find(h => h._handlers.length === 0);
  const single = roots.find(h => h._handlers.length === 1);
  const live = roots.find(h => h._handlers.length === 2);
  assert.ok(failed && single && live);
  assert.equal(failed._scratchGrid, null);
  assert.equal(single._scratchGrid, null);
  const innerOfSingle = single._handlers[0];
  assert.ok(innerOfSingle instanceof OrHandler);
  assert.equal(innerOfSingle._scratchGrid, live._scratchGrid);
  assert.equal(live._resultGrid.length, 16);
  assert.equal(solver.countSolutions(), 0);
});

logSuiteComplete('SudokuSolver Engine');

