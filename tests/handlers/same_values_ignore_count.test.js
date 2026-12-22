import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import {
  GridTestContext,
  applyCandidates,
  assertCandidates,
  assertTouched,
  createAccumulator,
  createCellExclusions,
  valueMask,
} from '../helpers/grid_test_utils.js';

ensureGlobalEnvironment();

const { SameValues, SameValuesIgnoreCount } = await import('../../js/solver/handlers.js');

const nonUnique = (numCells) => createCellExclusions({ allUnique: false, numCells });

await runTest('priority returns 0', () => {
  const handler = new SameValuesIgnoreCount([0, 1], [2, 3]);
  assert.equal(handler.priority(), 0);
});

await runTest('dedupId normalizes ordering within and across sets', () => {
  const canonical = new SameValuesIgnoreCount([0, 2], [1, 3]).dedupId();
  assert.equal(new SameValuesIgnoreCount([2, 0], [3, 1]).dedupId(), canonical);
  assert.equal(new SameValuesIgnoreCount([1, 3], [0, 2]).dedupId(), canonical);
  assert.equal(new SameValuesIgnoreCount([3, 1], [2, 0]).dedupId(), canonical);
  assert.notEqual(new SameValuesIgnoreCount([0, 1], [2, 3]).dedupId(), canonical);
});

await runTest('prunes values absent from any set across two and three sets', () => {
  {
    const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
    const handler = new SameValuesIgnoreCount([0, 1], [2, 3]);
    assert.equal(context.initializeHandler(handler, { cellExclusions: nonUnique(4) }), true);
    applyCandidates(context.grid, {
      0: [1, 2],
      1: [2, 3],
      2: [2, 3],
      3: [2, 4],
    });
    const acc = createAccumulator();
    assert.equal(handler.enforceConsistency(context.grid, acc), true);
    assertCandidates(context.grid, {
      0: [2],
      1: [2, 3],
      2: [2, 3],
      3: [2],
    });
    assertTouched(acc, [0, 3]);
  }

  {
    const context = new GridTestContext({ gridSize: [1, 6], numValues: 6 });
    const handler = new SameValuesIgnoreCount([0, 1], [2, 3], [4, 5]);
    assert.equal(context.initializeHandler(handler, { cellExclusions: nonUnique(6) }), true);
    applyCandidates(context.grid, {
      0: [1, 2, 3],
      1: [2, 3],
      2: [2, 3, 4],
      3: [2, 4],
      4: [2, 5, 6],
      5: [2, 6],
    });
    const acc = createAccumulator();
    assert.equal(handler.enforceConsistency(context.grid, acc), true);
    for (let i = 0; i < 6; i++) {
      assert.equal(context.grid[i], valueMask(2));
    }
    assertTouched(acc, [0, 1, 2, 3, 4, 5]);
  }
});

await runTest('ignores value multiplicities unlike SameValues', () => {
  const ignoreCtx = new GridTestContext({ gridSize: [2, 3], numValues: 4 });
  const ignoreHandler = new SameValuesIgnoreCount([0, 1, 2], [3, 4, 5]);
  assert.equal(ignoreCtx.initializeHandler(ignoreHandler, { cellExclusions: nonUnique(6) }), true);
  applyCandidates(ignoreCtx.grid, {
    0: [1], 1: [1], 2: [2],
    3: [1], 4: [2], 5: [2],
  });
  const acc = createAccumulator();
  assert.equal(ignoreHandler.enforceConsistency(ignoreCtx.grid, acc), true);
  assertTouched(acc, []);

  // Contrast: SameValues rejects the differing multiplicities.
  const strictCtx = new GridTestContext({ gridSize: [2, 3], numValues: 4 });
  const strictHandler = new SameValues([0, 1, 2], [3, 4, 5]);
  assert.equal(strictCtx.initializeHandler(strictHandler, { cellExclusions: nonUnique(6) }), true);
  applyCandidates(strictCtx.grid, {
    0: [1], 1: [1], 2: [2],
    3: [1], 4: [2], 5: [2],
  });
  assert.equal(strictHandler.enforceConsistency(strictCtx.grid, createAccumulator()), false);
});

await runTest('returns false when sets have disjoint candidates', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const handler = new SameValuesIgnoreCount([0, 1], [2, 3]);
  assert.equal(context.initializeHandler(handler, { cellExclusions: nonUnique(4) }), true);
  applyCandidates(context.grid, {
    0: [1], 1: [2],
    2: [3], 3: [4],
  });
  assert.equal(handler.enforceConsistency(context.grid, createAccumulator()), false);
});

await runTest('is idempotent when sets already share the same candidate union', () => {
  const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
  const handler = new SameValuesIgnoreCount([0, 1], [2, 3]);
  assert.equal(context.initializeHandler(handler, { cellExclusions: nonUnique(4) }), true);
  applyCandidates(context.grid, {
    0: [2, 3], 1: [2, 3],
    2: [2, 3], 3: [2, 3],
  });
  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(context.grid, acc), true);
  assertTouched(acc, []);
});

logSuiteComplete('SameValuesIgnoreCount handler');
