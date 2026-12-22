import assert from 'node:assert/strict';
import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import { GridTestContext, createAccumulator, assertTouched, createCellExclusions, valueMask, valueMask0 } from '../helpers/grid_test_utils.js';

ensureGlobalEnvironment();

const { CountingCircles } = await import('../../js/solver/handlers.js');

// CountingCircles uses exclusion groups to limit values. With allUnique: false,
// each cell gets its own exclusion group (no mutual exclusions).
const noExclusions = (numCells) => createCellExclusions({ numCells, allUnique: false });

await runTest('init restricts to valid combinations', () => {
  // 3 cells, numValues=4. Combos with sum=3: {1,2}(1+2=3), {3}(3).
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const handler = new CountingCircles([0, 1, 2]);
  context.initializeHandler(handler, { cellExclusions: noExclusions(4) });

  const grid = context.grid;
  // Value 4 cannot be in any combo with sum 3.
  for (let i = 0; i < 3; i++) {
    assert.equal(grid[i] & valueMask(4), 0, `cell ${i} should not contain value 4`);
  }
});

await runTest('fixed values filter combinations', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const handler = new CountingCircles([0, 1, 2]);
  context.initializeHandler(handler, { cellExclusions: noExclusions(4) });

  const grid = context.grid;
  grid[0] = valueMask(1);

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
  // Only combo {1,2} survives (contains 1). With 3 singleton exclusion groups,
  // value 2 must appear in each unfixed cell's group → both fixed to {2}.
  assert.equal(grid[1], valueMask(2));
  assert.equal(grid[2], valueMask(2));
  // CountingCircles mutates grid without calling pQueue.addForCell.
  assertTouched(acc, []);
});

await runTest('fail when no valid combination', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const handler = new CountingCircles([0, 1, 2]);
  context.initializeHandler(handler, { cellExclusions: noExclusions(4) });

  const grid = context.grid;
  grid[0] = valueMask(4);
  grid[1] = valueMask(4);
  grid[2] = valueMask(4);

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), false);
});

await runTest('exact count fixes cells', () => {
  // 2 cells, sum=2. Only combo: {2}. Both cells must be 2.
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const handler = new CountingCircles([0, 1]);
  context.initializeHandler(handler, { cellExclusions: noExclusions(4) });

  const grid = context.grid;
  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
  assert.equal(grid[0], valueMask(2));
  assert.equal(grid[1], valueMask(2));
  assertTouched(acc, []);
});

// Offset (0-indexed) tests
// =============================================================================

const { CellGeometry } = await import('../../js/cell_geometry.js');

await runTest('offset: init excludes external 0 and shifts combinations', () => {
  // 2 cells, offset=-1, numValues=4: external 0-3.
  // External 0 can't appear. Valid external values: {1,2,3}.
  // Combos with external sum=2: {2} → both cells must be 2.
  const geometry = CellGeometry.fromGridSize(1, 4, null, -1);
  const context = new GridTestContext({ geometry });
  const handler = new CountingCircles([0, 1]);
  context.initializeHandler(handler, { cellExclusions: noExclusions(4) });

  const grid = context.grid;
  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
  assert.equal(grid[0], valueMask0(2));
  assert.equal(grid[1], valueMask0(2));
});

await runTest('offset: enforceConsistency uses shifted counts', () => {
  // 3 cells, offset=-1. Fix cell 0 to 1 → only combo {1, 2} survives.
  // Value 2 must appear twice.
  const geometry = CellGeometry.fromGridSize(1, 4, null, -1);
  const context = new GridTestContext({ geometry });
  const handler = new CountingCircles([0, 1, 2]);
  context.initializeHandler(handler, { cellExclusions: noExclusions(4) });

  const grid = context.grid;
  grid[0] = valueMask0(1); // Fix to 1

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
  assert.equal(grid[1], valueMask0(2));
  assert.equal(grid[2], valueMask0(2));
});

await runTest('offset: too many of a value fails', () => {
  // External 1 should appear exactly 1 time.
  const geometry = CellGeometry.fromGridSize(1, 4, null, -1);
  const context = new GridTestContext({ geometry });
  const handler = new CountingCircles([0, 1, 2]);
  context.initializeHandler(handler, { cellExclusions: noExclusions(4) });

  const grid = context.grid;
  grid[0] = valueMask0(1);
  grid[1] = valueMask0(1);
  grid[2] = valueMask0(1);

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), false);
});

await runTest('offset=0: unchanged behavior', () => {
  // Same as the non-offset "exact count" test. 2 cells, sum=2, combo: {2}.
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const handler = new CountingCircles([0, 1]);
  context.initializeHandler(handler, { cellExclusions: noExclusions(4) });

  const grid = context.grid;
  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
  assert.equal(grid[0], valueMask(2));
  assert.equal(grid[1], valueMask(2));
  assertTouched(acc, []);
});

// =============================================================================
// Per-cell numValues tests
// =============================================================================

await runTest('CountingCircles works when cells have fewer values than numValues', () => {
  // 2 cells in a numValues=9 grid, but restricted to values 1-4.
  // Sum must equal 2, so only combo {2} works → both cells must be 2.
  const context = new GridTestContext({ gridSize: [1, 9], numValues: 9 });
  const handler = new CountingCircles([0, 1]);

  // Restrict cells to values 1-4 before initialization.
  const restricted = valueMask(1, 2, 3, 4);
  context.grid[0] = restricted;
  context.grid[1] = restricted;

  context.initializeHandler(handler, { cellExclusions: noExclusions(9) });

  const grid = context.grid;
  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
  assert.equal(grid[0], valueMask(2));
  assert.equal(grid[1], valueMask(2));
  assertTouched(acc, []);
});

// =============================================================================
// Exclusion groups beyond the old 16-group limit
// =============================================================================

await runTest('works with more than 16 exclusion groups', () => {
  // 17 cells (own singleton exclusion groups), numValues=16. The only combo
  // summing to numCells=17 restricted to {1, 16} is {1, 16}: value 16 must
  // occur 16 times and value 1 once. 16 cells are already fixed to 16; the
  // 17th still allows {1, 16} and should be forced down to 1.
  const geometry = CellGeometry.fromGridSize(2, 9, 16);
  const context = new GridTestContext({ geometry });
  const cells = Array.from({ length: 17 }, (_, i) => i);
  const handler = new CountingCircles(cells);

  for (let i = 0; i < 16; i++) {
    context.grid[i] = valueMask(16);
  }
  context.grid[16] = valueMask(1, 16);

  context.initializeHandler(
    handler, { cellExclusions: noExclusions(context.geometry.numGridCells) });

  const grid = context.grid;
  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
  assert.equal(grid[16], valueMask(1));
});

await runTest('failed init still rejects rather than throwing', () => {
  // A handler that returns false from initialize stays in the handler set -- the
  // grid is invalidated, the handler is not removed -- so enforceConsistency is
  // still called on it. It must reject, not throw on state initialize never set.
  // Here there is no combination of 5 distinct values summing to 5, so init fails.
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const handler = new CountingCircles([0, 1, 2, 3, 4]);
  assert.equal(
    context.initializeHandler(handler, { cellExclusions: noExclusions(5) }),
    false, 'this cell count should be unsatisfiable');

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(context.grid, acc), false);
});

await runTest('offset: allValues=0 in initialize returns false rather than throwing', () => {
  const geometry = CellGeometry.fromGridSize(1, 4, null, -1);
  const context = new GridTestContext({ geometry });
  context.grid[0] = 0;
  context.grid[1] = 0;
  const handler = new CountingCircles([0, 1]);
  assert.equal(context.initializeHandler(handler, { cellExclusions: noExclusions(4) }), false);
});

await runTest('required group emptied by earlier group complement returns false', () => {
  // 3 cells with valid combo {1, 2} (value 3 excluded), so value 2 requires
  // both exclusion groups [0, 1] and [2]. Group 0's complement excludes cell 2,
  // stripping 2 from singleton group 1 (whose complement is null).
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

await runTest('multi-partition enforces column/box bounds when row bound is slack', () => {
  // 4x4 Sudoku grid with standard row/col/box exclusions.
  // 3 cells: R1C1 (0), R2C1 (4), R3C2 (9).
  // Rows: 3 groups ([0], [4], [9]) -> slack for value 2.
  // Cols: 2 groups ([0, 4], [9]) -> exact for value 2!
  // With combo {1, 2} (value 3 excluded), value 2 must appear in both column
  // groups, so R3C2 (9) must be fixed to 2 immediately.
  const context = new GridTestContext({ gridSize: [4, 4], numValues: 4 });
  const cellExclusions = createCellExclusions({ numCells: 16, allUnique: false });
  // Add full 4x4 Sudoku exclusions (rows, cols, 2x2 boxes).
  for (let i = 0; i < 16; i++) {
    const r1 = Math.floor(i / 4), c1 = i % 4, b1 = Math.floor(r1 / 2) * 2 + Math.floor(c1 / 2);
    for (let j = i + 1; j < 16; j++) {
      const r2 = Math.floor(j / 4), c2 = j % 4, b2 = Math.floor(r2 / 2) * 2 + Math.floor(c2 / 2);
      if (r1 === r2 || c1 === c2 || b1 === b2) cellExclusions.addMutualExclusion(i, j);
    }
  }
  const handler = new CountingCircles([0, 4, 9]);
  assert.equal(context.initializeHandler(handler, { cellExclusions }), true);

  const grid = context.grid;
  grid[0] = valueMask(1, 2);
  grid[4] = valueMask(1, 2);
  grid[9] = valueMask(1, 2);
  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  assert.equal(grid[9], valueMask(2), 'col 2 singleton group must be forced to 2');
});

await runTest('saturated value (fixedCount === value) is stripped from unfixed cells', () => {
  // 3 cells with combo {1, 2}: cell 0 is fixed to 1, cells 1 and 2 can be {1, 2, 3}.
  // Once 1 appears once (saturated), 1 must be removed from cells 1 and 2, even
  // when multiple values remain.
  const context = new GridTestContext({ gridSize: [1, 6], numValues: 6 });
  // 6 cells: valid combos include {1, 2, 3} and {1, 5}. Fix cell 0 = 1 so 1 is
  // saturated while cells 1..5 still have {1, 2, 3, 5}.
  const handler = new CountingCircles([0, 1, 2, 3, 4, 5]);
  assert.equal(context.initializeHandler(handler, { cellExclusions: noExclusions(6) }), true);

  const grid = context.grid;
  grid[0] = valueMask(1);
  for (let i = 1; i < 6; i++) grid[i] = valueMask(1, 2, 3, 5);

  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  assert.equal(grid[0], valueMask(1));
  for (let i = 1; i < 6; i++) {
    assert.equal(grid[i] & valueMask(1), 0, `cell ${i} should have saturated 1 removed`);
    assert.equal(grid[i], valueMask(2, 3, 5));
  }
});

await runTest('init filters combinations by exclusion group count and available values', () => {
  // 5 cells with 3 exclusion groups (max value = 3): only {2, 3} sums to 5,
  // so init should immediately strip 1 as well as values > 3.
  const context = new GridTestContext({ gridSize: [1, 9], numValues: 9 });
  const cellExclusions = createCellExclusions({ numCells: 9, allUnique: false });
  cellExclusions.addMutualExclusion(0, 1);
  cellExclusions.addMutualExclusion(2, 3);
  // Groups: [0, 1], [2, 3], [4] -> 3 exclusion groups.
  const handler = new CountingCircles([0, 1, 2, 3, 4]);
  assert.equal(context.initializeHandler(handler, { cellExclusions }), true);
  for (let i = 0; i < 5; i++) {
    assert.equal(context.grid[i], valueMask(2, 3));
  }

  // 4 cells with 2 exclusion groups (max sum 1+2 = 3 < 4): init fails immediately.
  const context2 = new GridTestContext({ gridSize: [1, 9], numValues: 9 });
  const cellExclusions2 = createCellExclusions({ numCells: 9, allUnique: false });
  cellExclusions2.addMutualExclusion(0, 1);
  cellExclusions2.addMutualExclusion(2, 3);
  const handler2 = new CountingCircles([0, 1, 2, 3]);
  assert.equal(context2.initializeHandler(handler2, { cellExclusions: cellExclusions2 }), false);
});

logSuiteComplete('counting_circles.test.js');
