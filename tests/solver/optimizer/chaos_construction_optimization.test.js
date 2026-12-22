import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../../helpers/test_runner.js';

ensureGlobalEnvironment();

const { SudokuBuilder } = await import('../../../js/solver/sudoku_builder.js');
const { SudokuConstraint } = await import('../../../js/sudoku_constraint.js');

const nestedHandlers = (handler) => handler._handlers
  ? [handler, ...handler._handlers.flatMap(nestedHandlers)]
  : [handler];

const countHandlersDeep = (handlers, typeName) => handlers
  .flatMap(nestedHandlers)
  .filter(handler => handler.constructor.name === typeName).length;

const regionShardParent = (handler, grid, cell) => grid[handler._regionShardOffset + cell];

await runTest('ChaosConstruction optimizer adds fixed value-region handlers with cages', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.ChaosConstruction(),
    new SudokuConstraint.Cage(3, 'R1C1', 'R1C2'),
  ]);

  const solver = SudokuBuilder.build(constraint);
  const handlers = solver._internalSolver._handlerSet.getAll();
  assert.equal(countHandlersDeep(handlers, 'ChaosFixedValueRegionExclusion'), 32);
});

await runTest('ChaosConstruction optimizer links adjacent equal CC cells only', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.ChaosConstruction(),
    new SudokuConstraint.SameValues(3, 'CC1', 'CC2', 'CC16'),
  ]);

  const solver = SudokuBuilder.build(constraint);
  const handlers = solver._internalSolver._handlerSet.getAll();
  const handler = handlers.find(h => h.constructor.name === 'ChaosConstruction');
  const grid = solver._internalSolver._initialGridState.slice();
  const root = regionShardParent(handler, grid, 0);

  assert.equal(regionShardParent(handler, grid, 1), root);
  assert.notEqual(regionShardParent(handler, grid, 15), root);
});

logSuiteComplete('ChaosConstruction optimizer');
