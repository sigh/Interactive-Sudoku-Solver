import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';

ensureGlobalEnvironment();

const { SudokuBuilder } = await import('../../js/solver/sudoku_builder.js');
const { SudokuParser } = await import('../../js/sudoku_parser.js');
const { SudokuConstraint } = await import('../../js/sudoku_constraint.js');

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

const makeEmptyGridConstraint = (shape) =>
  new SudokuConstraint.Container([new SudokuConstraint.Shape(shape)]);

const makeMultiSolutionConstraint = () =>
  new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.Given('R1C1', 1),
  ]);

const makeContradictoryConstraint = () =>
  new SudokuConstraint.Container([
    new SudokuConstraint.Given('R1C1', 1),
    new SudokuConstraint.Given('R1C2', 1),
    new SudokuConstraint.Given('R1C3', 1),
  ]);

const buildSolver = (constraint, debugOptions) =>
  SudokuBuilder.build(constraint, debugOptions);

// A pure-constraint 4x4 puzzle whose step walk naturally hits guess, conflict,
// and solution steps within the first 30 steps.
const makePublicStepSolver = () =>
  buildSolver(SudokuParser.parseString('.Shape~4x4.FullRank~R1~3'));

const stepKind = (step) =>
  step.isSolution ? 'solution' : step.hasConflict ? 'conflict' : 'guess';

const withVarCells = (numVars) => new SudokuConstraint.Container([
  new SudokuConstraint.Var('X', '', numVars),
]);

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
    const geometry = solver.geometry();
    const numSearchCells = geometry.totalCells();
    const numValues = geometry.numValues;
    const valueOffset = geometry.valueOffset;

    // Collect all solutions via public nthSolution enumeration.
    const allSolutions = [];
    for (let i = 0; ; i++) {
      const sol = solver.nthSolution(i);
      if (!sol) break;
      allSolutions.push(Array.from(sol, v => v - 1 - valueOffset));
    }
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

await runTest('validateLayout returns solution for valid standard layout', () => {
  // Empty 9x9 (no givens) should be a valid layout.
  const constraint = new SudokuConstraint.Container([]);
  const solver = buildSolver(constraint);
  const result = solver.validateLayout();
  assert.ok(result, 'Standard 9x9 should be a valid layout');
});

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
  const run = (seed) => buildSolver(constraint).estimatedCountSolutions(30, seed);
  assert.equal(run(1), run(1));
  assert.notEqual(run(1), run(2));
});

await runTest('estimatedCountSolutions is deterministic (fixed seed)', () => {
  const constraint = makeEmptyGridConstraint('6x6');
  const estimate1 = buildSolver(constraint).estimatedCountSolutions(20);
  const estimate2 = buildSolver(constraint).estimatedCountSolutions(20);
  assert.equal(estimate1, estimate2);
});

await runTest('nthStep(0) returns initial state', () => {
  const solver = buildSolver(makeEasyClassicConstraint());
  const step = solver.nthStep(0, new Map());
  assert.ok(step);
  assert.ok(step.pencilmarks);
  assert.ok('isSolution' in step);
  assert.ok('hasConflict' in step);
  assert.ok(step.branchCells);
});

await runTest('nthStep continuing forward matches a replay at every kind of step', () => {
  const solver = makePublicStepSolver();
  
  const kinds = new Set();
  for (let n = 0; n < 30; n++) {
    const step = solver.nthStep(n, new Map());
    const reference = makePublicStepSolver();
    assert.deepEqual(step, reference.nthStep(n, new Map()), `step ${n}`);
    kinds.add(stepKind(step));
  }
  assert.deepEqual([...kinds].sort(), ['conflict', 'guess', 'solution'],
    'the walk must continue from each kind of step');
});

await runTest('step pauses preserve the progress reporting interval', () => {
  const run = (pause) => {
    const solver = makePublicStepSolver();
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

logSuiteComplete('SudokuSolver API');
