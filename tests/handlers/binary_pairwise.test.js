import assert from 'node:assert/strict';
import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import { GridTestContext, createAccumulator, assertTouched, valueMask } from '../helpers/grid_test_utils.js';

ensureGlobalEnvironment();

const { BinaryPairwise } = await import('../../js/solver/handlers.js');
const { fnToBinaryKey } = await import('../../js/sudoku_constraint.js');

function allDiffKey(numValues) {
  return fnToBinaryKey((a, b) => a !== b, numValues);
}

await runTest('prefix suffix prunes values', () => {
  const numValues = 4;
  const key = allDiffKey(numValues);
  const context = new GridTestContext({ gridSize: [1, 4], numValues });
  const handler = new BinaryPairwise(key, [0, 1, 2]);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(1);

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
  // Cell 1 and cell 2 should lose value 1.
  assert.equal(grid[1] & valueMask(1), 0);
  assert.equal(grid[2] & valueMask(1), 0);
  assertTouched(acc, [1, 2]);
});

await runTest('notifies grid cells changed by the pairwise pass', () => {
  const context = new GridTestContext({ gridSize: [1, 9], numValues: 9 });
  const handler = new BinaryPairwise(allDiffKey(9), [3, 5, 7]);
  context.initializeHandler(handler);
  context.grid[3] = valueMask(1);

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(context.grid, acc), true);
  assertTouched(acc, [5, 7]);
});

await runTest('all different filters combinations', () => {
  const numValues = 3;
  const key = allDiffKey(numValues);
  const context = new GridTestContext({ gridSize: [1, 3], numValues });
  const handler = new BinaryPairwise(key, [0, 1, 2]);
  context.initializeHandler(handler);

  const grid = context.grid;
  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
  // With 3 cells and 3 values all-different, all values remain.
  assert.equal(grid[0], valueMask(1, 2, 3));
  assertTouched(acc, []);
});

await runTest('fail when no valid assignment', () => {
  // 3 cells all-different but only 2 possible values → impossible.
  const numValues = 3;
  const key = allDiffKey(numValues);
  const context = new GridTestContext({ gridSize: [1, 3], numValues });
  const handler = new BinaryPairwise(key, [0, 1, 2]);
  context.initializeHandler(handler);

  const grid = context.grid;
  // Restrict all cells to only values 1 and 2.
  grid[0] = valueMask(1, 2);
  grid[1] = valueMask(1, 2);
  grid[2] = valueMask(1, 2);
  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), false);
});

await runTest('non all different key', () => {
  const numValues = 4;
  const key = fnToBinaryKey((a, b) => a + b <= 5, numValues);
  const context = new GridTestContext({ gridSize: [1, 4], numValues });
  const handler = new BinaryPairwise(key, [0, 1]);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[0] = valueMask(4);

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
  assert.equal(grid[1], valueMask(1));
});

await runTest('backward pass prunes last cell', () => {
  const numValues = 4;
  const key = allDiffKey(numValues);
  const context = new GridTestContext({ gridSize: [1, 4], numValues });
  const handler = new BinaryPairwise(key, [0, 1]);
  context.initializeHandler(handler);

  const grid = context.grid;
  grid[1] = valueMask(3);

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
  assert.equal(grid[0] & valueMask(3), 0);
});

await runTest('fewer than 2 cells is a trivially satisfied no-op', () => {
  // A pairwise constraint has no pairs with fewer than two cells, so it must be
  // satisfiable regardless of the key -- even an always-false one, which the
  // initialize() feasibility check would otherwise reject.
  const numValues = 4;
  const alwaysFalse = fnToBinaryKey(() => false, numValues);
  const context = new GridTestContext({ gridSize: [1, 4], numValues });

  const single = new BinaryPairwise(alwaysFalse, [0]);
  assert.equal(context.initializeHandler(single), true);

  const grid = context.grid;
  grid[0] = valueMask(1, 2, 3);
  const acc = createAccumulator();
  assert.equal(single.enforceConsistency(grid, acc), true);
  assert.equal(grid[0], valueMask(1, 2, 3));  // Cell left unconstrained.

  const none = new BinaryPairwise(alwaysFalse, []);
  assert.equal(context.initializeHandler(none), true);
});

await runTest('all-different Whisper clique over {1, 6, 7} is rejected', () => {
  // Whisper key: |a - b| >= 5 on 1-9.
  const key = fnToBinaryKey((a, b) => Math.abs(a - b) >= 5, 9);
  // 3-cell all-different Whisper clique over {1, 6, 7} has no valid triple.
  const context = new GridTestContext({ gridSize: [1, 9], numValues: 9 });
  const handler = new BinaryPairwise(key, [0, 1, 2]);
  assert.equal(context.initializeHandler(handler), true);
  context.grid[0] = valueMask(1, 6, 7);
  context.grid[1] = valueMask(1, 6, 7);
  context.grid[2] = valueMask(1, 6, 7);
  assert.equal(handler.enforceConsistency(context.grid, createAccumulator()), false);
});

await runTest('BinaryPairwise rejects asymmetric relations even when pairwise unions match', () => {
  // a <= b on 2 values has table0[1|2] === table1[1|2] === {1,2}, yet is asymmetric.
  const leKey = fnToBinaryKey((a, b) => a <= b, 2);
  const handler = new BinaryPairwise(leKey, [0, 1]);
  assert.throws(() => handler.validate(2), /must be symmetric/);
});

logSuiteComplete('binary_pairwise.test.js');
