import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';

ensureGlobalEnvironment();

const { CellGeometry } = await import('../../js/cell_geometry.js');
const { SudokuConstraintBase, SudokuConstraint } = await import('../../js/sudoku_constraint.js');
const { SudokuBuilder } = await import('../../js/solver/sudoku_builder.js');

await runTest('worker definitions rebuild the same ordered constraints without mutating inputs', () => {
  const C = SudokuConstraint;
  const and = new C.And([new C.Given('R1C1', 1)]);
  // The live children are authoritative even if args still refers to an old array.
  and.constraints = [new C.Given('R1C1', 1, 2), new C.Given('R1C1', 2, 3)];
  const constraint = new C.Container([
    new C.Shape('4x4'), new C.Var('A', 'extra . ~ cells', 2),
    new C.Or([and, new C.Given('R1C1', 3)]),
    new C.Replicate([new C.Thermo('R1C1', 'R1C2')], 'B', 'R2C1'),
    new C.EqualSum(['R1C1', 'VA1'], ['R1C2', 'VA2']),
    new C.Sum('0_=_1_-1', 'VA1', 'VA2'),
    new C.Regex('[12]', 'R1C1'), new C.Regex('[23]', 'R1C1'),
  ]);
  const before = structuredClone(constraint);
  const expected = SudokuBuilder.resolveConstraint(before);
  const raw = constraint.toWorkerData();
  assert.deepEqual(SudokuBuilder.resolveConstraint(structuredClone(raw)), expected);
  assert.deepEqual(structuredClone(constraint), before);
  assert.equal(constraint.constraints[2].constraints[0], and);
});

await runTest('RegionSize rejects excess constructor arguments', () => {
  assert.throws(
    () => new SudokuConstraint.RegionSize(2, 3),
    /RegionSize accepts one argument: the region cell count; got 2/);
});

await runTest('value lists accept arrays and reject non-integers', () => {
  // A non-integer used to reach the builder as NaN and match nothing, so
  // ContainAtLeast('2,2', ...) accepted every grid.
  const make = [
    (v) => new SudokuConstraint.ContainAtLeast(v, 'R1C1', 'R1C2'),
    (v) => new SudokuConstraint.ContainExact(v, 'R1C1', 'R1C2'),
    (v) => new SudokuConstraint.ConnectedValues('', v),
  ];
  for (const fn of make) {
    assert.throws(() => fn('2,2'), /must be integers/);
    assert.equal(fn('2_2').values, '2_2');
    assert.equal(fn(3).values, '3');
    assert.equal(fn([1, 2]).values, '1_2');
    assert.throws(() => fn(''), /must be integers/);
    assert.throws(() => fn('1_x'), /must be integers/);
    assert.throws(() => fn([[1], 2]), /flat value set/);
  }
});

// ============================================================================
// Region generation
// ============================================================================

await runTest('rowRegions returns correct number of regions', () => {
  const geometry = CellGeometry.fromGridSize(9);
  const regions = SudokuConstraintBase.rowRegions(geometry);
  assert.equal(regions.length, 9);
  for (const region of regions) {
    assert.equal(region.length, 9);
  }
});

await runTest('rowRegions contains correct cells', () => {
  const geometry = CellGeometry.fromGridSize(9);
  const regions = SudokuConstraintBase.rowRegions(geometry);
  // First row should be cells 0-8
  assert.deepEqual(regions[0], [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  // Second row should be cells 9-17
  assert.deepEqual(regions[1], [9, 10, 11, 12, 13, 14, 15, 16, 17]);
});

await runTest('colRegions returns correct number of regions', () => {
  const geometry = CellGeometry.fromGridSize(9);
  const regions = SudokuConstraintBase.colRegions(geometry);
  assert.equal(regions.length, 9);
  for (const region of regions) {
    assert.equal(region.length, 9);
  }
});

await runTest('colRegions contains correct cells', () => {
  const geometry = CellGeometry.fromGridSize(9);
  const regions = SudokuConstraintBase.colRegions(geometry);
  // First column should be cells 0, 9, 18, ...
  assert.deepEqual(regions[0], [0, 9, 18, 27, 36, 45, 54, 63, 72]);
  // Second column should be cells 1, 10, 19, ...
  assert.deepEqual(regions[1], [1, 10, 19, 28, 37, 46, 55, 64, 73]);
});

await runTest('boxRegions returns correct number of regions', () => {
  const geometry = CellGeometry.fromGridSize(9);
  const regions = SudokuConstraintBase.boxRegions(geometry);
  assert.equal(regions.length, 9);
  for (const region of regions) {
    assert.equal(region.length, 9);
  }
});

await runTest('boxRegions contains correct cells for 9x9', () => {
  const geometry = CellGeometry.fromGridSize(9);
  const regions = SudokuConstraintBase.boxRegions(geometry);
  // First box (top-left) should contain cells in rows 0-2, cols 0-2
  assert.deepEqual(regions[0].sort((a, b) => a - b), [0, 1, 2, 9, 10, 11, 18, 19, 20]);
});

await runTest('boxRegions works for 6x6', () => {
  const geometry = CellGeometry.fromGridSize(6);
  const regions = SudokuConstraintBase.boxRegions(geometry);
  assert.equal(regions.length, 6);
  for (const region of regions) {
    assert.equal(region.length, 6);
  }
  // First box is 2 rows x 3 cols for 6x6
  assert.deepEqual(regions[0].sort((a, b) => a - b), [0, 1, 2, 6, 7, 8]);
});

await runTest('ChaosArrow getCells includes control and maps chaos cells', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);

  const constraint = new SudokuConstraint.ChaosArrow('R2C1', 0, ['CC6', 'CC16']);

  assert.deepEqual(constraint.getCells(geometry), ['R2C1', 'R2C2', 'R4C4', 'CC6', 'CC16']);
});

await runTest('ChaosArrow allows var control cells with explicit arms', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([
    new SudokuConstraint.ChaosConstruction(),
    new SudokuConstraint.Var('X', 'Control', 1),
  ]);

  assert.equal(
    SudokuConstraint.ChaosArrow.VALIDATE_CELLS_FN(['VX', 'CC6', 'CC16'], geometry), true);
});

await runTest('ChaosArrow maps grouped chaos arms for display', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);

  const constraint = new SudokuConstraint.ChaosArrow(
    'R2C1', 0, ['CC6', 'CC10'], ['CC6', 'CC7', 'CC8']);

  assert.deepEqual(constraint.arms, [['CC6', 'CC10'], ['CC6', 'CC7', 'CC8']]);
  assert.deepEqual(constraint.getCells(geometry), [
    'R2C1', 'R2C2', 'R3C2', 'R2C2', 'R2C3', 'R2C4',
    'CC6', 'CC10', 'CC6', 'CC7', 'CC8']);
});

await runTest('ChaosArrow is not defined without the CC cells', () => {
  const geometry = CellGeometry.fromGridSize(4);
  const constraint = new SudokuConstraint.ChaosArrow('R2C2');

  // Only the control cell can be resolved, so it is all getCells reports.
  assert.deepEqual(constraint.getCells(geometry), ['R2C2']);
  assert.equal(constraint.isDefinedFor(geometry), false);

  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
  assert.equal(constraint.isDefinedFor(geometry), true);
});

await runTest('ChaosArrow expands control-only arrows orthogonally', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);

  const constraint = new SudokuConstraint.ChaosArrow('R2C2');

  assert.deepEqual(constraint.expandedArms(geometry), [
    ['CC6', 'CC5'],
    ['CC6', 'CC7', 'CC8'],
    ['CC6', 'CC2'],
    ['CC6', 'CC10', 'CC14'],
  ]);
});

await runTest('ChaosCount getCells includes control and maps chaos cells', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);

  const constraint = new SudokuConstraint.ChaosCount('R2C1', 0, 'CC6', 'CC16');

  assert.deepEqual(constraint.getCells(geometry), ['R2C1', 'R2C2', 'R4C4', 'CC6', 'CC16']);
});

await runTest('ChaosCount allows var control cells', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([
    new SudokuConstraint.ChaosConstruction(),
    new SudokuConstraint.Var('X', 'Control', 1),
  ]);

  assert.equal(
    SudokuConstraint.ChaosCount.VALIDATE_CELLS_FN(['VX', 'CC6', 'CC16'], geometry), true);
});

await runTest('ChaosCount is not defined without the CC cells', () => {
  const geometry = CellGeometry.fromGridSize(4);
  const constraint = new SudokuConstraint.ChaosCount('R2C2');

  // Only the control cell can be resolved, so it is all getCells reports.
  assert.deepEqual(constraint.getCells(geometry), ['R2C2']);
  assert.equal(constraint.isDefinedFor(geometry), false);

  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
  assert.equal(constraint.isDefinedFor(geometry), true);
});

// Rectangular grid tests for boxRegions
await runTest('boxRegions for 4x6 grid has correct structure', () => {
  const geometry = CellGeometry.fromGridSize(4, 6);
  // 4 rows, 6 cols, numValues=6, boxes are 2x3

  const regions = SudokuConstraintBase.boxRegions(geometry);
  // 4 boxes: (4/2) * (6/3) = 2 * 2 = 4
  assert.equal(regions.length, 4);
  for (const region of regions) {
    assert.equal(region.length, 6, 'Each box should have 6 cells');
  }
});

await runTest('boxRegions for 4x6 grid cells are in bounds', () => {
  const geometry = CellGeometry.fromGridSize(4, 6);
  const regions = SudokuConstraintBase.boxRegions(geometry);

  for (const region of regions) {
    for (const cell of region) {
      assert.ok(cell >= 0 && cell < geometry.numGridCells,
        `Cell ${cell} out of bounds [0, ${geometry.numGridCells})`);
    }
  }
});

await runTest('boxRegions for 4x6 grid first box is correct', () => {
  const geometry = CellGeometry.fromGridSize(4, 6);
  const regions = SudokuConstraintBase.boxRegions(geometry);
  // Box 0 (top-left): rows 0-1, cols 0-2 => cells 0,1,2,6,7,8
  assert.deepEqual(regions[0].sort((a, b) => a - b), [0, 1, 2, 6, 7, 8]);
});

await runTest('boxRegions for 4x6 grid second box is correct', () => {
  const geometry = CellGeometry.fromGridSize(4, 6);
  const regions = SudokuConstraintBase.boxRegions(geometry);
  // Box 1 (top-right): rows 0-1, cols 3-5 => cells 3,4,5,9,10,11
  assert.deepEqual(regions[1].sort((a, b) => a - b), [3, 4, 5, 9, 10, 11]);
});

await runTest('boxRegions for 6x4 grid has correct structure', () => {
  const geometry = CellGeometry.fromGridSize(6, 4);
  // 6 rows, 4 cols, numValues=6, boxes are 3x2

  const regions = SudokuConstraintBase.boxRegions(geometry);
  // 4 boxes: (6/3) * (4/2) = 2 * 2 = 4
  assert.equal(regions.length, 4);
  for (const region of regions) {
    assert.equal(region.length, 6, 'Each box should have 6 cells');
  }
});

await runTest('boxRegions for 6x4 grid cells are in bounds', () => {
  const geometry = CellGeometry.fromGridSize(6, 4);
  const regions = SudokuConstraintBase.boxRegions(geometry);

  for (const region of regions) {
    for (const cell of region) {
      assert.ok(cell >= 0 && cell < geometry.numGridCells,
        `Cell ${cell} out of bounds [0, ${geometry.numGridCells})`);
    }
  }
});

await runTest('boxRegions for rectangular grids cover all cells exactly once', () => {
  for (const [rows, cols] of [[4, 6], [6, 4], [6, 8], [8, 6]]) {
    const geometry = CellGeometry.fromGridSize(rows, cols);

    const regions = SudokuConstraintBase.boxRegions(geometry);
    const allCells = regions.flat().sort((a, b) => a - b);
    const expected = Array.from({ length: geometry.numGridCells }, (_, i) => i);
    assert.deepEqual(allCells, expected, `boxRegions for ${rows}x${cols}`);
  }
});

await runTest('all regions cover all cells exactly once', () => {
  for (const size of [4, 6, 9]) {
    const geometry = CellGeometry.fromGridSize(size);
    for (const regionFn of [
      SudokuConstraintBase.rowRegions,
      SudokuConstraintBase.colRegions,
      SudokuConstraintBase.boxRegions
    ]) {
      const regions = regionFn(geometry);
      const allCells = regions.flat().sort((a, b) => a - b);
      const expected = Array.from({ length: geometry.numGridCells }, (_, i) => i);
      assert.deepEqual(allCells, expected, `${regionFn.name} for size ${size}`);
    }
  }
});

// ============================================================================
// Disjoint set regions
// ============================================================================

await runTest('disjointSetRegions for 9x9 has correct structure', () => {
  const geometry = CellGeometry.fromGridSize(9);
  const regions = SudokuConstraintBase.disjointSetRegions(geometry);
  // 9 positions per box => 9 sets
  assert.equal(regions.length, 9);
  // 9 boxes => 9 cells per set
  for (const region of regions) {
    assert.equal(region.length, 9);
  }
});

await runTest('disjointSetRegions for 9x9 covers all cells exactly once', () => {
  const geometry = CellGeometry.fromGridSize(9);
  const regions = SudokuConstraintBase.disjointSetRegions(geometry);
  const allCells = regions.flat().sort((a, b) => a - b);
  const expected = Array.from({ length: 81 }, (_, i) => i);
  assert.deepEqual(allCells, expected);
});

await runTest('disjointSetRegions for 9x9 each set has one cell per box', () => {
  const geometry = CellGeometry.fromGridSize(9);
  const disjointSets = SudokuConstraintBase.disjointSetRegions(geometry);
  const boxes = SudokuConstraintBase.boxRegions(geometry);

  for (const disjointSet of disjointSets) {
    for (const box of boxes) {
      const boxSet = new Set(box);
      const intersection = disjointSet.filter(c => boxSet.has(c));
      assert.equal(intersection.length, 1,
        `Each disjoint set should have exactly 1 cell from each box`);
    }
  }
});

await runTest('disjointSetRegions for 9x9 cells are at same position in their box', () => {
  const geometry = CellGeometry.fromGridSize(9);
  const disjointSets = SudokuConstraintBase.disjointSetRegions(geometry);

  // Helper to get position within box (0-8 for 3x3 box)
  const getPositionInBox = (cell) => {
    const row = Math.floor(cell / 9);
    const col = cell % 9;
    const posRow = row % 3;
    const posCol = col % 3;
    return posRow * 3 + posCol;
  };

  for (let setIdx = 0; setIdx < disjointSets.length; setIdx++) {
    const positions = disjointSets[setIdx].map(getPositionInBox);
    // All cells in the set should be at the same position in their box
    assert.ok(positions.every(p => p === positions[0]),
      `Set ${setIdx}: all cells should be at same position, got ${positions}`);
  }
});

await runTest('disjointSetRegions for 6x6 has correct structure', () => {
  const geometry = CellGeometry.fromGridSize(6);
  const regions = SudokuConstraintBase.disjointSetRegions(geometry);
  // 6 positions per box => 6 sets
  assert.equal(regions.length, 6);
  // 6 boxes => 6 cells per set
  for (const region of regions) {
    assert.equal(region.length, 6);
  }
});

await runTest('disjointSetRegions for 6x6 covers all cells exactly once', () => {
  const geometry = CellGeometry.fromGridSize(6);
  const regions = SudokuConstraintBase.disjointSetRegions(geometry);
  const allCells = regions.flat().sort((a, b) => a - b);
  const expected = Array.from({ length: 36 }, (_, i) => i);
  assert.deepEqual(allCells, expected);
});

await runTest('disjointSetRegions for 4x6 rectangular grid', () => {
  const geometry = CellGeometry.fromGridSize(4, 6);
  // 4x6 grid, numValues=6, boxes are 2x3
  // 6 positions per box => 6 sets
  // 4 boxes => 4 cells per set
  const regions = SudokuConstraintBase.disjointSetRegions(geometry);
  assert.equal(regions.length, 6);
  for (const region of regions) {
    assert.equal(region.length, 4);
  }

  // Should cover all 24 cells exactly once
  const allCells = regions.flat().sort((a, b) => a - b);
  const expected = Array.from({ length: 24 }, (_, i) => i);
  assert.deepEqual(allCells, expected);
});

await runTest('disjointSetRegions for 6x4 rectangular grid', () => {
  const geometry = CellGeometry.fromGridSize(6, 4);
  // 6x4 grid, numValues=6, boxes are 3x2
  // 6 positions per box => 6 sets
  // 4 boxes => 4 cells per set
  const regions = SudokuConstraintBase.disjointSetRegions(geometry);
  assert.equal(regions.length, 6);
  for (const region of regions) {
    assert.equal(region.length, 4);
  }

  // Should cover all 24 cells exactly once
  const allCells = regions.flat().sort((a, b) => a - b);
  const expected = Array.from({ length: 24 }, (_, i) => i);
  assert.deepEqual(allCells, expected);
});

await runTest('disjointSetRegions with custom size parameter', () => {
  // 6x6 grid with size=4 => 2x2 boxes
  const geometry = CellGeometry.fromGridSize(6, 6);
  const regions = SudokuConstraintBase.disjointSetRegions(geometry, 4);
  // 4 positions per box => 4 sets
  // 9 boxes (6/2 * 6/2) => 9 cells per set
  assert.equal(regions.length, 4);
  for (const region of regions) {
    assert.equal(region.length, 9);
  }

  // Should cover all 36 cells exactly once
  const allCells = regions.flat().sort((a, b) => a - b);
  const expected = Array.from({ length: 36 }, (_, i) => i);
  assert.deepEqual(allCells, expected);
});

await runTest('disjointSetRegions with custom size: cells at same position', () => {
  // 6x6 grid with size=4 => 2x2 boxes
  const geometry = CellGeometry.fromGridSize(6, 6);
  const disjointSets = SudokuConstraintBase.disjointSetRegions(geometry, 4);
  const boxes = SudokuConstraintBase.boxRegions(geometry, 4);

  // Each disjoint set should have exactly one cell from each box
  for (const disjointSet of disjointSets) {
    for (const box of boxes) {
      const boxSet = new Set(box);
      const intersection = disjointSet.filter(c => boxSet.has(c));
      assert.equal(intersection.length, 1,
        `Each disjoint set should have exactly 1 cell from each box`);
    }
  }

  // Helper to get position within 2x2 box
  const getPositionInBox = (cell) => {
    const row = Math.floor(cell / 6);
    const col = cell % 6;
    const posRow = row % 2;
    const posCol = col % 2;
    return posRow * 2 + posCol;
  };

  // All cells in each set should be at the same position
  for (let setIdx = 0; setIdx < disjointSets.length; setIdx++) {
    const positions = disjointSets[setIdx].map(getPositionInBox);
    assert.ok(positions.every(p => p === positions[0]),
      `Set ${setIdx}: all cells should be at same position, got ${positions}`);
  }
});

await runTest('disjointSetRegions returns empty for invalid box size', () => {
  // 5x7 grid cannot have valid boxes
  const geometry = CellGeometry.fromGridSize(5, 7);
  const regions = SudokuConstraintBase.disjointSetRegions(geometry);
  assert.deepEqual(regions, []);
});

// ============================================================================
// Jigsaw parsing and serialization
// ============================================================================

// 9x9 jigsaw layout with 9 regions
const JIGSAW_9x9_LAYOUT = '000111222000111222000111222333444555333444555333444555666777888666777888666777888';

await runTest('Jigsaw.makeFromArgs parses square grid without shapeSpec', () => {
  const geometry9x9 = CellGeometry.fromGridSize(9);
  const jigsaws = [...SudokuConstraint.Jigsaw.makeFromArgs([JIGSAW_9x9_LAYOUT], geometry9x9)];
  assert.equal(jigsaws.length, 9, 'should have 9 jigsaw regions');

  // Check first region has 9 cells
  assert.equal(jigsaws[0].cells.length, 9, 'each region should have 9 cells');

  // Each region should store the inferred shapeSpec
  for (const jigsaw of jigsaws) {
    assert.equal(jigsaw.shapeSpec, '9x9', 'should store shapeSpec');
  }
});

await runTest('Jigsaw.makeFromArgs parses rectangular grid with shapeSpec prefix', () => {
  // 4x6 grid layout (24 cells, 4 regions of 6 cells each)
  // Layout: 4 rows x 6 cols = 24 cells
  const layout4x6 = '000111000111222333222333';
  const geometry4x6 = CellGeometry.fromShapeSpec('4x6');
  const jigsaws = [...SudokuConstraint.Jigsaw.makeFromArgs(['4x6', layout4x6], geometry4x6)];

  assert.equal(jigsaws.length, 4, 'should have 4 jigsaw regions');
  assert.equal(jigsaws[0].cells.length, 6, 'each region should have 6 cells');

  for (const jigsaw of jigsaws) {
    assert.equal(jigsaw.shapeSpec, '4x6', 'should store shapeSpec');
  }
});

await runTest('Jigsaw.serialize returns an empty string for no regions', () => {
  assert.equal(SudokuConstraint.Jigsaw.serialize([]), '');
});

await runTest('Jigsaw.serialize omits shapeSpec for square grids', () => {
  const geometry9x9 = CellGeometry.fromGridSize(9);
  const jigsaws = [...SudokuConstraint.Jigsaw.makeFromArgs([JIGSAW_9x9_LAYOUT], geometry9x9)];
  const serialized = SudokuConstraint.Jigsaw.serialize(jigsaws);

  // Should be .Jigsaw~LAYOUT (no shapeSpec in the middle)
  assert.ok(!serialized.includes('~9x9~'), 'should not include shapeSpec for square grid');
  assert.ok(serialized.startsWith('.Jigsaw~'), 'should start with constraint type');
  assert.equal(serialized, `.Jigsaw~${JIGSAW_9x9_LAYOUT}`);
});

await runTest('Jigsaw.serialize omits shapeSpec for rectangular grids', () => {
  // 4x6 = 24 cells, 4 regions of 6 cells each
  const layout4x6 = '000111000111222333222333';
  const geometry4x6 = CellGeometry.fromShapeSpec('4x6');
  const jigsaws = [...SudokuConstraint.Jigsaw.makeFromArgs(['4x6', layout4x6], geometry4x6)];
  const serialized = SudokuConstraint.Jigsaw.serialize(jigsaws);

  // Should be .Jigsaw~LAYOUT (no shapeSpec token)
  assert.ok(!serialized.includes('~4x6~'), 'should not include shapeSpec for rectangular grid');
});

await runTest('Jigsaw round-trips for square grid', () => {
  const geometry9x9 = CellGeometry.fromGridSize(9);
  const jigsaws = [...SudokuConstraint.Jigsaw.makeFromArgs([JIGSAW_9x9_LAYOUT], geometry9x9)];
  const serialized = SudokuConstraint.Jigsaw.serialize(jigsaws);
  // serialized is '.Jigsaw~LAYOUT', extract just the args after '.Jigsaw~'
  const argsStr = serialized.replace('.Jigsaw~', '');
  const reparsed = [...SudokuConstraint.Jigsaw.makeFromArgs([argsStr], geometry9x9)];

  assert.equal(reparsed.length, jigsaws.length, 'should have same number of regions');
  for (let i = 0; i < jigsaws.length; i++) {
    assert.deepEqual(
      reparsed[i].cells.sort(),
      jigsaws[i].cells.sort(),
      `region ${i} should have same cells`
    );
  }
});

await runTest('Jigsaw round-trips for rectangular grid', () => {
  // 4x6 grid: 24 cells, numValues=6, so 4 regions of 6 cells each
  const layout4x6 = '000111000111222333222333';
  const geometry4x6 = CellGeometry.fromShapeSpec('4x6');
  const jigsaws = [...SudokuConstraint.Jigsaw.makeFromArgs(['4x6', layout4x6], geometry4x6)];
  const serialized = SudokuConstraint.Jigsaw.serialize(jigsaws);
  // serialized is '.Jigsaw~LAYOUT', extract args after '.Jigsaw~'
  const argsStr = serialized.replace('.Jigsaw~', '');
  const reparsed = [...SudokuConstraint.Jigsaw.makeFromArgs([argsStr], geometry4x6)];

  assert.equal(reparsed.length, jigsaws.length, 'should have same number of regions');
  for (let i = 0; i < jigsaws.length; i++) {
    assert.deepEqual(
      reparsed[i].cells.sort(),
      jigsaws[i].cells.sort(),
      `region ${i} should have same cells`
    );
  }
});

await runTest('Jigsaw.makeFromArgs throws when shapeSpec does not match layout length', () => {
  // 4x6 = 24 cells, but provide a 9x9 layout (81 cells)
  const geometry4x6 = CellGeometry.fromShapeSpec('4x6');
  assert.throws(
    () => [...SudokuConstraint.Jigsaw.makeFromArgs(['4x6', JIGSAW_9x9_LAYOUT], geometry4x6)],
    /expects 24 cells.*but layout has 81/
  );
});

// 16x16 jigsaw layout with 16 box regions (4×4 boxes each containing 16 cells).
// Region indices 0-15 in base 17: '0'-'9' then 'a'-'f'.
const JIGSAW_16x16_LAYOUT = (
  '0000111122223333'.repeat(4) +
  '4444555566667777'.repeat(4) +
  '88889999aaaabbbb'.repeat(4) +
  'ccccddddeeeeffff'.repeat(4)
);

await runTest('Jigsaw.makeFromArgs parses 16x16 grid', () => {
  const geometry = CellGeometry.fromGridSize(16);
  const jigsaws = [...SudokuConstraint.Jigsaw.makeFromArgs([JIGSAW_16x16_LAYOUT], geometry)];
  assert.equal(jigsaws.length, 16, 'should have 16 jigsaw regions');
  assert.equal(jigsaws[0].cells.length, 16, 'each region should have 16 cells');
});

await runTest('Jigsaw.serialize produces single-character indices for 16x16 grid', () => {
  const geometry = CellGeometry.fromGridSize(16);
  const jigsaws = [...SudokuConstraint.Jigsaw.makeFromArgs([JIGSAW_16x16_LAYOUT], geometry)];
  const serialized = SudokuConstraint.Jigsaw.serialize(jigsaws);
  const layoutStr = serialized.replace('.Jigsaw~', '');
  // Each of the 256 cells must be encoded as exactly one character.
  assert.equal(layoutStr.length, 256,
    'layout string must be exactly 256 characters (one per cell)');
  assert.ok(/^[0-9a-f]{256}$/.test(layoutStr),
    'each cell must be a single base-17 digit');
});

await runTest('Jigsaw round-trips for 16x16 grid', () => {
  const geometry = CellGeometry.fromGridSize(16);
  const jigsaws = [...SudokuConstraint.Jigsaw.makeFromArgs([JIGSAW_16x16_LAYOUT], geometry)];
  const serialized = SudokuConstraint.Jigsaw.serialize(jigsaws);
  const argsStr = serialized.replace('.Jigsaw~', '');
  const reparsed = [...SudokuConstraint.Jigsaw.makeFromArgs([argsStr], geometry)];

  assert.equal(reparsed.length, jigsaws.length, 'should have same number of regions');
  for (let i = 0; i < jigsaws.length; i++) {
    assert.deepEqual(
      reparsed[i].cells.sort(),
      jigsaws[i].cells.sort(),
      `region ${i} should have same cells`
    );
  }
});

// Partial coverage: '_' cells are explicitly in no region.

await runTest('Jigsaw round-trips partial coverage via "_"', () => {
  const layout = JIGSAW_9x9_LAYOUT.replaceAll('8', '_');
  const geometry = CellGeometry.fromGridSize(9);
  const jigsaws = [...SudokuConstraint.Jigsaw.makeFromArgs([layout], geometry)];
  assert.equal(jigsaws.length, 8, 'unclaimed cells must not become a region');

  const serialized = SudokuConstraint.Jigsaw.serialize(jigsaws);
  assert.equal(serialized, `.Jigsaw~${layout}`);
});

await runTest('Jigsaw round-trips a single region with "_"', () => {
  // Leading '_' cells must not shift region indexes.
  const layout = '_'.repeat(72) + '000000000';
  const geometry = CellGeometry.fromGridSize(9);
  const jigsaws = [...SudokuConstraint.Jigsaw.makeFromArgs([layout], geometry)];
  assert.equal(jigsaws.length, 1, 'a single region alongside "_" is a real constraint');

  const serialized = SudokuConstraint.Jigsaw.serialize(jigsaws);
  assert.equal(serialized, `.Jigsaw~${layout}`);
});

await runTest('Jigsaw.makeFromArgs rejects bad region sizes when "_" is present', () => {
  const layout = '00000' + '_'.repeat(76);
  const geometry = CellGeometry.fromGridSize(9);
  assert.throws(
    () => [...SudokuConstraint.Jigsaw.makeFromArgs([layout], geometry)],
    /Inconsistent region sizes/
  );
});

await runTest('Jigsaw.makeFromArgs still drops one odd-sized region in legacy layouts', () => {
  // Legacy partial-coverage strings mark unclaimed cells like an ordinary
  // region; here regions 7 and 8 merge into one 18-cell bucket.
  const layout = JIGSAW_9x9_LAYOUT.replaceAll('8', '7');
  const geometry = CellGeometry.fromGridSize(9);
  const jigsaws = [...SudokuConstraint.Jigsaw.makeFromArgs([layout], geometry)];
  assert.equal(jigsaws.length, 7, 'the odd-sized bucket should be dropped');
});

// ============================================================================
// shiftCells / makeShifted
// ============================================================================

const geometry9x9 = CellGeometry.fromGridSize(9);

await runTest('shiftCells shifts a simple constraint', () => {
  // Thermo at R1C1, R1C2 shifted to base R2C3.
  const thermo = new SudokuConstraint.Thermo('R1C1', 'R1C2');
  const shifted = thermo.shiftCells('R2C3', geometry9x9);

  assert.notEqual(shifted, thermo);
  assert.deepEqual(shifted.cells, ['R2C3', 'R2C4']);
  assert.equal(shifted.type, 'Thermo');
});

await runTest('shiftCells returns this when delta is zero', () => {
  const thermo = new SudokuConstraint.Thermo('R3C3', 'R3C4');
  const shifted = thermo.shiftCells('R3C3', geometry9x9);
  assert.equal(shifted, thermo);
});

await runTest('shiftCells returns this for constraints with no cells', () => {
  const noBoxes = new SudokuConstraint.NoBoxes();
  const shifted = noBoxes.shiftCells('R1C1', geometry9x9);
  assert.equal(shifted, noBoxes);
});

await runTest('shiftCells throws when shifted cell is out of bounds', () => {
  const thermo = new SudokuConstraint.Thermo('R1C1', 'R1C2');
  // Shift to R9C9 would push R1C2 to R9C10 which is out of bounds.
  assert.throws(
    () => thermo.shiftCells('R9C9', geometry9x9),
    /out of bounds/
  );
});

await runTest('shiftCells throws for an unknown cell id', () => {
  // The legacy '$N' anonymous form no longer parses.
  const given = new SudokuConstraint.Given('$0', 5);
  assert.throws(
    () => given.shiftCells('R1C1', geometry9x9),
    /Invalid cell ID/
  );
});

await runTest('shiftCells shifts grid constraint to var cell target', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([{
    getVarCellGroups: () => [{ prefix: 'VA', count: 4, label: 'test', columns: 2 }],
  }]);

  // Thermo R1C1→R1C2 shifted to target VA1.
  // R1C1 offset [0,0] → traverse(VA1, 0, 0) = VA1
  // R1C2 offset [0,1] → traverse(VA1, 0, 1) = VA2
  const thermo = new SudokuConstraint.Thermo('R1C1', 'R1C2');
  const shifted = thermo.shiftCells('VA1', geometry);

  assert.deepEqual(shifted.cells, ['VA1', 'VA2']);
});

await runTest('shiftCells throws when target subgraph is too small', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([{
    getVarCellGroups: () => [{ prefix: 'VA', count: 2, label: 'test', columns: 2 }],
  }]);

  // Thermo R1C1→R2C1 has offset [1,0]. VA group is 1 row, so DOWN fails.
  const thermo = new SudokuConstraint.Thermo('R1C1', 'R2C1');
  assert.throws(
    () => thermo.shiftCells('VA1', geometry),
    /out of bounds/
  );
});

await runTest('shiftCells shifts entirely within var cell group', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([{
    getVarCellGroups: () => [{ prefix: 'VA', count: 4, label: 'test', columns: 2 }],
  }]);

  // VA1→VA2 is one step RIGHT. Base=VA1, target=VA3 is one step DOWN.
  // So dRow=1, dCol=0.
  // VA1 → VA3 (DOWN), VA2 → VA4 (DOWN).
  const thermo = new SudokuConstraint.Thermo('VA1', 'VA2');
  const shifted = thermo.shiftCells('VA3', geometry);

  assert.deepEqual(shifted.cells, ['VA3', 'VA4']);
});

await runTest('shiftCells shifts var cells downward', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([{
    getVarCellGroups: () => [{ prefix: 'VA', count: 6, label: 'test', columns: 2 }],
  }]);

  // 2-column, 3-row layout: VA1 VA2 / VA3 VA4 / VA5 VA6
  // Base=VA1, target=VA3 → dRow=1, dCol=0.
  // VA2 → VA4 (DOWN).
  const thermo = new SudokuConstraint.Thermo('VA1', 'VA2');
  const shifted = thermo.shiftCells('VA3', geometry);

  assert.deepEqual(shifted.cells, ['VA3', 'VA4']);
});

await runTest('shiftCells shifts var cell constraint to grid target', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([{
    getVarCellGroups: () => [{ prefix: 'VA', count: 4, label: 'test', columns: 2 }],
  }]);

  // Thermo VA1→VA2 shifted to R1C1.
  // VA1 offset [0,0] → traverse(R1C1, 0, 0) = R1C1
  // VA2 offset [0,1] → traverse(R1C1, 0, 1) = R1C2
  const thermo = new SudokuConstraint.Thermo('VA1', 'VA2');
  const shifted = thermo.shiftCells('R1C1', geometry);

  assert.deepEqual(shifted.cells, ['R1C1', 'R1C2']);
});

await runTest('shiftCells throws for cross-subgraph constraint cells', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([{
    getVarCellGroups: () => [{ prefix: 'VA', count: 4, label: 'test', columns: 2 }],
  }]);

  // Constraint spans grid + var cells. VA1's offset from R1C1 is wrong
  // (both at [0,0] in their subgraphs) so validation catches it.
  const thermo = new SudokuConstraint.Thermo('R1C1', 'VA1');
  assert.throws(
    () => thermo.shiftCells('R1C2', geometry),
    /Cannot shift cell/
  );
});

await runTest('shiftCells preserves ARGUMENT_CONFIG args', () => {
  // Whisper has a leading 'difference' argument.
  const whisper = new SudokuConstraint.Whisper(7, 'R1C1', 'R1C2', 'R1C3');
  const shifted = whisper.shiftCells('R2C2', geometry9x9);

  assert.equal(shifted.difference, 7);
  assert.deepEqual(shifted.cells, ['R2C2', 'R2C3', 'R2C4']);
});

await runTest('makeShifted on Quad shifts topLeftCell only', () => {
  const quad = new SudokuConstraint.Quad('R1C1', 1, 2);
  const shifted = quad.makeShifted(cellId => {
    assert.equal(cellId, 'R1C1');
    return 'R3C3';
  });

  assert.equal(shifted.topLeftCell, 'R3C3');
  assert.deepEqual(shifted.values, [1, 2]);
});

await runTest('makeShifted on Given shifts cell only', () => {
  const given = new SudokuConstraint.Given('R1C1', 5, 6);
  const shifted = given.makeShifted(cellId => {
    assert.equal(cellId, 'R1C1');
    return 'R4C4';
  });

  assert.equal(shifted.cell, 'R4C4');
  assert.deepEqual(shifted.values, [5, 6]);
});

await runTest('shiftCells on And shifts all children', () => {
  const and = new SudokuConstraint.And([
    new SudokuConstraint.Thermo('R1C1', 'R1C2'),
    new SudokuConstraint.Given('R1C1', 3),
  ]);
  const shifted = and.shiftCells('R2C2', geometry9x9);

  assert.equal(shifted.constraints.length, 2);
  assert.deepEqual(shifted.constraints[0].cells, ['R2C2', 'R2C3']);
  assert.equal(shifted.constraints[1].cell, 'R2C2');
  assert.deepEqual(shifted.constraints[1].values, [3]);
});

logSuiteComplete('SudokuConstraintBase');

// ============================================================================
// Adjacency validation with var cells
// ============================================================================

function makeShapeWithGroups(size, groups) {
  const geometry = CellGeometry.fromGridSize(size);
  geometry._varCellRegistry.addGroups(groups);
  return geometry;
}

await runTest('_hasAdjacentCells: grid cells work', () => {
  const geometry = CellGeometry.fromGridSize(9);
  assert.ok(SudokuConstraintBase._hasAdjacentCells(['R1C1', 'R1C2'], geometry));
  assert.ok(!SudokuConstraintBase._hasAdjacentCells(['R1C1', 'R1C3'], geometry));
});

await runTest('_hasAdjacentCells: adjacent var cells', () => {
  const geometry = makeShapeWithGroups(9, [
    { prefix: 'T', label: 'test', count: 9 },
  ]);
  assert.ok(SudokuConstraintBase._hasAdjacentCells(['T1', 'T2'], geometry));
  assert.ok(SudokuConstraintBase._hasAdjacentCells(['T1', 'T2', 'T3'], geometry));
});

await runTest('_hasAdjacentCells: non-adjacent var cells', () => {
  const geometry = makeShapeWithGroups(9, [
    { prefix: 'T', label: 'test', count: 9 },
  ]);
  assert.ok(!SudokuConstraintBase._hasAdjacentCells(['T1', 'T3'], geometry));
});

await runTest('_hasAdjacentCells: var cells across groups not adjacent', () => {
  const geometry = makeShapeWithGroups(4, [
    { prefix: 'A', label: 'a', count: 4 },
    { prefix: 'B', label: 'b', count: 4 },
  ]);
  assert.ok(!SudokuConstraintBase._hasAdjacentCells(['A4', 'B1'], geometry));
});

await runTest('_adjacentCellPairs: var cells return correct pairs', () => {
  const geometry = makeShapeWithGroups(9, [
    { prefix: 'T', label: 'test', count: 9 },
  ]);
  const pairs = SudokuConstraintBase._adjacentCellPairs(
    ['T1', 'T2', 'T3'], geometry);
  assert.equal(pairs.length, 2);
  const cells = geometry.varCellsForGroup('T');
  assert.deepEqual(pairs[0], [cells[0], cells[1]]);
  assert.deepEqual(pairs[1], [cells[1], cells[2]]);
});

await runTest('_adjacentCellPairs: multi-row group', () => {
  const geometry = makeShapeWithGroups(9, [
    { prefix: 'B', label: 'box', count: 9, columns: 3 },
  ]);
  const cells = geometry.varCellsForGroup('B');
  // B1 (row0,col0) and B4 (row1,col0) are vertically adjacent.
  const pairs = SudokuConstraintBase._adjacentCellPairs(
    ['B1', 'B4'], geometry);
  assert.equal(pairs.length, 1);
  assert.deepEqual(pairs[0], [cells[0], cells[3]]);
});

await runTest('_cellsAre2x2Square: state cells in 2x2', () => {
  const geometry = makeShapeWithGroups(9, [
    { prefix: 'B', label: 'box', count: 9, columns: 3 },
  ]);
  // B1 B2    (row0,col0) (row0,col1)
  // B4 B5    (row1,col0) (row1,col1)
  assert.ok(SudokuConstraintBase._cellsAre2x2Square(
    ['B1', 'B2', 'B4', 'B5'], geometry));
});

await runTest('_cellsAre2x2Square: non-square state cells', () => {
  const geometry = makeShapeWithGroups(9, [
    { prefix: 'B', label: 'box', count: 9, columns: 3 },
  ]);
  // B1 B2 B3 in a row — not a 2x2.
  assert.ok(!SudokuConstraintBase._cellsAre2x2Square(
    ['B1', 'B2', 'B3', 'B4'], geometry));
});

await runTest('NFA.makeFromArgs treats non-underscore items as cells', () => {
  const constraints = [...SudokuConstraint.NFA.makeFromArgs(
    ['encoded', '_named', 'R1C1', 'VA1', '', 'VA2'],
    CellGeometry.fromGridSize(9))];

  assert.equal(constraints.length, 2);

  assert.equal(constraints[0].encodedNFA, 'encoded');
  assert.equal(constraints[0].name, 'named');
  assert.deepEqual(constraints[0].cells, ['R1C1', 'VA1']);

  assert.equal(constraints[1].encodedNFA, 'encoded');
  assert.equal(constraints[1].name, 'named');
  assert.deepEqual(constraints[1].cells, ['VA2']);
});

await runTest('Pair.makeFromArgs treats non-underscore items as cells', () => {
  const constraints = [...SudokuConstraint.Pair.makeFromArgs(
    ['key', '_group', 'VA1', 'R1C2', '', 'VA2'],
    CellGeometry.fromGridSize(9))];

  assert.equal(constraints.length, 2);

  assert.equal(constraints[0].key, 'key');
  assert.equal(constraints[0].name, 'group');
  assert.deepEqual(constraints[0].cells, ['VA1', 'R1C2']);

  assert.equal(constraints[1].key, 'key');
  assert.equal(constraints[1].name, 'group');
  assert.deepEqual(constraints[1].cells, ['VA2']);
});

logSuiteComplete('Adjacency validation');

// ============================================================================
// isDefinedFor
// ============================================================================

await runTest('isDefinedFor: cells must exist', () => {
  const grid = CellGeometry.fromGridSize(9);
  const small = CellGeometry.fromGridSize(6);
  const withGroup = CellGeometry.fromGridSize(6);
  withGroup._varCellRegistry.addGroups(
    [{ prefix: 'VA', label: '', count: 36, columns: 6 }]);

  const onGrid = new SudokuConstraint.Given('R9C9', 5);
  assert.ok(onGrid.isDefinedFor(grid));
  assert.ok(!onGrid.isDefinedFor(small));

  const onGroup = new SudokuConstraint.Given('VA1', 5);
  assert.ok(onGroup.isDefinedFor(withGroup));
  assert.ok(!onGroup.isDefinedFor(grid));
});

await runTest('isDefinedFor: grid-defined constraints need a Sudoku grid', () => {
  const raw = CellGeometry.fromShapeSpec('9x9~~Raw');
  const antiKnight = new SudokuConstraint.AntiKnight();
  assert.ok(antiKnight.isDefinedFor(CellGeometry.fromGridSize(9)));
  assert.ok(!antiKnight.isDefinedFor(raw));
});

await runTest('isValidForShape: flagged or shape-invalid types', () => {
  const raw = CellGeometry.fromShapeSpec('9x9~~Raw');
  assert.ok(SudokuConstraint.AntiKnight.isValidForShape(
    CellGeometry.fromGridSize(9)));
  assert.ok(!SudokuConstraint.AntiKnight.isValidForShape(raw));

  // VALIDATE_SHAPE_FN failures too: Windoku needs a square grid.
  assert.ok(!SudokuConstraint.Windoku.isValidForShape(
    CellGeometry.fromGridSize(4, 6)));
});

await runTest('isDefinedFor: shape-invalid types are not defined', () => {
  const windoku = new SudokuConstraint.Windoku();
  assert.ok(windoku.isDefinedFor(CellGeometry.fromGridSize(9)));
  assert.ok(!windoku.isDefinedFor(CellGeometry.fromGridSize(4, 6)));
});

await runTest('isDefinedFor: composites follow their children', () => {
  const withGroup = CellGeometry.fromGridSize(6);
  withGroup._varCellRegistry.addGroups(
    [{ prefix: 'VA', label: '', count: 36, columns: 6 }]);

  const onGrid = new SudokuConstraint.Or(
    [new SudokuConstraint.Given('R9C9', 5)]);
  assert.ok(onGrid.isDefinedFor(CellGeometry.fromGridSize(9)));
  assert.ok(!onGrid.isDefinedFor(withGroup));

  const onGroup = new SudokuConstraint.Or(
    [new SudokuConstraint.Given('VA1', 5)]);
  assert.ok(onGroup.isDefinedFor(withGroup));
});

// ============================================================================
// Sum constraint with coefficients

await runTest('Sum: constructor parses sum without coefficients', () => {
  const c = new SudokuConstraint.Sum('15', 'R1C1', 'R1C2');
  assert.equal(c.sum, 15);
  assert.equal(c.coeffs, null);
  assert.deepEqual(c.cells, ['R1C1', 'R1C2']);
});

await runTest('Sum: constructor parses sum with coefficients', () => {
  const c = new SudokuConstraint.Sum('15_=_2_3', 'R1C1', 'R1C2');
  assert.equal(c.sum, 15);
  assert.deepEqual(c.coeffs, [2, 3]);
  assert.deepEqual(c.cells, ['R1C1', 'R1C2']);
});

await runTest('Sum: constructor parses negative coefficients', () => {
  const c = new SudokuConstraint.Sum('0_=_1_-1', 'R1C1', 'R1C2');
  assert.equal(c.sum, 0);
  assert.deepEqual(c.coeffs, [1, -1]);
});

await runTest('Sum: numeric sum argument works', () => {
  const c = new SudokuConstraint.Sum(15, 'R1C1', 'R1C2');
  assert.equal(c.sum, 15);
  assert.equal(c.coeffs, null);
});

await runTest('Sum: chipLabel without coefficients', () => {
  const c = new SudokuConstraint.Sum('15', 'R1C1', 'R1C2');
  assert.equal(c.chipLabel(), 'Sum (15)');
});

await runTest('Sum: chipLabel with coefficients', () => {
  const c = new SudokuConstraint.Sum('15_=_2_3', 'R1C1', 'R1C2');
  assert.equal(c.chipLabel(), 'Sum (15) [2, 3]');
});

await runTest('Sum: serialization round-trip without coefficients', () => {
  const c = new SudokuConstraint.Sum('15', 'R1C1', 'R1C2');
  const serialized = SudokuConstraint.Sum.serialize([c]);
  assert.equal(serialized, '.Sum~15~R1C1~R1C2');

  const args = serialized.replace('.Sum~', '').split('~');
  const [parsed] = [...SudokuConstraint.Sum.makeFromArgs(args)];
  assert.equal(parsed.sum, 15);
  assert.equal(parsed.coeffs, null);
  assert.deepEqual(parsed.cells, ['R1C1', 'R1C2']);
});

await runTest('Sum: serialization round-trip with coefficients', () => {
  const c = new SudokuConstraint.Sum('15_=_2_3', 'R1C1', 'R1C2');
  const serialized = SudokuConstraint.Sum.serialize([c]);
  assert.equal(serialized, '.Sum~15_=_2_3~R1C1~R1C2');

  const args = serialized.replace('.Sum~', '').split('~');
  const [parsed] = [...SudokuConstraint.Sum.makeFromArgs(args)];
  assert.equal(parsed.sum, 15);
  assert.deepEqual(parsed.coeffs, [2, 3]);
  assert.deepEqual(parsed.cells, ['R1C1', 'R1C2']);
});

await runTest('Sum: rejects non-integer sum', () => {
  assert.throws(
    () => new SudokuConstraint.Sum('abc', 'R1C1'),
    { message: /Sum must be an integer/ });
});

await runTest('Sum: rejects empty sum', () => {
  assert.throws(
    () => new SudokuConstraint.Sum('', 'R1C1'),
    { message: /Sum must be an integer/ });
  assert.throws(
    () => new SudokuConstraint.Sum('  ', 'R1C1'),
    { message: /Sum must be an integer/ });
});

await runTest('Cage: accepts integer sums including the 0 sentinel', () => {
  assert.equal(new SudokuConstraint.Cage(10, 'R1C1', 'R1C2').sum, 10);
  assert.equal(new SudokuConstraint.Cage(0, 'R1C1', 'R1C2').sum, 0);
  assert.equal(new SudokuConstraint.Cage('15', 'R1C1', 'R1C2').sum, 15);
});

await runTest('Cage: accepts a blank sum (sumless killer cage)', () => {
  // Serialized as `.Cage~~...`; coerces to 0, which the builder treats as a
  // uniqueness-only cage.
  assert.equal(new SudokuConstraint.Cage('', 'R1C1', 'R1C2').sum, 0);
});

await runTest('Cage: rejects non-integer sum', () => {
  assert.throws(
    () => new SudokuConstraint.Cage('abc', 'R1C1', 'R1C2'),
    { message: /Cage sum must be an integer/ });
});

await runTest('Sum: rejects non-integer coefficient', () => {
  assert.throws(
    () => new SudokuConstraint.Sum('15_=_2.5', 'R1C1'),
    { message: /Coefficients must be integers between -100 and 100/ });
});

await runTest('Sum: rejects coefficient magnitude > 100', () => {
  assert.throws(
    () => new SudokuConstraint.Sum('15_=_101', 'R1C1'),
    { message: /Coefficients must be integers between -100 and 100/ });
  assert.throws(
    () => new SudokuConstraint.Sum('15_=_-101', 'R1C1'),
    { message: /Coefficients must be integers between -100 and 100/ });
});

await runTest('Sum: rejects mismatched coefficient and cell count', () => {
  assert.throws(
    () => new SudokuConstraint.Sum('15_=_2_3_4', 'R1C1', 'R1C2'),
    { message: /Coefficient count \(3\) must match cell count \(2\)/ });
});

await runTest('Sum: allows coefficient magnitude of exactly 100', () => {
  const c = new SudokuConstraint.Sum('15_=_100_-100', 'R1C1', 'R1C2');
  assert.deepEqual(c.coeffs, [100, -100]);
});

logSuiteComplete('Sum constraint');

// ============================================================================
// fnToBinaryKey / binaryKeyToFnString
// ============================================================================

const { fnToBinaryKey, binaryKeyToFnString } = await import('../../js/sudoku_constraint.js');

await runTest('fnToBinaryKey encodes a simple inequality', () => {
  const key = fnToBinaryKey((a, b) => a < b, 4);
  assert.equal(typeof key, 'string');
  assert.ok(key.length > 0);
});

await runTest('fnToBinaryKey and binaryKeyToFnString round-trip', () => {
  const fn = (a, b) => Math.abs(a - b) >= 2;
  const numValues = 4;
  const key = fnToBinaryKey(fn, numValues);
  const fnString = binaryKeyToFnString(key, numValues);
  // fnString is a JS expression using a and b. Evaluate it for all pairs
  // and verify it matches the original function.
  for (let a = 1; a <= numValues; a++) {
    for (let b = 1; b <= numValues; b++) {
      const expected = !!fn(a, b);
      const actual = !!eval(fnString);
      assert.equal(actual, expected, `Mismatch at (${a},${b})`);
    }
  }
});

await runTest('fnToBinaryKey with valueOffset', () => {
  const fn = (a, b) => a === b;
  const key = fnToBinaryKey(fn, 3, 5);  // values 6,7,8
  const fnString = binaryKeyToFnString(key, 3, 5);
  for (let a = 6; a <= 8; a++) {
    for (let b = 6; b <= 8; b++) {
      const expected = a === b;
      const actual = !!eval(fnString);
      assert.equal(actual, expected, `Mismatch at (${a},${b})`);
    }
  }
});

await runTest('fnToBinaryKey with all-false function returns empty key', () => {
  const key = fnToBinaryKey(() => false, 4);
  assert.equal(key, '');
});

logSuiteComplete('fnToBinaryKey');

// ============================================================================
// NFA makeFromArgs / serialize round-trip
// ============================================================================

const { encodedNFAToJsSpec } = await import('../../js/sudoku_constraint.js');

await runTest('NFA.serialize and makeFromArgs round-trip with named groups', () => {
  const spec = {
    startState: 0,
    transition: (s, v) => (s === 0 && v === 1) ? 1 : (s === 1 && (v === 2 || v === 3)) ? 2 : undefined,
    accept: (s) => s === 2,
  };
  const encodedNFA = SudokuConstraint.NFA.encodeSpec(spec, 9);
  assert.ok(encodedNFA.length > 0);

  // Create constraints with different names.
  const c1 = new SudokuConstraint.NFA(encodedNFA, 'alpha', 'R1C1', 'R1C2');
  const c2 = new SudokuConstraint.NFA(encodedNFA, 'beta', 'R2C1', 'R2C2');

  const serialized = SudokuConstraint.NFA.serialize([c1, c2]);
  assert.ok(serialized.length > 0);

  // Parse back — extract the args portion (after ".NFA~").
  const argsStr = serialized.substring('.NFA~'.length);
  const args = argsStr.split('~');

  const geometry = CellGeometry.fromGridSize(9);
  const recovered = [...SudokuConstraint.NFA.makeFromArgs(args, geometry)];
  assert.equal(recovered.length, 2);
  assert.equal(recovered[0].encodedNFA, encodedNFA);
  assert.equal(recovered[1].encodedNFA, encodedNFA);
  // Names should be recovered (order may be sorted).
  const names = recovered.map(c => c.name).sort();
  assert.deepEqual(names, ['alpha', 'beta']);
});

await runTest('encodedNFAToJsSpec converts encoded NFA to JS spec', () => {
  const spec = {
    startState: 0,
    transition: (s, v) => (s === 0 && (v === 1 || v === 2)) ? 1 : (s === 1 && v === 3) ? 2 : undefined,
    accept: (s) => s === 2,
  };
  const encodedNFA = SudokuConstraint.NFA.encodeSpec(spec, 9);
  assert.ok(encodedNFA.length > 0);
  const jsSpec = encodedNFAToJsSpec(encodedNFA);
  assert.ok(jsSpec);
  assert.equal(typeof jsSpec, 'string');
  assert.ok(jsSpec.includes('transition'), 'Expected transition function in spec');
});

logSuiteComplete('NFA serialize');

// ============================================================================
// Container getCells
// ============================================================================

await runTest('Container.getCells collects cells from child constraints', () => {
  const geometry = CellGeometry.fromGridSize(9);

  // Create constraints with specific cells
  const given1 = new SudokuConstraint.Given('R1C1', 5);
  const given2 = new SudokuConstraint.Given('R2C2', 7);

  // Create a container with these constraints
  const container = new SudokuConstraint.Container([given1, given2]);

  // getCells should collect cells from child constraints
  const cells = container.getCells(geometry);

  // Both constraints should contribute their cells
  assert.ok(Array.isArray(cells));
  assert.equal(cells.length, 2);
  // The cells array should contain the cell IDs from child constraints
  // (Given stores cell as a parsed ID, likely a string like 'R1C1')
  assert.equal(cells[0], 'R1C1');
  assert.equal(cells[1], 'R2C2');
});

// ============================================================================
// CompositeConstraintBase allowed categories
// ============================================================================

// --- Allowed categories ---

await runTest('And accepts LinesAndSets (Thermo)', () => {
  assert.doesNotThrow(
    () => new SudokuConstraint.And([new SudokuConstraint.Thermo('R1C1', 'R1C2')]));
});

await runTest('And accepts GivenCandidates (Given)', () => {
  assert.doesNotThrow(
    () => new SudokuConstraint.And([new SudokuConstraint.Given('R1C1', 5)]));
});

await runTest('And accepts OutsideClue (Sandwich)', () => {
  assert.doesNotThrow(
    () => new SudokuConstraint.And([new SudokuConstraint.Sandwich('R1', 10)]));
});

await runTest('And accepts Pairwise (Pair)', () => {
  assert.doesNotThrow(
    () => new SudokuConstraint.And([new SudokuConstraint.Pair('key', 'name', 'R1C1', 'R1C2')]));
});

await runTest('And accepts StateMachine (NFA)', () => {
  const enc = SudokuConstraint.NFA.encodeSpec({
    startState: 0,
    transition: (s, v) => (s === 0 && (v === 1 || v === 2)) ? 1 : undefined,
    accept: (s) => s === 1,
  }, 9);
  assert.doesNotThrow(
    () => new SudokuConstraint.And([new SudokuConstraint.NFA(enc, 'g', 'R1C1')]));
});

await runTest('And rejects ChaosConstruction (ChaosArrow)', () => {
  assert.throws(
    () => new SudokuConstraint.And([new SudokuConstraint.ChaosArrow('R2C1')]),
    /Invalid constraint type in 'And'/);
});

await runTest('And rejects ChaosConstruction (ChaosCount)', () => {
  assert.throws(
    () => new SudokuConstraint.And([new SudokuConstraint.ChaosCount('R2C1')]),
    /Invalid constraint type in 'And'/);
});

await runTest('And accepts nested Composite (And)', () => {
  assert.doesNotThrow(
    () => new SudokuConstraint.And([new SudokuConstraint.And([])]));
});

await runTest('Or accepts all the same allowed categories', () => {
  const allowed = [
    new SudokuConstraint.Thermo('R1C1', 'R1C2'),
    new SudokuConstraint.Given('R1C1', 5),
    new SudokuConstraint.Sandwich('R1', 10),
  ];
  for (const inner of allowed) {
    assert.doesNotThrow(
      () => new SudokuConstraint.Or([inner]),
      `Or should accept ${inner.type}`);
  }
});

// --- Disallowed categories ---

await runTest('And rejects LayoutCheckbox (AntiKnight)', () => {
  assert.throws(
    () => new SudokuConstraint.And([new SudokuConstraint.AntiKnight()]),
    /Invalid constraint type in 'And'/);
});

await runTest('And rejects Global (StrictKropki)', () => {
  assert.throws(
    () => new SudokuConstraint.And([new SudokuConstraint.StrictKropki()]),
    /Invalid constraint type in 'And'/);
});

await runTest('And rejects Region (RegionSize)', () => {
  assert.throws(
    () => new SudokuConstraint.And([new SudokuConstraint.RegionSize(3)]),
    /Invalid constraint type in 'And'/);
});

await runTest('And rejects Shape (Var)', () => {
  assert.throws(
    () => new SudokuConstraint.And([new SudokuConstraint.Var('X', 'label', 1)]),
    /Invalid constraint type in 'And'/);
});

await runTest('Or rejects ChaosConstruction (ChaosArrow)', () => {
  assert.throws(
    () => new SudokuConstraint.Or([new SudokuConstraint.ChaosArrow('R2C1')]),
    /Invalid constraint type in 'Or'/);
});

logSuiteComplete('CompositeConstraintBase allowed categories');

// ============================================================================
// Modular argument validation
// ============================================================================

await runTest('Modular rejects mod < 1', () => {
  assert.throws(() => new SudokuConstraint.Modular(0, 'R1C1', 'R1C2'), /mod >= 1/);
  assert.throws(() => new SudokuConstraint.Modular(-2, 'R1C1', 'R1C2'), /mod >= 1/);
  assert.throws(() => new SudokuConstraint.Modular('x', 'R1C1', 'R1C2'), /mod >= 1/);
});

await runTest('Modular accepts mod >= 1', () => {
  assert.equal(new SudokuConstraint.Modular(1, 'R1C1', 'R1C2').mod, 1);
  assert.equal(new SudokuConstraint.Modular(3, 'R1C1', 'R1C2').mod, 3);
});

await runTest('Modular defaults to mod 3', () => {
  // Modular lines in sudoku variants are mod 3 (sets 147, 258, 369) unless
  // stated otherwise, so the UI must offer that as the default argument.
  assert.equal(SudokuConstraint.Modular.ARGUMENT_CONFIG.default, 3);
});

logSuiteComplete('Modular argument validation');

// ============================================================================
// Diagonal argument validation
// ============================================================================

await runTest('Diagonal rejects a direction outside its options', () => {
  // The constructor coerces with +, so anything non-numeric became NaN, and
  // sudoku_builder's `direction > 0` test read that as false and silently emitted
  // the main diagonal. It serialized back to a plausible '.Diagonal~', so two
  // puzzles shipped with a marked diagonal entirely unconstrained.
  assert.throws(() => new SudokuConstraint.Diagonal(), /Invalid Diagonal direction/);
  assert.throws(() => new SudokuConstraint.Diagonal('main'), /Invalid Diagonal direction/);
  assert.throws(() => new SudokuConstraint.Diagonal('anti'), /Invalid Diagonal direction/);
  assert.throws(() => new SudokuConstraint.Diagonal(0), /Invalid Diagonal direction/);
  assert.throws(() => new SudokuConstraint.Diagonal(2), /Invalid Diagonal direction/);
  assert.throws(() => new SudokuConstraint.Diagonal(null), /Invalid Diagonal direction/);
});

await runTest('Diagonal accepts either option, as a number or as a string', () => {
  // Deserialization passes the argument as a string, so validating the raw value
  // instead of the coerced one would reject every already-serialized puzzle.
  assert.equal(new SudokuConstraint.Diagonal(1).direction, 1);
  assert.equal(new SudokuConstraint.Diagonal(-1).direction, -1);
  assert.equal(new SudokuConstraint.Diagonal('1').direction, 1);
  assert.equal(new SudokuConstraint.Diagonal('-1').direction, -1);
});

await runTest('Diagonal round-trips through its serialized form', () => {
  for (const direction of [1, -1]) {
    const text = new SudokuConstraint.Diagonal(direction).toString();
    assert.equal(text, `.Diagonal~${direction}`);
    const [reparsed] = [...SudokuConstraint.Diagonal.makeFromArgs([`${direction}`])];
    assert.equal(reparsed.direction, direction);
  }
});

logSuiteComplete('Diagonal argument validation');

// ============================================================================
// Structured Sum / geometry-based value ranges / Var member ids
// ============================================================================

await runTest('Sum accepts [cell, coeff] pairs', () => {
  const pairForm = new SudokuConstraint.Sum(
    0, 'R1C1', 'R1C2', ['R2C1', -1]);
  const stringForm = new SudokuConstraint.Sum(
    '0_=_1_1_-1', 'R1C1', 'R1C2', 'R2C1');
  assert.equal(pairForm.sum, 0);
  assert.deepEqual(pairForm.coeffs, [1, 1, -1]);
  assert.deepEqual(pairForm.cells, ['R1C1', 'R1C2', 'R2C1']);
  // Both forms serialize identically, and args hold the constructor's
  // actual arguments.
  assert.equal(pairForm.toString(), stringForm.toString());
  assert.deepEqual(pairForm.args, [0, 'R1C1', 'R1C2', ['R2C1', -1]]);
  assert.equal(new SudokuConstraint.Sum(17, 'R1C1').toString(), '.Sum~17~R1C1');
});

await runTest('fnToKey and encodeSpec accept a CellGeometry or Shape', () => {
  const geometry = CellGeometry.fromShapeSpec('6x6');
  const fn = (a, b) => a < b;
  assert.equal(
    SudokuConstraint.Pair.fnToKey(fn, geometry),
    SudokuConstraint.Pair.fnToKey(fn, 6));
  assert.equal(
    SudokuConstraint.Pair.fnToKey(fn, new SudokuConstraint.Shape('6x6')),
    SudokuConstraint.Pair.fnToKey(fn, 6));
  // A geometry carries its valueOffset: a 0-9 grid offsets values by -1.
  const offsetGeometry = CellGeometry.fromShapeSpec('10x10~0-9');
  assert.equal(
    SudokuConstraint.Pair.fnToKey(fn, offsetGeometry),
    SudokuConstraint.Pair.fnToKey(fn, 10, offsetGeometry.valueOffset));
  const spec = { startState: 0, transition: (s) => s, accept: (s) => true };
  assert.equal(
    SudokuConstraint.NFA.encodeSpec(spec, geometry),
    SudokuConstraint.NFA.encodeSpec(spec, 6));
});

await runTest('Var exposes its member cell ids', () => {
  const group = new SudokuConstraint.Var('F', 'flags', 3);
  assert.deepEqual(group.cells(), ['VF1', 'VF2', 'VF3']);
  assert.equal(group.cell(2), 'VF2');
  // A single-cell group uses the bare prefix.
  const single = new SudokuConstraint.Var('M', 'm', 1);
  assert.deepEqual(single.cells(), ['VM']);
  assert.equal(single.cell(1), 'VM');
});

await runTest('Var size accepts rowsxcolumns dimensions', () => {
  const grid = new SudokuConstraint.Var('A', '', '2x3');
  assert.equal(grid.count, 6);
  assert.equal(grid.columns, 3);
  assert.deepEqual(grid.getVarCellGroups(null), [
    { prefix: 'VA', label: '', count: 6, columns: 3 }]);
  // A raw count leaves columns unset (display falls back to the grid width).
  const flat = new SudokuConstraint.Var('B', '', 6);
  assert.equal(flat.count, 6);
  assert.equal(flat.columns, 0);
  // Zero dimensions are not dims; like any other junk size they coerce to 1.
  const zero = new SudokuConstraint.Var('C', '', '0x5');
  assert.equal(zero.count, 1);
  assert.equal(zero.columns, 0);
  // Columns are capped at the max grid dimension.
  assert.equal(new SudokuConstraint.Var('D', '', '2x24').columns, 24);
  assert.throws(() => new SudokuConstraint.Var('E', '', '2x25'),
    /columns must be at most 24/);
});

await runTest('Var.serialize round-trips both size forms', () => {
  const serialize = cs => SudokuConstraint.Var.serialize(cs);
  assert.equal(serialize([new SudokuConstraint.Var('A', '', '9x9')]),
    '.Var~A~~9x9');
  assert.equal(serialize([new SudokuConstraint.Var('A', '', 27)]),
    '.Var~A~~27');
  assert.equal(serialize([new SudokuConstraint.Var('A', '', 1)]), '.Var~A');
  assert.equal(serialize([new SudokuConstraint.Var('A', 'x', '1x1')]),
    '.Var~A~x~1x1');
  for (const size of ['9x9', '2x3', 27, 1]) {
    const c = new SudokuConstraint.Var('Q', 'lbl', size);
    const [reparsed] = SudokuConstraint.Var.makeFromArgs(
      serialize([c]).slice('.Var~'.length).split('~'), null);
    assert.deepEqual(reparsed.getVarCellGroups(null), c.getVarCellGroups(null));
  }
});

logSuiteComplete('Structured args and member ids');

// ============================================================================
// OutsideConstraintBase.fromCells
// ============================================================================

// Diagonal clue (LittleKiller): symmetric, so either ordering of a diagonal's
// cells resolves to the same canonical corner arrowId.
await runTest('LittleKiller.fromCells resolves either diagonal ordering to its corner', () => {
  for (const size of [4, 6, 9]) {
    const geometry = CellGeometry.fromGridSize(size);
    const cellMap = SudokuConstraint.LittleKiller.cellMap(geometry);
    for (const [arrowId, cells] of Object.entries(cellMap)) {
      for (const order of [cells, [...cells].reverse()]) {
        const clue = SudokuConstraint.LittleKiller.fromCells(10, order, geometry);
        assert.equal(clue.arrowId, arrowId, `size ${size}, cells ${cells}`);
        assert.deepEqual(clue.getCells(geometry), cells);
      }
    }
  }
});

// Single-line clue (Sandwich): symmetric, so either ordering of a line
// resolves to the same forward arrowId.
await runTest('Sandwich.fromCells is direction-independent', () => {
  const geometry = CellGeometry.fromGridSize(9);
  for (const [arrowId, cells] of SudokuConstraint.Sandwich.fullLineCellMap(geometry)) {
    if (!arrowId.endsWith(',1')) continue;   // the canonical forward entry
    for (const order of [cells, [...cells].reverse()]) {
      const clue = SudokuConstraint.Sandwich.fromCells(7, order, geometry);
      assert.equal(clue.arrowId, arrowId, `Sandwich ${arrowId}`);
      assert.deepEqual(clue.getCells(geometry), cells);
    }
  }
});

// Double-line clues: directional, so each line+direction entry resolves to its
// own arrowId (iterating both directions proves they are told apart).
const DOUBLE_LINE_CLUES = [
  SudokuConstraint.XSum,
  SudokuConstraint.Skyscraper,
  SudokuConstraint.HiddenSkyscraper,
  SudokuConstraint.NumberedRoom,
  SudokuConstraint.FullRank,
];
for (const cls of DOUBLE_LINE_CLUES) {
  await runTest(`${cls.name}.fromCells resolves each line and direction`, () => {
    const geometry = CellGeometry.fromGridSize(9);
    for (const [arrowId, cells] of cls.fullLineCellMap(geometry)) {
      const clue = cls.fromCells(7, cells, geometry);
      assert.equal(clue.arrowId, arrowId, `${cls.name} ${arrowId}`);
      assert.deepEqual(clue.getCells(geometry), cells);
    }
  });
}

await runTest('fromCells throws when no clue covers the cells', () => {
  const geometry = CellGeometry.fromGridSize(9);
  assert.throws(
    () => SudokuConstraint.LittleKiller.fromCells(10, ['R1C1', 'R1C2'], geometry),
    /No LittleKiller clue covers cells/);
  assert.throws(
    () => SudokuConstraint.XSum.fromCells(7, ['R1C1', 'R2C2'], geometry),
    /No XSum clue covers cells/);
});

logSuiteComplete('OutsideConstraintBase.fromCells');

// ============================================================================
// ConnectedValues
// ============================================================================

await runTest('ConnectedValues accepts a number value', () => {
  const constraint = new SudokuConstraint.ConnectedValues('VS', 1);
  assert.equal(constraint.values, '1');
  assert.equal(constraint.toString(), '.ConnectedValues~VS~1');
});

await runTest('ConnectedValues accepts an array of values', () => {
  const constraint = new SudokuConstraint.ConnectedValues('VS', [1, 2, 3]);
  assert.equal(constraint.values, '1_2_3');
  assert.equal(constraint.toString(), '.ConnectedValues~VS~1_2_3');
});

await runTest('ConnectedValues accepts the serialized string', () => {
  const constraint = new SudokuConstraint.ConnectedValues('VS', '1_2');
  assert.equal(constraint.values, '1_2');
  assert.equal(constraint.toString(), '.ConnectedValues~VS~1_2');
});

await runTest('ConnectedValues serializes each input form identically', () => {
  const expected = '.ConnectedValues~VS~1_2';
  for (const values of [[1, 2], ['1', '2'], '1_2']) {
    assert.equal(
      new SudokuConstraint.ConnectedValues('VS', values).toString(), expected);
  }
});

await runTest('ConnectedValues accepts an empty group prefix (the main grid)', () => {
  const constraint = new SudokuConstraint.ConnectedValues('', [1, 2]);
  assert.equal(constraint.groupPrefix, '');
  assert.equal(constraint.toString(), '.ConnectedValues~~1_2');
  // The grid case covers every grid cell.
  const cells = constraint.getCells(geometry9x9);
  assert.equal(cells.length, geometry9x9.numGridCells);
  assert.deepEqual([cells[0], cells.at(-1)], ['R1C1', 'R9C9']);
});

await runTest('ConnectedValues accepts an optional size', () => {
  // A number or the serialized string form; without one, size is null and
  // the serialization is unchanged.
  const sized = new SudokuConstraint.ConnectedValues('VS', [1, 2], 10);
  assert.equal(sized.size, 10);
  assert.equal(sized.toString(), '.ConnectedValues~VS~1_2~10');
  const parsed = new SudokuConstraint.ConnectedValues('VS', '1_2', '10');
  assert.equal(parsed.size, 10);
  assert.equal(parsed.toString(), '.ConnectedValues~VS~1_2~10');
  const unsized = new SudokuConstraint.ConnectedValues('VS', [1, 2]);
  assert.equal(unsized.size, null);
  assert.equal(unsized.toString(), '.ConnectedValues~VS~1_2');
});

await runTest('ConnectedValues rejects invalid sizes', () => {
  for (const size of [0, -1, 1.5, 'x']) {
    assert.throws(
      () => new SudokuConstraint.ConnectedValues('VS', [1], size),
      /size must be a positive integer/);
  }
});

await runTest('ConnectedValues rejects nested value arrays', () => {
  // These used to stringify to '1_2_3', silently merging the sets into a single
  // connectivity constraint over their union.
  assert.throws(
    () => new SudokuConstraint.ConnectedValues('VS', [[1], [2], [3]]),
    { message: /must be a flat value set/ });
  assert.throws(
    () => new SudokuConstraint.ConnectedValues('VS', [1, [2, 3]]),
    { message: /must be a flat value set/ });
});

await runTest('ConnectedValues is not defined without its cell group', () => {
  const geometry = CellGeometry.fromGridSize(9);
  const constraint = new SudokuConstraint.ConnectedValues('VA', [1, 2]);
  assert.equal(constraint.isDefinedFor(geometry), false);

  geometry.addVarCellsForConstraints([new SudokuConstraint.Var('A', '', 9)]);
  assert.equal(constraint.isDefinedFor(geometry), true);

  // The grid is always present.
  assert.equal(
    new SudokuConstraint.ConnectedValues('', [1]).isDefinedFor(geometry), true);
});

logSuiteComplete('ConnectedValues');

// ============================================================================
// LookAndSay
// ============================================================================

await runTest('LookAndSay serializes its clue', () => {
  const constraint = new SudokuConstraint.LookAndSay(1223, 'R1C1', 'R1C2', 'R1C3');
  assert.equal(constraint.clue, '1223');
  assert.equal(constraint.toString(), '.LookAndSay~1223~R1C1~R1C2~R1C3');
  assert.equal(constraint.chipLabel(), 'Look and Say (1223)');
});

await runTest('LookAndSay rejects malformed clues at construction', () => {
  // Odd number of digits.
  assert.throws(() => new SudokuConstraint.LookAndSay('234', 'R1C1', 'R1C2'));
  // Non-digit characters.
  assert.throws(() => new SudokuConstraint.LookAndSay('2x', 'R1C1', 'R1C2'));
});

await runTest('CellArgs does not mutate looped cell arrays when rebuilding a parsed loop', async () => {
  const { CellArgs } = await import('../../js/sudoku_constraint.js');
  const { SudokuParser } = await import('../../js/sudoku_parser.js');
  const { SudokuBuilder } = await import('../../js/solver/sudoku_builder.js');

  const frozen = Object.freeze(['R1C1', 'R1C2', 'R2C1', 'R2C2', 'LOOP']);
  const cellArgs = new CellArgs(frozen, 'SumLine');
  assert.equal(cellArgs.isLoop(), true);
  assert.deepEqual(cellArgs.cells(), ['R1C1', 'R1C2', 'R2C1', 'R2C2']);

  const parsed = SudokuParser.parseText('.Shape~2x2~2~Raw.SumLine~3~R1C1~R1C2~R2C1~R2C2~LOOP');
  const serializedBefore = parsed.toString();
  assert.equal(SudokuBuilder.build(parsed).countSolutions(), 6);
  assert.equal(parsed.toString(), serializedBefore);
  assert.equal(SudokuBuilder.build(parsed).countSolutions(), 6);
});

logSuiteComplete('LookAndSay');
