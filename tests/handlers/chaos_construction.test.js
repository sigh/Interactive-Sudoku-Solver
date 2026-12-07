import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import {
  createAccumulator,
  assertTouched,
  createCellExclusions,
  createStateAllocator,
  valueMask,
} from '../helpers/grid_test_utils.js';

ensureGlobalEnvironment();

const { CellGeometry } = await import('../../js/cell_geometry.js');
const { SudokuConstraint } = await import('../../js/sudoku_constraint.js');
const { LookupTables } = await import('../../js/solver/lookup_tables.js');
const {
  ChaosConstruction,
  ChaosArrow,
  ChaosCount,
  ChaosFixedValueRegionExclusion,
} = await import('../../js/solver/chaos_handler.js');

const makeChaosGrid = (geometry) => {
  const grid = new Uint16Array(
    geometry.totalCells() + geometry.numGridCells * 2 + geometry.numGridCells / geometry.numValues);
  grid.fill(LookupTables.get(geometry.numValues).allValues, 0, geometry.totalCells());
  return grid;
};

const makeChaosContext = (shapeSpec = '2x2', configureGrid = null) => {
  const geometry = CellGeometry.fromShapeSpec(shapeSpec);
  const constraint = new SudokuConstraint.ChaosConstruction();
  geometry.addVarCellsForConstraints([constraint]);

  const grid = makeChaosGrid(geometry);

  const regionCells = geometry.varCellsForGroup('CC');
  const gridCells = Uint8Array.from({ length: geometry.numGridCells }, (_, i) => i);
  const regionCellOffset = regionCells[0];
  const handler = new ChaosConstruction(geometry.numGridCells, regionCellOffset, geometry.numValues);
  configureGrid?.({ geometry, grid, regionCells, handler });
  const cellExclusions = createCellExclusions({
    allUnique: false,
    numCells: geometry.totalCells(),
  });

  handler.selectPriorityAnchorCells(geometry, new Int32Array(geometry.totalCells()));
  const stateAllocator = createStateAllocator(grid, geometry.totalCells());
  const initialized = handler.initialize(
    grid, cellExclusions, geometry, stateAllocator);
  return {
    geometry, grid, gridCells, regionCells, regionCellOffset, handler,
    cellExclusions, stateAllocator, initialized,
  };
};

const enforce = (context) => {
  const acc = createAccumulator();
  const result = context.handler.enforceConsistency(context.grid, acc);
  return { result, acc };
};

await runTest('ChaosConstruction preserves rectangular partitions through distance pruning', () => {
  for (const shape of ['4x2', '2x4', '16x2', '2x16']) {
    const context = makeChaosContext(shape);
    const { geometry, grid, regionCells } = context;
    assert.equal(context.initialized, true);
    assert.equal(enforce(context).result, true);
    // Each long row/column is a valid connected region. Its labels must
    // survive even when the distance budget exceeds the number of regions.
    for (let cell = 0; cell < geometry.numGridCells; cell++) {
      const region = geometry.numCols === 2 ? cell % 2 : (cell / geometry.numCols | 0);
      assert.ok(grid[regionCells[cell]] & (1 << region), `${shape}: cell ${cell}`);
    }
  }
});

const makeShardArrow = (context, controlCell, regionRunArms) => {
  const regionArms = regionRunArms.map(arm => arm.map(c => context.regionCells[c]));
  const handler = new ChaosArrow(controlCell, regionArms, regionRunArms, 0, context.geometry.numValues);
  handler.attachRegionShardState(context.handler.regionShardState());
  assert.equal(handler.initialize(
    context.grid, context.cellExclusions, context.geometry, context.stateAllocator), true);
  return handler;
};

const enforceShardArrow = (arrowHandler, context) => {
  assert.equal(arrowHandler.enforceConsistency(context.grid, createAccumulator()), true);
};

const makeShardCount = (context, controlCell, runCells) => {
  const regionCells = runCells.map(cell => context.regionCells[cell]);
  const handler = new ChaosCount(controlCell, regionCells, runCells, 0);
  handler.attachRegionShardState(context.handler.regionShardState());
  assert.equal(handler.initialize(
    context.grid, context.cellExclusions, context.geometry, context.stateAllocator), true);
  return handler;
};

const enforceShardCount = (countHandler, context) => {
  assert.equal(countHandler.enforceConsistency(context.grid, createAccumulator()), true);
};

const makeChaosCount = (geometry, controlCell, regionCells, grid) => {
  const regionOffset = geometry.varCellsForGroup('CC')[0];
  const runCells = regionCells.map(c => c - regionOffset);
  const handler = new ChaosCount(controlCell, regionCells, runCells, 0);
  const cellExclusions = createCellExclusions({ allUnique: false, numCells: geometry.totalCells() });
  const stateAllocator = createStateAllocator(grid, geometry.totalCells());
  assert.equal(handler.initialize(grid, cellExclusions, geometry, stateAllocator), true);
  return handler;
};

const isFixedMask = mask => mask && !(mask & (mask - 1));

const regionShardParent = (handler, grid, cell) => grid[handler._regionShardOffset + cell];
const possibleRegionCount = (handler, region) => handler._regions.scanData[region] & 0x1ff;
const fixedRegionCount = (handler, region) => (handler._regions.scanData[region] >>> 9) & 0x1f;

const fullChaosGridIsValid = (geometry, values, regions) => {
  const allValues = LookupTables.get(geometry.numValues).allValues;
  const numRegions = geometry.numGridCells / geometry.numValues;
  const regionMask = (1 << numRegions) - 1;
  let previousSeen = 1;

  for (let cell = 0; cell < geometry.numGridCells; cell++) {
    const allowed = (previousSeen | (previousSeen << 1)) & regionMask;
    if (!(regions[cell] & allowed)) return false;
    previousSeen |= regions[cell];
  }
  if (previousSeen !== regionMask) return false;

  for (let region = 0; region < numRegions; region++) {
    const regionBit = 1 << region;
    const cells = [];
    let valuesSeen = 0;
    for (let cell = 0; cell < geometry.numGridCells; cell++) {
      if (regions[cell] !== regionBit) continue;
      if (valuesSeen & values[cell]) return false;
      valuesSeen |= values[cell];
      cells.push(cell);
    }
    if (cells.length !== geometry.numValues || valuesSeen !== allValues) return false;

    const seen = new Set([cells[0]]);
    const queue = [cells[0]];
    for (let i = 0; i < queue.length; i++) {
      const cell = queue[i];
      const row = cell / geometry.numCols | 0;
      const col = cell % geometry.numCols;
      for (const [dr, dc] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) {
        const nextRow = row + dr;
        const nextCol = col + dc;
        if (nextRow < 0 || nextCol < 0
          || nextRow >= geometry.numRows || nextCol >= geometry.numCols) {
          continue;
        }
        const next = nextRow * geometry.numCols + nextCol;
        if (regions[next] !== regionBit || seen.has(next)) continue;
        seen.add(next);
        queue.push(next);
      }
    }
    if (seen.size !== cells.length) return false;
  }

  return true;
};

const partialChaosGridHasCompletion = (geometry, partialValues, partialRegions) => {
  const values = new Array(geometry.numGridCells);
  const regions = new Array(geometry.numGridCells);

  const assignRegions = (cell) => {
    if (cell === geometry.numGridCells) return fullChaosGridIsValid(geometry, values, regions);
    const numRegions = geometry.numGridCells / geometry.numValues;
    for (let region = 0; region < numRegions; region++) {
      const regionBit = 1 << region;
      if (!(partialRegions[cell] & regionBit)) continue;
      regions[cell] = regionBit;
      if (assignRegions(cell + 1)) return true;
    }
    return false;
  };

  const assignValues = (cell) => {
    if (cell === geometry.numGridCells) return assignRegions(0);
    for (let valueIndex = 0; valueIndex < geometry.numValues; valueIndex++) {
      const value = 1 << valueIndex;
      if (!(partialValues[cell] & value)) continue;
      values[cell] = value;
      if (assignValues(cell + 1)) return true;
    }
    return false;
  };

  return assignValues(0);
};

await runTest('ChaosConstruction defines one visible region cell per grid cell', () => {
  const geometry = CellGeometry.fromGridSize(4);
  const constraint = new SudokuConstraint.ChaosConstruction();
  assert.deepEqual(constraint.getVarCellGroups(geometry), [{
    prefix: 'CC',
    label: 'Chaos regions',
    count: 16,
    columns: 4,
  }]);

  geometry.addVarCellsForConstraints([constraint]);
  assert.equal(geometry.totalCells(), 32);
  assert.deepEqual(geometry.varCellsForGroup('CC').slice(0, 4), [16, 17, 18, 19]);
});

await runTest('ChaosConstruction accepts non-square grids', () => {
  // 2x3 has regionSize=3 (max), numRegions=2 — valid.
  const geometry = CellGeometry.fromShapeSpec('2x3');
  const constraint = new SudokuConstraint.ChaosConstruction();
  geometry.addVarCellsForConstraints([constraint]);

  const grid = makeChaosGrid(geometry);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = new ChaosConstruction(geometry.numGridCells, regionCells[0], geometry.numValues);

  assert.equal(
    handler.initialize(
      grid,
      createCellExclusions({ allUnique: false, numCells: geometry.totalCells() }),
      geometry,
      createStateAllocator(grid, geometry.totalCells())),
    true);
});

await runTest('ChaosConstruction rejects region size larger than the number of values', () => {
  // 3x3 grid, 3 values: regionSize=9 divides 9 cells but a region cannot hold
  // 9 distinct values.
  const geometry = CellGeometry.fromShapeSpec('3x3');
  const constraint = new SudokuConstraint.ChaosConstruction();
  geometry.addVarCellsForConstraints([constraint]);

  const grid = makeChaosGrid(geometry);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = new ChaosConstruction(geometry.numGridCells, regionCells[0], 9);

  assert.throws(
    () => handler.initialize(
      grid,
      createCellExclusions({ allUnique: false, numCells: geometry.totalCells() }),
      geometry,
      createStateAllocator(grid, geometry.totalCells())),
    /region size cannot exceed the number of values/);
});

await runTest('ChaosConstruction rejects region size that does not divide grid cell count', () => {
  // 4x5 = 20 cells, regionSize=3 — 20 % 3 !== 0.
  const geometry = CellGeometry.fromShapeSpec('4x5');
  const constraint = new SudokuConstraint.ChaosConstruction();
  geometry.addVarCellsForConstraints([constraint]);

  const grid = makeChaosGrid(geometry);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = new ChaosConstruction(geometry.numGridCells, regionCells[0], 3);

  assert.throws(
    () => handler.initialize(
      grid,
      createCellExclusions({ allUnique: false, numCells: geometry.totalCells() }),
      geometry,
      createStateAllocator(grid, geometry.totalCells())),
    /divisible by region size/);
});

await runTest('ChaosConstruction rejects region size smaller than 2', () => {
  const geometry = CellGeometry.fromShapeSpec('4x4');
  const constraint = new SudokuConstraint.ChaosConstruction();
  geometry.addVarCellsForConstraints([constraint]);

  const grid = makeChaosGrid(geometry);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = new ChaosConstruction(geometry.numGridCells, regionCells[0], 1);

  assert.throws(
    () => handler.initialize(
      grid,
      createCellExclusions({ allUnique: false, numCells: geometry.totalCells() }),
      geometry,
      createStateAllocator(grid, geometry.totalCells())),
    /region size of at least 2/);
});

await runTest('ChaosConstruction rejects more regions than available values', () => {
  // 6x6 = 36 cells, regionSize = 4 => 9 regions, but only 6 values fit in CC masks.
  const geometry = CellGeometry.fromShapeSpec('6x6');
  const constraint = new SudokuConstraint.ChaosConstruction();
  geometry.addVarCellsForConstraints([constraint]);

  const grid = makeChaosGrid(geometry);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = new ChaosConstruction(geometry.numGridCells, regionCells[0], 4);

  assert.throws(
    () => handler.initialize(
      grid,
      createCellExclusions({ allUnique: false, numCells: geometry.totalCells() }),
      geometry,
      createStateAllocator(grid, geometry.totalCells())),
    /region count cannot exceed the number of values/);
});

await runTest('ChaosConstruction priority is a low global floor', () => {
  const context = makeChaosContext('4x4');
  assert.equal(context.handler.priority(), 2);
});

await runTest('ChaosConstruction initializes canonical region candidates', () => {
  const context = makeChaosContext('4x4');
  const { grid, regionCells, initialized } = context;

  assert.equal(initialized, true);
  assert.equal(grid[regionCells[0]], valueMask(1));
  assert.equal(grid[regionCells[1]], valueMask(1, 2, 3, 4));
  assert.equal(grid[regionCells[2]], valueMask(1, 2, 3, 4));
  assert.equal(grid[regionCells[3]], valueMask(1, 2, 3, 4));
  assert.equal(grid[regionCells[4]], valueMask(1, 2, 3, 4));
  assert.equal(grid[regionCells[7]], valueMask(2));
  assert.equal(grid[regionCells[13]], valueMask(3));
});

await runTest('ChaosCount prunes control candidates to feasible match counts', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
  const grid = makeChaosGrid(geometry);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = makeChaosCount(geometry, 0, [regionCells[0], regionCells[1], regionCells[2]], grid);

  grid[regionCells[0]] = valueMask(2);
  grid[regionCells[1]] = valueMask(2);
  grid[regionCells[2]] = valueMask(3);

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
  assert.equal(grid[0], valueMask(2));
  assertTouched(acc, [0]);
});

const makeEnclosedCount = (geometry, runCells) => {
  const grid = makeChaosGrid(geometry);
  const regionCells = geometry.varCellsForGroup('CC');
  const counted = runCells.map(p => regionCells[p]);
  const handler = new ChaosCount(0, counted, runCells, 0);
  const ok = handler.initialize(
    grid,
    createCellExclusions({ allUnique: false, numCells: geometry.totalCells() }),
    geometry,
    createStateAllocator(grid, geometry.totalCells()));
  return { handler, grid, ok };
};

await runTest('ChaosCount removes count 1 when the first cell is enclosed', () => {
  // First counted cell is corner 0; its neighbours (1 right, 4 down) are both
  // counted, so it is enclosed and the count can never be 1.
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
  const { grid, ok } = makeEnclosedCount(geometry, [0, 1, 4]);
  assert.equal(ok, true);
  assert.equal(grid[0] & valueMask(1), 0);          // count 1 gone
  assert.equal(grid[0], valueMask(2) | valueMask(3)); // counts 2,3 remain
});

await runTest('ChaosCount keeps count 1 when the first cell is not enclosed', () => {
  // Missing the down-neighbour (4), so the first cell is not enclosed.
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
  const { grid, ok } = makeEnclosedCount(geometry, [0, 1]);
  assert.equal(ok, true);
  assert.notEqual(grid[0] & valueMask(1), 0);       // count 1 still possible
});

await runTest('ChaosCount removes the infeasible count 0 in a 0-indexed grid', () => {
  // 0-3 grid (valueOffset -1): count k sits at value k+1, so count 0 is value 1.
  // The count is never 0 (the first cell is always counted), so value 1 is removed
  // even when the first cell is not enclosed.
  const geometry = CellGeometry.fromShapeSpec('4x4~0-3');
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
  const { grid, ok } = makeEnclosedCount(geometry, [0, 1]);  // not enclosed
  assert.equal(ok, true);
  assert.equal(grid[0] & valueMask(1), 0);          // count 0 (value 1) removed
  assert.notEqual(grid[0] & valueMask(2), 0);       // count 1 (value 2) still ok
});

await runTest('ChaosCount removes counts 0 and 1 through the offset when enclosed', () => {
  const geometry = CellGeometry.fromShapeSpec('4x4~0-3');  // valueOffset -1
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
  const { grid, ok } = makeEnclosedCount(geometry, [0, 1, 4]);
  assert.equal(ok, true);
  // count 0 (value 1) and count 1 (value 2) gone; counts 2,3 (values 3,4) remain.
  assert.equal(grid[0], valueMask(3) | valueMask(4));
});

await runTest('ChaosCount: enclosed first cell needs an extra in-region neighbour', () => {
  // First cell (corner 0) is enclosed by counted cells 1, 4. A non-neighbour
  // counted cell (5) is fixed to the first cell's region, but neither neighbour
  // is — so a neighbour must still join, forcing the count to >= 3.
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
  const regionCells = geometry.varCellsForGroup('CC');
  const { handler, grid, ok } = makeEnclosedCount(geometry, [0, 1, 4, 5]);
  assert.equal(ok, true);
  const allRegions = (1 << (geometry.numGridCells / 4)) - 1;  // regionSize 4 -> 4 regions
  grid[regionCells[0]] = valueMask(2);  // first cell fixed to region 2
  grid[regionCells[1]] = allRegions;    // neighbour, open
  grid[regionCells[4]] = allRegions;    // neighbour, open
  grid[regionCells[5]] = valueMask(2);  // non-neighbour fixed to region 2
  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  // count is first + cell 5 + one of {1,4} >= 3, so counts 1 and 2 are removed.
  assert.equal(grid[0], valueMask(3) | valueMask(4));
});

await runTest('ChaosCount maps the control value through the geometry value offset', () => {
  // On a 0-8 style grid (valueOffset -1) the control's displayed count is one
  // less than its stored value, so a count of 2 fixes the control to value 3.
  const geometry = CellGeometry.fromShapeSpec('4x4~0-3');
  assert.equal(geometry.valueOffset, -1);
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
  const grid = makeChaosGrid(geometry);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = makeChaosCount(geometry, 0, [regionCells[0], regionCells[1], regionCells[2]], grid);

  grid[regionCells[0]] = valueMask(2);
  grid[regionCells[1]] = valueMask(2);
  grid[regionCells[2]] = valueMask(3);

  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  assert.equal(grid[0], valueMask(3));
});

await runTest('ChaosCount prunes unsupported first region candidates', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
  const grid = makeChaosGrid(geometry);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = makeChaosCount(geometry, 0, [regionCells[0], regionCells[1], regionCells[2]], grid);

  grid[0] = valueMask(3);
  grid[regionCells[0]] = valueMask(1) | valueMask(2);
  grid[regionCells[1]] = valueMask(1);
  grid[regionCells[2]] = valueMask(1);

  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  assert.equal(grid[regionCells[0]], valueMask(1));
});

await runTest('ChaosCount rejects impossible fixed counts', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
  const grid = makeChaosGrid(geometry);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = makeChaosCount(geometry, 0, [regionCells[0], regionCells[1]], grid);

  grid[0] = valueMask(1);
  grid[regionCells[0]] = valueMask(2);
  grid[regionCells[1]] = valueMask(2);

  assert.equal(handler.enforceConsistency(grid, createAccumulator()), false);
});

await runTest('ChaosCount prunes counted cells when control forces no extra matches', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
  const grid = makeChaosGrid(geometry);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = makeChaosCount(geometry, 0, [regionCells[0], regionCells[1], regionCells[2]], grid);

  grid[0] = valueMask(1);
  grid[regionCells[0]] = valueMask(2);
  grid[regionCells[1]] = valueMask(2) | valueMask(3);
  grid[regionCells[2]] = valueMask(1) | valueMask(2) | valueMask(4);

  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  assert.equal(grid[regionCells[1]], valueMask(3));
  assert.equal(grid[regionCells[2]], valueMask(1) | valueMask(4));
});

await runTest('ChaosCount prunes counted cells when control forces all matches', () => {
  const geometry = CellGeometry.fromGridSize(4);
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
  const grid = makeChaosGrid(geometry);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = makeChaosCount(geometry, 0, [regionCells[0], regionCells[1], regionCells[2]], grid);

  grid[0] = valueMask(3);
  grid[regionCells[0]] = valueMask(2);
  grid[regionCells[1]] = valueMask(2) | valueMask(3);
  grid[regionCells[2]] = valueMask(2) | valueMask(4);

  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  assert.equal(grid[regionCells[1]], valueMask(2));
  assert.equal(grid[regionCells[2]], valueMask(2));
});

await runTest('ChaosCount merges contiguous fixed matching region cells into shards', () => {
  const context = makeChaosContext('4x4');
  const { grid, regionCells, handler } = context;
  const countHandler = makeShardCount(context, 0, [5, 6, 9]);

  grid[regionCells[5]] = valueMask(2);
  grid[regionCells[6]] = valueMask(2);
  grid[regionCells[9]] = valueMask(2);

  enforceShardCount(countHandler, context);
  assert.equal(regionShardParent(handler, grid, 5), regionShardParent(handler, grid, 6));
  assert.equal(regionShardParent(handler, grid, 5), regionShardParent(handler, grid, 9));
});

await runTest('ChaosCount does not shard-merge non-contiguous fixed matching region cells', () => {
  const context = makeChaosContext('4x4');
  const { grid, regionCells, handler } = context;
  const countHandler = makeShardCount(context, 0, [5, 10]);

  grid[regionCells[5]] = valueMask(2);
  grid[regionCells[10]] = valueMask(2);

  enforceShardCount(countHandler, context);
  assert.notEqual(regionShardParent(handler, grid, 5), regionShardParent(handler, grid, 10));
});

await runTest('ChaosConstruction priority anchor selection does not mutate grid', () => {
  const geometry = CellGeometry.fromShapeSpec('4x4');
  const constraint = new SudokuConstraint.ChaosConstruction();
  geometry.addVarCellsForConstraints([constraint]);

  const grid = makeChaosGrid(geometry);
  const beforeSelection = grid.slice();
  const handler = new ChaosConstruction(geometry.numGridCells, geometry.varCellsForGroup('CC')[0], geometry.numValues);

  handler.selectPriorityAnchorCells(geometry, new Int32Array(geometry.totalCells()));
  assert.deepEqual(grid, beforeSelection);
});

await runTest('ChaosConstruction uses one anchor when no separated triple exists', () => {
  const context = makeChaosContext('3x3');
  const { grid, regionCells, initialized } = context;

  assert.equal(initialized, true);
  assert.equal(grid[regionCells[0]], valueMask(1));
  assert.equal(grid[regionCells[5]], valueMask(1, 2, 3));
  assert.equal(grid[regionCells[7]], valueMask(1, 2, 3));
});

await runTest('ChaosConstruction anchor separation uses regionSize not numCols for tall grids', () => {
  // 4x3: numRows=4, numCols=3, regionSize=4, numRegions=3
  // With numCols (3) as threshold: triple [0,5,9] passes since dist(0,9)=3 >= 3, but 3 < regionSize=4
  // With regionSize (4) as threshold: no triple has all pairwise distances >= 4, so falls back to [0]
  const geometry = CellGeometry.fromShapeSpec('4x3');
  const constraint = new SudokuConstraint.ChaosConstruction();
  geometry.addVarCellsForConstraints([constraint]);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = new ChaosConstruction(geometry.numGridCells, regionCells[0], geometry.numValues);
  handler.selectPriorityAnchorCells(geometry, new Int32Array(geometry.totalCells()));
  assert.deepEqual(handler._canonicalAnchorCells, [0]);
});

await runTest('ChaosConstruction returned anchors have pairwise Manhattan distance at least regionSize', () => {
  const geometry = CellGeometry.fromShapeSpec('4x4');
  const constraint = new SudokuConstraint.ChaosConstruction();
  geometry.addVarCellsForConstraints([constraint]);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = new ChaosConstruction(geometry.numGridCells, regionCells[0], geometry.numValues);
  handler.selectPriorityAnchorCells(geometry, new Int32Array(geometry.totalCells()));

  const anchors = handler._canonicalAnchorCells;
  assert.equal(anchors.length, 3);
  const { numCols } = geometry;
  const regionSize = geometry.numValues;
  const manhattan = (a, b) =>
    Math.abs((a / numCols | 0) - (b / numCols | 0)) + Math.abs(a % numCols - b % numCols);
  for (let i = 0; i < anchors.length; i++) {
    for (let j = i + 1; j < anchors.length; j++) {
      const dist = manhattan(anchors[i], anchors[j]);
      assert.ok(dist >= regionSize,
        `anchors ${anchors[i]} and ${anchors[j]}: dist=${dist} < regionSize=${regionSize}`);
    }
  }
});

await runTest('ChaosConstruction exits early with single anchor when numRegions < 3 (tall 4x2)', () => {
  // 4x2: numRows=4, numCols=2, regionSize=4, numRegions=2 — hits the numRegions<3 early return
  const geometry = CellGeometry.fromShapeSpec('4x2');
  const constraint = new SudokuConstraint.ChaosConstruction();
  geometry.addVarCellsForConstraints([constraint]);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = new ChaosConstruction(geometry.numGridCells, regionCells[0], geometry.numValues);
  handler.selectPriorityAnchorCells(geometry, new Int32Array(geometry.totalCells()));
  assert.deepEqual(handler._canonicalAnchorCells, [0]);
});

await runTest('ChaosConstruction falls back to single anchor when no sufficiently separated triple exists (wide 3x4)', () => {
  // 3x4: numRows=3, numCols=4, regionSize=4, numRegions=3 — enough regions but no triple
  // with all pairwise Manhattan distance >= 4 exists in this narrow grid.
  // Max distance = 2+3=5, but three mutually-distant cells cannot be found.
  const geometry = CellGeometry.fromShapeSpec('3x4');
  const constraint = new SudokuConstraint.ChaosConstruction();
  geometry.addVarCellsForConstraints([constraint]);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = new ChaosConstruction(geometry.numGridCells, regionCells[0], geometry.numValues);
  handler.selectPriorityAnchorCells(geometry, new Int32Array(geometry.totalCells()));
  assert.deepEqual(handler._canonicalAnchorCells, [0]);
});

await runTest('ChaosConstruction anchor selection picks highest-scoring valid triple via cell priorities', () => {
  // 6x6: multiple valid triples exist; boost cell 23 (r3,c5, right-column edge cell)
  // so the algorithm prefers any triple containing it over the default first-found triple.
  // Triple (0, 23, 31): dist(0,23)=8, dist(0,31)=6, dist(23,31)=6 — all >= regionSize=6.
  const geometry = CellGeometry.fromShapeSpec('6x6');
  const constraint = new SudokuConstraint.ChaosConstruction();
  geometry.addVarCellsForConstraints([constraint]);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = new ChaosConstruction(geometry.numGridCells, regionCells[0], geometry.numValues);

  const priorities = new Int32Array(geometry.totalCells());
  priorities[23] = 100;
  priorities[regionCells[0] + 23] = 100;
  handler.selectPriorityAnchorCells(geometry, priorities);

  assert.deepEqual(handler._canonicalAnchorCells, [0, 23, 31]);
});

await runTest('ChaosConstruction rejects conflicting default canonical anchor during initialization', () => {
  assert.equal(makeChaosContext('4x4', ({ grid, regionCells }) => {
    grid[regionCells[0]] = valueMask(2);
  }).initialized, false);
});

await runTest('ChaosConstruction default anchor is applied without priority selection', () => {
  const geometry = CellGeometry.fromShapeSpec('4x4');
  const constraint = new SudokuConstraint.ChaosConstruction();
  geometry.addVarCellsForConstraints([constraint]);

  const grid = makeChaosGrid(geometry);
  const regionCells = geometry.varCellsForGroup('CC');
  const handler = new ChaosConstruction(geometry.numGridCells, regionCells[0], geometry.numValues);

  const initialized = handler.initialize(
    grid,
    createCellExclusions({ allUnique: false, numCells: geometry.totalCells() }),
    geometry,
    createStateAllocator(grid, geometry.totalCells()));
  assert.equal(initialized, true);
  assert.equal(grid[regionCells[0]], valueMask(1));
  assert.equal(grid[regionCells[7]], valueMask(1, 2, 3, 4));
  assert.equal(grid[regionCells[13]], valueMask(1, 2, 3, 4));
});

await runTest('ChaosConstruction rejects non-canonical fixed labels', () => {
  const context = makeChaosContext('6x6');
  const { grid, regionCells } = context;

  grid[regionCells[1]] = valueMask(5);
  assert.equal(enforce(context).result, false);
});

await runTest('ChaosConstruction removes completed region labels from other cells', () => {
  const context = makeChaosContext('3x3');
  const { grid, regionCells } = context;

  grid[regionCells[0]] = valueMask(1);
  grid[regionCells[1]] = valueMask(1);
  grid[regionCells[3]] = valueMask(1);
  grid[regionCells[4]] = valueMask(1, 2, 3);

  assert.equal(enforce(context).result, true);
  assert.equal(grid[regionCells[4]] & valueMask(1), 0);
});

await runTest('ChaosConstruction rejects regions with too many fixed cells', () => {
  const context = makeChaosContext('2x2');
  const { grid, regionCells } = context;

  grid[regionCells[0]] = valueMask(1);
  grid[regionCells[1]] = valueMask(1);
  grid[regionCells[2]] = valueMask(1);

  assert.equal(enforce(context).result, false);
});

await runTest('ChaosConstruction rejects disconnected fixed region cells', () => {
  const context = makeChaosContext('3x3');
  const { grid, regionCells } = context;

  grid[regionCells[0]] = valueMask(1);
  grid[regionCells[8]] = valueMask(1);

  assert.equal(enforce(context).result, false);
});

await runTest('ChaosConstruction removes region candidates too far from fixed cells', () => {
  const context = makeChaosContext('3x3');
  const { grid, regionCells } = context;

  grid[regionCells[0]] = valueMask(1);

  assert.equal(enforce(context).result, true);
  assert.notEqual(grid[regionCells[2]] & valueMask(1), 0);
  assert.equal(grid[regionCells[5]] & valueMask(1), 0);
  assert.equal(grid[regionCells[7]] & valueMask(1), 0);
  assert.equal(grid[regionCells[8]] & valueMask(1), 0);
});

await runTest('ChaosConstruction distance pruning takes whole shards together', () => {
  const context = makeChaosContext('3x3', ({ grid, regionCells }) => {
    grid[0] = valueMask(1);
    grid[1] = valueMask(3);
    grid[3] = valueMask(2);
    grid[regionCells[0]] = valueMask(1);
    grid[regionCells[1]] = valueMask(1);
    grid[regionCells[3]] = valueMask(1, 2);
    grid[regionCells[4]] = valueMask(1, 2);
  });
  enforceShardArrow(makeShardArrow(context, 3, [[3, 4]]), context);
  const { grid, regionCells } = context;

  assert.equal(enforce(context).result, true);
  assert.equal(grid[regionCells[3]] & valueMask(1), 0);
  assert.equal(grid[regionCells[4]] & valueMask(1), 0);
});

await runTest('ChaosConstruction forces a single flexible door from a fixed component', () => {
  const context = makeChaosContext('3x3');
  const { grid, regionCells } = context;

  grid[regionCells[0]] = valueMask(1);
  grid[regionCells[1]] = valueMask(1, 2);
  grid[regionCells[2]] = valueMask(1, 2);
  grid[regionCells[3]] = valueMask(2, 3);
  grid[regionCells[4]] = valueMask(1, 2, 3);

  assert.equal(enforce(context).result, true);
  assert.equal(grid[regionCells[1]], valueMask(1));
  assert.notEqual(grid[regionCells[2]] & valueMask(1), 0);
});

await runTest('ChaosConstruction connectivity cache tracks possible region candidates', () => {
  const context = makeChaosContext('3x3');
  const { grid, regionCells, handler } = context;
  const acc = createAccumulator();

  assert.equal(handler._rebuildShards(grid, acc, handler._shards), true);
  assert.equal(handler._scanRegionCandidates(grid, handler._shards, handler._regions), true);
  const previousPossibleCount = possibleRegionCount(handler, 0);
  const previousFixedCount = fixedRegionCount(handler, 0);
  handler._connectivityDirtyRegionsMask = 0;

  grid[regionCells[1]] = valueMask(1);
  grid[regionCells[2]] = valueMask(2, 3);

  assert.equal(handler._rebuildShards(grid, acc, handler._shards), true);
  assert.equal(handler._scanRegionCandidates(grid, handler._shards, handler._regions), true);
  assert.equal(possibleRegionCount(handler, 0), previousPossibleCount - 2);
  assert.equal(fixedRegionCount(handler, 0), previousFixedCount + 1);
  assert.notEqual(handler._connectivityDirtyRegionsMask & valueMask(1), 0);
});

await runTest('ChaosConstruction checks connectivity after deferring for a hidden single', () => {
  const context = makeChaosContext('4x4');
  const { grid, regionCells } = context;
  // Region 1 cannot connect opposite corners using only four cells.
  const possibleCells = [0, 1, 4, 10, 11, 14, 15];
  for (const cell of context.gridCells) {
    grid[regionCells[cell]] = valueMask(2, 3, 4);
  }
  for (const cell of possibleCells) {
    grid[regionCells[cell]] |= valueMask(1);
    grid[cell] = valueMask(1, 2, 3);
  }
  grid[regionCells[0]] = grid[regionCells[15]] = valueMask(1);
  grid[0] = valueMask(1, 2, 3, 4);

  // The unique place for 4 is processed before connectivity.
  assert.equal(enforce(context).result, true);
  assert.equal(grid[0], valueMask(4));
  assert.equal(enforce(context).result, false);
});

await runTest('ChaosConstruction rejects duplicate fixed values in fixed regions', () => {
  const context = makeChaosContext('2x2');
  const { grid, regionCells } = context;

  grid[0] = valueMask(1);
  grid[1] = valueMask(1);
  grid[regionCells[0]] = valueMask(1);
  grid[regionCells[1]] = valueMask(1);

  assert.equal(enforce(context).result, false);
});

await runTest('ChaosConstruction rechecks connectivity on fully fixed regions', () => {
  const context = makeChaosContext('3x3');
  const { grid, regionCells, handler } = context;
  const acc = createAccumulator();
  const regions = [1, 2, 1, 2, 2, 3, 1, 3, 3];
  const values = [1, 1, 2, 2, 3, 1, 3, 2, 3];

  for (let cell = 0; cell < regions.length; cell++) {
    grid[cell] = valueMask(values[cell]);
    grid[regionCells[cell]] = valueMask(regions[cell]);
  }

  assert.equal(handler._rebuildShards(grid, acc, handler._shards), true);
  assert.equal(handler._scanRegionCandidates(grid, handler._shards, handler._regions), true);
  // Even with the incremental dirty tracking cleared, a complete partition must
  // still be fully connectivity-checked before it can be accepted.
  handler._connectivityDirtyRegionsMask = 0;

  assert.equal(enforce(context).result, false);
});

await runTest('ChaosConstruction rejects a fully fixed but disconnected grid', () => {
  // End-to-end (no internal poking): a complete grid whose region 1 is the three
  // non-adjacent cells {0, 2, 6} must be rejected as disconnected.
  const context = makeChaosContext('3x3');
  const { grid, regionCells } = context;
  const regions = [1, 2, 1, 2, 2, 3, 1, 3, 3];
  const values = [1, 1, 2, 2, 3, 1, 3, 2, 3];

  for (let cell = 0; cell < regions.length; cell++) {
    grid[cell] = valueMask(values[cell]);
    grid[regionCells[cell]] = valueMask(regions[cell]);
  }

  assert.equal(enforce(context).result, false);
});

await runTest('ChaosConstruction does not reject completable 2x2 partial grids', () => {
  const masks = [valueMask(1), valueMask(2), valueMask(1, 2)];
  let checked = 0;
  let completable = 0;
  const context = makeChaosContext('2x2');
  const { grid, regionCells, geometry } = context;
  const initialGrid = grid.slice();

  for (const v0 of masks) for (const v1 of masks) for (const v2 of masks) for (const v3 of masks) {
    for (const r1 of masks) for (const r2 of masks) for (const r3 of masks) {
      const partialValues = [v0, v1, v2, v3];
      const partialRegions = [valueMask(1), r1, r2, r3];
      checked++;

      for (let i = 0; i < grid.length; i++) grid[i] = initialGrid[i];
      for (let cell = 0; cell < geometry.numGridCells; cell++) {
        grid[cell] = partialValues[cell];
        grid[regionCells[cell]] = partialRegions[cell];
      }

      const result = enforce(context).result;
      const hasCompletion = partialChaosGridHasCompletion(geometry, partialValues, partialRegions);
      if (hasCompletion) completable++;
      assert.equal(result || !hasCompletion, true,
        `rejected completable values=${partialValues.join(',')} regions=${partialRegions.join(',')}`);

      const fullyFixed = partialValues.every(isFixedMask) && partialRegions.every(isFixedMask);
      if (fullyFixed) {
        assert.equal(result, fullChaosGridIsValid(geometry, partialValues, partialRegions),
          `full fixed mismatch values=${partialValues.join(',')} regions=${partialRegions.join(',')}`);
      }
    }
  }

  assert.equal(checked, 2187);
  assert.equal(completable > 0, true);
});

await runTest('ChaosFixedValueRegionExclusion removes fixed pair region from matching values', () => {
  const context = makeChaosContext('2x2');
  const { grid, gridCells, regionCells, regionCellOffset } = context;

  grid[0] = valueMask(1);
  grid[regionCells[0]] = valueMask(1);
  grid[1] = valueMask(1);
  grid[regionCells[1]] = valueMask(1, 2);

  const handler = new ChaosFixedValueRegionExclusion(
    0, gridCells[0], context.geometry.numGridCells, regionCellOffset);
  const acc = createAccumulator();

  assert.equal(handler.enforceConsistency(grid, acc), true);
  assert.equal(grid[regionCells[1]], valueMask(2));
  assertTouched(acc, [regionCells[1]]);
});

await runTest('ChaosFixedValueRegionExclusion removes fixed pair value from matching regions', () => {
  const context = makeChaosContext('2x2');
  const { grid, gridCells, regionCells, regionCellOffset } = context;

  grid[0] = valueMask(1);
  grid[regionCells[0]] = valueMask(1);
  grid[1] = valueMask(1, 2);
  grid[regionCells[1]] = valueMask(1);

  const handler = new ChaosFixedValueRegionExclusion(
    0, gridCells[0], context.geometry.numGridCells, regionCellOffset);
  const acc = createAccumulator();

  assert.equal(handler.enforceConsistency(grid, acc), true);
  assert.equal(grid[1], valueMask(2));
  assertTouched(acc, [1]);
});

await runTest('ChaosFixedValueRegionExclusion rejects duplicate fixed pairs', () => {
  const context = makeChaosContext('2x2');
  const { grid, gridCells, regionCells, regionCellOffset } = context;

  grid[0] = valueMask(1);
  grid[regionCells[0]] = valueMask(1);
  grid[1] = valueMask(1);
  grid[regionCells[1]] = valueMask(1);

  const handler = new ChaosFixedValueRegionExclusion(
    0, gridCells[0], context.geometry.numGridCells, regionCellOffset);

  assert.equal(handler.enforceConsistency(grid, createAccumulator()), false);
});

await runTest('ChaosFixedValueRegionExclusion is a singleton per trigger cell', () => {
  const context = makeChaosContext('2x2');
  const { gridCells, regionCells, regionCellOffset } = context;

  const gridTriggerHandler = new ChaosFixedValueRegionExclusion(
    0, gridCells[0], context.geometry.numGridCells, regionCellOffset);
  const regionTriggerHandler = new ChaosFixedValueRegionExclusion(
    0, regionCells[0], context.geometry.numGridCells, regionCellOffset);

  assert.equal(ChaosFixedValueRegionExclusion.SINGLETON_HANDLER, true);
  assert.deepEqual([...gridTriggerHandler.cells], [gridCells[0]]);
  assert.deepEqual([...regionTriggerHandler.cells], [regionCells[0]]);
});

await runTest('ChaosConstruction removes duplicate fixed-value candidate labels', () => {
  const context = makeChaosContext('2x2');
  const { grid, regionCells } = context;

  grid[0] = valueMask(1);
  grid[1] = valueMask(1);
  grid[regionCells[0]] = valueMask(1);
  grid[regionCells[1]] = valueMask(1, 2);

  assert.equal(enforce(context).result, true);
  assert.equal(grid[regionCells[1]], valueMask(2));
});

await runTest('ChaosConstruction rejects region values with no possible location', () => {
  const context = makeChaosContext('2x2');
  const { grid, regionCells } = context;

  grid[0] = valueMask(1);
  grid[1] = valueMask(1);
  grid[2] = valueMask(1);
  grid[3] = valueMask(1);
  grid[regionCells[0]] = valueMask(1);

  assert.equal(enforce(context).result, false);
});

await runTest('ChaosConstruction forces sole region-value locations opportunistically', () => {
  const context = makeChaosContext('2x2');
  const { grid, regionCells } = context;

  grid[0] = valueMask(1, 2);
  grid[1] = valueMask(2);
  grid[2] = valueMask(2);
  grid[3] = valueMask(1, 2);
  grid[regionCells[0]] = valueMask(1);
  grid[regionCells[1]] = valueMask(1, 2);
  grid[regionCells[2]] = valueMask(2);
  grid[regionCells[3]] = valueMask(2);

  assert.equal(enforce(context).result, true);
  assert.equal(grid[0], valueMask(1));
  assert.equal(grid[regionCells[1]], valueMask(1));
  assert.equal(grid[3], valueMask(1, 2));

  assert.equal(enforce(context).result, true);
  assert.equal(grid[3], valueMask(1));
});

await runTest('ChaosConstruction region shard equalizes minimum-prefix candidates', () => {
  const context = makeChaosContext('4x4', ({ grid, regionCells }) => {
    grid[2] = valueMask(2, 3);
    grid[regionCells[3]] = valueMask(2);
  });
  enforceShardArrow(makeShardArrow(context, 2, [[2, 3]]), context);
  const { grid, regionCells } = context;

  assert.equal(enforce(context).result, true);
  assert.equal(grid[regionCells[2]], valueMask(2));
  assert.equal(grid[regionCells[3]], valueMask(2));
});

await runTest('ChaosConstruction region shard rejects oversized shards', () => {
  const context = makeChaosContext('4x4', ({ grid }) => {
    grid[4] = valueMask(3);
  });
  enforceShardArrow(makeShardArrow(context, 4, [[4, 5, 6]]), context);
  enforceShardArrow(makeShardArrow(context, 4, [[4, 7, 8]]), context);

  assert.equal(enforce(context).result, false);
});

await runTest('ChaosConstruction region shard rejects duplicate fixed values', () => {
  const context = makeChaosContext('4x4', ({ grid }) => {
    grid[0] = valueMask(2);
    grid[1] = valueMask(2);
  });
  enforceShardArrow(makeShardArrow(context, 0, [[0, 1]]), context);

  assert.equal(enforce(context).result, false);
});

await runTest('ChaosConstruction initializes static region links', () => {
  const context = makeChaosContext('3x3', ({ handler }) => {
    handler.addRegionLink([0, 1]);
    handler.addRegionLink([1, 4]);
  });
  const { grid, handler } = context;
  const root = regionShardParent(handler, grid, 0);

  assert.equal(regionShardParent(handler, grid, 1), root);
  assert.equal(regionShardParent(handler, grid, 4), root);
});

await runTest('ChaosConstruction merges contiguous fixed region cells into shards', () => {
  const context = makeChaosContext('3x3');
  const { grid, regionCells, handler } = context;

  grid[regionCells[0]] = valueMask(1);
  grid[regionCells[1]] = valueMask(1);
  grid[regionCells[2]] = valueMask(1, 2, 3);

  assert.equal(handler._rebuildShards(grid, createAccumulator(), handler._shards), true);
  const root = regionShardParent(handler, grid, 0);
  assert.equal(regionShardParent(handler, grid, 1), root);
  assert.notEqual(regionShardParent(handler, grid, 2), root);
  assert.equal(handler._shards.sizes[root], 2);
});

await runTest('ChaosConstruction region shard removes fixed-value duplicate labels', () => {
  const context = makeChaosContext('4x4', ({ grid, regionCells }) => {
    grid[0] = valueMask(2);
    grid[2] = valueMask(2);
    grid[regionCells[0]] = valueMask(1);
    grid[regionCells[2]] = valueMask(1, 2);
    grid[regionCells[3]] = valueMask(1, 2);
  });
  enforceShardArrow(makeShardArrow(context, 2, [[2, 3]]), context);
  const { grid, regionCells } = context;

  assert.equal(enforce(context).result, true);
  assert.equal(grid[regionCells[2]], valueMask(2));
  assert.equal(grid[regionCells[3]], valueMask(2));
});

await runTest('ChaosConstruction region shard removes labels without compatible capacity', () => {
  const context = makeChaosContext('4x4');
  const { grid, regionCells, handler } = context;
  const acc = createAccumulator();

  for (let cell = 0; cell < context.geometry.numGridCells; cell++) {
    grid[regionCells[cell]] = valueMask(3, 4);
  }

  grid[5] = valueMask(1);
  grid[regionCells[5]] = valueMask(1, 2);

  grid[1] = valueMask(2);
  grid[4] = valueMask(3);
  grid[9] = valueMask(4);
  grid[regionCells[1]] = valueMask(1);
  grid[regionCells[4]] = valueMask(1);
  grid[regionCells[9]] = valueMask(1);

  grid[6] = valueMask(3);
  grid[7] = valueMask(1);
  grid[11] = valueMask(4);
  grid[regionCells[6]] = valueMask(1, 2);
  grid[regionCells[7]] = valueMask(1, 2);
  grid[regionCells[11]] = valueMask(1, 2);

  grid[10] = valueMask(2);
  grid[regionCells[10]] = valueMask(2);

  enforceShardArrow(makeShardArrow(context, 6, [[6, 7, 11]]), context);
  assert.equal(handler._rebuildShards(grid, acc, handler._shards), true);
  assert.equal(handler._scanRegionCandidates(grid, handler._shards, handler._regions), true);
  handler._connectivityDirtyRegionsMask = valueMask(2);
  assert.equal(handler._enforceConnectivity(grid, acc, handler._shards, handler._regions), true);
  assert.equal(grid[regionCells[5]], valueMask(1));
  assert.equal(grid[regionCells[6]], valueMask(2));
  assert.equal(grid[regionCells[7]], valueMask(2));
  assert.equal(grid[regionCells[11]], valueMask(2));
});

await runTest('ChaosConstruction region shard persists fixed-control merges', () => {
  const context = makeChaosContext('4x4', ({ grid }) => {
    grid[0] = valueMask(1, 2);
  });
  const { geometry, grid, regionCells } = context;
  const arrowHandler = makeShardArrow(context, 0, [[0, 1]]);

  enforceShardArrow(arrowHandler, context);
  assert.equal(enforce(context).result, true);
  assert.equal(grid[regionCells[1]], LookupTables.get(geometry.numValues).allValues);

  grid[0] = valueMask(2);
  enforceShardArrow(arrowHandler, context);
  assert.equal(enforce(context).result, true);
  assert.equal(grid[regionCells[0]], grid[regionCells[1]]);
});

await runTest('ChaosArrow shard merges use supported multi-arm prefixes', () => {
  const context = makeChaosContext('4x4');
  const { grid, regionCells, handler } = context;
  const arrowHandler = makeShardArrow(context, 15, [[5, 6, 7], [5, 9, 13]]);

  grid[15] = valueMask(3);
  grid[regionCells[5]] = valueMask(2);
  grid[regionCells[6]] = valueMask(2);
  grid[regionCells[7]] = valueMask(3);
  grid[regionCells[9]] = valueMask(2);
  grid[regionCells[13]] = valueMask(3);

  enforceShardArrow(arrowHandler, context);
  assert.equal(regionShardParent(handler, grid, 5), regionShardParent(handler, grid, 6));
  assert.equal(regionShardParent(handler, grid, 5), regionShardParent(handler, grid, 9));
});

await runTest('ChaosArrow derives minimum lengths from region shards', () => {
  const context = makeChaosContext('4x4');
  const { grid, handler } = context;
  const arrowHandler = makeShardArrow(context, 0, [[0, 1, 2], [0, 4]]);

  handler.regionShardState().merge(grid, 0, 1, createAccumulator());

  assert.equal(arrowHandler.enforceConsistency(grid, createAccumulator()), true);
  assert.equal(grid[0], valueMask(2, 3, 4));
});

await runTest('ChaosArrow drops origin-only arms from runtime support', () => {
  const context = makeChaosContext('4x4');
  const handler = makeShardArrow(context, 0, [[0], [0, 1], [0]]);

  assert.equal(handler._regionArms.length, 1);
  assert.equal(handler._duplicateStartCount, 0);
  assert.equal(handler._regionRunArms.length, 1);
});

await runTest('ChaosArrow allows origin-only directions', () => {
  const context = makeChaosContext('4x4');
  const { grid, regionCells } = context;
  const handler = makeShardArrow(context, 0, [[0, 1, 2, 3], [0, 4, 5, 6]]);

  grid[0] = valueMask(4);
  grid[regionCells[0]] = valueMask(1);
  for (const cell of [regionCells[4], regionCells[5], regionCells[6]]) {
    grid[cell] = valueMask(2);
  }

  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  assert.equal(grid[0], valueMask(4));
});

await runTest('ChaosArrow prunes unsupported total counts', () => {
  const context = makeChaosContext('4x4');
  const { grid } = context;
  const handler = makeShardArrow(context, 0, [[0, 1], [0, 4]]);

  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  // Corner start 0 is enclosed by its two arms (to 1 and 4), so its same-region
  // neighbour is on an arm and the run length is >= 2: length 1 is ruled out.
  assert.equal(grid[0], valueMask(2, 3));
});

await runTest('ChaosArrow keeps length 1 when the start is not enclosed', () => {
  // Start 5 (interior) has four neighbours but only two arms (up to 1, left to 4),
  // so its same-region neighbour may be off-arm — length 1 stays possible.
  const context = makeChaosContext('4x4');
  const { grid } = context;
  const handler = makeShardArrow(context, 0, [[5, 1], [5, 4]]);

  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  assert.notEqual(grid[0] & valueMask(1), 0);
});

await runTest('ChaosArrow maps the control value through the geometry value offset', () => {
  // On a 0-8 style grid (valueOffset -1) the control's displayed run length is
  // one less than its stored value, so a run of 3 fixes the control to value 4.
  const context = makeChaosContext('4x4~0-3');
  assert.equal(context.geometry.valueOffset, -1);
  const { grid, regionCells } = context;
  const handler = makeShardArrow(context, 0, [[0, 1, 2, 3]]);

  grid[regionCells[0]] = valueMask(1);
  grid[regionCells[1]] = valueMask(1);
  grid[regionCells[2]] = valueMask(1);
  grid[regionCells[3]] = valueMask(2);

  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  assert.equal(grid[0], valueMask(4));
});

// Extended cells: on a full 16x16 grid the region-label var cells live at
// indices 256..511, above the grid. The handler must construct, initialize and
// propagate over those high indices. Canonical anchoring (run during
// initialize) deterministically restricts the first grid cell to region 1 and
// writes the result to its region-label cell — here a cell at index >= 256.
// A truncated cell store would land this propagation on the wrong cell.
await runTest('ChaosConstruction propagates with region cells at indices > 255', () => {
  const context = makeChaosContext('16x16');
  const { grid, regionCells, handler, initialized } = context;

  assert.equal(initialized, true);
  assert.ok(regionCells[0] >= 256, 'region cells should live above the grid');
  // The handler reports the high-index region cells to the engine.
  assert.equal(handler.cells[1], regionCells[0]);
  assert.equal(handler.cells[handler.cells.length - 1], regionCells[regionCells.length - 1]);
  // Canonical anchoring landed on the high-index region cell.
  assert.equal(grid[regionCells[0]], valueMask(1));
});

await runTest('ChaosArrow multi-arm totalMax >= 32 does not overflow 32-bit shift', () => {
  // Four arms of lengths 9, 9, 9, 8 share cell 0: totalMax = 9+9+9+8 - 3 = 32.
  const context = makeChaosContext('9x9');
  const { grid } = context;
  const handler = makeShardArrow(context, 0, [
    [0, 1, 2, 3, 4, 5, 6, 7, 8],
    [0, 9, 10, 11, 12, 13, 14, 15, 16],
    [0, 18, 19, 20, 21, 22, 23, 24, 25],
    [0, 27, 28, 29, 30, 31, 32, 33],
  ]);

  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  assert.equal(grid[0], LookupTables.get(9).allValues & ~valueMask(1));
});

await runTest('ChaosArrow caps disjoint-arm control values at regionSize', () => {
  // 9x9 four-way cross with offset=1 (exclude start cell): value 9 means run
  // length 10, which exceeds regionSize=9 and must be pruned at initialize.
  const context = makeChaosContext('9x9');
  const { geometry, grid, regionCells } = context;
  const arrow = new SudokuConstraint.ChaosArrow('R5C5', 1);
  const chaosArms = arrow.expandedArms(geometry)
    .map(arm => arm.map(id => geometry.parseCellId(id).cellIndex));
  const runArms = chaosArms.map(arm => arm.map(c => c - regionCells[0]));
  const handler = new ChaosArrow(40, chaosArms, runArms, 1, 9);
  handler.attachRegionShardState(context.handler.regionShardState());

  assert.equal(
    handler.initialize(
      grid,
      createCellExclusions({ allUnique: false, numCells: geometry.totalCells() }),
      geometry,
      createStateAllocator(grid, geometry.totalCells())),
    true);
  assert.equal(grid[40] & valueMask(9), 0);
  assert.equal(grid[40], valueMask(1, 2, 3, 4, 5, 6, 7, 8));
});

await runTest('ChaosCount with >= 32 counted cells does not overflow 32-bit shift', () => {
  const context = makeChaosContext('9x9');
  const { geometry, grid, regionCells } = context;
  // 32 counted cells: maxCount = 32 must not wrap (1 << 32) to 1.
  const runCells32 = Array.from({ length: 32 }, (_, i) => i);
  const handler32 = new ChaosCount(0, runCells32.map(i => regionCells[i]), runCells32, 0);
  assert.equal(handler32.initialize(grid, null, geometry, null), true);
  assert.equal(handler32.enforceConsistency(grid, createAccumulator()), true);

  // 33 counted cells with control fixed to 1: maxCount = 33 must not wrap
  // ~(1 << 32) to clear bit 0 (count 1) when computing excludeCountMask.
  const grid33 = makeChaosGrid(geometry);
  const runCells33 = [80, ...Array.from({ length: 32 }, (_, i) => i)];
  const handler33 = new ChaosCount(80, runCells33.map(i => regionCells[i]), runCells33, 0);
  grid33[80] = valueMask(1);
  grid33[regionCells[80]] = valueMask(1);
  for (let i = 0; i < 32; i++) grid33[regionCells[i]] = valueMask(1, 2);
  assert.equal(handler33.initialize(grid33, null, geometry, null), true);
  assert.equal(handler33.enforceConsistency(grid33, createAccumulator()), true);
  assert.equal(grid33[regionCells[0]], valueMask(2));
});

logSuiteComplete('chaos_construction.test.js');
