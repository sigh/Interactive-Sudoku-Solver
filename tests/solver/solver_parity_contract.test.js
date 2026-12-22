// Backend-agnostic multi-mode, all-9-counters, and DebugLogger parity contract.
//
// Uses only public SudokuParser, SudokuConstraint, SudokuBuilder.build, and
// SudokuSolver APIs so it can run verbatim against both JS and WASM backends.

import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';

ensureGlobalEnvironment();

const { SudokuParser } = await import('../../js/sudoku_parser.js');
const { SudokuConstraint } = await import('../../js/sudoku_constraint.js');
const { SudokuBuilder } = await import('../../js/solver/sudoku_builder.js');

const COUNTER_KEYS = [
  'valuesTried',
  'nodesSearched',
  'backtracks',
  'guesses',
  'solutions',
  'constraintsProcessed',
  'progressRatio',
  'progressRatioPrev',
  'branchesIgnored',
];

const CORPUS = [
  ['4x4-classic', '.Shape~4x4.~R1C1_1~R2C3_2'],
  ['4x4-killer-arrow', '.Shape~4x4.Cage~5~R1C1~R1C2.Arrow~R2C1~R2C2~R3C2'],
  ['4x4-thermo-renban', '.Shape~4x4.Thermo~R1C1~R1C2~R1C3.Renban~R2C4~R3C4~R4C4'],
  ['4x4-zero-indexed', '.Shape~4x4~0-3.Cage~3~R1C1~R1C2.Sum~2~R3C1~R3C2'],
  ['4x4-or-and', '.Shape~4x4.Or.And.Thermo~R1C1~R1C2.Cage~3~R1C1~R1C2.End.Cage~5~R1C1~R1C2.End.~R4C4_4'],
  ['4x4-regex', `.Shape~4x4.Regex~${SudokuConstraint.Regex.encodePattern('1.*4')}~R1C1~R1C2~R1C3~R1C4.~R4C4_2`],
  ['4x4-full-rank', '.Shape~4x4.FullRank~R1~3'],
  ['4x4-chaos', '.Shape~4x4.ChaosConstruction.~R1C1_1~R2C2_2~R3C3_3'],
  ['4x4-yinyang', '.Shape~4x4~2~YinYang.~R1C1_1~R4C4_2'],
];

const DEBUG_CORPUS = [
  ['4x4-classic', '.Shape~4x4.~R1C1_1~R2C3_2'],
  ['4x4-killer-arrow', '.Shape~4x4.Cage~5~R1C1~R1C2.Arrow~R2C1~R2C2~R3C2'],
  ['4x4-zero-indexed', '.Shape~4x4~0-3.Cage~3~R1C1~R1C2.Sum~2~R3C1~R3C2'],
  ['4x4-or-and', '.Shape~4x4.Or.And.Thermo~R1C1~R1C2.Cage~3~R1C1~R1C2.End.Cage~5~R1C1~R1C2.End.~R4C4_4'],
];

const build = (input, debugOptions) =>
  SudokuBuilder.build(SudokuParser.parseString(input), debugOptions);

const assertCountersExact = (actual, expected, label) => {
  assert.deepEqual(Object.keys(actual).sort(), [...COUNTER_KEYS].sort(), `${label}: counter keys`);
  for (const key of COUNTER_KEYS) {
    assert.equal(actual[key], expected[key], `${label}: counter ${key} mismatch`);
  }
};

const runAllModes = (input) => {
  const s = build(input);
  const geometry = s.geometry();

  const firstSol = s.nthSolution(0);
  const firstSolState = s.state();

  const count = s.countSolutions();
  const countState = s.state();

  const poss1 = s.solveAllPossibilities(1);
  const poss1State = s.state();

  const poss2 = s.solveAllPossibilities(2);
  const poss2State = s.state();

  const layout = s.validateLayout();
  const layoutState = s.state();

  const steps = [];
  const stepStates = [];
  for (let n = 0; n <= 4; n++) {
    steps.push(s.nthStep(n, new Map()));
    stepStates.push(s.state().counters);
  }
  const guidedStep = s.nthStep(2, new Map([[0, { depth: 0, value: geometry.minValue() }]]));
  const guidedState = s.state().counters;

  const estimate = s.estimatedCountSolutions(16, 42);
  const estimateState = s.state();

  return {
    firstSol, firstSolState,
    count, countState,
    poss1, poss1State,
    poss2, poss2State,
    layout, layoutState,
    steps, stepStates,
    guidedStep, guidedState,
    estimate, estimateState,
  };
};

for (const [name, input] of CORPUS) {
  await runTest(`all 6 modes and all 9 counters deterministic: ${name}`, () => {
    const a = runAllModes(input);
    const b = runAllModes(input);

    assert.deepEqual(a.firstSol, b.firstSol, `${name}: nthSolution(0)`);
    assertCountersExact(a.firstSolState.counters, b.firstSolState.counters, `${name}: nthSolution(0)`);

    assert.equal(a.count, b.count, `${name}: countSolutions`);
    assert.equal(a.countState.done, true, `${name}: countSolutions done`);
    assert.equal(a.countState.counters.solutions, a.count, `${name}: solutions counter`);
    assertCountersExact(a.countState.counters, b.countState.counters, `${name}: countSolutions`);

    assert.deepEqual(a.poss1, b.poss1, `${name}: solveAllPossibilities(1)`);
    assert.equal(a.poss1State.done, true, `${name}: poss(1) done`);
    assert.ok(
      Math.abs(a.poss1State.counters.progressRatio + a.poss1State.counters.branchesIgnored - 1) < 1e-6,
      `${name}: poss(1) progressRatio + branchesIgnored`);
    assertCountersExact(a.poss1State.counters, b.poss1State.counters, `${name}: poss(1)`);

    assert.deepEqual(a.poss2, b.poss2, `${name}: solveAllPossibilities(2)`);
    assert.equal(a.poss2State.done, true, `${name}: poss(2) done`);
    assert.ok(
      Math.abs(a.poss2State.counters.progressRatio + a.poss2State.counters.branchesIgnored - 1) < 1e-6,
      `${name}: poss(2) progressRatio + branchesIgnored`);
    assertCountersExact(a.poss2State.counters, b.poss2State.counters, `${name}: poss(2)`);

    assert.deepEqual(a.layout, b.layout, `${name}: validateLayout`);
    assertCountersExact(a.layoutState.counters, b.layoutState.counters, `${name}: validateLayout`);

    for (let n = 0; n <= 4; n++) {
      assert.deepEqual(a.steps[n], b.steps[n], `${name}: nthStep(${n})`);
      assertCountersExact(a.stepStates[n], b.stepStates[n], `${name}: nthStep(${n})`);
    }
    assert.deepEqual(a.guidedStep, b.guidedStep, `${name}: guided nthStep(2)`);
    assertCountersExact(a.guidedState, b.guidedState, `${name}: guided nthStep(2)`);

    assert.equal(a.estimate, b.estimate, `${name}: estimatedCountSolutions`);
    assert.deepEqual(a.estimateState.estimate, b.estimateState.estimate, `${name}: estimate state`);
    assertCountersExact(a.estimateState.counters, b.estimateState.counters, `${name}: estimate counters`);
  });
}

const runDebugSession = (input) => {
  const s = build(input, {
    logLevel: 2,
    enableStepLogs: true,
    exportConflictHeatmap: true,
    exportStackTrace: true,
  });
  const geometry = s.geometry();
  const setupDebug = s.debugState();

  const stepLogs = [];
  for (let n = 0; n <= 3; n++) {
    s.nthStep(n, new Map());
    const dbg = s.debugState();
    stepLogs.push(dbg?.logs ?? []);
  }

  let stackTraceChecked = false;
  s.setProgressCallback(() => {
    const st = s.debugState()?.stackTrace;
    if (!st?.cells?.length) return;
    stackTraceChecked = true;
    assert.equal(st.values.length, st.cells.length);
    const minVal = geometry.minValue();
    const maxVal = geometry.maxValue();
    for (let i = 0; i < st.values.length; i++) {
      assert.ok(
        st.values[i] >= minVal && st.values[i] <= maxVal,
        `stackTrace value ${st.values[i]} outside [${minVal}, ${maxVal}]`);
    }
  }, 1);
  const count = s.countSolutions();
  s.setProgressCallback(null, 0);
  const countDebug = s.debugState();

  return { geometry, setupDebug, stepLogs, count, countDebug, stackTraceChecked };
};

for (const [name, input] of DEBUG_CORPUS) {
  await runTest(`DebugLogger deterministic with heatmap, stackTrace, and valueOffset: ${name}`, () => {
    const a = runDebugSession(input);
    const b = runDebugSession(input);

    assert.deepEqual(a.setupDebug.logs, b.setupDebug.logs, `${name}: setup logs`);
    assert.deepEqual(a.stepLogs, b.stepLogs, `${name}: step logs`);
    assert.equal(a.count, b.count, `${name}: count`);
    assert.deepEqual(a.countDebug.logs, b.countDebug.logs, `${name}: count logs`);

    const heatmapA = a.countDebug.conflictHeatmap;
    const heatmapB = b.countDebug.conflictHeatmap;
    assert.ok(heatmapA instanceof Int32Array, `${name}: conflictHeatmap Int32Array`);
    assert.equal(heatmapA.length, a.geometry.totalCells(), `${name}: conflictHeatmap length`);
    assert.deepEqual(heatmapA, heatmapB, `${name}: conflictHeatmap equality`);

    if (name === '4x4-zero-indexed') {
      const allStepLogs = a.stepLogs.flat();
      for (const l of allStepLogs) {
        if (l.msg?.includes('removed: ')) {
          for (const vals of Object.values(l.args)) {
            for (const v of vals) {
              assert.ok(v >= 0 && v <= 3, `expected removed value in 0..3, got ${v}`);
            }
          }
        }
        if (l.msg === 'Best candidate:' || l.msg === 'Root node') {
          assert.ok(
            l.args.value >= 0 && l.args.value <= 3,
            `expected ${l.msg} value in 0..3, got ${l.args.value}`);
        }
      }
    }
  });
}

logSuiteComplete('Solver parity contract');
