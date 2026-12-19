import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import {
  GridTestContext,
  createAccumulator,
  assertTouched,
  valueMask,
  valueMask0,
} from '../helpers/grid_test_utils.js';

ensureGlobalEnvironment();

const { Indexing } = await import('../../js/solver/handlers.js');

// =============================================================================
// Initialization tests
// =============================================================================

await runTest('Indexing should restrict control cell to valid indices on init', () => {
  const context = new GridTestContext({ gridSize: [1, 9] });
  const handler = new Indexing(0, [1, 2, 3, 4], 3);

  const grid = context.grid;
  const result = context.initializeHandler(handler);

  assert.equal(result, true);
  assert.equal(grid[0], valueMask(1, 2, 3, 4), 'control cell should only allow 1..lineLength');
});

await runTest('Indexing should fail init if control cell has no values within the line length', () => {
  const context = new GridTestContext({ gridSize: [1, 9] });
  const handler = new Indexing(0, [1, 2, 3, 4], 3);

  const grid = context.grid;
  grid[0] = valueMask(9); // out of range for a 4-cell index list
  const result = context.initializeHandler(handler);

  assert.equal(result, false);
});

await runTest('Indexing init should work on non-standard grids (line length < numValues)', () => {
  // e.g. a 6-cell line on a numValues=8 rectangular grid
  const context = new GridTestContext({ gridSize: [1, 8] });
  const handler = new Indexing(0, [1, 2, 3, 4, 5, 6], 5);

  const grid = context.grid;
  const result = context.initializeHandler(handler);

  assert.equal(result, true);
  assert.equal(grid[0], valueMask(1, 2, 3, 4, 5, 6), 'control should be limited to the line length');
});

await runTest('Indexing init should clamp a pre-restricted control cell', () => {
  const context = new GridTestContext({ gridSize: [1, 9] });
  const handler = new Indexing(0, [1, 2, 3, 4], 3);

  const grid = context.grid;
  grid[0] = valueMask(2, 4, 9); // mix of in-range and out-of-range
  const result = context.initializeHandler(handler);

  assert.equal(result, true);
  assert.equal(grid[0], valueMask(2, 4), 'out-of-range candidates should be removed');
});

await runTest('Indexing init should restrict control to 1 for a single indexed cell', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const handler = new Indexing(0, [1], 3);

  const grid = context.grid;
  const result = context.initializeHandler(handler);

  assert.equal(result, true);
  assert.equal(grid[0], valueMask(1));
});

await runTest('Indexing init should be a no-op when line length equals numValues', () => {
  const context = new GridTestContext({ gridSize: [2, 3], numValues: 5 });
  const handler = new Indexing(0, [1, 2, 3, 4, 5], 3);

  const grid = context.grid;
  const result = context.initializeHandler(handler);

  assert.equal(result, true);
  assert.equal(grid[0], valueMask(1, 2, 3, 4, 5));
});

// =============================================================================
// Basic functionality tests
// =============================================================================

await runTest('Indexing should prune control cell when indexed cell cannot have value', () => {
  const context = new GridTestContext({ gridSize: [1, 5] });
  // controlCell=0, indexedCells=[1,2,3,4], indexedValue=3
  // If control=N, then indexedCells[N-1] must contain value 3
  const handler = new Indexing(0, [1, 2, 3, 4], 3);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3, 4); // Control cell - all values
  grid[1] = valueMask(1, 2); // Indexed[0] - no 3
  grid[2] = valueMask(3, 4); // Indexed[1] - has 3
  grid[3] = valueMask(1, 2); // Indexed[2] - no 3
  grid[4] = valueMask(2, 3); // Indexed[3] - has 3
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // Only indexed[1] (control=2) and indexed[3] (control=4) can have 3
  assert.equal(grid[0], valueMask(2, 4), 'control should only allow 2 and 4');
  assertTouched(acc, [0]);
});

await runTest('Indexing should remove indexed value from cells that cannot be selected', () => {
  const context = new GridTestContext({ gridSize: [1, 5] });
  const handler = new Indexing(0, [1, 2, 3, 4], 3);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(2); // Control cell - fixed to 2
  grid[1] = valueMask(1, 2, 3); // Indexed[0] - has 3, but control cannot be 1
  grid[2] = valueMask(3, 4); // Indexed[1] - selected (control=2)
  grid[3] = valueMask(1, 3); // Indexed[2] - has 3, but control cannot be 3
  grid[4] = valueMask(2, 3); // Indexed[3] - has 3, but control cannot be 4
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // Since control is fixed to 2, value 3 should be removed from all other indexed cells
  assert.equal(grid[1], valueMask(1, 2), 'indexed[0] should not have 3');
  assert.equal(grid[2], valueMask(3, 4), 'indexed[1] keeps 3 (selected)');
  assert.equal(grid[3], valueMask(1), 'indexed[2] should not have 3');
  assert.equal(grid[4], valueMask(2), 'indexed[3] should not have 3');
});

await runTest('Indexing should fail when control has no valid options', () => {
  const context = new GridTestContext({ gridSize: [1, 5] });
  const handler = new Indexing(0, [1, 2, 3, 4], 3);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3, 4); // Control cell
  grid[1] = valueMask(1, 2); // Indexed[0] - no 3
  grid[2] = valueMask(1, 4); // Indexed[1] - no 3
  grid[3] = valueMask(1, 2); // Indexed[2] - no 3
  grid[4] = valueMask(2, 4); // Indexed[3] - no 3
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, false, 'should fail when no indexed cell can have the value');
});

await runTest('Indexing should fail when removal empties an indexed cell', () => {
  const context = new GridTestContext({ gridSize: [1, 5] });
  const handler = new Indexing(0, [1, 2, 3, 4], 3);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(2); // Control fixed to 2
  grid[1] = valueMask(3); // Indexed[0] - only 3, but control ≠ 1
  grid[2] = valueMask(3); // Indexed[1] - only 3 (selected)
  grid[3] = valueMask(3); // Indexed[2] - only 3, but control ≠ 3
  grid[4] = valueMask(3); // Indexed[3] - only 3, but control ≠ 4
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, false, 'should fail when removing value empties a cell');
});

// =============================================================================
// Rectangular grid compatibility
// =============================================================================

await runTest('Indexing should work with fewer indexed cells than numValues', () => {
  // 8 values, but only 6 indexed cells (like a 6-cell row)
  const context = new GridTestContext({ gridSize: [1, 8] });
  const handler = new Indexing(0, [1, 2, 3, 4, 5, 6], 5); // 6 indexed cells

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3, 4, 5, 6, 7, 8); // Control - all values
  grid[1] = valueMask(1, 2, 3, 4, 5); // Indexed[0] - has 5
  grid[2] = valueMask(1, 2, 3, 4); // Indexed[1] - no 5
  grid[3] = valueMask(5, 6, 7, 8); // Indexed[2] - has 5
  grid[4] = valueMask(1, 2, 3); // Indexed[3] - no 5
  grid[5] = valueMask(4, 5, 6); // Indexed[4] - has 5
  grid[6] = valueMask(7, 8); // Indexed[5] - no 5

  // The engine calls initialize() before solving starts.
  assert.equal(
    context.initializeHandler(handler),
    true,
    'constraint handler should initialize'
  );
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // Valid control values: 1 (indexed[0] has 5), 3 (indexed[2] has 5), 5 (indexed[4] has 5)
  assert.equal(grid[0], valueMask(1, 3, 5), 'control should allow 1, 3, 5');
});

await runTest('Indexing should work with more indexed cells than numValues', () => {
  // 6 values, but 8 indexed cells
  const context = new GridTestContext({ gridSize: [2, 5], numValues: 6 });
  const handler = new Indexing(0, [1, 2, 3, 4, 5, 6, 7, 8], 4); // 8 indexed cells
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3, 4, 5, 6); // Control - numValues limits this
  grid[1] = valueMask(4); // Indexed[0] - has 4
  grid[2] = valueMask(1, 2, 3); // Indexed[1] - no 4
  grid[3] = valueMask(1, 2, 3); // Indexed[2] - no 4
  grid[4] = valueMask(1, 2, 3); // Indexed[3] - no 4
  grid[5] = valueMask(4, 5, 6); // Indexed[4] - has 4
  grid[6] = valueMask(1, 2, 3); // Indexed[5] - no 4
  grid[7] = valueMask(1, 2, 3); // Indexed[6] - no 4
  grid[8] = valueMask(1, 2, 3); // Indexed[7] - no 4
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // Only indexed[0] (control=1) and indexed[4] (control=5) have 4
  assert.equal(grid[0], valueMask(1, 5), 'control should only allow 1 and 5');
});

await runTest('Indexing should handle control restricted to valid indices', () => {
  const context = new GridTestContext({ gridSize: [1, 8] });
  // Only 4 indexed cells, but numValues is 8
  const handler = new Indexing(0, [1, 2, 3, 4], 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3, 4); // Pre-restricted control
  grid[1] = valueMask(2, 3); // Indexed[0] - has 2
  grid[2] = valueMask(2, 3); // Indexed[1] - has 2
  grid[3] = valueMask(1, 3); // Indexed[2] - no 2
  grid[4] = valueMask(1, 3); // Indexed[3] - no 2
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  assert.equal(grid[0], valueMask(1, 2), 'control should allow 1 and 2');
});

// =============================================================================
// Edge cases
// =============================================================================

await runTest('Indexing should handle single indexed cell', () => {
  const context = new GridTestContext({ gridSize: [1, 2], numValues: 4 });
  const handler = new Indexing(0, [1], 3); // Single indexed cell
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3, 4); // Control
  grid[1] = valueMask(1, 2, 3); // Single indexed cell - has 3
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // Only control=1 points to indexed[0]
  assert.equal(grid[0], valueMask(1, 2, 3, 4), 'control can still be anything (only 1 indexes)');
  // But values 2, 3, 4 don't index anything in the array
});

await runTest('Indexing should handle all indexed cells having the value', () => {
  const context = new GridTestContext({ gridSize: [1, 5] });
  const handler = new Indexing(0, [1, 2, 3, 4], 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3, 4); // Control
  grid[1] = valueMask(1, 2, 3, 4); // All have 2
  grid[2] = valueMask(1, 2, 3, 4);
  grid[3] = valueMask(1, 2, 3, 4);
  grid[4] = valueMask(1, 2, 3, 4);
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // All control values are valid since all indexed cells have 2
  assert.equal(grid[0], valueMask(1, 2, 3, 4));
});

await runTest('Indexing should prune indexed cells based on control', () => {
  const context = new GridTestContext({ gridSize: [1, 5] });
  const handler = new Indexing(0, [1, 2, 3, 4], 3);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 3); // Control can only be 1 or 3
  grid[1] = valueMask(1, 2, 3); // Indexed[0] - control=1 possible
  grid[2] = valueMask(1, 2, 3); // Indexed[1] - control=2 NOT possible
  grid[3] = valueMask(1, 2, 3); // Indexed[2] - control=3 possible
  grid[4] = valueMask(1, 2, 3); // Indexed[3] - control=4 NOT possible
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // indexed[1] and indexed[3] cannot be selected, so remove value 3 from them
  assert.equal(grid[1], valueMask(1, 2, 3), 'indexed[0] keeps 3');
  assert.equal(grid[2], valueMask(1, 2), 'indexed[1] loses 3');
  assert.equal(grid[3], valueMask(1, 2, 3), 'indexed[2] keeps 3');
  assert.equal(grid[4], valueMask(1, 2), 'indexed[3] loses 3');
});

// =============================================================================
// NumberedRoom-style (indexedCells includes control cell)
// =============================================================================

await runTest('Indexing should initialize correctly when control cell is in indexedCells', () => {
  const context = new GridTestContext({ gridSize: [1, 9] });
  const cells = context.cells(4);
  const handler = new Indexing(cells[0], cells, 7);

  const grid = context.grid;
  const result = context.initializeHandler(handler);

  assert.equal(result, true);
  assert.equal(grid[0], valueMask(1, 2, 3, 4), 'control cell should only allow 1..lineLength');
});

await runTest('Indexing should prune control options (control cell in indexedCells)', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells(4);
  const handler = new Indexing(cells[0], cells, 3);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3, 4); // control cell N (also indexedCells[0])
  grid[1] = valueMask(1, 2); // if N=2, cell[1] must be 3, but it can't
  grid[2] = valueMask(1, 3); // allows 3 (N=3 remains possible)
  grid[3] = valueMask(3, 4); // allows 3 (N=4 remains possible)
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  assert.equal(grid[0], valueMask(1, 3, 4), 'control should drop 2');
});

await runTest('Indexing should remove indexed value from non-selected cells (control cell in indexedCells)', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells(4);
  const handler = new Indexing(cells[0], cells, 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(3); // N fixed to 3 (selects indexedCells[2])
  grid[1] = valueMask(1, 2, 4); // has 2 but cannot be selected (N != 2)
  grid[2] = valueMask(2, 3); // selected (N=3)
  grid[3] = valueMask(2, 4); // has 2 but cannot be selected (N != 4)
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  assert.equal(grid[1], valueMask(1, 4), 'cell[1] should lose indexed value');
  assert.equal(grid[2], valueMask(2, 3), 'selected cell keeps indexed value');
  assert.equal(grid[3], valueMask(4), 'cell[3] should lose indexed value');
});

await runTest('Indexing should fail when indexed value is forced in a non-selected cell (control cell in indexedCells)', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells(4);
  const handler = new Indexing(cells[0], cells, 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(3); // N fixed to 3
  grid[1] = valueMask(2); // forced to indexed value, but cannot be selected (N != 2)
  grid[2] = valueMask(1, 2, 3, 4); // selected cell still allows indexed value
  grid[3] = valueMask(1, 2, 3, 4);
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, false);
});

await runTest('Indexing should fail when no index remains compatible (control cell in indexedCells)', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells(4);
  const handler = new Indexing(cells[0], cells, 4);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3); // first cell also cannot be 4
  grid[1] = valueMask(1, 2, 3); // no 4
  grid[2] = valueMask(1, 2, 3); // no 4
  grid[3] = valueMask(1, 2, 3); // no 4
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, false);
});

// =============================================================================
// Offset (0-indexed) tests
// =============================================================================

const { CellGeometry } = await import('../../js/cell_geometry.js');

await runTest('Indexing offset: external value 2 with offset -1', () => {
  // 0-indexed: external values 0-4, offset=-1.
  // Builder passes external value 2.
  // Control: _controlShift=1, allowed bits 1-4. bit 1→cells[0], bit 2→cells[1], etc.
  const geometry = CellGeometry.fromGridSize(1, 5, null, -1);
  const context = new GridTestContext({ geometry });
  const handler = new Indexing(0, [1, 2, 3, 4], 2); // external value 2
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask0(1, 2, 3, 4); // Control: ext 1-4
  grid[1] = valueMask0(0, 1); // cells[0] - no 2
  grid[2] = valueMask0(2, 3); // cells[1] - has 2
  grid[3] = valueMask0(0, 1); // cells[2] - no 2
  grid[4] = valueMask0(1, 2); // cells[3] - has 2
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // cells[1] (ext 2) and cells[3] (ext 4) have value 2.
  assert.equal(grid[0], valueMask0(2, 4), 'control should allow ext 2 and ext 4');
});

await runTest('Indexing offset: external value 0 with offset -1', () => {
  // Builder passes external value 0.
  // Control: _controlShift=1, allowed bits 1-4. bit 1→cells[0], bit 2→cells[1], etc.
  const geometry = CellGeometry.fromGridSize(1, 5, null, -1);
  const context = new GridTestContext({ geometry });
  const handler = new Indexing(0, [1, 2, 3, 4], 0); // external value 0
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask0(1, 2, 3, 4); // Control: ext 1-4
  grid[1] = valueMask0(0, 1, 2); // cells[0] - has 0
  grid[2] = valueMask0(1, 2, 3); // cells[1] - no 0
  grid[3] = valueMask0(0, 3, 4); // cells[2] - has 0
  grid[4] = valueMask0(1, 2); // cells[3] - no 0
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // cells[0] (ext 1) and cells[2] (ext 3) have value 0.
  assert.equal(grid[0], valueMask0(1, 3), 'control should allow ext 1 and ext 3');
});

await runTest('Indexing offset: zero offset leaves value unchanged', () => {
  const context = new GridTestContext({ gridSize: [1, 5] });
  const handler = new Indexing(0, [1, 2, 3, 4], 3); // offset=0, value stays 3
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3, 4);
  grid[1] = valueMask(1, 2);
  grid[2] = valueMask(3, 4);
  grid[3] = valueMask(1, 2);
  grid[4] = valueMask(2, 3);
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  assert.equal(grid[0], valueMask(2, 4));
});

await runTest('Indexing handles lines with 32+ indexed positions without shift wraparound', () => {
  const geometry = CellGeometry.fromGridSize(2, 18, 2, 0, CellGeometry.RAW_GRID_TYPE);
  const context = new GridTestContext({ geometry });
  const indexed = Array.from({ length: 33 }, (_, i) => i + 1);
  const handler = new Indexing(0, indexed, 2);
  assert.equal(context.initializeHandler(handler), true);

  // Control cell keeps valid positions 1..2; unreachable cells (index >= 2) lose indexed value 2.
  assert.equal(context.grid[0], valueMask(1, 2));
  assert.equal(context.grid[1], valueMask(1, 2));
  assert.equal(context.grid[2], valueMask(1, 2));
  assert.equal(context.grid[3], valueMask(1));
  assert.equal(context.grid[33], valueMask(1));
});

logSuiteComplete('indexing.test.js');
