import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';

ensureGlobalEnvironment();

const { SudokuBuilder } = await import('../../js/solver/sudoku_builder.js');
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

await runTest('debugState should be null when debugging disabled', () => {
  const constraint = makeEasyClassicConstraint();
  const solver = SudokuBuilder.build(constraint, {
    logLevel: 0,
    enableStepLogs: false,
    exportConflictHeatmap: false,
    exportStackTrace: false,
  });

  assert.equal(solver.debugState(), null);
});

await runTest('debugState should include stackTrace when enabled', () => {
  const constraint = makeEasyClassicConstraint();
  const solver = SudokuBuilder.build(constraint, {
    exportStackTrace: true,
  });

  let maxStackDepth = 0;
  solver.setProgressCallback(() => {
    const dbg = solver.debugState();
    const st = dbg?.stackTrace;
    if (!st?.cells?.length) return;
    maxStackDepth = Math.max(maxStackDepth, st.cells.length);
    assert.ok(st.values, 'expected stackTrace.values');
    assert.equal(st.values.length, st.cells.length);

    // For classic Sudoku, values should be in [1, 9].
    // (If a non-singleton ever appears, toValue() would typically return 0.)
    for (let i = 0; i < st.values.length; i++) {
      assert.ok(st.values[i] >= 0 && st.values[i] <= 9);
    }
  }, 1);

  const solution = solver.nthSolution(0);
  assert.ok(solution, 'expected a solution');
  assert.ok(maxStackDepth > 0, `expected stackTrace depth > 0, got ${maxStackDepth}`);
});

await runTest('DebugLogger normalizes options and exports ad-hoc counters', () => {
  const constraint = makeEasyClassicConstraint();

  // logLevel '0' or negative must stay disabled; enableStepLogs without logLevel>0 stays false.
  for (const opts of [{ logLevel: '0' }, { logLevel: -1 }, { enableStepLogs: true }]) {
    const s = SudokuBuilder.build(constraint, opts);
    assert.equal(s.debugState(), null);
    assert.equal(s.debugLogger().enableLogs, false);
    assert.equal(s.debugLogger().enableStepLogs, false);
  }

  // Ad-hoc counters enable debugState().
  const s = SudokuBuilder.build(constraint, {});
  assert.equal(s.debugState(), null);
  s.debugLogger().incCounter('hits');
  assert.equal(s.debugState().counters.get('hits'), 1);
});

await runTest('runtime debug logs respect valueOffset on 0-indexed grids', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4~0-3'),
    new SudokuConstraint.Given('R1C1', 0),
    new SudokuConstraint.Given('R1C2', 1),
  ]);
  const solver = SudokuBuilder.build(constraint, {
    logLevel: 2,
    enableStepLogs: true,
  });

  // Drain setup logs, then run step 0 to trigger propagation + candidate selection logs.
  solver.debugState();
  const step = solver.nthStep(0, new Map());
  assert.ok(step, 'expected step 0');

  const logs = solver.debugState().logs;
  const rootLog = logs.find(l => l.msg === 'Root node');
  assert.ok(rootLog, 'expected Root node log');
  assert.ok(rootLog.args.value >= 0 && rootLog.args.value <= 3,
    `expected offset value in 0..3, got ${rootLog.args.value}`);

  const removedLogs = logs.filter(l => l.msg?.includes('removed: '));
  assert.ok(removedLogs.length > 0, 'expected handler removal step logs');
  for (const l of removedLogs) {
    for (const vals of Object.values(l.args)) {
      for (const v of vals) {
        assert.ok(v >= 0 && v <= 3, `expected removed value in 0..3, got ${v}`);
      }
    }
  }

  const bestLog = logs.find(l => l.msg === 'Best candidate:');
  assert.ok(bestLog, 'expected Best candidate log');
  assert.ok(bestLog.args.value >= 0 && bestLog.args.value <= 3,
    `expected selected value in 0..3, got ${bestLog.args.value}`);
});

await runTest('optimizer debug logs include args for infeasible sum intersections and name RequiredValues on delete', () => {
  // Infeasible sum intersection: two overlapping 2-cell cages in R1C1-R1C4 on 4x4.
  // R1C1+R1C2+R1C3 = 9, R1C1+R1C2 = 2 -> R1C3 = 7 > 4 (infeasible sum intersection).
  const infeasibleSum = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.Cage(9, 'R1C1', 'R1C2', 'R1C3'),
    new SudokuConstraint.Cage(2, 'R1C1', 'R1C2'),
  ]);
  const sumSolver = SudokuBuilder.build(infeasibleSum, { logLevel: 1 });
  const sumLogs = sumSolver.debugState().logs;
  const falseLog = sumLogs.find(
    l => l.loc === '_addSumIntersectionHandler' && l.msg === 'Add: False');
  assert.ok(falseLog, 'expected _addSumIntersectionHandler False log');
  assert.ok(falseLog.args, 'expected args on _addSumIntersectionHandler False log');
  assert.equal(typeof falseLog.args.totalSum, 'number');
  assert.equal(typeof falseLog.args.min, 'number');
  assert.equal(typeof falseLog.args.max, 'number');

  // RequiredValues requiring two 1s across two non-peer cells forces both cells to 1,
  // emptying remaining values and deleting the RequiredValues handler.
  const reqConstraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.ContainAtLeast('1_1', 'R1C1', 'R3C3'),
  ]);
  const reqSolver = SudokuBuilder.build(reqConstraint, { logLevel: 1 });
  const reqLogs = reqSolver.debugState().logs;
  const delLog = reqLogs.find(l => l.loc === '_optimizeRequiredValues' && l.msg?.startsWith('Delete'));
  assert.ok(delLog, 'expected _optimizeRequiredValues Delete log');
  assert.equal(delLog.msg, 'Delete (no more values): RequiredValues');
});

await runTest('DebugLogger snapshots log.cells as owned Uint16Array', () => {
  const solver = SudokuBuilder.build(makeEasyClassicConstraint(), { logLevel: 1 });
  solver.debugState(); // drain setup logs

  const backing = new Uint16Array([1, 2, 3, 4]);
  const view = backing.subarray(1, 3);
  solver.debugLogger().log({ loc: 'test', msg: 'view', cells: view });
  solver.debugLogger().log({ loc: 'test', msg: 'plain', cells: [5, 6] });

  // Mutating the source view must not affect the already-logged entry.
  backing.fill(99);

  const logs = solver.debugState().logs;
  assert.equal(logs.length, 2);
  assert.ok(logs[0].cells instanceof Uint16Array);
  assert.deepEqual(Array.from(logs[0].cells), [2, 3]);
  assert.ok(logs[1].cells instanceof Uint16Array);
  assert.deepEqual(Array.from(logs[1].cells), [5, 6]);
});

await runTest('SudokuSolver.estimatedCountSolutions forwards seed deterministically', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.Given('R1C1', 1),
  ]);
  const s1 = SudokuBuilder.build(constraint);
  const s2 = SudokuBuilder.build(constraint);
  const est1 = s1.estimatedCountSolutions(8, 42);
  const est2 = s2.estimatedCountSolutions(8, 42);
  assert.equal(est1, est2);
  assert.deepEqual(s1.state().estimate, s2.state().estimate);
});

logSuiteComplete('engine_debug_state');
