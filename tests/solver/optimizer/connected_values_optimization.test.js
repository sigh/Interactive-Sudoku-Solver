import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../../helpers/test_runner.js';

ensureGlobalEnvironment();

const { SudokuParser } = await import('../../../js/sudoku_parser.js');
const { SudokuBuilder } = await import('../../../js/solver/sudoku_builder.js');
const { ConnectedValues, ConnectedCrossing, ConnectedBorder } =
  await import('../../../js/solver/connected_handler.js');

await runTest('ConnectedValues: optimizer merges same-cell instances', () => {
  const build = (input) => {
    const constraint = SudokuBuilder.resolveConstraint(SudokuParser.parseText(input));
    const solver = SudokuBuilder.build(constraint);
    const all = solver._internalSolver._handlerSet.getAll();
    const countOf = type => all.filter(h => h.constructor === type).length;
    return {
      connected: all.filter(h => h.constructor === ConnectedValues),
      crossing: countOf(ConnectedCrossing),
      border: countOf(ConnectedBorder),
    };
  };

  // Same group: merged into one multi-set handler, with the joint rules
  // added — one crossing handler per 2x2 block (9 on a 4x4) and one border.
  const merged = build(
    '.Shape~4x4.Var~S~~16.ConnectedValues~VS~1.ConnectedValues~VS~2');
  assert.equal(merged.connected.length, 1);
  assert.deepEqual([...merged.connected[0].sets()], [[[1], 0], [[2], 0]]);
  assert.equal(merged.crossing, 9);
  assert.equal(merged.border, 1);

  // Sizes survive the merge, aligned with their sets.
  const mergedSized = build(
    '.Shape~4x4.Var~S~~16.ConnectedValues~VS~1~3.ConnectedValues~VS~2~5');
  assert.equal(mergedSized.connected.length, 1);
  assert.deepEqual([...mergedSized.connected[0].sets()], [[[1], 3], [[2], 5]]);

  // The main grid (empty prefix) is a layer like any other.
  const mergedGrid = build(
    '.Shape~4x4.ConnectedValues~~1.ConnectedValues~~2');
  assert.equal(mergedGrid.connected.length, 1);
  assert.equal(mergedGrid.connected[0].cells[0], 0);
  assert.deepEqual([...mergedGrid.connected[0].sets()], [[[1], 0], [[2], 0]]);
  assert.equal(mergedGrid.crossing, 9);
  assert.equal(mergedGrid.border, 1);

  // The grid and a var group are separate layers.
  const gridAndGroup = build(
    '.Shape~4x4.Var~S~~16.ConnectedValues~~1.ConnectedValues~VS~1');
  assert.equal(gridAndGroup.connected.length, 2);
  assert.equal(gridAndGroup.crossing, 0);
  assert.equal(gridAndGroup.border, 0);

  // Different groups: left alone, and no joint rules added.
  const separate = build(
    '.Shape~4x4.Var~S~~16.Var~T~~16.ConnectedValues~VS~1.ConnectedValues~VT~1');
  assert.equal(separate.connected.length, 2);
  assert.equal(separate.crossing, 0);
  assert.equal(separate.border, 0);

  // Overlapping value sets: left alone (merged sets must be disjoint).
  const overlapping = build(
    '.Shape~4x4.Var~S~~16.ConnectedValues~VS~1_2.ConnectedValues~VS~2_3');
  assert.equal(overlapping.connected.length, 2);
  assert.equal(overlapping.crossing, 0);

  // Multi-value sets: left alone even when disjoint (only supported alone).
  const multiValue = build(
    '.Shape~4x4.Var~S~~16.ConnectedValues~VS~1_2.ConnectedValues~VS~3_4');
  assert.equal(multiValue.connected.length, 2);
  assert.equal(multiValue.crossing, 0);
});

logSuiteComplete('ConnectedValues optimizer');
