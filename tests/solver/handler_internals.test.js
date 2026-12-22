import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import {
  GridTestContext,
  applyCandidates,
  createAccumulator,
  createCellExclusions,
  initTypedHandler,
  valueMask,
} from '../helpers/grid_test_utils.js';

ensureGlobalEnvironment();

const { CellGeometry } = await import('../../js/cell_geometry.js');
const { fnToBinaryKey } = await import('../../js/sudoku_constraint.js');
const {
  AllDifferent,
  And,
  BinaryPairwise,
  CountingCircles,
  GivenCandidates,
  Or,
  SameValues,
  True,
} = await import('../../js/solver/handlers.js');
const { Sum } = await import('../../js/solver/sum_handler.js');

const noExclusions = (numCells) => createCellExclusions({ numCells, allUnique: false });

// =============================================================================
// And / Sum internal flag and exclusion-graph sharing
// =============================================================================

await runTest('And reuses exclusions when every declared pair already exists', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const exclusions = createCellExclusions({ allUnique: true, numCells: 4 });
  exclusions.getArray(0); // Sharing must also work with a sealed graph.
  const sum = new Sum([0, 1], 4);
  const handler = new And(sum, new AllDifferent([0, 1]));
  assert.equal(context.initializeHandler(handler, { cellExclusions: exclusions }), true);
  assert.equal(sum._cellExclusions, exclusions);
  assert.ok(sum._flags & Sum._FLAG_CAGE);
});

await runTest('And sets _FLAG_CAGE on branch-local Sum without mutating outer exclusions', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const exclusions = createCellExclusions({ allUnique: false, numCells: 4 });
  exclusions.getArray(0);
  const sum = new Sum([0, 1], 4);
  const handler = new And(sum, new AllDifferent([0, 1]));
  assert.equal(context.initializeHandler(handler, { cellExclusions: exclusions }), true);
  assert.ok(sum._flags & Sum._FLAG_CAGE);
  assert.equal(exclusions.isMutuallyExclusive(0, 1), false);
});

await runTest('And sets _FLAG_CAGE only on cage branch inside Or', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const exclusions = createCellExclusions({ allUnique: false, numCells: 4 });
  const cageSum = new Sum([0, 1], 4);
  const otherSum = new Sum([0, 1], 4);
  const handler = new Or(new And(cageSum, new AllDifferent([0, 1])), otherSum);
  assert.equal(context.initializeHandler(handler, { cellExclusions: exclusions }), true);
  assert.ok(cageSum._flags & Sum._FLAG_CAGE);
  assert.equal(otherSum._flags & Sum._FLAG_CAGE, 0);
});

// =============================================================================
// BinaryPairwise static table internals
// =============================================================================

await runTest('BinaryPairwise._validCombinationInfoTable is zero when no valid subset exists', () => {
  const numValues = 9;
  const key = fnToBinaryKey(
    (a, b) => (((a - 1) / 3) | 0) !== (((b - 1) / 3) | 0), numValues);
  const table = BinaryPairwise._validCombinationInfoTable(key, numValues, 3);
  assert.equal(table[valueMask(1, 2, 3, 4)], 0);
});

await runTest('BinaryPairwise._exactCombinationsTable rejects incompatible pairs and triples', () => {
  const key = fnToBinaryKey((a, b) => Math.abs(a - b) >= 5, 9);
  const exact = BinaryPairwise._exactCombinationsTable(key, 9);
  assert.equal(exact[valueMask(1, 2)], 0, '{1,2} violates |a-b| >= 5');
  assert.equal(exact[valueMask(6, 7)], 0, '{6,7} violates |a-b| >= 5');
  assert.equal(exact[valueMask(1, 6, 7)], 0, '{1,6,7} violates |6-7| >= 5');
  assert.equal(exact[valueMask(1, 6)], 1, '{1,6} satisfies |a-b| >= 5');
});

await runTest('BinaryPairwise._isKeySymmetric rejects asymmetric relations', () => {
  const leKey = fnToBinaryKey((a, b) => a <= b, 2);
  assert.equal(BinaryPairwise._isKeySymmetric(leKey, 2), false);
  const eqKey = fnToBinaryKey((a, b) => a === b, 2);
  assert.equal(BinaryPairwise._isKeySymmetric(eqKey, 2), true);
});

// =============================================================================
// CountingCircles _partitions mutation check
// =============================================================================

await runTest('CountingCircles required group emptied by earlier group complement returns false', () => {
  const context = new GridTestContext({ gridSize: [4, 4], numValues: 4 });
  const cellExclusions = createCellExclusions({ numCells: 16, allUnique: false });
  cellExclusions.addMutualExclusion(0, 1);
  cellExclusions.addMutualExclusion(0, 2);
  cellExclusions.addMutualExclusion(1, 2);
  const handler = new CountingCircles([0, 1, 2]);
  assert.equal(context.initializeHandler(handler, { cellExclusions: noExclusions(16) }), true);
  handler._partitions = [{
    groups: [[0, 1], [2]],
    maskOffset: 0,
    complements: [cellExclusions.getListExclusions([0, 1]), null],
  }];
  assert.ok(handler._partitions[0].complements[0].includes(2));

  const grid = context.grid;
  grid[0] = valueMask(1, 2);
  grid[1] = valueMask(1, 2);
  grid[2] = valueMask(1, 2);
  assert.equal(handler.enforceConsistency(grid, createAccumulator()), false);
});

// =============================================================================
// GivenCandidates internal reference release
// =============================================================================

await runTest('GivenCandidates initialize releases internal _valueMap reference', () => {
  const context = new GridTestContext({ gridSize: 9 });
  const values = [2, 3];
  const input = new Map([[0, values]]);
  const handler = new GivenCandidates(input);
  assert.equal(context.initializeHandler(handler), true);
  assert.equal(handler._valueMap, null);
  assert.equal(input.get(0), values);
  assert.deepEqual(values, [2, 3]);
});

// =============================================================================
// Or internal state-bit / unwrap / early-return checks
// =============================================================================

await runTest('Or early return requires >=2 surviving branches covering input and persists nested state', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const inner = new Or(
    new GivenCandidates(new Map([[0, [1]]])),
    new GivenCandidates(new Map([[0, [2]]])));
  let lastBranchCalls = 0;
  class ObservedBranch extends True {
    constructor() { super([0]); }
    enforceConsistency(grid) {
      lastBranchCalls++;
      return (grid[0] & valueMask(3)) === 0;
    }
  }
  const outer = new Or(new True(), inner, new ObservedBranch());
  assert.equal(initTypedHandler(context, outer).result, true);
  const initial = context.grid.slice();

  const dead = initial.slice();
  dead[0] = valueMask(4);
  assert.equal(outer.enforceConsistency(dead, createAccumulator()), true);
  assert.equal(outer._isInvalid(dead, 1), true);
  assert.equal(lastBranchCalls, 1);
  assert.equal(dead[0], valueMask(4));

  const singleSurvivor = initial.slice();
  singleSurvivor[0] = valueMask(3);
  assert.equal(outer.enforceConsistency(singleSurvivor, createAccumulator()), true);
  assert.ok(singleSurvivor[outer._stateOffset] & Or._FLAG_FINAL);
  assert.equal(lastBranchCalls, 2);
  assert.equal(singleSurvivor[0], valueMask(3));

  const restored = initial.slice();
  restored[0] = valueMask(1);
  assert.equal(outer.enforceConsistency(restored, createAccumulator()), true);
  assert.equal(outer._isInvalid(restored, 1), false);
  assert.ok(restored[inner._stateOffset] & Or._FLAG_FINAL);
  assert.equal(lastBranchCalls, 2);
  assert.equal(restored[0], valueMask(1));
});

await runTest('Or nested eliminations persist across calls', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const inner = new Or(
    new GivenCandidates([[0, 1]]), new GivenCandidates([[0, 2]]));
  const outer = new Or(new And(inner), new GivenCandidates([[1, 4]]));
  const { result, grid } = initTypedHandler(context, outer);
  assert.equal(result, true);

  grid[0] = valueMask(2, 3);
  assert.equal(outer.enforceConsistency(grid, createAccumulator()), true);
  assert.equal(inner._isInvalid(grid, 0), true);
  assert.equal(inner._isInvalid(grid, 1), false);
});

await runTest('Or unwraps single-child And branch after init-only stripping', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const branchA = new SameValues([0, 1], [2, 3]);
  const handler = new Or(
    new And(new GivenCandidates([[0, 1]]), branchA),
    new GivenCandidates([[0, 2]]));
  const { result } = initTypedHandler(context, handler);
  assert.equal(result, true);
  assert.equal(handler._handlers[0], branchA);
});

// =============================================================================
// Sum internal coeff-group / exclusion-group-id checks
// =============================================================================

await runTest('Sum splits more than 16 singleton exclusion groups into _coeffGroups of <= 15', () => {
  const context = new GridTestContext({ gridSize: [2, 16] });
  const numCells = context.geometry.numGridCells;
  const handler = new Sum(context.cells(17), 17);
  assert.equal(context.initializeHandler(handler, {
    cellExclusions: createCellExclusions({ allUnique: false, numCells }),
  }), true);
  assert.ok(handler._coeffGroups.every(g => g.cells.length <= 15));
  assert.ok(handler._coeffGroups.every(g => g.exclusionGroups.length <= 15));
});

await runTest('Sum over > 255 cells assigns non-zero _exclusionGroupIds for every position', () => {
  const numCells = 260;
  const geometry = CellGeometry.fromGridSize(9);
  geometry.addVarCellsForConstraints([
    { getVarCellGroups: () => [{ prefix: 'VT', count: numCells - geometry.numGridCells }] },
  ]);
  const context = new GridTestContext({ geometry });
  const handler = new Sum(Array.from({ length: numCells }, (_, i) => i), 260);
  assert.equal(context.initializeHandler(handler, {
    cellExclusions: createCellExclusions({ allUnique: false, numCells }),
  }), true);
  assert.equal(handler._exclusionGroupIds.length, numCells);
  assert.ok(handler._exclusionGroupIds.every(id => id !== 0));
});

await runTest('Sum coefficient group mask is reachable from an instance', () => {
  const context = new GridTestContext();
  const handler = new Sum(context.cells(3), 18, [1, 2, 9]);
  assert.equal(context.initializeHandler(handler, {
    cellExclusions: createCellExclusions({ allUnique: true, numCells: context.geometry.numGridCells }),
  }), true);
  assert.equal(handler.constructor._COEFF_GROUP_MASK, 255);
  assert.ok((handler._coeffGroups.length - 1) <= handler.constructor._COEFF_GROUP_MASK);
});

logSuiteComplete('Handler internals');
