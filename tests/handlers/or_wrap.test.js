import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import {
  GridTestContext,
  createCellExclusions,
  OR_WRAP_MODES,
  assertOrWrapEquivalent,
  assertOrWrapNoStateLeak,
  valueMask0,
} from '../helpers/grid_test_utils.js';

ensureGlobalEnvironment();

// Adopts the Or-wrap harness (or-safety-invariants.md L3) on the §3 risk set:
// Sum, Rellik, SameValues, DoppelgangerZero, NFAConstraint, ConnectedValues,
// ChaosConstruction, and ChaosArrow. Each handler is driven through the
// delta-replay, scratch-path and writeback machinery Or introduces, so a
// writeback or state-isolation regression fails here rather than deep inside
// a solve.

const { CellGeometry } = await import('../../js/cell_geometry.js');
const { SudokuConstraint } = await import('../../js/sudoku_constraint.js');
const { regexToNFA } = await import('../../js/nfa_builder.js');
const { Sum } = await import('../../js/solver/sum_handler.js');
const { And, DoppelgangerZero, Rellik, SameValues } = await import('../../js/solver/handlers.js');
const { NFAConstraint, compressNFA } = await import('../../js/solver/nfa_handler.js');
const { ConnectedValues } = await import('../../js/solver/connected_handler.js');
const { ChaosConstruction, ChaosArrow } = await import('../../js/solver/chaos_handler.js');

const uniqueCells = (numCells) => () => createCellExclusions({ allUnique: true, numCells });
const nonUniqueCells = (numCells) => () => createCellExclusions({ allUnique: false, numCells });

// Modes where the wrapped handler's result is the entire union, so pruning
// must match the unwrapped handler exactly.
const EQUIVALENCE_MODES = [OR_WRAP_MODES.FAST_PATH, OR_WRAP_MODES.FAILING_DECOY];

// A scenario is { makeContext, makeHandler, cellExclusions, candidates } where
// `candidates` prunes something at enforce (so equivalence is meaningful) while
// surviving initialize. `leakScenario` optionally overrides it for the
// live-decoy check when a different setup better exercises the state lanes.
const SCENARIOS = {
  Sum: {
    makeContext: () => new GridTestContext({ gridSize: [1, 4], numValues: 4 }),
    makeHandler: () => new Sum([0, 1, 2, 3], 14),
    cellExclusions: uniqueCells(4),
    candidates: { 0: [1, 2], 1: [2, 3], 2: [3, 4], 3: [4, 5] },
  },
  Rellik: {
    makeContext: () => new GridTestContext({ gridSize: [1, 4], numValues: 4 }),
    makeHandler: () => new Rellik([0, 1, 2], 5),
    cellExclusions: uniqueCells(4),
    // Cell 0 fixed to 2, so 2+3=5 (forbidden) prunes value 3 from cells 1, 2,
    // and the forbidden set is committed to Rellik's `_forcedState` lane.
    candidates: { 0: [2], 1: [1, 3, 4], 2: [1, 3, 4] },
  },
  SameValues: {
    makeContext: () => new GridTestContext({ gridSize: [1, 4], numValues: 4 }),
    makeHandler: () => new SameValues([0, 1], [2, 3]),
    cellExclusions: uniqueCells(4),
    candidates: { 0: [1, 2], 1: [2, 3], 2: [2, 3], 3: [2, 4] },
    // The 2-cell/2-set form above allocates no flag lane; the short-circuit
    // flag is only allocated for >2 sets of >2 unique cells. Use that form for
    // the leak check so the flag lane is actually exercised (row 5).
    leakScenario: {
      makeContext: () => new GridTestContext({ gridSize: [1, 9], numValues: 9 }),
      makeHandler: () => new SameValues([0, 1, 2], [3, 4, 5], [6, 7, 8]),
      cellExclusions: uniqueCells(9),
      candidates: Object.fromEntries(
        Array.from({ length: 9 }, (_, i) => [i, [1, 2, 3]])),
    },
  },
  DoppelgangerZero: {
    makeContext: () => new GridTestContext({ geometry: CellGeometry.fromShapeSpec('4x4~0-4') }),
    makeHandler: () => new DoppelgangerZero(0, [1, 2, 3]),
    cellExclusions: nonUniqueCells(16),
    candidates: {
      0: valueMask0(0),
      1: valueMask0(2),
      2: valueMask0(1, 2),
      3: valueMask0(2, 3),
    },
  },
  NFAConstraint: {
    makeContext: () => new GridTestContext({ gridSize: [1, 4], numValues: 4 }),
    makeHandler: () => new NFAConstraint(
      [[0, 1, 2, 3]], compressNFA(regexToNFA('1234|4321', 4))),
    cellExclusions: nonUniqueCells(4),
    candidates: { 0: [1, 2], 1: [1, 2, 3], 2: [1, 2, 3, 4], 3: [1, 2, 3, 4] },
  },
  ConnectedValues: {
    makeContext: () => new GridTestContext({ gridSize: [3, 3], numValues: 4 }),
    makeHandler: () => new ConnectedValues(9, 0, new Map([[[1], 0]])),
    cellExclusions: nonUniqueCells(9),
    candidates: { 0: [1], 1: [1, 2], 2: [1], 3: [2], 4: [2], 5: [2] },
  },
  ChaosConstruction: {
    makeContext: () => {
      const geometry = CellGeometry.fromShapeSpec('2x2');
      geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
      return new GridTestContext({ geometry });
    },
    makeHandler: () => new ChaosConstruction(4, 4, 2),
    cellExclusions: nonUniqueCells(8),
    candidates: { 0: [1], 1: [1, 2], 2: [1, 2], 3: [1, 2], 4: [1], 5: [1] },
  },
  ChaosArrow: {
    makeContext: () => {
      const geometry = CellGeometry.fromShapeSpec('2x2');
      geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
      return new GridTestContext({ geometry });
    },
    makeHandler: () => {
      const cc = new ChaosConstruction(4, 4, 2);
      const arrow = new ChaosArrow(0, [[4, 5]], 4, 0, 2);
      arrow.attachRegionShardState(cc.regionShardState());
      return new And(cc, arrow);
    },
    cellExclusions: nonUniqueCells(8),
    candidates: { 0: [1], 4: [1], 5: [1, 2] },
  },
};

for (const [name, scenario] of Object.entries(SCENARIOS)) {
  for (const mode of EQUIVALENCE_MODES) {
    await runTest(`${name} Or-wrap preserves pruning (${mode})`, () => {
      assertOrWrapEquivalent({ ...scenario, mode });
    });
  }

  await runTest(`${name} Or-wrap leaks no non-persisted state (liveDecoy)`, () => {
    assertOrWrapNoStateLeak(scenario.leakScenario ?? scenario);
  });
}

logSuiteComplete('Or-wrap harness adoption');
