import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';

ensureGlobalEnvironment({ needWindow: true });

const { CellPositioner, DisplayItem } = await import('../../js/ui/display.js');
const { CellGeometry } = await import('../../js/cell_geometry.js');

const CELL_SIZE = DisplayItem.CELL_SIZE;

// Register groups and lay them out as DisplayContainer does.
const layoutFor = (geometry, specs) => {
  geometry._varCellRegistry.addGroups(
    specs.map(s => ({ label: '', ...s })));
  const positioner = new CellPositioner();
  positioner.reshape(geometry);
  return { positioner, result: positioner.setVarCellGroups(geometry.varCellGroups()) };
};

await runTest('count-only group uses the grid width', () => {
  const { result } = layoutFor(
    CellGeometry.fromGridSize(9), [{ prefix: 'VA', count: 10, columns: 0 }]);
  const { columns, rows } = result.layout[0];
  assert.equal(columns, 9);
  assert.equal(rows, 2);
});

await runTest('groups lay out below the grid in prefix order', () => {
  const { result } = layoutFor(
    CellGeometry.fromGridSize(6),
    [{ prefix: 'VB', count: 10, columns: 0 },
    { prefix: 'VA', count: 36, columns: 6 }]);

  const labelHeight = CellPositioner.VAR_CELL_LABEL_HEIGHT;
  const gap = CellPositioner.VAR_CELL_GAP;
  const gridHeight = 6 * CELL_SIZE;
  assert.equal(result.layout[0].group.prefix, 'VA');
  // The first group sits below the grid, after its label row.
  assert.equal(result.layout[0].yLabel, gridHeight + gap);
  assert.equal(result.layout[0].y, gridHeight + gap + labelHeight);
  // Later groups follow below, after their own label row.
  const belowFirst = result.layout[0].y + 6 * CELL_SIZE + gap + labelHeight;
  assert.equal(result.layout[1].y, belowFirst);
  assert.equal(
    result.extraHeight, belowFirst + 2 * CELL_SIZE - gridHeight);
});

await runTest('cell centers follow the layout for var cells', () => {
  const geometry = CellGeometry.fromGridSize(2);
  const { positioner, result } = layoutFor(
    geometry, [{ prefix: 'VA', count: 10, columns: 6 }]);

  const { y } = result.layout[0];
  const firstVarCell = geometry.numGridCells;
  assert.deepEqual(
    positioner.cellCenter(firstVarCell), [CELL_SIZE / 2, y + CELL_SIZE / 2]);
  // The 7th var cell wraps to the second row.
  assert.deepEqual(
    positioner.cellCenter(firstVarCell + 6),
    [CELL_SIZE / 2, y + CELL_SIZE + CELL_SIZE / 2]);
});

await runTest('cellIndexAt returns null for negative and out-of-bounds coordinates', () => {
  const geometry = CellGeometry.fromGridSize(2);
  const { positioner } = layoutFor(
    geometry, [{ prefix: 'VA', count: 3, columns: 2 }]);
  const { y } = positioner.varCellLayout().layout[0];

  // Negative grid coordinates must not truncate toward zero to row/col 0.
  assert.equal(positioner.cellIndexAt(-1, 10), null);
  assert.equal(positioner.cellIndexAt(10, -1), null);
  assert.equal(positioner.cellIndexAt(-CELL_SIZE + 1, -CELL_SIZE + 1), null);

  // Out-of-bounds past the right/bottom edge.
  assert.equal(positioner.cellIndexAt(2 * CELL_SIZE, 10), null);
  assert.equal(positioner.cellIndexAt(10, 2 * CELL_SIZE), null);

  // Var cells: negative x, partial last row, and past bottom.
  assert.equal(positioner.cellIndexAt(-1, y + 10), null);
  assert.equal(positioner.cellIndexAt(10, y + 10), geometry.numGridCells);
  assert.equal(positioner.cellIndexAt(CELL_SIZE + 10, y + CELL_SIZE + 10), null);
  assert.equal(positioner.cellIndexAt(10, y + 2 * CELL_SIZE), null);
});

await runTest('grid cell centers cover rectangular grids and return defensive copies', () => {
  const geometry = CellGeometry.fromShapeSpec('2x3');
  const positioner = new CellPositioner();
  positioner.reshape(geometry);

  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 3; col++) {
      assert.deepEqual(
        positioner.cellCenter(row * 3 + col),
        [col * CELL_SIZE + CELL_SIZE / 2, row * CELL_SIZE + CELL_SIZE / 2]);
    }
  }
  assert.equal(positioner.cellCenter(-1), null);
  assert.equal(positioner.cellCenter(6), null);

  const center = positioner.cellCenter(0);
  center[0] = 9999;
  assert.equal(positioner.cellCenter(0)[0], CELL_SIZE / 2);
});

await runTest('cellIndexAt handles exact edges, inter-group gaps, and multiple var groups', () => {
  const geometry = CellGeometry.fromShapeSpec('2x3');
  const { positioner, result } = layoutFor(geometry, [
    { prefix: 'VA', count: 2, columns: 2 },
    { prefix: 'VB', count: 2, columns: 2 },
  ]);
  const [first, second] = result.layout;

  // Exact grid cell edges.
  assert.equal(positioner.cellIndexAt(0, 0), 0);
  assert.equal(positioner.cellIndexAt(CELL_SIZE - 1, CELL_SIZE - 1), 0);
  assert.equal(positioner.cellIndexAt(CELL_SIZE, 0), 1);
  assert.equal(positioner.cellIndexAt(0, CELL_SIZE), 3);

  // Gap between grid and first group, and gap + label between groups.
  assert.equal(positioner.cellIndexAt(10, 2 * CELL_SIZE + 5), null);
  assert.equal(positioner.cellIndexAt(10, first.y - 1), null);
  assert.equal(positioner.cellIndexAt(10, first.y + CELL_SIZE + 5), null);
  assert.equal(positioner.cellIndexAt(10, second.y - 1), null);

  // Both groups hit-test to their own cell indices.
  assert.equal(positioner.cellIndexAt(10, first.y + 10), first.group.cells[0]);
  assert.equal(positioner.cellIndexAt(CELL_SIZE + 10, first.y + 10), first.group.cells[1]);
  assert.equal(positioner.cellIndexAt(10, second.y + 10), second.group.cells[0]);
  assert.equal(positioner.cellIndexAt(CELL_SIZE + 10, second.y + 10), second.group.cells[1]);
});

await runTest('hidden var groups are omitted and clearing var groups resets layout', () => {
  const geometry = CellGeometry.fromGridSize(2);
  const { positioner, result } = layoutFor(geometry, [
    { prefix: 'VH', count: 4, columns: 2, hidden: true },
  ]);

  assert.deepEqual(result, { extraHeight: 0, extraWidth: 0, layout: [] });
  assert.equal(positioner.cellCenter(geometry.numGridCells), null);
  assert.equal(positioner.cellIndexAt(10, 2 * CELL_SIZE + 40), null);

  // Setting a visible group then clearing with [] / null restores base state.
  geometry._varCellRegistry.addGroups([{ prefix: 'VA', label: '', count: 2, columns: 2 }]);
  const withVisible = positioner.setVarCellGroups(geometry.varCellGroups());
  assert.equal(withVisible.layout.length, 1);
  const visibleCell = withVisible.layout[0].group.cells[0];
  assert.ok(positioner.cellCenter(visibleCell) !== null);

  for (const empty of [[], null]) {
    positioner.setVarCellGroups(geometry.varCellGroups());
    assert.deepEqual(
      positioner.setVarCellGroups(empty),
      { extraHeight: 0, extraWidth: 0, layout: [] });
    assert.equal(positioner.cellCenter(visibleCell), null);
    assert.deepEqual(positioner.cellCenter(0), [CELL_SIZE / 2, CELL_SIZE / 2]);
  }
});

await runTest('extraWidth tracks var groups wider than the grid', () => {
  const narrow = layoutFor(
    CellGeometry.fromGridSize(2), [{ prefix: 'VA', count: 2, columns: 2 }]);
  assert.equal(narrow.result.extraWidth, 0);

  const wide = layoutFor(
    CellGeometry.fromGridSize(2), [{ prefix: 'VA', count: 5, columns: 5 }]);
  assert.equal(wide.result.extraWidth, 3 * CELL_SIZE);

  const { y } = wide.result.layout[0];
  // Extra columns are clickable in the var-cell row, not in grid rows.
  assert.equal(wide.positioner.cellIndexAt(4 * CELL_SIZE + 10, 10), null);
  assert.equal(wide.positioner.cellIndexAt(2 * CELL_SIZE + 10, y + 10), 6);
  assert.equal(wide.positioner.cellIndexAt(4 * CELL_SIZE + 10, y + 10), 8);
});

await runTest('totalCells includes var cells and reshape clears prior var layout', () => {
  const geometry = CellGeometry.fromGridSize(2);
  const { positioner } = layoutFor(geometry, [{ prefix: 'VA', count: 3, columns: 2 }]);
  assert.equal(positioner.totalCells(), 7);

  const next = CellGeometry.fromGridSize(3);
  positioner.reshape(next);
  assert.deepEqual(positioner.varCellLayout(), { extraHeight: 0, extraWidth: 0, layout: [] });
  assert.equal(positioner.totalCells(), 9);
  assert.deepEqual(positioner.cellCenter(8), [2 * CELL_SIZE + CELL_SIZE / 2, 2 * CELL_SIZE + CELL_SIZE / 2]);
  assert.equal(positioner.cellCenter(9), null);
});

await runTest('cellIdCenter resolves grid and var cell ids', () => {
  const geometry = CellGeometry.fromShapeSpec('2x3');
  const { positioner, result } = layoutFor(
    geometry, [{ prefix: 'VA', count: 2, columns: 2 }]);
  const { y } = result.layout[0];

  assert.deepEqual(positioner.cellIdCenter('R1C1'), [CELL_SIZE / 2, CELL_SIZE / 2]);
  assert.deepEqual(
    positioner.cellIdCenter('R2C3'),
    [2 * CELL_SIZE + CELL_SIZE / 2, CELL_SIZE + CELL_SIZE / 2]);
  assert.deepEqual(
    positioner.cellIdCenter('VA1'),
    [CELL_SIZE / 2, y + CELL_SIZE / 2]);
});

logSuiteComplete('ui/cell_positioner.test.js');
