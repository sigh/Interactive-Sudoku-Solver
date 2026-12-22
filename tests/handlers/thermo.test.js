import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import {
  GridTestContext,
  applyCandidates,
  assertCandidates,
  assertTouched,
  createAccumulator,
  valueMask,
  valueMask0,
} from '../helpers/grid_test_utils.js';

ensureGlobalEnvironment();

const { CellGeometry } = await import('../../js/cell_geometry.js');
const { Thermo } = await import('../../js/solver/handlers.js');

await runTest('initialize succeeds on distinct cells and rejects repeated cells', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  assert.equal(context.initializeHandler(new Thermo([0, 1, 2])), true);
  assert.equal(context.initializeHandler(new Thermo([0, 1, 0])), false);
});

await runTest('forward pass prunes values not above previous minimum', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 6 });
  const handler = new Thermo([0, 1, 2, 3]);
  assert.equal(context.initializeHandler(handler), true);

  applyCandidates(context.grid, {
    0: [2, 3],
    1: [1, 2, 3, 4, 5, 6],
    2: [1, 2, 3, 4, 5, 6],
    3: [1, 2, 3, 4, 5, 6],
  });
  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(context.grid, acc), true);
  assertCandidates(context.grid, {
    0: [2, 3],
    1: [3, 4],
    2: [4, 5],
    3: [5, 6],
  });
  assertTouched(acc, [1, 2, 3]);
});

await runTest('backward pass prunes values not below next maximum', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 6 });
  const handler = new Thermo([0, 1, 2, 3]);
  assert.equal(context.initializeHandler(handler), true);

  applyCandidates(context.grid, {
    0: [1, 2, 3, 4, 5, 6],
    1: [1, 2, 3, 4, 5, 6],
    2: [1, 2, 3, 4, 5, 6],
    3: [4, 5],
  });
  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(context.grid, acc), true);
  assertCandidates(context.grid, {
    0: [1, 2],
    1: [2, 3],
    2: [3, 4],
    3: [4, 5],
  });
  assertTouched(acc, [0, 1, 2]);
});

await runTest('bidirectional arc consistency prunes all cells in chain', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 6 });
  const handler = new Thermo([0, 1, 2, 3]);
  assert.equal(context.initializeHandler(handler), true);

  applyCandidates(context.grid, {
    0: [1, 2, 3, 4, 5, 6],
    1: [1, 2, 3, 4, 5, 6],
    2: [1, 2, 3, 4, 5, 6],
    3: [1, 2, 3, 4, 5, 6],
  });
  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(context.grid, acc), true);
  assertCandidates(context.grid, {
    0: [1, 2, 3],
    1: [2, 3, 4],
    2: [3, 4, 5],
    3: [4, 5, 6],
  });
  assertTouched(acc, [0, 1, 2, 3]);
});

await runTest('returns false when strictly increasing chain is impossible', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const handler = new Thermo([0, 1, 2, 3]);
  assert.equal(context.initializeHandler(handler), true);

  context.grid[0] = valueMask(2);
  assert.equal(handler.enforceConsistency(context.grid, createAccumulator()), false);

  const tooLong = new GridTestContext({ gridSize: [2, 3], numValues: 4 });
  const longHandler = new Thermo([0, 1, 2, 3, 4]);
  assert.equal(tooLong.initializeHandler(longHandler), true);
  assert.equal(longHandler.enforceConsistency(tooLong.grid, createAccumulator()), false);
});

await runTest('is idempotent and touches no cells on already consistent chain', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const handler = new Thermo([0, 1, 2, 3]);
  assert.equal(context.initializeHandler(handler), true);

  applyCandidates(context.grid, { 0: [1], 1: [2], 2: [3], 3: [4] });
  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(context.grid, acc), true);
  assertTouched(acc, []);
});

await runTest('single-cell thermo is a valid no-op', () => {
  const context = new GridTestContext({ gridSize: [1, 2], numValues: 4 });
  const handler = new Thermo([1]);
  assert.equal(context.initializeHandler(handler), true);
  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(context.grid, acc), true);
  assert.equal(context.grid[1], valueMask(1, 2, 3, 4));
  assertTouched(acc, []);
});

await runTest('supports 0-indexed geometry', () => {
  const geometry = CellGeometry.fromShapeSpec('1x4~0-3');
  const context = new GridTestContext({ geometry });
  const handler = new Thermo([0, 1, 2, 3]);
  assert.equal(context.initializeHandler(handler), true);
  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(context.grid, acc), true);
  assertCandidates(context.grid, {
    0: valueMask0(0),
    1: valueMask0(1),
    2: valueMask0(2),
    3: valueMask0(3),
  });
  assertTouched(acc, [0, 1, 2, 3]);
});

logSuiteComplete('Thermo handler');
