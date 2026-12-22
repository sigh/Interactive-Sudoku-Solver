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

const { Skyscraper } = await import('../../js/solver/handlers.js');

// =============================================================================
// Constructor tests
// =============================================================================

await runTest('Skyscraper constructor should throw for visibility <= 0', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  assert.throws(() => new Skyscraper(cells, 0), /must be > 0/);
  assert.throws(() => new Skyscraper(cells, -1), /must be > 0/);
});

await runTest('Skyscraper constructor should accept valid visibility', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const handler = new Skyscraper(context.cells(), 2);
  assert.ok(handler);
});

// =============================================================================
// Initialization tests
// =============================================================================

await runTest('Skyscraper should initialize successfully with valid visibility', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 2);

  const result = context.initializeHandler(handler);

  assert.equal(result, true);
});

await runTest('Skyscraper should fail init if visibility > numCells', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 5); // 5 > 4 cells

  const result = context.initializeHandler(handler);

  assert.equal(result, false, 'should fail when visibility > numCells');
});

await runTest('Skyscraper should allow visibility == numCells', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 4); // visibility == numCells

  const result = context.initializeHandler(handler);

  assert.equal(result, true, 'should pass when visibility == numCells');
});

// =============================================================================
// Basic visibility tests
// =============================================================================

await runTest('Skyscraper visibility=1 should require max value in first cell', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 1);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3, 4);
  grid[1] = valueMask(1, 2, 3, 4);
  grid[2] = valueMask(1, 2, 3, 4);
  grid[3] = valueMask(1, 2, 3, 4);
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // First cell must be 4 (the max) for visibility=1
  assert.equal(grid[0], valueMask(4), 'first cell should be forced to max value');
});

await runTest('Skyscraper visibility=n should require ascending sequence', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 4); // All visible = ascending sequence
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3, 4);
  grid[1] = valueMask(1, 2, 3, 4);
  grid[2] = valueMask(1, 2, 3, 4);
  grid[3] = valueMask(1, 2, 3, 4);
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // For visibility=4, only 1,2,3,4 in that order works
  assert.equal(grid[0], valueMask(1), 'first cell should be 1');
  assert.equal(grid[1], valueMask(2), 'second cell should be 2');
  assert.equal(grid[2], valueMask(3), 'third cell should be 3');
  assert.equal(grid[3], valueMask(4), 'fourth cell should be 4');
});

await runTest('Skyscraper visibility=2 should constrain first two visible', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3); // Not 4 - so always visible
  grid[1] = valueMask(1, 2, 3, 4);
  grid[2] = valueMask(1, 2, 3, 4);
  grid[3] = valueMask(4); // Max is here
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // With max at position 3, we need exactly one more visible before it
});

// =============================================================================
// Forward pass tests
// =============================================================================

await runTest('Skyscraper forward pass should track visibility correctly', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(3); // First visible is 3
  grid[1] = valueMask(1); // Hidden behind 3
  grid[2] = valueMask(2); // Hidden behind 3
  grid[3] = valueMask(4); // Second visible (4 > 3)
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true, 'sequence [3,1,2,4] should give visibility 2');
});

await runTest('Skyscraper should fail when visibility cannot be achieved', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 3);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(4); // Max is first - only 1 visible possible
  grid[1] = valueMask(1, 2, 3);
  grid[2] = valueMask(1, 2, 3);
  grid[3] = valueMask(1, 2, 3);
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, false, 'should fail when max first but visibility=3 required');
});

// =============================================================================
// Backward pass / pruning tests
// =============================================================================

await runTest('Skyscraper backward pass should prune impossible values', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3);
  grid[1] = valueMask(1, 2, 3, 4);
  grid[2] = valueMask(1, 2, 3, 4);
  grid[3] = valueMask(4); // Max is last
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // With 4 last and visibility=2, first cell must be visible
  // So we need exactly one value to exceed first cell before position 3
});

await runTest('Skyscraper should remove maxValue from cells after first maxValue', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3);
  grid[1] = valueMask(4); // Max is here
  grid[2] = valueMask(1, 2, 3, 4); // 4 should be removed
  grid[3] = valueMask(1, 2, 3, 4); // 4 should be removed
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  assert.equal(grid[2] & valueMask(4), 0, 'cell 2 should not have maxValue');
  assert.equal(grid[3] & valueMask(4), 0, 'cell 3 should not have maxValue');
});

// =============================================================================
// Short rows (numCells < numValues) tests
// =============================================================================

await runTest('Skyscraper should work on short rows (numCells < numValues)', () => {
  const context = new GridTestContext({ gridSize: [1, 6], numValues: 9 });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 2);

  const result = context.initializeHandler(handler);

  assert.equal(result, true, 'should initialize for short row');
});

await runTest('Skyscraper short row should accept terminal height >= numCells', () => {
  const context = new GridTestContext({ gridSize: [1, 6], numValues: 9 });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  // With 6 cells from values 1-9, max height can be 6,7,8, or 9
  grid[0] = valueMask(5); // First visible
  grid[1] = valueMask(1);
  grid[2] = valueMask(2);
  grid[3] = valueMask(3);
  grid[4] = valueMask(4);
  grid[5] = valueMask(6); // Second visible, height=6 (>= numCells)
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true, 'should accept terminal height 6 when numCells=6');
});

await runTest('Skyscraper short row should accept terminal height > numCells', () => {
  const context = new GridTestContext({ gridSize: [1, 6], numValues: 9 });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(5);
  grid[1] = valueMask(1);
  grid[2] = valueMask(2);
  grid[3] = valueMask(3);
  grid[4] = valueMask(4);
  grid[5] = valueMask(9); // Terminal height = 9 (maxValue)
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true, 'should accept terminal height 9 when numCells=6');
});

await runTest('Skyscraper short row should reject terminal height < numCells', () => {
  const context = new GridTestContext({ gridSize: [1, 6], numValues: 9 });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 1); // Only 1 visible
  context.initializeHandler(handler);

  const grid = context.grid;
  // For visibility=1, the first cell must be the tallest skyscraper and at
  // least numCells (6) high on a 6-cell row.
  grid[0] = valueMask(5);
  assert.equal(handler.enforceConsistency(grid, createAccumulator()), false);
});

await runTest('Skyscraper short row visibility=1 requires first cell >= numCells', () => {
  const context = new GridTestContext({ gridSize: [1, 6], numValues: 9 });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 1);
  context.initializeHandler(handler);

  const grid = context.grid;
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // First cell must have values 6-9 (>= numCells) for visibility=1
  assert.equal(grid[0], valueMask(6, 7, 8, 9), 'first cell should only have values >= numCells');
  // Skyscraper mutates grid without calling pQueue.addForCell.
  assertTouched(acc, []);

  const acc2 = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc2), true);
  assertTouched(acc2, []);
});

// =============================================================================
// Long rows (numCells > numValues) tests
// =============================================================================

await runTest('Skyscraper should work on long rows (numCells > numValues)', () => {
  // 12 cells across a 3x4 grid with values 1-9 (duplicates allowed).
  const context = new GridTestContext({ gridSize: [3, 4], numValues: 9 });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 2);

  const result = context.initializeHandler(handler);
  assert.equal(result, true, 'should initialize for long row');

  // Enforce consistency with a valid 2-visible assignment (5 then 9, rest <= 9).
  context.grid.fill(valueMask(1));
  context.grid[0] = valueMask(5);
  context.grid[1] = valueMask(9);
  assert.equal(handler.enforceConsistency(context.grid, createAccumulator()), true);
});

// =============================================================================
// Edge cases
// =============================================================================

await runTest('Skyscraper should handle single cell with visibility=1', () => {
  const context = new GridTestContext({ gridSize: [1, 1], numValues: 4 });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 1);
  context.initializeHandler(handler);

  const grid = context.grid;
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // Single cell with visibility=1 - any value works, but terminal must be >= 1
  // which is always true
});

await runTest('Skyscraper should handle two cells visibility=1', () => {
  const context = new GridTestContext({ gridSize: [1, 2], numValues: 4 });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 1);
  context.initializeHandler(handler);

  const grid = context.grid;
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // For visibility=1 with 2 cells, first must be >= second
  // Terminal height must be >= 2 (numCells)
  assert.equal(grid[0], valueMask(2, 3, 4), 'first cell should have values >= numCells');
});

await runTest('Skyscraper should handle two cells visibility=2', () => {
  const context = new GridTestContext({ gridSize: [1, 2], numValues: 4 });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // For visibility=2 with 2 cells, first < second (both visible)
  // Second must be >= 2 (numCells), first must be < second
  // First can be 1,2,3 (anything that can be less than the second)
  assert.equal(grid[0], valueMask(1, 2, 3), 'first cell should be 1,2,3 (less than max)');
  assert.equal(grid[1], valueMask(2, 3, 4), 'second cell should be >= 2 (numCells)');
});

await runTest('Skyscraper should fail when grid is empty', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = 0; // Empty cell
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, false, 'should fail when a cell is empty');
});

await runTest('Skyscraper should prune values correctly', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 1); // visibility=1 means max first
  context.initializeHandler(handler);

  const grid = context.grid;
  const acc = createAccumulator();

  handler.enforceConsistency(grid, acc);

  // Check that pruning happened
  assert.equal(grid[0], valueMask(4), 'first cell should be forced to 4');
  assert.equal(grid[1] & valueMask(4), 0, 'cell 1 should not have 4');
  assert.equal(grid[2] & valueMask(4), 0, 'cell 2 should not have 4');
  assert.equal(grid[3] & valueMask(4), 0, 'cell 3 should not have 4');
});

// =============================================================================
// Specific sequence tests
// =============================================================================

await runTest('Skyscraper should validate sequence [2,4,1,3] gives visibility 2', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(2); // Visible (first)
  grid[1] = valueMask(4); // Visible (4 > 2)
  grid[2] = valueMask(1); // Hidden (1 < 4)
  grid[3] = valueMask(3); // Hidden (3 < 4)
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true, '[2,4,1,3] should give exactly 2 visible');
});

await runTest('Skyscraper should validate sequence [1,2,3,4] gives visibility 4', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 4);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1);
  grid[1] = valueMask(2);
  grid[2] = valueMask(3);
  grid[3] = valueMask(4);
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true, '[1,2,3,4] should give exactly 4 visible');
});

await runTest('Skyscraper should reject [1,2,3,4] for visibility=3', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 3);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1);
  grid[1] = valueMask(2);
  grid[2] = valueMask(3);
  grid[3] = valueMask(4);
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, false, '[1,2,3,4] gives visibility 4, not 3');
});

await runTest('Skyscraper should validate sequence [3,2,4,1] gives visibility 2', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(3); // Visible
  grid[1] = valueMask(2); // Hidden
  grid[2] = valueMask(4); // Visible (4 > 3)
  grid[3] = valueMask(1); // Hidden
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true, '[3,2,4,1] should give exactly 2 visible');
});

// =============================================================================
// 9x9 grid tests
// =============================================================================

await runTest('Skyscraper 9x9 visibility=1 forces first cell to 9', () => {
  const context = new GridTestContext({ gridSize: [1, 9] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 1);
  context.initializeHandler(handler);

  const grid = context.grid;
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  assert.equal(grid[0], valueMask(9), 'first cell should be 9 for visibility=1');
});

await runTest('Skyscraper 9x9 visibility=9 forces ascending order', () => {
  const context = new GridTestContext({ gridSize: [1, 9] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 9);
  context.initializeHandler(handler);

  const grid = context.grid;
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  for (let i = 0; i < 9; i++) {
    assert.equal(grid[i], valueMask(i + 1), `cell ${i} should be ${i + 1}`);
  }
});

// =============================================================================
// Idempotency tests
// =============================================================================

await runTest('Skyscraper should be idempotent', () => {
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3);
  grid[1] = valueMask(1, 2, 3, 4);
  grid[2] = valueMask(1, 2, 3, 4);
  grid[3] = valueMask(4);

  // First call
  handler.enforceConsistency(grid, createAccumulator());
  const after1 = [...grid];

  // Second call should not change anything
  handler.enforceConsistency(grid, createAccumulator());
  const after2 = [...grid];

  assert.deepEqual(after1, after2, 'second call should not change grid');
});

// =============================================================================
// Offset (0-indexed) tests — zero only matters in the first cell
// =============================================================================

const { CellGeometry } = await import('../../js/cell_geometry.js');

await runTest('Skyscraper offset: visibility=1, zero in first cell should not count as visible', () => {
  // 0-indexed 4x4: external 0-3, internal 1-4, offset=-1.
  // Visibility=1 means only 1 building visible from the left.
  // With 1-indexed this forces max value (4) into first cell.
  // With 0-indexed, zero (internal 1) in first cell isn't visible,
  // so 4 can't be the only answer for cell 0.
  const geometry = CellGeometry.fromGridSize(1, 4, null, -1);
  const context = new GridTestContext({ geometry });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 1);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask0(0, 1, 2, 3);
  grid[1] = valueMask0(0, 1, 2, 3);
  grid[2] = valueMask0(0, 1, 2, 3);
  grid[3] = valueMask0(0, 1, 2, 3);
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);
  assert.equal(result, true);
  // First cell should still allow 3 (tallest, only 1 visible).
  assert.ok(grid[0] & valueMask0(3), 'first cell should allow max value');
  // With vis=1: if first cell is zero (not visible), then exactly one
  // later cell must be visible with nothing else visible after it. That's
  // possible when the tallest value comes next. So zero IS allowed.
  assert.ok(grid[0] & valueMask0(0), 'first cell should allow zero');
});

await runTest('Skyscraper offset: visibility=4 with zero requires 4 non-zero buildings visible', () => {
  // 0-indexed 4x4: 4 visible, but one cell has external 0.
  // With zero in the set, we still need 4 visible non-zero buildings,
  // which is impossible in 4 cells (one holds zero, only 3 real buildings).
  const geometry = CellGeometry.fromGridSize(1, 4, null, -1);
  const context = new GridTestContext({ geometry });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 4);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask0(0);  // zero
  grid[1] = valueMask0(1, 2, 3);
  grid[2] = valueMask0(1, 2, 3);
  grid[3] = valueMask0(1, 2, 3);
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);
  // Zero in first cell means only 3 real buildings exist → can't have 4 visible.
  assert.equal(result, false, 'should fail: zero first + vis=4 impossible in 4 cells');
});

await runTest('Skyscraper offset: zero in first cell with vis=3 succeeds', () => {
  // 4 cells [0,1,2,3] (external). Zero first, then 3 ascending = 3 visible.
  const geometry = CellGeometry.fromGridSize(1, 4, null, -1);
  const context = new GridTestContext({ geometry });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 3);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask0(0);  // zero — not visible
  grid[1] = valueMask0(1);  // visible (first real building)
  grid[2] = valueMask0(2);  // visible (2 > 1)
  grid[3] = valueMask0(3);  // visible (3 > 2)
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);
  assert.equal(result, true, '[0,1,2,3] should give visibility 3');
});

await runTest('Skyscraper offset: zero first cell counted as vis=4 should fail', () => {
  // Without offset fix, [0,1,2,3] would give vis=4 (all "visible").
  // With fix, zero doesn't count → vis=3. So target=4 should fail.
  const geometry = CellGeometry.fromGridSize(1, 4, null, -1);
  const context = new GridTestContext({ geometry });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 4);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask0(0);  // zero
  grid[1] = valueMask0(1);
  grid[2] = valueMask0(2);
  grid[3] = valueMask0(3);
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);
  assert.equal(result, false, '[0,1,2,3] has only 3 visible, not 4');
});

await runTest('Skyscraper offset: zero in non-first cell does not affect visibility', () => {
  // [3,0,1,2] (external). First cell visible (3), zero hidden, 1 hidden, 2 hidden.
  // Visibility = 1.
  const geometry = CellGeometry.fromGridSize(1, 4, null, -1);
  const context = new GridTestContext({ geometry });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 1);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask0(3);  // visible
  grid[1] = valueMask0(0);  // zero, hidden (0 < 3)
  grid[2] = valueMask0(1);  // hidden (1 < 3)
  grid[3] = valueMask0(2);  // hidden (2 < 3)
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);
  assert.equal(result, true, '[3,0,1,2] should give visibility 1');
});

await runTest('Skyscraper offset: propagation with zero candidate in first cell', () => {
  // First cell can be zero or 2 (internal 1 or 3). Target vis=2.
  // If first cell = 0 (internal 1): need 2 visible among cells 1-3.
  // If first cell = 2 (internal 3): need 1 more visible among cells 1-3.
  // Both paths are possible, so should succeed and preserve both candidates.
  const geometry = CellGeometry.fromGridSize(1, 4, null, -1);
  const context = new GridTestContext({ geometry });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask0(0, 2);  // 0 or 2
  grid[1] = valueMask0(0, 1, 2, 3);
  grid[2] = valueMask0(0, 1, 2, 3);
  grid[3] = valueMask0(0, 1, 2, 3);
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);
  assert.equal(result, true);
  // Both candidates should survive in first cell.
  assert.ok(grid[0] & valueMask0(0), 'first cell should keep zero candidate');
  assert.ok(grid[0] & valueMask0(2), 'first cell should keep non-zero candidate');
});

await runTest('Skyscraper offset: prunes zero from first cell when cell 1 cannot start visible sequence', () => {
  // 4-cell 0-3 line, visibility=2, cell 1 is fixed to max (3).
  // If cell 0 = 0, only 3 is visible (vis=1), so cell 0 cannot be 0.
  const geometry = CellGeometry.fromGridSize(1, 4, null, -1);
  const context = new GridTestContext({ geometry });
  const handler = new Skyscraper(context.cells(), 2);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask0(0, 2);
  grid[1] = valueMask0(3);
  grid[2] = valueMask0(0, 1, 2);
  grid[3] = valueMask0(0, 1, 2);

  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  assert.equal(grid[0], valueMask0(2), 'zero should be pruned from cells[0]');
});

await runTest('Skyscraper offset=0: unchanged behavior with no zero values', () => {
  // Standard 1-indexed 4x4, visibility=4. Should force ascending 1,2,3,4.
  const context = new GridTestContext({ gridSize: [1, 4] });
  const cells = context.cells();
  const handler = new Skyscraper(cells, 4);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3, 4);
  grid[1] = valueMask(1, 2, 3, 4);
  grid[2] = valueMask(1, 2, 3, 4);
  grid[3] = valueMask(1, 2, 3, 4);
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);
  assert.equal(result, true);
  assert.equal(grid[0], valueMask(1));
  assert.equal(grid[1], valueMask(2));
  assert.equal(grid[2], valueMask(3));
  assert.equal(grid[3], valueMask(4));
});

// =============================================================================
// Per-cell numValues tests
// =============================================================================

await runTest('Skyscraper works when cells have fewer values than numValues', () => {
  // 4 cells in a numValues=9 grid, but restricted to values 1-4.
  const context = new GridTestContext({ gridSize: [1, 9], numValues: 9 });
  const cells = [0, 1, 2, 3];
  const handler = new Skyscraper(cells, 4);

  // Restrict cells to values 1-4 before initialization.
  const restricted = valueMask(1, 2, 3, 4);
  for (const c of cells) context.grid[c] = restricted;

  context.initializeHandler(handler);

  const grid = context.grid;
  // Reset to all 1-4 for enforceConsistency.
  for (const c of cells) grid[c] = restricted;
  const acc = createAccumulator();

  const result = handler.enforceConsistency(grid, acc);

  assert.equal(result, true);
  // visibility=4 with 4 cells forces ascending: 1,2,3,4.
  assert.equal(grid[0], valueMask(1));
  assert.equal(grid[1], valueMask(2));
  assert.equal(grid[2], valueMask(3));
  assert.equal(grid[3], valueMask(4));
});

logSuiteComplete('skyscraper.test.js');
