import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import {
  GridTestContext,
  createAccumulator,
  assertTouched,
  createCellExclusions,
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

const makeChaosGridContext = (geometry) => new GridTestContext({
  geometry,
  stateSlack: Math.max(
    256,
    geometry.numGridCells * 2 + Math.ceil(geometry.numGridCells / geometry.numValues) + 16),
});

const makeChaosGrid = (geometry) => makeChaosGridContext(geometry).grid;

const makeChaosContext = (shapeSpec = '2x2', configureGrid = null) => {
  const geometry = CellGeometry.fromShapeSpec(shapeSpec);
  const constraint = new SudokuConstraint.ChaosConstruction();
  geometry.addVarCellsForConstraints([constraint]);

  const gridContext = makeChaosGridContext(geometry);
  const grid = gridContext.grid;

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
  const initialized = gridContext.initializeHandler(handler, { cellExclusions });
  return {
    geometry, gridContext, grid, gridCells, regionCells, regionCellOffset, handler,
    cellExclusions, stateAllocator: gridContext.stateAllocator, initialized,
  };
};

const enforce = (context) => {
  const acc = createAccumulator();
  const result = context.handler.enforceConsistency(context.grid, acc);
  return { result, acc };
};


const makeShardArrow = (context, controlCell, regionRunArms) => {
  const regionArms = regionRunArms.map(arm => arm.map(c => context.regionCells[c]));
  const handler = new ChaosArrow(
    controlCell, regionArms, context.regionCells[0], 0, context.geometry.numValues);
  handler.attachRegionShardState(context.handler.regionShardState());
  assert.equal(context.gridContext.initializeHandler(handler, {
    cellExclusions: context.cellExclusions,
  }), true);
  return handler;
};

const enforceShardArrow = (arrowHandler, context) => {
  assert.equal(arrowHandler.enforceConsistency(context.grid, createAccumulator()), true);
};

const makeShardCount = (context, controlCell, runCells) => {
  const regionCells = runCells.map(cell => context.regionCells[cell]);
  const handler = new ChaosCount(controlCell, regionCells, context.regionCells[0], 0);
  handler.attachRegionShardState(context.handler.regionShardState());
  assert.equal(context.gridContext.initializeHandler(handler, {
    cellExclusions: context.cellExclusions,
  }), true);
  return handler;
};

const enforceShardCount = (countHandler, context) => {
  assert.equal(countHandler.enforceConsistency(context.grid, createAccumulator()), true);
};

const makeChaosCount = (geometry, controlCell, regionCells, grid) => {
  const regionOffset = geometry.varCellsForGroup('CC')[0];
  const handler = new ChaosCount(controlCell, regionCells, regionOffset, 0);
  const gridContext = makeChaosGridContext(geometry);
  if (grid) gridContext.grid.set(grid.subarray(0, gridContext.grid.length));
  const cellExclusions = createCellExclusions({ allUnique: false, numCells: geometry.totalCells() });
  assert.equal(gridContext.initializeHandler(handler, { cellExclusions }), true);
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

await runTest('ChaosCount shard-merges adjacent cells fixed during pruning', () => {
  const context = makeChaosContext('4x4');
  const { grid, regionCells, handler } = context;
  const countHandler = makeShardCount(context, 0, [5, 6]);

  grid[0] = valueMask(2);
  grid[regionCells[5]] = valueMask(2);
  grid[regionCells[6]] = valueMask(2, 3);

  enforceShardCount(countHandler, context);
  assert.equal(grid[regionCells[6]], valueMask(2));
  assert.equal(regionShardParent(handler, grid, 5), regionShardParent(handler, grid, 6));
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

await runTest('ChaosArrow drops origin-only arms from runtime support', () => {
  const context = makeChaosContext('4x4');
  const handler = makeShardArrow(context, 0, [[0], [0, 1], [0]]);

  assert.equal(handler._regionArms.length, 1);
  assert.equal(handler._duplicateStartCount, 0);
});


logSuiteComplete('ChaosConstruction internals');
