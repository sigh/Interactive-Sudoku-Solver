import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import {
  GridTestContext,
  createCellExclusions,
  createAccumulator,
  assertTouched,
  valueMask,
  applyCandidates,
} from '../helpers/grid_test_utils.js';

ensureGlobalEnvironment();

const { Sum } = await import('../../js/solver/sum_handler.js');
const { CellGeometry } = await import('../../js/cell_geometry.js');

const uniqueCells = () => createCellExclusions({ allUnique: true });
const nonUniqueCells = () => createCellExclusions({ allUnique: false });

const initializeSum = (options = {}) => {
  const {
    numCells,
    sum,
    coeffs,
    context,
    cellExclusions = uniqueCells(),
    valueOffset,
  } = options;

  const resolvedContext = context ?? new GridTestContext(
    valueOffset != null ? { geometry: CellGeometry.fromGridSize(9, 9, null, valueOffset) } : undefined);

  const cells = resolvedContext.cells(numCells);
  const handler = new Sum(cells, sum, coeffs);
  assert.equal(
    resolvedContext.initializeHandler(handler, { cellExclusions }),
    true,
    'constraint handler should initialize'
  );
  return { handler, context: resolvedContext };
};

await runTest('Sum priority can be computed before initialization', () => {
  const geometry = CellGeometry.fromGridSize(4);
  const handler = new Sum([0, 1, 2], 6);

  assert.equal(handler.priority(geometry), 5);
});

await runTest('Sum should force a unique combination once candidates align', () => {
  const { handler, context } = initializeSum({ numCells: 4, sum: 14 });
  const grid = applyCandidates(context.grid, {
    0: [1, 2],
    1: [2, 3],
    2: [3, 4],
    3: [4, 5],
  });

  const result = handler.enforceConsistency(grid, createAccumulator());

  assert.equal(result, true);
  assert.equal(grid[0], valueMask(2));
  assert.equal(grid[1], valueMask(3));
  assert.equal(grid[2], valueMask(4));
  assert.equal(grid[3], valueMask(5));
});

await runTest('Sum should reject impossible cages', () => {
  const { handler, context } = initializeSum({ numCells: 4, sum: 30 });
  const grid = applyCandidates(context.grid, {
    0: [1, 2],
    1: [2, 3],
    2: [3, 4],
    3: [4, 5],
  });

  const result = handler.enforceConsistency(grid, createAccumulator());
  assert.equal(result, false, 'handler should detect unsatisfiable sums');
});

await runTest('Sum should solve mixed coefficient cages with negative terms', () => {
  const { handler, context } = initializeSum({ numCells: 4, sum: 12, coeffs: [2, -1, 1, 1] });
  const grid = applyCandidates(context.grid, {
    0: [3, 4],
    1: [1, 2],
    2: [2],
    3: [3],
  });

  const result = handler.enforceConsistency(grid, createAccumulator());

  assert.equal(result, true, 'handler should solve the linear equation');
  assert.equal(grid[0], valueMask(4), 'first cell forced by coefficient scaling');
  assert.equal(grid[1], valueMask(1), 'second cell forced by negative coefficient');
  assert.equal(grid[2], valueMask(2), 'fixed term should remain consistent');
  assert.equal(grid[3], valueMask(3), 'final cell resolved by remaining balance');
});

await runTest('Sum excludes an arrow shaft pair from peers after its circle is fixed', () => {
  const { handler, context } = initializeSum({
    numCells: 4, sum: 0, coeffs: [1, 1, 1, -1],
  });
  const grid = applyCandidates(context.grid, {
    0: [1, 4], 1: [3], 2: [1, 4], 3: [8], 4: [1, 4, 5],
  });
  const queue = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, queue), true);
  assert.equal(grid[4], valueMask(5));
  assert.ok(queue.touched.has(4), 'schedule constraints affected by peer pruning');
  assert.equal(grid[0], valueMask(1, 4));
  assert.equal(grid[2], valueMask(1, 4));
  assert.equal(grid[3], valueMask(8));
});

await runTest('Sum removes required triple digits from the correct common peers', () => {
  const context = new GridTestContext();
  const exclusions = nonUniqueCells();
  // Separate peer groups sharing the same exclusion relation. Both triples sum
  // to 8, so each requires 1, but their peer eliminations must stay separate.
  for (const group of [[0, 1, 2, 8], [4, 5, 6, 9]]) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        exclusions.addMutualExclusion(group[i], group[j]);
      }
    }
  }
  const arrows = [new Sum([0, 1, 2, 3], 0, [1, 1, 1, -1]),
    new Sum([4, 5, 6, 7], 0, [1, 1, 1, -1])];
  for (const arrow of arrows) {
    assert.equal(context.initializeHandler(arrow, { cellExclusions: exclusions }), true);
  }
  const grid = applyCandidates(context.grid, {
    0: [1, 2, 3, 4, 5], 1: [1, 2, 3, 4, 5], 2: [1, 2, 3, 4, 5], 3: [8],
    4: [1, 2, 3, 4, 5], 5: [1, 2, 3, 4, 5], 6: [1, 2, 3, 4, 5], 7: [8],
    8: [1, 6], 9: [1, 6],
  });
  const queue = createAccumulator();
  assert.equal(arrows[0].enforceConsistency(grid, queue), true);
  assert.equal(grid[8], valueMask(6));
  assert.equal(grid[9], valueMask(1, 6));
  assert.equal(arrows[1].enforceConsistency(grid, queue), true);
  assert.equal(grid[9], valueMask(6));
  assertTouched(queue, [8, 9]);
});

await runTest('Sum excludes a required triple digit using only its possible locations', () => {
  const exclusions = nonUniqueCells();
  for (const [a, b] of [[0, 1], [0, 2], [1, 2], [0, 3], [1, 3]]) {
    exclusions.addMutualExclusion(a, b);
  }
  const { handler, context } = initializeSum({ numCells: 3, sum: 8, cellExclusions: exclusions });
  const grid = applyCandidates(context.grid, {
    0: [1, 2, 3, 4, 5], 1: [1, 2, 3, 4, 5], 2: [2, 3, 4, 5], 3: [1, 6],
  });
  const queue = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, queue), true);
  assert.equal(grid[3], valueMask(6));
  assertTouched(queue, [3]);
});

await runTest('Sum does not remove peer candidates using reflected pair values', () => {
  // x-y=-5 permits (1,6) and (4,9). Reversing y makes both domains
  // {1,4}, but neither digit is required in the original pair.
  const { handler, context } = initializeSum({
    numCells: 2, sum: -5, coeffs: [1, -1],
  });
  const grid = applyCandidates(context.grid, {
    0: [1, 4], 1: [6, 9], 2: [1, 4, 5],
  });
  const queue = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, queue), true);
  assert.equal(grid[0], valueMask(1, 4));
  assert.equal(grid[1], valueMask(6, 9), 'restore original values');
  assert.equal(grid[2], valueMask(1, 4, 5), 'keep valid peer candidates');
  assertTouched(queue, []);
});

await runTest('Sum required triple digits apply to ordinary cages but require distinct cells', () => {
  for (const distinct of [true, false]) {
    const exclusions = nonUniqueCells();
    for (let cell = 0; cell < 3; cell++) {
      exclusions.addMutualExclusion(cell, 3);
      if (distinct) {
        for (let other = cell + 1; other < 3; other++) exclusions.addMutualExclusion(cell, other);
      }
    }
    const { handler, context } = initializeSum({ numCells: 3, sum: 8, cellExclusions: exclusions });
    const grid = applyCandidates(context.grid, { 3: [1, 6] });
    assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
    assert.equal(grid[3], distinct ? valueMask(6) : valueMask(1, 6),
      'without distinctness, (2,2,4) supports 1 in the common peer');
  }
});

await runTest('Sum does not remove peer candidates using reflected triple values', () => {
  const { handler, context } = initializeSum({
    numCells: 3, sum: -8, coeffs: [-1, -1, -1],
  });
  const grid = applyCandidates(context.grid, { 3: [6, 9] });
  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  assert.equal(grid[3], valueMask(6, 9), 'reflected required 9 is not an original required digit');
});

await runTest('Sum should not support a value with a pair that reuses it', () => {
  // With 3 unfixed cells in a cage, a value must be supported by a pair of
  // values which are distinct from it, not just from each other.
  // Here 3 in the third cell is only supported by (3,4), so it must be removed.
  const { handler, context } = initializeSum({ numCells: 3, sum: 10 });
  const grid = applyCandidates(context.grid, {
    0: [3, 4, 5, 6],
    1: [3, 4, 5, 6],
    2: [1, 3],
  });

  const result = handler.enforceConsistency(grid, createAccumulator());

  assert.equal(result, true, 'cage should remain solvable');
  assert.equal(grid[2], valueMask(1), 'value with only repeated support removed');
  assert.equal(grid[0], valueMask(3, 4, 5, 6));
  assert.equal(grid[1], valueMask(3, 4, 5, 6));
});

await runTest('Sum should allow repeated support when cells are not exclusive', () => {
  const { handler, context } = initializeSum({
    numCells: 3, sum: 10, cellExclusions: nonUniqueCells()
  });
  const grid = applyCandidates(context.grid, {
    0: [3, 4, 5, 6],
    1: [3, 4, 5, 6],
    2: [1, 3],
  });

  const result = handler.enforceConsistency(grid, createAccumulator());

  assert.equal(result, true);
  assert.equal(grid[2], valueMask(1, 3), '(3,4,3) is valid without exclusions');
});

await runTest('Sum should allow a (1,1) pair when only some cells are exclusive', () => {
  // Cells 0 and 2 are exclusive, cell 1 is not exclusive with either.
  const cellExclusions = createCellExclusions({ allUnique: false });
  cellExclusions.addMutualExclusion(0, 2);
  const { handler, context } = initializeSum({
    numCells: 3, sum: 5, cellExclusions
  });
  const grid = applyCandidates(context.grid, {
    0: [1, 2],
    1: [1, 3],
    2: [3, 4],
  });

  const result = handler.enforceConsistency(grid, createAccumulator());

  assert.equal(result, true);
  assert.equal(grid[2], valueMask(3), '3 is supported by (1,1)');
  assert.equal(grid[0], valueMask(1));
  assert.equal(grid[1], valueMask(1));
});

await runTest('Sum should reject cage options which a naked subset rules out', () => {
  // Cells 0 and 1 must take {1,2}, so the remaining two cells must sum to 11.
  // The options {1,3,4,6} and {2,3,4,5} fit the union of candidates, but not
  // the cells.
  const { handler, context } = initializeSum({ numCells: 4, sum: 14 });
  const grid = applyCandidates(context.grid, {
    0: [1, 2],
    1: [1, 2],
    2: [3, 4, 5, 6],
    3: [3, 4, 5, 6],
  });

  const result = handler.enforceConsistency(grid, createAccumulator());

  assert.equal(result, true);
  assert.equal(grid[0], valueMask(1, 2));
  assert.equal(grid[1], valueMask(1, 2));
  assert.equal(grid[2], valueMask(5, 6));
  assert.equal(grid[3], valueMask(5, 6));
});

await runTest('Sum should restrict a cell to the unique values the options force on it', () => {
  // Options summing to 31: {1,6,7,8,9} and {2,5,7,8,9}. Only cell 0 can hold
  // 1 or 2, so it must be one of them.
  const { handler, context } = initializeSum({ numCells: 5, sum: 31 });
  const grid = applyCandidates(context.grid, {
    0: [1, 2, 5, 6, 7, 8, 9],
    1: [5, 6, 7, 8, 9],
    2: [5, 6, 7, 8, 9],
    3: [5, 6, 7, 8, 9],
    4: [5, 6, 7, 8, 9],
  });

  const result = handler.enforceConsistency(grid, createAccumulator());

  assert.equal(result, true);
  assert.equal(grid[0], valueMask(1, 2));
  assert.equal(grid[1], valueMask(5, 6, 7, 8, 9));
});

await runTest('Sum should reject options needing two unique values in one cell', () => {
  // Every option summing to 20 ({1,2,8,9}, {1,3,7,9}, {2,3,6,9}, {2,3,7,8})
  // needs two of {1,2,3}, but only cell 0 can hold them. The union of
  // candidates and the naked-subset check both accept these options.
  const { handler, context } = initializeSum({ numCells: 4, sum: 20 });
  const grid = applyCandidates(context.grid, {
    0: [1, 2, 3],
    1: [6, 7, 8, 9],
    2: [6, 7, 8, 9],
    3: [6, 7, 8, 9],
  });

  const result = handler.enforceConsistency(grid, createAccumulator());

  assert.equal(result, false);
});

await runTest('Sum should resolve cages with more than three unfixed cells', () => {
  const { handler, context } = initializeSum({ numCells: 4, sum: 22 });
  const grid = applyCandidates(context.grid, {
    0: [1, 8],
    1: [2, 7],
    2: [3, 6],
    3: [4, 5],
  });

  const accumulator = createAccumulator();
  const result = handler.enforceConsistency(grid, accumulator);

  assert.equal(result, true, 'handler should keep solvable cages valid');
  assert.equal(grid[0], valueMask(8));
  assert.equal(grid[1], valueMask(7));
  assert.equal(grid[2], valueMask(3));
  assert.equal(grid[3], valueMask(4));
});

await runTest('Sum should handle cages longer than fifteen cells', () => {
  const longContext = new GridTestContext({ gridSize: [2, 16] });
  const { handler, context } = initializeSum({
    numCells: 16,
    sum: 136,
    context: longContext,
    cellExclusions: nonUniqueCells(),
  });
  const assignments = {};
  for (let i = 0; i < 12; i++) {
    assignments[i] = [i + 1];
  }
  assignments[12] = [13, 14];
  assignments[13] = [14, 15];
  assignments[14] = [15, 16];
  assignments[15] = [16];
  const grid = applyCandidates(context.grid, assignments);

  const result = handler.enforceConsistency(grid, createAccumulator());

  assert.equal(result, true, 'handler should solve long cages');
  assert.equal(grid[12], valueMask(13));
  assert.equal(grid[13], valueMask(14));
  assert.equal(grid[14], valueMask(15));
});

await runTest('Sum should split a 16-cell exclusion group correctly', () => {
  // 16 mutually-exclusive cells form a single exclusion group of size 16,
  // which must be split (MAX_GROUP_SIZE = 15). This exercises the path where
  // the last exclusion group is too large and must be spliced.
  const longContext = new GridTestContext({ gridSize: [2, 16] });
  const numCells = longContext.geometry.numGridCells;
  const { handler, context } = initializeSum({
    numCells: 16,
    sum: 136,
    context: longContext,
    cellExclusions: createCellExclusions({ allUnique: true, numCells }),
  });
  const assignments = {};
  for (let i = 0; i < 12; i++) {
    assignments[i] = [i + 1];
  }
  assignments[12] = [13, 14];
  assignments[13] = [14, 15];
  assignments[14] = [15, 16];
  assignments[15] = [16];
  const grid = applyCandidates(context.grid, assignments);

  const result = handler.enforceConsistency(grid, createAccumulator());

  assert.equal(result, true, 'handler should solve with split exclusion group');
  assert.equal(grid[12], valueMask(13));
  assert.equal(grid[13], valueMask(14));
  assert.equal(grid[14], valueMask(15));
});

await runTest('Sum should split more than 16 singleton exclusion groups', () => {
  const longContext = new GridTestContext({ gridSize: [2, 16] });
  const numCells = longContext.geometry.numGridCells;
  const { handler, context } = initializeSum({
    numCells: 17,
    sum: 17,
    context: longContext,
    cellExclusions: createCellExclusions({ allUnique: false, numCells }),
  });

  assert.ok(handler._coeffGroups.every(g => g.cells.length <= 15));
  assert.ok(handler._coeffGroups.every(g => g.exclusionGroups.length <= 15));

  const assignments = {};
  for (const cell of context.cells(17)) assignments[cell] = [1];
  const grid = applyCandidates(context.grid, assignments);

  const result = handler.enforceConsistency(grid, createAccumulator());
  assert.equal(result, true, 'handler should solve after splitting singleton groups');
});

await runTest('Sum should restrict values based on complement cells', () => {
  const context = new GridTestContext();
  const complementCells = context.cells(10).slice(2);
  const { handler } = initializeSum({ numCells: 2, sum: 10, context });
  handler.setComplementCells(complementCells, context.lookupTables.allValues);

  const assignments = {
    0: [1, 2, 8, 9],
    1: [1, 2, 8, 9],
  };
  for (const complementCell of complementCells) {
    assignments[complementCell] = [1, 2, 3, 4, 5, 6, 7, 8];
  }
  const grid = applyCandidates(context.grid, assignments);

  const result = handler.enforceConsistency(grid, createAccumulator());

  assert.equal(result, true, 'handler should remain consistent with complement data');
  assert.equal(grid[0], valueMask(1, 9), 'only digits paired with complement availability should remain');
  assert.equal(grid[1], valueMask(1, 9));
});

await runTest('Sum complement cells with restricted valueMask', () => {
  // Simulate a PerfectAllDifferent with valueMask={1,2,3,4} containing a
  // 2-cell Sum with sum=3. Complement cells get the remaining 2 cells.
  // The complement values are {1,2,3,4} minus the sum's values.
  const context = new GridTestContext({ gridSize: 4 });
  const allCells = context.cells(4);
  const restrictedValueMask = valueMask(1, 2, 3, 4);

  // Sum cells: cells 0,1 with sum=3. Complement cells: cells 2,3.
  const { handler } = initializeSum({ numCells: 2, sum: 3, context });
  handler.setComplementCells(allCells.slice(2), restrictedValueMask);

  const grid = applyCandidates(context.grid, {
    0: [1, 2, 3],
    1: [1, 2, 3],
    2: [1, 2, 3, 4],
    3: [1, 2, 3, 4],
  });

  const result = handler.enforceConsistency(grid, createAccumulator());

  assert.equal(result, true, 'handler should remain consistent');
  // sum=3 with 2 cells from {1,2,3,4}: only option is {1,2}.
  assert.equal(grid[0], valueMask(1, 2), 'set0 restricted to {1,2}');
  assert.equal(grid[1], valueMask(1, 2), 'set0 restricted to {1,2}');
  // Complement within {1,2,3,4} is {3,4}.
  assert.equal(grid[2], valueMask(3, 4), 'set1 restricted to {3,4}');
  assert.equal(grid[3], valueMask(3, 4), 'set1 restricted to {3,4}');
});

await runTest('Sum should prohibit repeated digits when cells are mutually exclusive', () => {
  const { handler, context } = initializeSum({
    numCells: 4,
    sum: 15,
    cellExclusions: uniqueCells(),
  });
  const grid = applyCandidates(context.grid, {
    0: [1, 2, 3],
    1: [1, 2, 3],
    2: [5],
    3: [6],
  });

  const result = handler.enforceConsistency(grid, createAccumulator());
  assert.equal(result, true, 'handler should remain consistent under uniqueness constraints');
  assert.equal(grid[0], valueMask(1, 3));
  assert.equal(grid[1], valueMask(1, 3));
  assert.equal(grid[2], valueMask(5));
  assert.equal(grid[3], valueMask(6));
});

await runTest('Sum should allow repeated digits when cells are non-exclusive', () => {
  const { handler, context } = initializeSum({
    numCells: 4,
    sum: 15,
    cellExclusions: nonUniqueCells(),
  });
  const grid = applyCandidates(context.grid, {
    0: [1, 2, 3],
    1: [1, 2, 3],
    2: [5],
    3: [6],
  });

  const result = handler.enforceConsistency(grid, createAccumulator());
  assert.equal(result, true, 'non-exclusive cages can reuse digits');
  assert.equal(grid[0], valueMask(1, 2, 3));
  assert.equal(grid[1], valueMask(1, 2, 3));
  assert.equal(grid[2], valueMask(5));
  assert.equal(grid[3], valueMask(6));
});

await runTest('Sum should reject cages with sums above the maximum', () => {
  const context = new GridTestContext();
  const handler = new Sum(context.cells(4), 100);
  const initialized = context.initializeHandler(handler, { cellExclusions: uniqueCells() });
  assert.equal(initialized, false, 'handler should refuse impossible cage sums');
});

await runTest('Sum should reject non-integer totals during initialization', () => {
  const context = new GridTestContext();
  const handler = new Sum(context.cells(4), 4.5);
  const initialized = context.initializeHandler(handler, { cellExclusions: uniqueCells() });
  assert.equal(initialized, false, 'handler should require integer sums');
});

await runTest('Sum should detect impossible bounds when minimum exceeds the target', () => {
  const { handler, context } = initializeSum({ numCells: 4, sum: 5 });
  const grid = applyCandidates(context.grid, {
    0: [8, 9],
    1: [7, 9],
    2: [7, 8],
    3: [6, 9],
  });

  const result = handler.enforceConsistency(grid, createAccumulator());
  assert.equal(result, false, 'handler should fail when even the min sum is too large');
});

// =============================================================================
// valueOffset
// =============================================================================

await runTest('Sum initialize adjusts internal sum by valueOffset', () => {
  // External sum=6 with offset=-1 means external values 0,1,2,...,8.
  // Internal values are 1-9. Adjustment: sum -= offset * numCells = 6 - (-1)*3 = 9.
  const { handler, context } = initializeSum({ numCells: 3, sum: 6, valueOffset: -1 });

  // dedupId should use the original (external) sum for deduplication.
  assert.ok(handler.dedupId().includes('|6|'), 'dedupId should use external sum');

  // The adjusted internal sum is 9, which is 1+2+6, 1+3+5, or 2+3+4.
  // If we set cells to [2,3,4] (internal), the handler should accept.
  const grid = applyCandidates(context.grid, {
    0: [2], 1: [3], 2: [4],
  });
  const result = handler.enforceConsistency(grid, createAccumulator());
  assert.equal(result, true, 'adjusted sum should accept valid internal values');
});

await runTest('Sum constructor with no offset does not adjust sum', () => {
  const { handler, context } = initializeSum({ numCells: 3, sum: 9 });

  // Internal sum should remain 9.
  const grid = applyCandidates(context.grid, {
    0: [2], 1: [3], 2: [4],
  });
  const result = handler.enforceConsistency(grid, createAccumulator());
  assert.equal(result, true);
});

await runTest('Sum.makeEqual adjusts for valueOffset', () => {
  const context = new GridTestContext({ geometry: CellGeometry.fromGridSize(1, 6, null, -1) });
  // makeEqual with offset=-1: cells0=[0,1], cells1=[2].
  // sum=0, coeffs=[1,1,-1]. coeffSum = 1*2 + (-1)*1 = 1.
  // adjustment in initialize: sum -= (-1)*1 = 1. Internal sum becomes 1.
  // So cells0 sum - cells1 value = 1 internally,
  // meaning external sums are equal (each shifted by offset).
  const handler = Sum.makeEqual([0, 1], [2]);
  context.initializeHandler(handler, { cellExclusions: createCellExclusions({ allUnique: false }) });

  const grid = applyCandidates(context.grid, {
    // Internal: 2+4=6, and cell2=6. The internal equation is 2+4-6=0,
    // but we need internal sum=1. Try: 2+5=7, cell2=6 → 7-6=1. ✓
    0: [2], 1: [5], 2: [6],
  });
  const result = handler.enforceConsistency(grid, createAccumulator());
  assert.equal(result, true, 'makeEqual with offset should enforce equal external sums');
});

// =============================================================================
// makeEqual with same/overlapping cells
// =============================================================================

await runTest('Sum.makeEqual with same array reference produces trivially true handler', () => {
  const context = new GridTestContext();
  const cells = [0, 1, 2];
  const handler = Sum.makeEqual(cells, cells);

  assert.equal(handler.cells.length, 0, 'handler should have no cells after cancellation');
  context.initializeHandler(handler, { cellExclusions: uniqueCells() });

  const grid = applyCandidates(context.grid, {
    0: [3], 1: [5], 2: [9],
  });
  const result = handler.enforceConsistency(grid, createAccumulator());
  assert.equal(result, true, 'identical sets are always equal');
});

await runTest('Sum.makeEqual with identical contents (different arrays) produces trivially true handler', () => {
  const context = new GridTestContext();
  const handler = Sum.makeEqual([0, 1, 2], [0, 1, 2]);

  assert.equal(handler.cells.length, 0, 'handler should have no cells after cancellation');
  context.initializeHandler(handler, { cellExclusions: uniqueCells() });

  const grid = applyCandidates(context.grid, {
    0: [1], 1: [2], 2: [7],
  });
  const result = handler.enforceConsistency(grid, createAccumulator());
  assert.equal(result, true, 'identical cell sets are always equal');
});

await runTest('Sum.makeEqual with partially overlapping cells constrains only non-overlapping cells', () => {
  const context = new GridTestContext();
  // cells0=[0,1,2], cells1=[1,2,3]
  // After cancellation: cell 0 coeff +1, cell 3 coeff -1. (cells 1,2 cancel)
  // Constraint: value(0) = value(3).
  const handler = Sum.makeEqual([0, 1, 2], [1, 2, 3]);

  assert.equal(handler.cells.length, 2, 'only non-overlapping cells should remain');
  context.initializeHandler(handler, { cellExclusions: nonUniqueCells() });

  const grid = applyCandidates(context.grid, {
    0: [3, 5],
    1: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    3: [5, 7],
  });
  const result = handler.enforceConsistency(grid, createAccumulator());
  assert.equal(result, true);
  assert.equal(grid[0], valueMask(5), 'cell 0 should be restricted to match cell 3');
  assert.equal(grid[3], valueMask(5), 'cell 3 should be restricted to match cell 0');
});

await runTest('Sum.makeEqual with single overlapping cell cancels it', () => {
  const context = new GridTestContext();
  // cells0=[0,1], cells1=[1,2]. Cell 1 cancels out.
  // Constraint: value(0) = value(2).
  const handler = Sum.makeEqual([0, 1], [1, 2]);

  assert.equal(handler.cells.length, 2, 'overlapping cell should be removed');
  context.initializeHandler(handler, { cellExclusions: nonUniqueCells() });

  const grid = applyCandidates(context.grid, {
    0: [4],
    1: [7],
    2: [3, 4, 6],
  });
  const result = handler.enforceConsistency(grid, createAccumulator());
  assert.equal(result, true);
  assert.equal(grid[2], valueMask(4), 'cell 2 should equal cell 0');
});

await runTest('Sum constructor filters explicitly passed zero coefficients', () => {
  const context = new GridTestContext();
  // Cell 1 has coeff 0, so it should be removed.
  const handler = new Sum([0, 1, 2], 7, [1, 0, 1]);

  assert.equal(handler.cells.length, 2, 'zero-coeff cell should be removed');
  context.initializeHandler(handler, { cellExclusions: uniqueCells() });

  const grid = applyCandidates(context.grid, {
    0: [3],
    1: [9],
    2: [1, 4, 5],
  });
  const result = handler.enforceConsistency(grid, createAccumulator());
  assert.equal(result, true);
  assert.equal(grid[2], valueMask(4), 'cell 2 should be 4 to sum to 7 with cell 0');
});

await runTest('Sum with 0 cells and sum=0 initializes successfully', () => {
  const context = new GridTestContext();
  const handler = new Sum([], 0);
  assert.equal(handler.cells.length, 0);

  const initialized = context.initializeHandler(handler, { cellExclusions: uniqueCells() });
  assert.equal(initialized, true, '0-cell sum with sum=0 is trivially satisfiable');

  const result = handler.enforceConsistency(context.grid, createAccumulator());
  assert.equal(result, true);
});

await runTest('Sum with 0 cells and nonzero sum fails initialization', () => {
  const context = new GridTestContext();
  const handler = new Sum([], 5);
  assert.equal(handler.cells.length, 0);

  const initialized = context.initializeHandler(handler, { cellExclusions: uniqueCells() });
  assert.equal(initialized, false, '0-cell sum with nonzero sum is impossible');
});

// =============================================================================
// Extended cells: a cell index spans grid + var cells and can exceed 255. The
// handler must propagate identically regardless of where its cells sit, and its
// within-handler position map (0..numCells-1, which exceeds 255 for a Sum over
// > 255 cells) must not wrap.
// =============================================================================

// Narrow a 3-cell distinct cage summing to 24 whose cells start at `base`.
// 7+8+9 is the only distinct triple, so each cell must end up as {7,8,9}.
const makeHighIndexContext = (numCells) => {
  const geometry = CellGeometry.fromGridSize(9);
  if (numCells > geometry.numGridCells) {
    geometry._varCellRegistry.addGroups([{ prefix: 'VT', count: numCells - geometry.numGridCells }]);
  }
  return new GridTestContext({ geometry });
};

const narrowCageAt = (base) => {
  const numCells = base + 3;
  const cells = [base, base + 1, base + 2];
  const handler = new Sum(cells, 24);
  const context = makeHighIndexContext(numCells);
  const grid = context.grid;
  assert.equal(
    context.initializeHandler(handler, {
      cellExclusions: createCellExclusions({ allUnique: true, numCells: context.geometry.totalCells() }),
    }),
    true, 'Sum should initialize');
  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
  return cells.map(c => grid[c]);
};

await runTest('Sum cage propagates identically for cells at low and high (> 255) indices', () => {
  const expected = [valueMask(7, 8, 9), valueMask(7, 8, 9), valueMask(7, 8, 9)];
  assert.deepEqual(narrowCageAt(0), expected, 'low-index cage');
  // A Uint8 cell store would truncate 256/257/258 and touch the wrong cells,
  // leaving these high cells unchanged.
  assert.deepEqual(narrowCageAt(256), expected, 'high-index cage');
});

await runTest('Sum over > 255 cells maps every cell to its exclusion group', () => {
  // The position map assigns each cell its within-handler index (0..259). Under
  // a Uint8 map, indices >= 256 wrap and those cells never receive a group id.
  const numCells = 260;
  const cells = Array.from({ length: numCells }, (_, i) => i);
  const handler = new Sum(cells, 260);   // min possible sum: forces every cell to 1.

  const context = makeHighIndexContext(numCells);
  const grid = context.grid;
  assert.equal(
    context.initializeHandler(handler, {
      cellExclusions: createCellExclusions({ allUnique: false, numCells }),
    }),
    true, 'Sum should initialize');

  // Every cell belongs to a unit-coeff group, so every within-handler position
  // must hold a non-zero group id; a wrapped position map leaves the tail at 0.
  assert.equal(handler._exclusionGroupIds.length, numCells);
  assert.ok(
    handler._exclusionGroupIds.every(id => id !== 0),
    'every within-handler position must be assigned a group id');

  // And it must still propagate correctly end-to-end: sum 260 over 260 cells
  // (each >= 1) forces every cell to 1, including the high-position tail.
  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  assert.ok(
    cells.every(c => grid[c] === valueMask(1)),
    'every cell must be forced to value 1');
});

// The last unfixed cell is resolved by _enforceOneRemainingCell, which reads the
// cell's coefficient out of _coeffGroups. initialize() sorts those groups by
// descending |coeff|, so a handler that loses the group index silently applies the
// LARGEST coefficient instead. Cells with |coeff| == 1 exit at an earlier fast path,
// so only a non-unit coefficient outside the largest group exercises the lookup.
await runTest('Sum resolves a last cell whose coefficient is not the largest', () => {
  // 1*7 + 2*v + 9*1 = 18  =>  v = 1. The free cell's coeff (2) is neither the
  // largest (9) nor a unit, so its group index must be read correctly.
  const { handler, context } = initializeSum(
    { numCells: 3, sum: 18, coeffs: [1, 2, 9] });
  const grid = applyCandidates(context.grid, {
    0: [7],
    1: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    2: [1],
  });

  assert.equal(
    handler.enforceConsistency(grid, createAccumulator()), true,
    'the equation is satisfiable at v=1 and must not be reported unsatisfiable');
  assert.equal(grid[1], valueMask(1), 'free cell must be forced to 18-7-9 = 2/2');
});

await runTest('Sum rejects a last cell whose required value is out of range', () => {
  // 1*7 + 2*v + 9*1 = 40  =>  v = 12, which is not a value. Guards against a fix
  // that makes the previous test pass by simply not enforcing anything.
  const { handler, context } = initializeSum(
    { numCells: 3, sum: 40, coeffs: [1, 2, 9] });
  const grid = applyCandidates(context.grid, {
    0: [7],
    1: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    2: [1],
  });

  assert.equal(
    handler.enforceConsistency(grid, createAccumulator()), false,
    'v would have to be 12, so the handler must reject');
});

await runTest('Sum rejects a last cell whose coefficient does not divide the remainder', () => {
  // 1*7 + 2*v + 9*1 = 19  =>  2v = 3, not an integer.
  const { handler, context } = initializeSum(
    { numCells: 3, sum: 19, coeffs: [1, 2, 9] });
  const grid = applyCandidates(context.grid, {
    0: [7],
    1: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    2: [1],
  });

  assert.equal(
    handler.enforceConsistency(grid, createAccumulator()), false,
    'the remainder is not divisible by the coefficient, so the handler must reject');
});

await runTest('Sum resolves a last cell with a negative non-largest coefficient', () => {
  // 1*7 + -2*v + 9*1 = 12  =>  v = 2. Same lookup, negative branch.
  const { handler, context } = initializeSum(
    { numCells: 3, sum: 12, coeffs: [1, -2, 9] });
  const grid = applyCandidates(context.grid, {
    0: [7],
    1: [1, 2, 3, 4, 5, 6, 7, 8, 9],
    2: [1],
  });

  assert.equal(
    handler.enforceConsistency(grid, createAccumulator()), true,
    'the equation is satisfiable at v=2');
  assert.equal(grid[1], valueMask(2), 'free cell must be forced to 2');
});

// Direct guard on the cause: _COEFF_GROUP_MASK is a static field, so reading it as
// `this._COEFF_GROUP_MASK` from an instance method yields undefined, and
// `x & undefined` is 0 -- which silently selects _coeffGroups[0] every time.
await runTest('Sum coefficient group mask is reachable from an instance', () => {
  const { handler } = initializeSum({ numCells: 3, sum: 18, coeffs: [1, 2, 9] });

  assert.equal(
    handler.constructor._COEFF_GROUP_MASK, 255,
    'the mask must be read via this.constructor, not this');
  assert.ok(
    (handler._coeffGroups.length - 1) <= handler.constructor._COEFF_GROUP_MASK,
    'every group index must be representable within the mask');
});

await runTest('Sum scales degrees of freedom accurately for coeff +-49', () => {
  // 49 * (1/49) < 1 in IEEE-754; multiplying by 1/coeff truncates 49/49 to 0.
  {
    const { handler, context } = initializeSum({
      numCells: 4, sum: 101, coeffs: [49, 1, 1, 1], cellExclusions: nonUniqueCells(),
    });
    const grid = applyCandidates(context.grid, {
      0: [1, 2], 1: [1, 2], 2: [1, 2], 3: [1, 2],
    });
    assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
    assert.equal(grid[0], valueMask(2));
  }
  {
    const { handler, context } = initializeSum({
      numCells: 4, sum: -95, coeffs: [-49, 1, 1, 1], cellExclusions: nonUniqueCells(),
    });
    // -49*2 + 1 + 1 + 1 = -95.
    const grid = applyCandidates(context.grid, {
      0: [1, 2], 1: [1, 2], 2: [1, 2], 3: [1, 2],
    });
    assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
    assert.equal(grid[0], valueMask(2));
  }
});

await runTest('Sum dedupId is canonical across coefficient order and empty sums', () => {
  const h1 = new Sum([0, 1, 2], 5, [1, 2, -1]);
  const h2 = new Sum([2, 1, 0], 5, [-1, 2, 1]);
  assert.equal(h1.dedupId(), h2.dedupId());

  assert.equal(new Sum([], 0).dedupId(), new Sum([], 0, []).dedupId());
  assert.equal(new Sum([], 0).dedupId(), Sum.makeEqual([0], [0]).dedupId());
});

await runTest('Sum rejects empty cells even when minSum equals maxSum or count overflows signed shift', () => {
  {
    // 0 + 5 - 5 = 0 has minSum === maxSum === sum, but cell 0 is empty.
    const { handler, context } = initializeSum({
      numCells: 3, sum: 0, coeffs: [1, 1, -1], cellExclusions: nonUniqueCells(),
    });
    const grid = applyCandidates(context.grid, { 0: [], 1: [5], 2: [5] });
    assert.equal(handler.enforceConsistency(grid, createAccumulator()), false);
  }
  {
    // 8 empty cells on 16x16 sets bit 31 of rangeInfoSum; must use unsigned shift.
    const longContext = new GridTestContext({ gridSize: [2, 16] });
    const numCells = longContext.geometry.numGridCells;
    const { handler, context } = initializeSum({
      numCells: 9,
      sum: 5,
      context: longContext,
      cellExclusions: createCellExclusions({ allUnique: false, numCells }),
    });
    const grid = applyCandidates(context.grid, {
      0: [], 1: [], 2: [], 3: [], 4: [], 5: [], 6: [], 7: [], 8: [1, 2, 3, 4, 5, 6],
    });
    assert.equal(handler.enforceConsistency(grid, createAccumulator()), false);
  }
});

await runTest('Sum rejects pure cage when an unfixed cell only has fixed cage values', () => {
  // 4 unfixed cells so enforcement reaches _restrictCellsSingleExclusionGroup.
  const { handler, context } = initializeSum({ numCells: 6, sum: 20 });
  const grid = applyCandidates(context.grid, {
    0: [1], 1: [2], 2: [1, 2],
    3: [3, 4, 5, 6, 7], 4: [3, 4, 5, 6, 7], 5: [3, 4, 5, 6, 7],
  });
  assert.equal(handler.enforceConsistency(grid, createAccumulator()), false);
});

await runTest('Sum normalizes coefficients and target sum by their GCD', () => {
  const scaled = new Sum([0, 1, 2], 12, [2, 2, 2]);
  const unit = new Sum([0, 1, 2], 6);
  assert.equal(scaled.sum(), 6);
  assert.deepEqual(scaled.coefficients(), [1, 1, 1]);
  assert.equal(scaled.onlyUnitCoeffs(), true);
  assert.equal(scaled.dedupId(), unit.dedupId());

  // Mixed signs, negative coefficients, duplicate cells, and coprime weights.
  const mixed = new Sum([0, 1, 2], 10, [4, 2, -2]);
  assert.equal(mixed.sum(), 5);
  assert.deepEqual(mixed.coefficients(), [2, 1, -1]);

  const neg = new Sum([0, 1], -10, [-4, -2]);
  assert.equal(neg.sum(), -5);
  assert.deepEqual(neg.coefficients(), [-2, -1]);

  const duped = new Sum([0, 0, 1, 1], 10);
  assert.equal(duped.sum(), 5);
  assert.deepEqual(duped.coefficients(), [1, 1]);

  const coprime = new Sum([0, 1, 2], 31, [6, 10, 15]);
  assert.equal(coprime.sum(), 31);
  assert.deepEqual(coprime.coefficients(), [6, 10, 15]);
});

await runTest('Sum.onlyAbsUnitCoeffs identifies ±1-coefficient sums', () => {
  assert.equal(new Sum([0, 1, 2], 6).onlyAbsUnitCoeffs(), true);
  assert.equal(new Sum([0, 1, 2, 3], 4, [1, -1, 1, -1]).onlyAbsUnitCoeffs(), true);
  assert.equal(new Sum([0, 1], 5, [2, -1]).onlyAbsUnitCoeffs(), false);
});

await runTest('Sum rejects indivisible common-factor targets during initialize (1-based and 0-based)', () => {
  for (const offset of [0, -1]) {
    const context = new GridTestContext({ gridSize: [1, 7], numValues: 9, valueOffset: offset });
    const handler = new Sum(context.cells(7), 71, [2, 2, 2, 2, 2, 2, 2]);
    assert.equal(context.initializeHandler(handler, {
      cellExclusions: createCellExclusions({ allUnique: false, numCells: 7 }),
    }), false);
  }
});

logSuiteComplete('Sum handler');
