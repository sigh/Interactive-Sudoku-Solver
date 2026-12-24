import assert from 'node:assert/strict';
import { ensureGlobalEnvironment } from '../../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../../helpers/test_runner.js';
import { createCellExclusions } from '../../helpers/grid_test_utils.js';

ensureGlobalEnvironment();

const { SudokuConstraintOptimizer } = await import('../../../js/solver/optimizer.js');
const HandlerModule = await import('../../../js/solver/handlers.js');
const SumHandlerModule = await import('../../../js/solver/sum_handler.js');
const { CellGeometry } = await import('../../../js/cell_geometry.js');
const { HandlerSet } = await import('../../../js/solver/engine.js');

const createExclusions = (numCells) => createCellExclusions({ allUnique: false, numCells });

const shapeMaxSum = (geometry) => geometry.numValues * (geometry.numValues + 1) / 2;
const shapeAllValuesMask = (geometry) => (1 << geometry.numValues) - 1;
const shapeAllCells = (geometry) => Array.from({ length: geometry.numGridCells }, (_, i) => i);
const fixedSumRegion = (handler, sum) => ({
  handler,
  cells: handler.cells,
  cellCount: handler.cells.length,
  sum,
});

// =============================================================================
// _addSumIntersectionHandler tests
// =============================================================================

await runTest('_addSumIntersectionHandler: infeasible inferred sum adds False handler', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);
  const cellExclusions = createExclusions(geometry.numGridCells);

  // Force the inferred outside-house cells to be mutually exclusive so their
  // minimum possible sum is 1+2=3.
  const extraCells = [9, 10];
  cellExclusions.addMutualExclusion(extraCells[0], extraCells[1]);

  // Build a case where a sum cage covers the full house plus the extra cells.
  // Then the inferred outside sum is: totalSum = cageSum - geometry.maxSum.
  // Pick a cageSum that yields totalSum=2, which is below the min=3.
  const houseCells = Array.from({ length: geometry.numValues }, (_, i) => i);
  const cageCells = [...houseCells, ...extraCells];
  const cageSum = shapeMaxSum(geometry) + 2;

  const houseHandler = new HandlerModule.PerfectAllDifferent(
    houseCells, shapeAllValuesMask(geometry));
  const houseRegion = fixedSumRegion(houseHandler, shapeMaxSum(geometry));
  const sumHandler = new SumHandlerModule.Sum(cageCells, cageSum);

  const result = optimizer._addSumIntersectionHandler(
    houseRegion,
    [sumHandler],
    [],
    [],
    cellExclusions,
    geometry);

  assert.ok(result, 'expected a handler (not null)');
  assert.ok(result instanceof HandlerModule.False, 'expected a False handler');
  assert.deepEqual([...result.cells].sort((a, b) => a - b), [...extraCells].sort((a, b) => a - b));
});

await runTest('_addSumIntersectionHandler: cage with outside-grid outie cell', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(4);
  const numCells = geometry.numGridCells + 1; // 17 to support cell 16
  const cellExclusions = createExclusions(numCells);

  // House = row 0 [0..3], sum = 10.
  const houseCells = [0, 1, 2, 3];
  const houseHandler = new HandlerModule.PerfectAllDifferent(
    houseCells, shapeAllValuesMask(geometry));
  const houseRegion = fixedSumRegion(houseHandler, shapeMaxSum(geometry));

  // Cage covers entire house + one cell outside the grid.
  // Outie cell 16 should have inferred sum = 14 - 10 = 4.
  const cageCells = [0, 1, 2, 3, 16];
  const cageSum = 14;
  const sumHandler = new SumHandlerModule.Sum(cageCells, cageSum);

  const result = optimizer._addSumIntersectionHandler(
    houseRegion, [sumHandler], [], [], cellExclusions, geometry);

  // The outie is a single cell (16) with inferred sum 4.
  // range > 0 and dof = 0, so a handler should be created.
  assert.ok(result);
  assert.ok(result instanceof SumHandlerModule.Sum);
  assert.deepEqual([...result.cells], [16]);
  assert.equal(result.sum(), 4);
});

await runTest('_addSumIntersectionHandler: PerfectAllDifferent uses region valueMask total', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);
  const numCells = geometry.numGridCells + 1;
  const cellExclusions = createExclusions(numCells);

  const regionCells = [0, 1, 2, 3];
  const regionValueMask = 0b1111; // {1,2,3,4} => total 10
  const regionHandler = new HandlerModule.PerfectAllDifferent(
    regionCells, regionValueMask);
  const padRegion = fixedSumRegion(regionHandler, 10);

  // If the region total is computed from the valueMask, the outside cell must
  // sum to 1. Using the geometry-wide house total would make this impossible.
  const cageCells = [...regionCells, 81];
  const sumHandler = new SumHandlerModule.Sum(cageCells, 11);

  const result = optimizer._addSumIntersectionHandler(
    padRegion, [sumHandler], [], [], cellExclusions, geometry);

  assert.ok(result);
  assert.ok(result instanceof SumHandlerModule.Sum);
  assert.deepEqual([...result.cells], [81]);
  assert.equal(result.sum(), 1);
});

// =============================================================================
// _replaceSizeSpecificSumHandlers tests
// =============================================================================

await runTest('_replaceSizeSpecificSumHandlers: size=numValues mutually exclusive => True/False', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  const cells = Array.from({ length: geometry.numValues }, (_, i) => i);

  const cellExclusions = createExclusions(geometry.numGridCells);
  for (let i = 0; i < cells.length; i++) {
    for (let j = i + 1; j < cells.length; j++) {
      cellExclusions.addMutualExclusion(cells[i], cells[j]);
    }
  }

  {
    const sumHandler = new SumHandlerModule.Sum(cells, shapeMaxSum(geometry));
    const handlerSet = new HandlerSet([sumHandler], geometry.numGridCells);

    optimizer._replaceSizeSpecificSumHandlers(handlerSet, cellExclusions, geometry);

    assert.equal(handlerSet.getAllofType(SumHandlerModule.Sum).length, 0);
    assert.equal(handlerSet.getAllofType(HandlerModule.True).length, 1);
    assert.equal(handlerSet.getAllofType(HandlerModule.False).length, 0);
  }

  {
    const sumHandler = new SumHandlerModule.Sum(cells, shapeMaxSum(geometry) - 1);
    const handlerSet = new HandlerSet([sumHandler], geometry.numGridCells);

    optimizer._replaceSizeSpecificSumHandlers(handlerSet, cellExclusions, geometry);

    assert.equal(handlerSet.getAllofType(SumHandlerModule.Sum).length, 0);
    assert.equal(handlerSet.getAllofType(HandlerModule.True).length, 0);
    assert.equal(handlerSet.getAllofType(HandlerModule.False).length, 1);
  }
});

await runTest('_replaceSizeSpecificSumHandlers: 1-cell outside-grid sum converted', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(4);
  const numCells = geometry.numGridCells + 1;
  const cellExclusions = createExclusions(numCells);

  const sumHandler = new SumHandlerModule.Sum([16], 3);
  const handlerSet = new HandlerSet([sumHandler], numCells);

  optimizer._replaceSizeSpecificSumHandlers(handlerSet, cellExclusions, geometry);

  // 1-cell sum should be replaced with GivenCandidates.
  assert.equal(handlerSet.getAllofType(SumHandlerModule.Sum).length, 0);
  assert.equal(handlerSet.getAllofType(HandlerModule.GivenCandidates).length, 1);
});

await runTest('_replaceSizeSpecificSumHandlers: 2-cell with outside-grid cell converted', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(4);
  const numCells = geometry.numGridCells + 1;
  const cellExclusions = createExclusions(numCells);

  const sumHandler = new SumHandlerModule.Sum([0, 16], 5);
  const handlerSet = new HandlerSet([sumHandler], numCells);

  optimizer._replaceSizeSpecificSumHandlers(handlerSet, cellExclusions, geometry);

  // 2-cell sum should be replaced with BinaryConstraint.
  assert.equal(handlerSet.getAllofType(SumHandlerModule.Sum).length, 0);
  assert.equal(handlerSet.getAllofType(HandlerModule.BinaryConstraint).length, 1);
});

// =============================================================================
// _fillInSumGap tests
// =============================================================================

const fullValueInfo = (geometry) => ({
  count: geometry.numValues,
  sum: shapeMaxSum(geometry) + geometry.valueOffset * geometry.numValues,
});

await runTest('_fillInSumGap: returns empty when all cells covered', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  // All 81 cells covered by a single sum handler.
  const sumHandlers = [new SumHandlerModule.Sum(shapeAllCells(geometry), 405)];

  const result = optimizer._fillInSumGap(sumHandlers, geometry, fullValueInfo(geometry));
  assert.deepEqual(result, []);
});

await runTest('_fillInSumGap: returns empty when gap too large', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  // Only 72 cells covered, gap is 9 cells (>= numValues).
  const sumHandlers = [new SumHandlerModule.Sum(shapeAllCells(geometry).slice(0, 72), 360)];

  const result = optimizer._fillInSumGap(sumHandlers, geometry, fullValueInfo(geometry));
  assert.deepEqual(result, []);
});

await runTest('_fillInSumGap: creates handler for small gap in 9x9', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  // Cover 78 cells, leave 3 uncovered (cells 78, 79, 80).
  const coveredCells = shapeAllCells(geometry).slice(0, 78);

  // Sum of all covered cells. Total grid sum for 9x9 = 9 * 45 = 405.
  // We need a fake sum handler that covers these cells.
  const coveredSum = 405 - (1 + 2 + 3); // Assume uncovered cells sum to 1+2+3=6.
  const sumHandler = new SumHandlerModule.Sum(coveredCells, coveredSum);
  const sumHandlers = [sumHandler];

  const result = optimizer._fillInSumGap(sumHandlers, geometry, fullValueInfo(geometry));

  assert.equal(result.length, 1);
  assert.ok(result[0] instanceof SumHandlerModule.Sum);
  assert.equal(result[0].cells.length, 3);
  assert.equal(result[0].sum(), 6); // 405 - 399 = 6
});

await runTest('_fillInSumGap: correct sum for 4x6 rectangular grid', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(4, 6);

  // 4x6 grid: 24 cells, numValues=6, maxSum=21.
  // Total grid sum = numCells * maxSum / numValues = 24 * 21 / 6 = 84.
  // Or equivalently: 4 rows * 21 per row = 84.

  // Cover 22 cells, leave 2 uncovered.
  const coveredCells = shapeAllCells(geometry).slice(0, 22);

  // Assume uncovered cells (22, 23) sum to 11.
  const coveredSum = 84 - 11;
  const sumHandler = new SumHandlerModule.Sum(coveredCells, coveredSum);
  const sumHandlers = [sumHandler];

  const result = optimizer._fillInSumGap(sumHandlers, geometry, fullValueInfo(geometry));

  assert.equal(result.length, 1);
  assert.equal(result[0].sum(), 11);
  assert.deepEqual([...result[0].cells].sort((a, b) => a - b), [22, 23]);
});

await runTest('_fillInSumGap: correct sum for 6x4 rectangular grid', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(6, 4);

  // 6x4 grid: 24 cells, numValues=6, maxSum=21.
  // Total grid sum = 24 * 21 / 6 = 84.
  // Or equivalently: 4 columns * 21 per column = 84.

  // Cover 20 cells, leave 4 uncovered.
  const coveredCells = shapeAllCells(geometry).slice(0, 20);

  // Assume uncovered cells sum to 14.
  const coveredSum = 84 - 14;
  const sumHandler = new SumHandlerModule.Sum(coveredCells, coveredSum);
  const sumHandlers = [sumHandler];

  const result = optimizer._fillInSumGap(sumHandlers, geometry, fullValueInfo(geometry));

  assert.equal(result.length, 1);
  assert.equal(result[0].sum(), 14);
  assert.equal(result[0].cells.length, 4);
});

await runTest('_fillInSumGap: correct sum for 6x8 rectangular grid', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(6, 8);

  // 6x8 grid: 48 cells, numValues=8, maxSum=36.
  // Total grid sum = 48 * 36 / 8 = 216.
  // Or equivalently: 6 rows * 36 per row = 216.

  // Cover 45 cells, leave 3 uncovered.
  const coveredCells = shapeAllCells(geometry).slice(0, 45);

  // Assume uncovered cells sum to 15.
  const coveredSum = 216 - 15;
  const sumHandler = new SumHandlerModule.Sum(coveredCells, coveredSum);
  const sumHandlers = [sumHandler];

  const result = optimizer._fillInSumGap(sumHandlers, geometry, fullValueInfo(geometry));

  assert.equal(result.length, 1);
  assert.equal(result[0].sum(), 15);
  assert.equal(result[0].cells.length, 3);
});

await runTest('_fillInSumGap: multiple sum handlers combine correctly', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  // Total grid sum for 9x9 = 405.
  // Create multiple sum handlers covering different regions.
  const cells1 = shapeAllCells(geometry).slice(0, 27);  // First 3 rows (27 cells)
  const cells2 = shapeAllCells(geometry).slice(27, 54); // Next 3 rows (27 cells)
  const cells3 = shapeAllCells(geometry).slice(54, 76); // Partial coverage (22 cells)
  // Remaining: cells 76-80 (5 cells)

  const sum1 = 45 * 3; // 135
  const sum2 = 45 * 3; // 135
  const sum3 = 405 - 135 - 135 - 25; // 110 (leaving 25 for remaining)

  const sumHandlers = [
    new SumHandlerModule.Sum(cells1, sum1),
    new SumHandlerModule.Sum(cells2, sum2),
    new SumHandlerModule.Sum(cells3, sum3),
  ];

  const result = optimizer._fillInSumGap(sumHandlers, geometry, fullValueInfo(geometry));

  assert.equal(result.length, 1);
  assert.equal(result[0].cells.length, 5);
  assert.equal(result[0].sum(), 25);
});

await runTest('_fillInSumGap: handles single cell gap', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  // Cover all but 1 cell.
  const coveredCells = shapeAllCells(geometry).slice(0, 80);

  // Total = 405, leaving sum=5 for the last cell.
  const coveredSum = 400;
  const sumHandler = new SumHandlerModule.Sum(coveredCells, coveredSum);
  const sumHandlers = [sumHandler];

  const result = optimizer._fillInSumGap(sumHandlers, geometry, fullValueInfo(geometry));

  assert.equal(result.length, 1);
  assert.equal(result[0].cells.length, 1);
  assert.equal(result[0].sum(), 5);
  assert.deepEqual([...result[0].cells], [80]);
});

await runTest('_fillInSumGap: handles gap of numValues-1 cells', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  // Cover all but 8 cells (numValues - 1 = 8).
  const coveredCells = shapeAllCells(geometry).slice(0, 73);

  // Total = 405, remaining 8 cells sum to some value.
  const remainingSum = 36; // 1+2+3+4+5+6+7+8 = 36 as an example
  const coveredSum = 405 - remainingSum;
  const sumHandler = new SumHandlerModule.Sum(coveredCells, coveredSum);
  const sumHandlers = [sumHandler];

  const result = optimizer._fillInSumGap(sumHandlers, geometry, fullValueInfo(geometry));

  assert.equal(result.length, 1);
  assert.equal(result[0].cells.length, 8);
  assert.equal(result[0].sum(), remainingSum);
});

await runTest('_fillInSumGap: adds handler to sumHandlers array', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  const coveredCells = shapeAllCells(geometry).slice(0, 78);
  const coveredSum = 399;
  const sumHandler = new SumHandlerModule.Sum(coveredCells, coveredSum);
  const sumHandlers = [sumHandler];

  const initialLength = sumHandlers.length;
  optimizer._fillInSumGap(sumHandlers, geometry, fullValueInfo(geometry));

  // The new handler should be pushed to sumHandlers.
  assert.equal(sumHandlers.length, initialLength + 1);
});

await runTest('_fillInSumGap: ignores handlers with cells outside grid', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);
  const numGridCells = geometry.numGridCells; // 81

  // Cover 78 grid cells with one handler, and add a handler with an
  // out-of-grid cell. The gap is 3 cells so a new handler should be created.
  const gridCells = shapeAllCells(geometry).slice(0, 78);
  const gridSum = 399;
  const outsideHandler = new SumHandlerModule.Sum(
    [numGridCells, numGridCells + 1], 10);
  const gridHandler = new SumHandlerModule.Sum(gridCells, gridSum);

  const sumHandlers = [gridHandler, outsideHandler];

  const result = optimizer._fillInSumGap(sumHandlers, geometry, fullValueInfo(geometry));

  // Should produce a handler for the 3 remaining grid cells.
  assert.equal(result.length, 1);
  const newHandler = result[0];
  assert.equal(newHandler.cells.length, 3);
  // All cells in the new handler must be within the grid.
  assert.ok(newHandler.cells.every(c => c < numGridCells));
  // Sum should be based only on the grid handler, not the outside one.
  const expectedSum = 9 * shapeMaxSum(geometry) - gridSum;
  assert.equal(newHandler.sum(), expectedSum);
});

await runTest('_fillInSumGap: returns empty when only outside-grid handlers', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(4);
  const numGridCells = geometry.numGridCells; // 16

  // Only an outside-grid handler, no grid cells covered at all.
  // Gap = 16 cells >= numValues(4), so should return empty.
  const outsideHandler = new SumHandlerModule.Sum(
    [numGridCells, numGridCells + 1], 5);
  const sumHandlers = [outsideHandler];

  const result = optimizer._fillInSumGap(sumHandlers, geometry, fullValueInfo(geometry));
  assert.deepEqual(result, []);
});

await runTest('_fillInSumGap: returns empty for only Var sums on a widened tiny grid', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(1, 1, 10, -1);
  const varCell = geometry.numGridCells;
  const varHandler = new SumHandlerModule.Sum([varCell], 0);
  const sumHandlers = [varHandler];

  const result = optimizer._fillInSumGap(sumHandlers, geometry, fullValueInfo(geometry));

  assert.deepEqual(result, []);
  assert.deepEqual(sumHandlers, [varHandler]);
});

await runTest('optimizer builds a Sum containing only a Var cell', async () => {
  const { SudokuParser } = await import('../../../js/sudoku_parser.js');
  const { SudokuBuilder } = await import('../../../js/solver/sudoku_builder.js');
  const input = '.Shape~1x1~0-9.Var~A~x~1.Sum~0~VA';

  assert.doesNotThrow(() => {
    const constraint = SudokuBuilder.resolveConstraint(SudokuParser.parseText(input));
    SudokuBuilder.build(constraint);
  });
});

await runTest('_fillInSumGap: mixed inside/outside handler is excluded', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(4);
  const numGridCells = geometry.numGridCells; // 16

  // Cover 13 grid cells with a clean handler.
  const gridCells = shapeAllCells(geometry).slice(0, 13);
  const gridSum = 38;
  const gridHandler = new SumHandlerModule.Sum(gridCells, gridSum);

  // A handler that has both grid and outside-grid cells should be excluded.
  const mixedHandler = new SumHandlerModule.Sum(
    [13, numGridCells], 7);

  const sumHandlers = [gridHandler, mixedHandler];

  const result = optimizer._fillInSumGap(sumHandlers, geometry, fullValueInfo(geometry));

  // Gap is 3 cells (16 - 13), which is < numValues(4), so a handler is created.
  assert.equal(result.length, 1);
  const newHandler = result[0];
  // The new handler should cover cells 13, 14, 15 (the 3 uncovered grid cells).
  assert.equal(newHandler.cells.length, 3);
  assert.ok(newHandler.cells.every(c => c < numGridCells));
  // Sum based only on gridHandler.
  const expectedSum = 4 * shapeMaxSum(geometry) - gridSum;
  assert.equal(newHandler.sum(), expectedSum);
});

// =============================================================================
// _makeInnieOutieSumHandlers tests
// =============================================================================

await runTest('_makeInnieOutieSumHandlers: works for square 9x9 grid', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  // Create sum handlers covering the first two rows completely.
  // Row 0: cells 0-8, Row 1: cells 9-17.
  const row0Cells = Array.from({ length: 9 }, (_, i) => i);
  const row1Cells = Array.from({ length: 9 }, (_, i) => i + 9);

  const sumHandler0 = new SumHandlerModule.Sum(row0Cells, 45);
  const sumHandler1 = new SumHandlerModule.Sum(row1Cells, 45);
  const sumHandlers = [sumHandler0, sumHandler1];

  const result = optimizer._makeInnieOutieSumHandlers(
    sumHandlers, CellGeometry.boxRegions(geometry), geometry);

  // Two full rows inside the top band leave row 2 (cells 18-26) with sum 45.
  const row2 = result.find(
    h => h.cells.length === 9 && h.cells[0] === 18 && h.cells[8] === 26);
  assert.ok(row2, 'expected derived handler for row 2');
  assert.equal(row2.sum(), 45);
});

await runTest('_makeInnieOutieSumHandlers: generates outie for cage crossing house boundary', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  // Create a cage that covers most of row 0 and one cell from row 1.
  // Row 0: cells 0-8, Row 1 first cell: 9.
  // Cage: cells 0-8 + cell 9 (10 cells total).
  const cageCells = [...Array.from({ length: 9 }, (_, i) => i), 9];
  const cageSum = 45 + 5; // Row sum + value at cell 9

  const sumHandlers = [new SumHandlerModule.Sum(cageCells, cageSum)];

  const result = optimizer._makeInnieOutieSumHandlers(sumHandlers, [], geometry);

  // Across rows 0 and 1 (total 90), removing the 10-cell cage leaves 10..17 = 40.
  assert.equal(result.length, 1);
  assert.deepEqual([...result[0].cells], [10, 11, 12, 13, 14, 15, 16, 17]);
  assert.equal(result[0].sum(), 40);
});

await runTest('_makeInnieOutieSumHandlers: computes correct sum delta for single row coverage', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  // Cover exactly one row.
  const row0Cells = Array.from({ length: 9 }, (_, i) => i);
  const sumHandlers = [new SumHandlerModule.Sum(row0Cells, 45)];

  const result = optimizer._makeInnieOutieSumHandlers(sumHandlers, [], geometry);

  // All generated handlers should have integer sums.
  for (const handler of result) {
    assert.ok(handler instanceof SumHandlerModule.Sum);
    assert.ok(Number.isInteger(handler.sum()), `Sum ${handler.sum()} should be integer`);
  }
});

await runTest('_makeInnieOutieSumHandlers: uses box regions when provided', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  // Box 0 plus one cell sticking into box 1 (cell 3).
  const box0PlusOutie = [0, 1, 2, 9, 10, 11, 18, 19, 20, 3];
  const sumHandlers = [new SumHandlerModule.Sum(box0PlusOutie, 50)];

  const resultWithBoxes = optimizer._makeInnieOutieSumHandlers(
    sumHandlers, CellGeometry.boxRegions(geometry), geometry);
  const resultWithoutBoxes = optimizer._makeInnieOutieSumHandlers(
    sumHandlers, [], geometry);

  assert.equal(resultWithoutBoxes.length, 0);
  const box1Rest = resultWithBoxes.find(
    h => h.cells.length === 8 && h.cells.includes(4) && !h.cells.includes(3));
  assert.ok(box1Rest, 'expected derived handler for remaining cells of box 1');
  assert.equal(box1Rest.sum(), 40);
});

await runTest('_makeInnieOutieSumHandlers: handles multiple non-overlapping cages', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  // Create multiple non-overlapping cages covering different rows.
  const row0Cells = Array.from({ length: 9 }, (_, i) => i);
  const row1Cells = Array.from({ length: 9 }, (_, i) => i + 9);
  const row2Cells = Array.from({ length: 9 }, (_, i) => i + 18);

  const sumHandlers = [
    new SumHandlerModule.Sum(row0Cells, 45),
    new SumHandlerModule.Sum(row1Cells, 45),
    new SumHandlerModule.Sum(row2Cells, 45),
  ];

  const result = optimizer._makeInnieOutieSumHandlers(sumHandlers, [], geometry);

  assert.ok(Array.isArray(result));
  // All handlers should be Sum instances with valid sums.
  for (const handler of result) {
    assert.ok(handler instanceof SumHandlerModule.Sum);
  }
});

await runTest('_makeInnieOutieSumHandlers: handles partial row coverage', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  // A single partial row leaves diff = 4 cells within row 0; no cross-house
  // handler is produced.
  const partialRow = [0, 1, 2, 3, 4]; // First 5 cells of row 0
  const sumHandlers = [new SumHandlerModule.Sum(partialRow, 15)];

  const result = optimizer._makeInnieOutieSumHandlers(sumHandlers, [], geometry);

  assert.deepEqual(result, []);
});

await runTest('_makeInnieOutieSumHandlers: works for 4x4 grid', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(4);

  // 4x4 grid: numValues=4, maxSum=10.
  const row0Cells = [0, 1, 2, 3];
  const sumHandlers = [new SumHandlerModule.Sum(row0Cells, 10)];

  const result = optimizer._makeInnieOutieSumHandlers(
    sumHandlers, CellGeometry.boxRegions(geometry), geometry);

  assert.ok(Array.isArray(result));
  for (const handler of result) {
    assert.ok(Number.isInteger(handler.sum()));
  }
});

await runTest('_makeInnieOutieSumHandlers: works for 6x6 grid', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(6);

  // 6x6 grid: numValues=6, maxSum=21.
  const row0Cells = [0, 1, 2, 3, 4, 5];
  const row1Cells = [6, 7, 8, 9, 10, 11];
  const sumHandlers = [
    new SumHandlerModule.Sum(row0Cells, 21),
    new SumHandlerModule.Sum(row1Cells, 21),
  ];

  const result = optimizer._makeInnieOutieSumHandlers(
    sumHandlers, CellGeometry.boxRegions(geometry), geometry);

  assert.ok(Array.isArray(result));
  for (const handler of result) {
    assert.ok(Number.isInteger(handler.sum()));
  }
});

await runTest('_makeInnieOutieSumHandlers: 4x6 grid only processes row regions', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(4, 6);

  // For 4x6: rows have 6 cells (houses), columns have 4 cells (not houses).
  // Cover row 0 plus cell 6 (row 1) so row 0+1 minus the cage yields [7..11].
  const cageCells = [0, 1, 2, 3, 4, 5, 6];
  const sumHandlers = [new SumHandlerModule.Sum(cageCells, 25)];

  const result = optimizer._makeInnieOutieSumHandlers(sumHandlers, [], geometry);

  assert.equal(result.length, 1);
  assert.deepEqual([...result[0].cells], [7, 8, 9, 10, 11]);
  assert.equal(result[0].sum(), 17);
});

await runTest('_makeInnieOutieSumHandlers: 6x4 grid only processes column regions', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(6, 4);

  // For 6x4: columns have 6 cells (houses), rows have 4 cells (not houses).
  // Cover col 0 plus cell 1 (col 1) so col 0+1 minus the cage yields [5,9,13,17,21].
  const cageCells = [0, 4, 8, 12, 16, 20, 1];
  const sumHandlers = [new SumHandlerModule.Sum(cageCells, 24)];

  const result = optimizer._makeInnieOutieSumHandlers(sumHandlers, [], geometry);

  assert.equal(result.length, 1);
  assert.deepEqual([...result[0].cells], [5, 9, 13, 17, 21]);
  assert.equal(result[0].sum(), 18);
});

await runTest('_makeInnieOutieSumHandlers: effective value info processes restricted rows', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(4, 4, 6);

  // Effective values {2,3,4,5}: count 4, fixed row sum 14.
  const row0Handler = new SumHandlerModule.Sum([0, 1, 2, 3], 14);
  const mixedHandler = new SumHandlerModule.Sum([4, 5, 6, 16], 18);
  const sumHandlers = [row0Handler, mixedHandler];

  const result = optimizer._makeInnieOutieSumHandlers(
    sumHandlers, [], geometry, 4, 14);

  const diffHandler = result.find(
    h => h.cells.length === 2 && h.cells.includes(7) && h.cells.includes(16));
  assert.ok(diffHandler,
    'should process 4-cell rows on a 4x4 grid with numValues=6');
  assert.equal(diffHandler.sum(), 4);
});

await runTest('_makeInnieOutieSumHandlers: empty sum handlers returns empty', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  const result = optimizer._makeInnieOutieSumHandlers([], [], geometry);

  assert.deepEqual(result, []);
});

await runTest('_makeInnieOutieSumHandlers: sum calculation uses correct house sum', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(4, 6);

  // Create sum handlers that leave exactly one cell uncovered in the first row.
  // Row 0: cells 0-5 (6 cells, sum=21).
  // If we cover cells 0-4 with sum=15, the outie cell 5 should have inferred sum=6.

  const partialRowCells = [0, 1, 2, 3, 4];
  const sumHandler = new SumHandlerModule.Sum(partialRowCells, 15);
  const sumHandlers = [sumHandler];

  const result = optimizer._makeInnieOutieSumHandlers(sumHandlers, [], geometry);

  // Check that any generated handlers have reasonable sums.
  for (const handler of result) {
    assert.ok(handler instanceof SumHandlerModule.Sum);
    // Sum should be a reasonable integer.
    assert.ok(Number.isInteger(handler.sum()));
  }
});

await runTest('_makeInnieOutieSumHandlers: handler entirely outside grid produces no results', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(4);

  // All cells outside the grid: no overlap with any row/column region.
  const outsideHandler = new SumHandlerModule.Sum([16, 17, 18, 19], 20);
  const sumHandlers = [outsideHandler];

  const result = optimizer._makeInnieOutieSumHandlers(sumHandlers, [], geometry);
  assert.deepEqual(result, []);
});

await runTest('_makeInnieOutieSumHandlers: mixed handler produces correct constraint', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(4); // 4x4, numValues=4, maxSum=10

  // Full row 0 handler + a mixed handler (3 cells in row 1 + 1 outside grid).
  const gridHandler = new SumHandlerModule.Sum([0, 1, 2, 3], 10);
  const mixedHandler = new SumHandlerModule.Sum([4, 5, 6, 16], 15);
  const sumHandlers = [gridHandler, mixedHandler];

  const result = optimizer._makeInnieOutieSumHandlers(sumHandlers, [], geometry);

  // After 2 rows, pieces region = {0-6, 16}, super region = {0-7}.
  // diffA = {7}, diffB = {16}, sumDelta = -20 + 25 = 5.
  // Constraint: cell_16 - cell_7 = 5, which is algebraically correct:
  //   rows sum = 20, pieces sum = 25, so cell_16 - cell_7 = 5.
  assert.ok(result.length > 0);
  for (const h of result) {
    assert.ok(h instanceof SumHandlerModule.Sum);
    assert.ok(Number.isInteger(h.sum()));
  }

  // Find the handler for the {7, 16} diff.
  const diffHandler = result.find(
    h => h.cells.length === 2
      && h.cells.includes(7) && h.cells.includes(16));
  assert.ok(diffHandler, 'expected {7, 16} diff handler');
  // |sumDelta| = 5 regardless of sign convention.
  assert.equal(Math.abs(diffHandler.sum()), 5);
});

// =============================================================================
// _makeHiddenCageHandlers tests
// =============================================================================

await runTest('_makeHiddenCageHandlers: PerfectAllDifferent creates complement handler with region sum', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);
  const cellExclusions = createExclusions(geometry.numGridCells);

  const valueMask = 0b1111; // {1,2,3,4} => total 10
  const padHandler = new HandlerModule.PerfectAllDifferent([0, 1, 2, 3], valueMask);
  const sumHandler = new SumHandlerModule.Sum([0, 1], 3);
  const handlerSet = new HandlerSet(
    [padHandler, sumHandler], geometry.numGridCells);

  const result = optimizer._makeHiddenCageHandlers(
    handlerSet, [sumHandler], cellExclusions, geometry);

  assert.equal(result.length, 1);
  assert.ok(result[0] instanceof SumHandlerModule.Sum);
  assert.deepEqual([...result[0].cells], [2, 3]);
  assert.equal(result[0].sum(), 7);
});

await runTest('_makeHiddenCageHandlers: PerfectAllDifferent outie uses region sum', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);
  const cellExclusions = createExclusions(geometry.numGridCells);

  const padHandler = new HandlerModule.PerfectAllDifferent(
    [0, 1, 2, 3], 0b1111); // {1,2,3,4} => total 10
  const sumHandler = new SumHandlerModule.Sum([0, 1, 4], 6);
  const handlerSet = new HandlerSet(
    [padHandler, sumHandler], geometry.numGridCells);

  const result = optimizer._makeHiddenCageHandlers(
    handlerSet, [sumHandler], cellExclusions, geometry);

  assert.equal(result.length, 1);
  assert.ok(result[0] instanceof SumHandlerModule.Sum);
  assert.deepEqual([...result[0].cells], [2, 3, 4]);
  assert.equal(result[0].sum(), 4);
  assert.deepEqual(result[0].coefficients(), [1, 1, -1]);
});

// =============================================================================
// _linkSumsToHouses tests
// =============================================================================

await runTest('_linkSumsToHouses: sets complement from grid-house sized PerfectAllDifferent', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  const houseCells = Array.from({ length: 9 }, (_, i) => i);
  const sumCells = [0, 1, 2];
  const houseHandler = new HandlerModule.PerfectAllDifferent(
    houseCells, shapeAllValuesMask(geometry));
  const sumHandler = new SumHandlerModule.Sum(sumCells, 6);

  const handlerSet = new HandlerSet(
    [houseHandler, sumHandler], geometry.numGridCells);

  optimizer._linkSumsToHouses(handlerSet, geometry);

  // The sum handler should have a containing house link for the remaining region cells.
  assert.equal(sumHandler._houseLinks.length, 1);
  assert.deepEqual([...sumHandler._houseLinks[0].houseMinusCage], [3, 4, 5, 6, 7, 8]);
  assert.equal(sumHandler._houseLinks[0].cageMinusHouse.length, 0);
  assert.equal(sumHandler._houseLinks[0].valueMask, houseHandler.valueMask());
});

await runTest('_linkSumsToHouses: sets complement from PerfectAllDifferent', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  // A 4-cell PerfectAllDifferent with valueMask={1,2,3,4} (0b1111).
  const padCells = [0, 1, 2, 3];
  const valueMask = 0b1111;
  const padHandler = new HandlerModule.PerfectAllDifferent(padCells, valueMask);

  // A 2-cell Sum fully contained within the PerfectAllDifferent.
  const sumCells = [0, 1];
  const sumHandler = new SumHandlerModule.Sum(sumCells, 3);

  const handlerSet = new HandlerSet(
    [padHandler, sumHandler], geometry.numGridCells);

  optimizer._linkSumsToHouses(handlerSet, geometry);

  assert.equal(sumHandler._houseLinks.length, 1);
  assert.deepEqual([...sumHandler._houseLinks[0].houseMinusCage], [2, 3]);
  assert.equal(sumHandler._houseLinks[0].cageMinusHouse.length, 0);
  assert.equal(sumHandler._houseLinks[0].valueMask, valueMask);
});

await runTest('_linkSumsToHouses: prefers smallest containing handler', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  // A 9-cell region and a 4-cell PerfectAllDifferent both contain the sum.
  const houseCells = Array.from({ length: 9 }, (_, i) => i);
  const padCells = [0, 1, 2, 3];
  const valueMask = 0b1111;
  const houseHandler = new HandlerModule.PerfectAllDifferent(
    houseCells, shapeAllValuesMask(geometry));
  const padHandler = new HandlerModule.PerfectAllDifferent(padCells, valueMask);

  const sumCells = [0, 1];
  const sumHandler = new SumHandlerModule.Sum(sumCells, 3);

  const handlerSet = new HandlerSet(
    [houseHandler, padHandler, sumHandler], geometry.numGridCells);

  optimizer._linkSumsToHouses(handlerSet, geometry);

  // Should pick the 4-cell PAD, not the 9-cell region.
  assert.equal(sumHandler._houseLinks.length, 1);
  assert.deepEqual([...sumHandler._houseLinks[0].houseMinusCage], [2, 3]);
  assert.equal(sumHandler._houseLinks[0].cageMinusHouse.length, 0);
  assert.equal(sumHandler._houseLinks[0].valueMask, valueMask);
});

await runTest('_linkSumsToHouses: no match when sum not contained', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  const houseCells = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  const houseHandler = new HandlerModule.PerfectAllDifferent(
    houseCells, shapeAllValuesMask(geometry));

  // Sum has a cell (9) outside the region.
  const sumCells = [0, 1, 9];
  const sumHandler = new SumHandlerModule.Sum(sumCells, 10);

  const handlerSet = new HandlerSet(
    [houseHandler, sumHandler], geometry.numGridCells);

  optimizer._linkSumsToHouses(handlerSet, geometry);

  // Partial overlap [0, 1] creates a partial link, but no containing link (empty cageMinusHouse).
  assert.equal(sumHandler._houseLinks.every(l => l.cageMinusHouse.length > 0), true);
});

await runTest('_fillInSumGap: skips grids without a full-house axis and uses effectiveValueInfo', async () => {
  const { SudokuParser } = await import('../../../js/sudoku_parser.js');
  const { SudokuBuilder } = await import('../../../js/solver/sudoku_builder.js');
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });

  // 2x2 grid with 3 values: neither axis has length 3, so grid total is not fixed.
  {
    const geometry = CellGeometry.fromGridSize(2, 2, 3);
    const sumHandlers = [new SumHandlerModule.Sum([0, 1, 2], 4)];
    assert.deepEqual(optimizer._fillInSumGap(sumHandlers, geometry, fullValueInfo(geometry)), []);
    assert.equal(sumHandlers.length, 1);
  }

  // 2x3 grid with 3 values (and 0-based offset): rows are full houses (numCols === 3).
  {
    const geometry = CellGeometry.fromGridSize(2, 3, 3, -1);
    const sumHandlers = [new SumHandlerModule.Sum([0, 1, 2, 3, 4], 5)];
    const added = optimizer._fillInSumGap(sumHandlers, geometry, fullValueInfo(geometry));
    assert.equal(added.length, 1);
    assert.deepEqual([...added[0].cells], [5]);
    // Two rows of {0,1,2} sum to 6, leaving 6 - 5 = 1.
    assert.equal(added[0].sum(), 1);
  }

  // 3x3 grid with 4 values restricted by effectiveValueInfo to 3 digits {1,2,3}:
  // rows/cols become full houses with total 3 * 6 = 18.
  {
    const geometry = CellGeometry.fromGridSize(3, 3, 4);
    const sumHandlers = [new SumHandlerModule.Sum([0, 1, 2, 3, 4, 5, 6], 15)];
    const added = optimizer._fillInSumGap(sumHandlers, geometry, { count: 3, sum: 6, mask: 0b0111 });
    assert.equal(added.length, 1);
    assert.deepEqual([...added[0].cells], [7, 8]);
    assert.equal(added[0].sum(), 3);
  }

  // End-to-end regressions from C02.
  const build = (text) => SudokuBuilder.build(SudokuParser.parseText(text));
  assert.equal(build('.Shape~2x2~3.NoBoxes.Sum~4~R1C1~R1C2~R2C1').countSolutions(), 2);
  assert.equal(build('.Shape~2x2~0-2.NoBoxes.Sum~1~R1C1~R1C2~R2C1').countSolutions(), 2);
  assert.equal(build('.Shape~3x3~4.NoBoxes.Sum~14~R1C3~R2C2~R2C3~R1C2~R3C2~R3C1').countSolutions(), 160);
});

await runTest('_replaceSizeSpecificSumHandlers: rejects out-of-range 1-cell sums without shift aliasing', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });

  const checkSingleCellSum = (geometry, sum, coeff, expectFalse) => {
    const handler = new SumHandlerModule.Sum([0], sum, [coeff]);
    const handlerSet = new HandlerSet([handler], geometry.numGridCells);
    const cellExclusions = createCellExclusions(geometry);
    optimizer._replaceSizeSpecificSumHandlers(handlerSet, cellExclusions, geometry);

    const expectedType = expectFalse ? HandlerModule.False : HandlerModule.GivenCandidates;
    assert.equal(
      handlerSet.getAllofType(expectedType).length,
      1,
      `sum=${sum} coeff=${coeff} offset=${geometry.valueOffset}`,
    );
  };

  const g1to4 = CellGeometry.fromGridSize(4);
  checkSingleCellSum(g1to4, 1, 1, false);
  checkSingleCellSum(g1to4, 4, 1, false);
  checkSingleCellSum(g1to4, 0, 1, true);
  checkSingleCellSum(g1to4, -31, 1, true);
  checkSingleCellSum(g1to4, 5, 1, true);
  checkSingleCellSum(g1to4, 32, 1, true);
  checkSingleCellSum(g1to4, 33, 1, true);
  checkSingleCellSum(g1to4, 65, 1, true);
  checkSingleCellSum(g1to4, 3, 2, true);
  checkSingleCellSum(g1to4, 66, 2, true);

  const g0to3 = CellGeometry.fromGridSize(4, 4, 4, -1);
  checkSingleCellSum(g0to3, 0, 1, false);
  checkSingleCellSum(g0to3, 3, 1, false);
  checkSingleCellSum(g0to3, -1, 1, true);
  checkSingleCellSum(g0to3, 4, 1, true);
  checkSingleCellSum(g0to3, 32, 1, true);
  checkSingleCellSum(g0to3, -32, 1, true);
});

await runTest('_makeCombinedSumHandlers: prefilters short sums and preserves eligible merges', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);
  const cellExclusions = createExclusions(geometry.numGridCells);

  // Two 6-cell groups across rows 0-1 in the same 6 columns: mutually exclusive
  // within each row and across matching columns (6 exclusion edges >= MIN_OVERLAP_COUNT).
  const row0Six = [0, 1, 2, 3, 4, 5];
  const row1Six = [9, 10, 11, 12, 13, 14];
  for (const row of [row0Six, row1Six]) {
    for (let i = 0; i < row.length; i++) {
      for (let j = i + 1; j < row.length; j++) {
        cellExclusions.addMutualExclusion(row[i], row[j]);
      }
    }
  }
  for (let i = 0; i < 6; i++) {
    cellExclusions.addMutualExclusion(row0Six[i], row1Six[i]);
  }
  const row0Five = [0, 1, 2, 3, 4];
  const row1Five = [9, 10, 11, 12, 13];

  // 5+5 and 5+6 are below the 6-cell boundary and must not merge.
  assert.deepEqual(
    optimizer._makeCombinedSumHandlers([
      new SumHandlerModule.Sum(row0Five, 15),
      new SumHandlerModule.Sum(row1Five, 15),
    ], cellExclusions, geometry),
    [],
  );
  assert.deepEqual(
    optimizer._makeCombinedSumHandlers([
      new SumHandlerModule.Sum(row0Five, 15),
      new SumHandlerModule.Sum(row1Six, 21),
    ], cellExclusions, geometry),
    [],
  );

  // Duplicate 6-cell sums must not merge with themselves.
  assert.deepEqual(
    optimizer._makeCombinedSumHandlers([
      new SumHandlerModule.Sum(row0Six, 21),
      new SumHandlerModule.Sum([...row0Six].reverse(), 21),
    ], cellExclusions, geometry),
    [],
  );

  // Two eligible 6-cell sums merge into a 12-cell sum; adding unrelated short
  // sums must produce the exact same result.
  const h1 = new SumHandlerModule.Sum(row0Six, 21);
  const h2 = new SumHandlerModule.Sum(row1Six, 21);
  const merged = optimizer._makeCombinedSumHandlers([h1, h2], cellExclusions, geometry);
  assert.equal(merged.length, 1);
  assert.deepEqual([...merged[0].cells], [...row0Six, ...row1Six]);
  assert.equal(merged[0].sum(), 42);

  const mergedWithShort = optimizer._makeCombinedSumHandlers([
    new SumHandlerModule.Sum([20, 21], 5),
    h1,
    new SumHandlerModule.Sum([30, 31, 32, 33, 34], 15),
    h2,
  ], cellExclusions, geometry);
  assert.equal(mergedWithShort.length, 1);
  assert.deepEqual([...mergedWithShort[0].cells], [...merged[0].cells]);
  assert.equal(mergedWithShort[0].sum(), merged[0].sum());
});

await runTest('complete-cancellation checks emit False on mismatched totals', async () => {
  const { SudokuParser } = await import('../../../js/sudoku_parser.js');
  const { SudokuBuilder } = await import('../../../js/solver/sudoku_builder.js');

  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const g4 = CellGeometry.fromGridSize(4);
  const fullValueInfo = (g) => {
    let sum = 0;
    for (let v = 1; v <= g.numValues; v++) sum += v + g.valueOffset;
    return { count: g.numValues, sum, mask: (1 << g.numValues) - 1 };
  };

  // 1. _fillInSumGap: full disjoint cover with matching vs mismatched grid total.
  {
    const matching = [
      new SumHandlerModule.Sum([0, 1, 2, 3, 4, 5, 6, 7], 20),
      new SumHandlerModule.Sum([8, 9, 10, 11, 12, 13, 14, 15], 20),
    ];
    assert.deepEqual(optimizer._fillInSumGap(matching, g4, fullValueInfo(g4)), []);

    const mismatched = [
      new SumHandlerModule.Sum([0, 1, 2, 3, 4, 5, 6, 7], 21),
      new SumHandlerModule.Sum([8, 9, 10, 11, 12, 13, 14, 15], 20),
    ];
    const added = optimizer._fillInSumGap(mismatched, g4, fullValueInfo(g4));
    assert.equal(added.length, 1);
    assert.ok(added[0] instanceof HandlerModule.False);

    // 0-based 4x4 grid has house sum 0+1+2+3 = 6, grid total = 24.
    const g4Zero = CellGeometry.fromGridSize(4, 4, 4, -1);
    const zeroMatch = [
      new SumHandlerModule.Sum([0, 1, 2, 3, 4, 5, 6, 7], 12),
      new SumHandlerModule.Sum([8, 9, 10, 11, 12, 13, 14, 15], 12),
    ];
    assert.deepEqual(optimizer._fillInSumGap(zeroMatch, g4Zero, fullValueInfo(g4Zero)), []);

    const zeroMismatch = [
      new SumHandlerModule.Sum([0, 1, 2, 3, 4, 5, 6, 7], 13),
      new SumHandlerModule.Sum([8, 9, 10, 11, 12, 13, 14, 15], 12),
    ];
    const zeroAdded = optimizer._fillInSumGap(zeroMismatch, g4Zero, fullValueInfo(g4Zero));
    assert.equal(zeroAdded.length, 1);
    assert.ok(zeroAdded[0] instanceof HandlerModule.False);
  }

  // 2. _addSumIntersectionHandler: region exactly cancelled by sums.
  {
    const cellExclusions = createExclusions(g4.numGridCells);
    const row0 = [0, 1, 2, 3];
    const houseHandler = new HandlerModule.PerfectAllDifferent(row0, shapeAllValuesMask(g4));
    const houseRegion = fixedSumRegion(houseHandler, 10);

    const matching = [
      new SumHandlerModule.Sum([0, 1], 4),
      new SumHandlerModule.Sum([2, 3], 6),
    ];
    assert.equal(
      optimizer._addSumIntersectionHandler(houseRegion, matching, [], [], cellExclusions, g4),
      null,
    );

    const mismatched = [
      new SumHandlerModule.Sum([0, 1], 5),
      new SumHandlerModule.Sum([2, 3], 6),
    ];
    const result = optimizer._addSumIntersectionHandler(
      houseRegion, mismatched, [], [], cellExclusions, g4);
    assert.ok(result instanceof HandlerModule.False);
    assert.deepEqual([...result.cells], row0);
  }

  // 3. _makeInnieOutieSumHandlers: prefix of houses exactly covered by cages.
  {
    const boxRegions = CellGeometry.boxRegions(g4);
    // Two 4-cell cages crossing rows 0-1 cover rows 0-1 (total 20) with no single
    // row covered individually; mismatching total 21 must emit False.
    const matching = [
      new SumHandlerModule.Sum([0, 1, 4, 5], 10),
      new SumHandlerModule.Sum([2, 3, 6, 7], 10),
    ];
    assert.equal(
      optimizer._makeInnieOutieSumHandlers(matching, boxRegions, g4)
        .filter(h => h instanceof HandlerModule.False).length,
      0,
    );

    const mismatched = [
      new SumHandlerModule.Sum([0, 1, 4, 5], 11),
      new SumHandlerModule.Sum([2, 3, 6, 7], 10),
    ];
    const falseHandlers = optimizer._makeInnieOutieSumHandlers(mismatched, boxRegions, g4)
      .filter(h => h instanceof HandlerModule.False);
    assert.ok(falseHandlers.length >= 1);
    assert.deepEqual([...falseHandlers[0].cells], [0, 1, 2, 3, 4, 5, 6, 7]);
  }

  // 4. End-to-end: unbalanced grid total and balanced local-prefix mismatch
  // both fail during setup with 0 guesses, while valid/non-house controls pass.
  const solveStats = (text) => {
    const solver = SudokuBuilder.build(SudokuParser.parseText(text));
    const count = solver.countSolutions(1);
    return { count, guesses: solver._internalSolver.counters.guesses };
  };

  // Unbalanced full partition (total 41 instead of 40) on 4x4.
  assert.deepEqual(
    solveStats('.Shape~4x4'
      + '.Cage~5~R1C1~R1C2.Cage~6~R1C3~R1C4'
      + '.Cage~5~R2C1~R2C2.Cage~5~R2C3~R2C4'
      + '.Cage~5~R3C1~R3C2.Cage~5~R3C3~R3C4'
      + '.Cage~5~R4C1~R4C2.Cage~5~R4C3~R4C4'),
    { count: 0, guesses: 0 },
  );

  // Balanced grid total (40) but rows 1-2 cages sum to 21 and rows 3-4 to 19
  // (using 2x2 cages so no single row is covered alone).
  assert.deepEqual(
    solveStats('.Shape~4x4.NoBoxes'
      + '.Cage~11~R1C1~R1C2~R2C1~R2C2.Cage~10~R1C3~R1C4~R2C3~R2C4'
      + '.Cage~9~R3C1~R3C2~R4C1~R4C2.Cage~10~R3C3~R3C4~R4C3~R4C4'),
    { count: 0, guesses: 0 },
  );

  // Positive controls: raw grid (no house totals), zero-target cage (distinct
  // only), and 0-based valid full partition.
  assert.ok(
    solveStats('.Shape~4x4~4~Raw.Cage~3~R1C1~R1C2.Cage~3~R1C3~R1C4').count > 0);
  assert.ok(
    solveStats('.Shape~4x4.Cage~0~R1C1~R1C2.Cage~5~R1C3~R1C4').count > 0);
  assert.ok(
    solveStats('.Shape~4x4~0-3'
      + '.Cage~3~R1C1~R1C2.Cage~3~R1C3~R1C4'
      + '.Cage~3~R2C1~R2C2.Cage~3~R2C3~R2C4'
      + '.Cage~3~R3C1~R3C2.Cage~3~R3C3~R3C4'
      + '.Cage~3~R4C1~R4C2.Cage~3~R4C3~R4C4').count > 0);
});

await runTest('_makeCanceledSumHandlers: derives short equations with clean invariants', () => {
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const geometry = CellGeometry.fromGridSize(9);

  // 1. Cancellation (4+2 -> 4) orients emitted Sum with posCount >= negCount.
  {
    const h1 = new SumHandlerModule.Sum([8, 17, 26, 35], 24);
    const h2 = new SumHandlerModule.Sum([7, 8], 6);
    const handlerSet = new HandlerSet([h1, h2], geometry.numGridCells);

    const derived = optimizer._makeCanceledSumHandlers(handlerSet, geometry);
    assert.equal(derived.length, 1);
    assert.ok(derived[0] instanceof SumHandlerModule.Sum);
    // Oriented positively: R2C9 + R3C9 + R4C9 - R1C8 = 18.
    assert.deepEqual([...derived[0].cells], [7, 17, 26, 35]);
    assert.deepEqual(derived[0].coefficients(), [-1, 1, 1, 1]);
    assert.equal(derived[0].sum(), 18);
  }

  // 2. Non-growing invariant: two 3-cell arrows sharing 1 hub cell (3+3 -> 4)
  // must NOT emit a redundant 4-cell sum.
  {
    const a1 = new SumHandlerModule.Sum([0, 1, 2], 0, [1, 1, -1]);
    const a2 = new SumHandlerModule.Sum([2, 3, 4], 0, [-1, 1, 1]);
    const handlerSet = new HandlerSet([a1, a2], geometry.numGridCells);

    assert.deepEqual(optimizer._makeCanceledSumHandlers(handlerSet, geometry), []);
  }

  // 3. Derived 4-cell sum containing a known 2-cell pair reduces to the
  // complementary 2-cell sum; derived 3-cell sum reduces to a 1-cell sum.
  {
    // A+B+E+F = 18, E+F-C-D = 2 => A+B+C+D = 16; with known A+B = 7 => C+D = 9.
    const eq1 = new SumHandlerModule.Sum([0, 1, 4, 5], 18);
    const eq2 = new SumHandlerModule.Sum([4, 5, 2, 3], 2, [1, 1, -1, -1]);
    const pair = new SumHandlerModule.Sum([0, 1], 7);
    const handlerSet = new HandlerSet([eq1, eq2, pair], geometry.numGridCells);

    const derived = optimizer._makeCanceledSumHandlers(handlerSet, geometry);
    const cd = derived.find(
      h => h instanceof SumHandlerModule.Sum && h.cells.length === 2
        && h.cells[0] === 2 && h.cells[1] === 3);
    assert.ok(cd, 'expected complementary 2-cell sum C+D=9');
    assert.equal(cd.sum(), 9);
    assert.equal(
      derived.find(h => h instanceof SumHandlerModule.Sum && h.cells.length === 4),
      undefined,
    );
  }
  {
    // A+B+D+E = 15, C-D-E = -3 => A+B+C = 12; with known A+B = 7 => C = 5.
    const eq1 = new SumHandlerModule.Sum([0, 1, 3, 4], 15);
    const eq2 = new SumHandlerModule.Sum([2, 3, 4], -3, [1, -1, -1]);
    const pair = new SumHandlerModule.Sum([0, 1], 7);
    const handlerSet = new HandlerSet([eq1, eq2, pair], geometry.numGridCells);

    const derived = optimizer._makeCanceledSumHandlers(handlerSet, geometry);
    const single = derived.find(
      h => h instanceof SumHandlerModule.Sum && h.cells.length === 1 && h.cells[0] === 2);
    assert.ok(single, 'expected 3-cell sum to reduce against known pair to C=5');
    assert.equal(single.sum(), 5);
  }

  // 4. Contradiction detection: colliding canonical sums emit False immediately.
  {
    const eq1 = new SumHandlerModule.Sum([0, 1, 2], 10);
    const eq2 = new SumHandlerModule.Sum([1, 2], 6); // cell 0 = 4
    const eq3 = new SumHandlerModule.Sum([0, 3], 10);
    const eq4 = new SumHandlerModule.Sum([3], 5);    // cell 0 = 5
    const handlerSet = new HandlerSet([eq1, eq2, eq3, eq4], geometry.numGridCells);
    const derived = optimizer._makeCanceledSumHandlers(handlerSet, geometry);
    assert.equal(derived.length, 1);
    assert.ok(derived[0] instanceof HandlerModule.False);
  }

  // 5. PerfectAllDifferent cancels with even a single Sum handler.
  {
    const pad = new HandlerModule.PerfectAllDifferent([0, 1, 2, 3], 0b1111); // sum = 10
    const s1 = new SumHandlerModule.Sum([0, 1], 3);
    const handlerSet = new HandlerSet([pad, s1], geometry.numGridCells);
    const derived = optimizer._makeCanceledSumHandlers(handlerSet, geometry);
    assert.equal(derived.length, 1);
    assert.ok(derived[0] instanceof SumHandlerModule.Sum);
    assert.deepEqual([...derived[0].cells], [2, 3]);
    assert.equal(derived[0].sum(), 7);
  }

  // 6. 0-based alphabet emits canonical 1-cell Sum([0], 0) cleanly.
  {
    const g4Zero = CellGeometry.fromGridSize(4, 4, 4, -1);
    const eq1 = new SumHandlerModule.Sum([0, 1, 2], 3);
    const eq2 = new SumHandlerModule.Sum([1, 2], 3);
    const handlerSet = new HandlerSet([eq1, eq2], g4Zero.numGridCells);
    const derived = optimizer._makeCanceledSumHandlers(handlerSet, g4Zero);
    assert.equal(derived.length, 1);
    assert.ok(derived[0] instanceof SumHandlerModule.Sum);
    assert.deepEqual([...derived[0].cells], [0]);
    assert.equal(derived[0].sum(), 0);
  }
});

logSuiteComplete('optimizer/sum_optimization');
