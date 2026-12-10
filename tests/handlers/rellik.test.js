import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import {
  GridTestContext,
  createAccumulator,
  assertTouched,
  valueMask,
} from '../helpers/grid_test_utils.js';

ensureGlobalEnvironment();

const { Rellik } = await import('../../js/solver/handlers.js');

await runTest('Rellik should remove forbidden sum value from unfixed cells', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const handler = new Rellik([0, 1, 2], 5);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(2);        // fixed
  grid[1] = valueMask(1, 3, 4);
  grid[2] = valueMask(1, 3, 4);

  const acc = createAccumulator();
  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // 2+3=5 (forbidden), so value 3 removed from unfixed cells.
  assert.equal(grid[1] & valueMask(3), 0, 'value 3 should be removed from cell 1');
  assert.equal(grid[2] & valueMask(3), 0, 'value 3 should be removed from cell 2');
  assertTouched(acc, [1, 2]);
});

await runTest('Rellik should pass when no dangerous values exist', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const handler = new Rellik([0, 1, 2], 9);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2);
  grid[1] = valueMask(1, 2);
  grid[2] = valueMask(1, 2);

  const acc = createAccumulator();
  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
});

await runTest('Rellik should fail when fixed cells achieve forbidden sum', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const handler = new Rellik([0, 1], 5);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(2);
  grid[1] = valueMask(3);

  const acc = createAccumulator();
  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, false);
});

await runTest('Rellik should track multiple fixed values correctly', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const handler = new Rellik([0, 1, 2], 6);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1);
  grid[1] = valueMask(2);
  grid[2] = valueMask(1, 2, 3, 4);

  const acc = createAccumulator();
  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // 1+2=3, which is a sub-sum of 6, so value 3 should be removed from cell 2.
  assert.equal(grid[2] & valueMask(3), 0, 'value 3 should be removed');
});

await runTest('Rellik uses naked sets to force present values', () => {
  // Cells 0,1 are a naked pair confined to {1,2}, so both 1 and 2 are
  // guaranteed present even though neither cell is fixed. With target 6,
  // value 5 in cell 2 would complete 1+5=6, so it must be removed.
  const context = new GridTestContext({ gridSize: [1, 9], numValues: 9 });
  const handler = new Rellik([0, 1, 2], 6);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2);
  grid[1] = valueMask(1, 2);
  grid[2] = valueMask(5, 9);

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
  assert.equal(grid[2], valueMask(9), 'value 5 should be removed from cell 2');
});

await runTest('Rellik fails when forced naked-set values reach the sum', () => {
  // Cells 0,1,2 are confined to {1,2,3} (naked triple), so all of 1,2,3 are
  // present and 1+2+3 = 6 is an unavoidable forbidden combination.
  const context = new GridTestContext({ gridSize: [1, 9], numValues: 9 });
  const handler = new Rellik([0, 1, 2], 6);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3);
  grid[1] = valueMask(1, 2, 3);
  grid[2] = valueMask(1, 2, 3);

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), false);
});

// =============================================================================
// Offset (0-indexed) tests
// The handler works in external-value space: it subtracts external values
// (toValue + valueOffset) from the external sum.
// =============================================================================

const { CellGeometry } = await import('../../js/cell_geometry.js');

await runTest('offset: forbidden external sum detected', () => {
  // 2 cells, external forbidden sum = 3, offset = -1.
  // Cells: ext 1 + ext 2 = 3 → forbidden.
  const geometry = CellGeometry.fromGridSize(1, 4, null, -1);
  const context = new GridTestContext({ geometry });
  const handler = new Rellik([0, 1], 3);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(2);  // internal 2 (ext 1)
  grid[1] = valueMask(3);  // internal 3 (ext 2)

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), false);
});

await runTest('offset: non-forbidden external sum passes', () => {
  // 2 cells, external forbidden sum = 3, offset = -1.
  // Cells: ext 0 + ext 1 = 1 ≠ 3 → pass.
  const geometry = CellGeometry.fromGridSize(1, 4, null, -1);
  const context = new GridTestContext({ geometry });
  const handler = new Rellik([0, 1], 3);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1);  // internal 1 (ext 0)
  grid[1] = valueMask(2);  // internal 2 (ext 1)

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
});

await runTest('offset: removes dangerous external value from unfixed cells', () => {
  // 3 cells, external forbidden sum = 5, offset = -1.
  // Cell 0 fixed to ext 3 (int 4). Cell 1 fixed to ext 1 (int 2).
  // Remainder after cell 0: ext 3 subtracted → remainder 2.
  // Ext 2 (int 3) should be removed from unfixed cell 2.
  const geometry = CellGeometry.fromGridSize(1, 4, null, -1);
  const context = new GridTestContext({ geometry });
  const handler = new Rellik([0, 1, 2], 5);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(4);           // fixed: ext 3
  grid[1] = valueMask(2);           // fixed: ext 1
  grid[2] = valueMask(1, 2, 3);    // unfixed: ext {0,1,2}

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
  // Ext 2 (int 3) completes forbidden sum with cell 0: ext 3 + ext 2 = 5.
  assert.equal(grid[2] & valueMask(3), 0, 'ext 2 (int 3) should be removed');
});

await runTest('offset=0: unchanged behavior', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const handler = new Rellik([0, 1], 5);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(2);
  grid[1] = valueMask(3);

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), false);
});

await runTest('Rellik sum=0: trivially satisfied on 1-indexed grid, forbids 0 on 0-indexed grid', () => {
  assert.throws(() => new Rellik([0, 1], -1), /Invalid sum/);
  assert.throws(() => new Rellik([0, 1], 1.5), /Invalid sum/);

  // 1-indexed: no non-empty subset sums to 0.
  {
    const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
    const handler = new Rellik([0, 1], 0);
    context.initializeHandler(handler);
    context.grid[0] = valueMask(1);
    context.grid[1] = valueMask(2);
    assert.equal(handler.enforceConsistency(context.grid, createAccumulator()), true);
  }

  // 0-indexed: external 0 (internal 1) is forbidden, but non-zero values pass.
  {
    const geometry = CellGeometry.fromGridSize(1, 4, null, -1);
    const context = new GridTestContext({ geometry });
    const handler = new Rellik([0, 1], 0);
    context.initializeHandler(handler);
    context.grid[0] = valueMask(1, 2); // ext {0, 1}
    context.grid[1] = valueMask(2, 3); // ext {1, 2}
    const acc = createAccumulator();
    assert.equal(handler.enforceConsistency(context.grid, acc), true);
    assert.equal(context.grid[0], valueMask(2), 'external 0 should be stripped');
    assertTouched(acc, [0]);

    // Forced external 0 conflicts.
    context.grid[0] = valueMask(1);
    assert.equal(handler.enforceConsistency(context.grid, createAccumulator()), false);
  }
});

logSuiteComplete('rellik.test.js');
