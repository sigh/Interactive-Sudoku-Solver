import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import {
  GridTestContext,
  applyCandidates,
  assertTouched,
  createAccumulator,
  createCellExclusions,
  initTypedHandler,
  setHandlerTestHook,
  getHandlerTestHook,
  valueMask,
} from '../helpers/grid_test_utils.js';

ensureGlobalEnvironment();

const { SameValues, Thermo } = await import('../../js/solver/handlers.js');

await runTest('GridTestContext allocates Uint16Array sized to totalCells + stateSlack', () => {
  const context = new GridTestContext({ gridSize: [2, 3], numValues: 4, stateSlack: 32 });
  assert.ok(context.grid instanceof Uint16Array);
  assert.equal(context.grid.length, 6 + 32);
  for (let i = 0; i < 6; i++) {
    assert.equal(context.grid[i], valueMask(1, 2, 3, 4));
  }
  for (let i = 6; i < context.grid.length; i++) {
    assert.equal(context.grid[i], 0);
  }
});

await runTest('setHandlerTestHook captures initializeHandler and enforceConsistency calls', () => {
  const initEvents = [];
  const enforceEvents = [];
  setHandlerTestHook({
    onInitialize: (ev) => initEvents.push(ev),
    onEnforce: (ev) => enforceEvents.push(ev),
  });
  try {
    const context = new GridTestContext({ gridSize: [1, 4], numValues: 4 });
    const handler = new Thermo([0, 1, 2, 3]);
    assert.equal(context.initializeHandler(handler), true);
    assert.equal(initEvents.length, 1);
    assert.equal(initEvents[0].handler, handler);
    assert.equal(initEvents[0].result, true);
    assert.equal(initEvents[0].gridBeforeInit.length, 4);

    applyCandidates(context.grid, { 0: [1], 1: [1, 2, 3, 4], 2: [1, 2, 3, 4], 3: [1, 2, 3, 4] });
    const acc = createAccumulator();
    const { result } = context.enforce(handler, acc);
    assert.equal(result, true);
    assert.equal(context.grid[1], valueMask(2));
    assertTouched(acc, [1, 2, 3]);

    assert.equal(enforceEvents.length, 1);
    assert.equal(enforceEvents[0].handler, handler);
    assert.equal(enforceEvents[0].result, true);
    assert.equal(enforceEvents[0].gridBefore[1], valueMask(1, 2, 3, 4));
    assert.equal(enforceEvents[0].gridAfter[1], valueMask(2));
    assert.deepEqual([...enforceEvents[0].touched].sort((a, b) => a - b), [1, 2, 3]);
  } finally {
    setHandlerTestHook(null);
  }
  assert.equal(getHandlerTestHook(), null);
});

await runTest('setHandlerTestHook captures state allocations through initTypedHandler', () => {
  const initEvents = [];
  const enforceEvents = [];
  setHandlerTestHook({
    onInitialize: (ev) => initEvents.push(ev),
    onEnforce: (ev) => enforceEvents.push(ev),
  });
  try {
    const context = new GridTestContext({ gridSize: [1, 9], numValues: 9 });
    const handler = new SameValues([0, 1, 2], [3, 4, 5], [6, 7, 8]);
    const exclusions = createCellExclusions({ allUnique: true, numCells: 9 });
    const { result, allocations, stateEnd } = initTypedHandler(
      context, handler, { cellExclusions: exclusions, stateSlack: 64 });
    assert.equal(result, true);
    assert.ok(allocations.length > 0, 'SameValues >2 sets of >2 unique cells allocates a bit word');
    assert.ok(stateEnd > 9);

    assert.equal(initEvents.length, 1);
    assert.deepEqual(initEvents[0].allocations, allocations);
    assert.equal(initEvents[0].stateEnd, stateEnd);

    applyCandidates(context.grid, Object.fromEntries(
      Array.from({ length: 9 }, (_, i) => [i, [1, 2, 3]])));
    const ok = handler.enforceConsistency(context.grid, createAccumulator());
    assert.equal(ok, true);
    assert.equal(enforceEvents.length, 1);
    assert.equal(enforceEvents[0].stateEnd, stateEnd);
    assert.equal(enforceEvents[0].result, true);
  } finally {
    setHandlerTestHook(null);
  }
});

logSuiteComplete('Handler test hook');
