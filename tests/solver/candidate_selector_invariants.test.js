import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import { GridTestContext } from '../helpers/grid_test_utils.js';

ensureGlobalEnvironment();

const { CandidateSelector, CandidateFinders, SamplingCandidateSelector, ConflictScores } =
  await import('../../js/solver/candidate_selector.js');
const { SudokuConstraint } = await import('../../js/sudoku_constraint.js');
const { ChaosConstruction } = await import('../../js/solver/chaos_handler.js');

const makeDebugLogger = () => ({
  enableStepLogs: false,
  enableLogs: false,
  log: () => { },
});

const makeSelector = (context, { handlerSet = [] } = {}) => {
  const { geometry } = context;
  const numSearchCells = geometry.totalCells();
  const selector = new CandidateSelector(
    geometry,
    numSearchCells,
    handlerSet,
    makeDebugLogger(),
  );

  const conflictScores = new ConflictScores(new Array(numSearchCells).fill(0), geometry.numValues);
  selector.reset(conflictScores);
  return { selector, conflictScores };
};

// selectNextCandidate writes its result to reused fields (no per-node allocation);
// adapt that to the [nextDepth, value, count] tuple these tests assert on.
const select = (selector, cellDepth, gridState, stepState, isNewNode) => {
  const { nextDepth, value, count } =
    selector.selectNextCandidate(cellDepth, gridState, stepState, isNewNode);
  return [nextDepth, value, count];
};

await runTest('CandidateSelector moves all singletons to the front when next cell is a singleton', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const { geometry } = context;
  const allValues = context.lookupTables.allValues;

  const { selector } = makeSelector(context);

  const gridState = context.createGrid({ fill: allValues });

  // Ensure the next cell is a singleton and there are other singletons later.
  gridState[0] = 1 << 0;
  gridState[3] = 1 << 1;
  gridState[7] = 1 << 2;

  const [nextDepth, value, count] = select(
    selector,
    /* cellDepth */ 0,
    gridState,
    /* stepState */ null,
    /* isNewNode */ true,
    );

  assert.equal(count, 1);
  assert.equal(value, 1 << 0);
  assert.equal(nextDepth, 3);

  const cellOrder = selector.getCellOrder();
  const prefixCells = Array.from(cellOrder.subarray(0, nextDepth));
  assert.deepEqual(prefixCells, [0, 3, 7]);

  for (let i = 0; i < nextDepth; i++) {
    const v = gridState[cellOrder[i]];
    assert.ok(v && ((v & (v - 1)) === 0), `Expected singleton at depth ${i}`);
  }
  for (let i = nextDepth; i < geometry.numGridCells; i++) {
    const v = gridState[cellOrder[i]];
    assert.ok((v & (v - 1)) !== 0, `Expected non-singleton at depth ${i}`);
  }
});

await runTest('CandidateSelector signals a wipeout (count 0) when a 0 exists while bubbling singletons', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const { geometry } = context;
  const allValues = context.lookupTables.allValues;

  const { selector } = makeSelector(context);

  const gridState = context.createGrid({ fill: allValues });

  // Make the next cell a singleton so that _updateCellOrder scans for other
  // singletons and detects wipeouts.
  gridState[0] = 1 << 0;
  gridState[5] = 0;

  const [nextDepth, value, count] = select(
    selector,
    /* cellDepth */ 0,
    gridState,
    /* stepState */ null,
    /* isNewNode */ true,
    );

  assert.equal(nextDepth, 0);
  assert.equal(value, 0);
  assert.equal(count, 0);
});

await runTest('CandidateSelector consumes custom candidate state across backtracks (count reflects remaining custom options)', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const { geometry } = context;
  const allValues = context.lookupTables.allValues;
  const nominatedValue = 1 << 0;

  const finder = {
    cells: [2, 5, 7],
    maybeFindCandidate: (grid, conflictScores, result) => {
      result.score = 1e9;
      result.value = nominatedValue;
      result.cells[0] = 2;
      result.cells[1] = 5;
      result.cells[2] = 7;
      result.numCells = 3;
      return true;
    },
  };

  const handler = {
    candidateFinders: () => [finder],
    linkedSearchCells: () => [],
  };

  const { selector, conflictScores } = makeSelector(context, { handlerSet: [handler] });

  // Make default selection eligible for custom candidates: best cell has count>2 and cs>0.
  // Ensure minCS is beaten by at least one finder cell.
  conflictScores.scores[0] = 100;
  conflictScores.scores[2] = 60;
  conflictScores.scores[5] = 70;
  conflictScores.scores[7] = 80;

  const gridState = context.createGrid({ fill: allValues });

  // First visit: custom candidate state should be created and the highest
  // conflict-score cell (7) should be popped first.
  {
    const [nextDepth, value, count] = select(selector, 0, gridState, null, true);
    assert.equal(nextDepth, 1);
    assert.equal(value, nominatedValue);
    assert.equal(count, 3);
    assert.equal(selector.getCellAtDepth(0), 7);
  }

  // Backtrack: should continue consuming the custom state (count=2), popping 5 next.
  {
    const [nextDepth, value, count] = select(selector, 0, gridState, null, false);
    assert.equal(nextDepth, 1);
    assert.equal(value, nominatedValue);
    assert.equal(count, 2);
    assert.equal(selector.getCellAtDepth(0), 5);
  }

  // Backtrack again: last custom option (count=1), popping 2.
  {
    const [nextDepth, value, count] = select(selector, 0, gridState, null, false);
    assert.equal(nextDepth, 1);
    assert.equal(value, nominatedValue);
    assert.equal(count, 1);
    assert.equal(selector.getCellAtDepth(0), 2);
  }

  // After exhaustion: should fall back to default selection (count=domain size)
  // and clear the custom-candidate flag.
  {
    const [nextDepth, value, count] = select(selector, 0, gridState, null, false);
    assert.equal(nextDepth, 1);
    assert.equal(count, 4);
    assert.equal(selector.getCellAtDepth(0), 0);
    assert.equal(value, 1 << 0);
    assert.equal(selector._candidateSelectionFlags[0], 0);
  }
});

await runTest('CandidateSelector stepState override clears any pending custom-candidate state', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const { geometry } = context;
  const allValues = context.lookupTables.allValues;
  const nominatedValue = 1 << 0;

  const finder = {
    cells: [2, 5, 7],
    maybeFindCandidate: (grid, conflictScores, result) => {
      result.score = 1e9;
      result.value = nominatedValue;
      result.cells[0] = 2;
      result.cells[1] = 5;
      result.cells[2] = 7;
      result.numCells = 3;
      return true;
    },
  };

  const handler = {
    candidateFinders: () => [finder],
    linkedSearchCells: () => [],
  };

  const { selector, conflictScores } = makeSelector(context, { handlerSet: [handler] });

  conflictScores.scores[0] = 100;
  conflictScores.scores[2] = 60;
  conflictScores.scores[5] = 70;
  conflictScores.scores[7] = 80;

  const gridState = context.createGrid({ fill: allValues });

  // First call seeds the custom candidate state.
  {
    const [, , count] = select(selector, 0, gridState, null, true);
    assert.equal(count, 3);
  }

  // Second call would normally be custom (count=2), but we override with a guided cell.
  const guidedCell = 1;
  const stepState = {
    step: 0,
    stepGuides: new Map([[0, { cell: guidedCell, depth: 0 }]]),
  };

  {
    const [nextDepth, , count] = select(selector, 0, gridState, stepState, false);
    assert.equal(nextDepth, 1);
    assert.equal(count, 4);
    assert.equal(selector.getCellAtDepth(0), guidedCell);
  }

  // Third call: custom state should have been cleared by the adjustment, so we should
  // see default selection behavior (count=4, best cell=0).
  {
    const [nextDepth, value, count] = select(selector, 0, gridState, null, false);
    assert.equal(nextDepth, 1);
    assert.equal(count, 4);
    assert.equal(selector.getCellAtDepth(0), 0);
    assert.equal(value, 1 << 0);
  }
});

await runTest('CandidateSelector boosts linked chaos cells whose counterpart is fixed', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const { geometry } = context;
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
  const regionCells = geometry.varCellsForGroup('CC');
  const handlerSet = [new ChaosConstruction(geometry.numGridCells, regionCells[0])];
  const allValues = context.lookupTables.allValues;

  {
    const { selector, conflictScores } = makeSelector(context, { handlerSet });
    conflictScores.scores[0] = 1;

    const gridState = new Array(geometry.totalCells()).fill(allValues);
    gridState[1] = (1 << 0) | (1 << 1);
    gridState[regionCells[0]] = 1 << 0;

    const [nextDepth, , fixedCount] = select(selector, 0, gridState, null, true);
    assert.equal(fixedCount, 1);
    assert.equal(nextDepth, 1);
    assert.equal(selector.getCellAtDepth(0), regionCells[0]);

    const [, , count] = select(selector, nextDepth, gridState, null, true);

    assert.equal(count, 4);
    assert.equal(selector.getCellAtDepth(nextDepth), 0);
  }

  {
    const { selector, conflictScores } = makeSelector(context, { handlerSet });
    conflictScores.scores[regionCells[0]] = 1;

    const gridState = new Array(geometry.totalCells()).fill(allValues);
    gridState[0] = 1 << 0;
    gridState[1] = (1 << 0) | (1 << 1);

    const [nextDepth, , fixedCount] = select(selector, 0, gridState, null, true);
    assert.equal(fixedCount, 1);
    assert.equal(nextDepth, 1);
    assert.equal(selector.getCellAtDepth(0), 0);

    const [, , regionCount] = select(selector, nextDepth, gridState, null, true);
    assert.equal(regionCount, 4);
    assert.equal(selector.getCellAtDepth(nextDepth), regionCells[0]);
  }
});

// Extended cells: with more than 256 search cells, cellOrder must address cells
// beyond index 255. Drive a real selection where the only singletons sit at high
// indices: the selector must find them, bubble them to the front, and branch on
// one. A truncated cellOrder could not represent those indices, so it would
// select the wrong cell.
await runTest('CandidateSelector selects singletons at cell indices > 255', () => {
  const numSearchCells = 300;
  const { geometry } = new GridTestContext({ gridSize: 16 });
  const numValues = geometry.numValues;
  const selector = new CandidateSelector(geometry, numSearchCells, [], makeDebugLogger());
  selector.reset(new ConflictScores(new Array(numSearchCells).fill(0), numValues));

  const allValues = (1 << numValues) - 1;
  const gridState = new Uint16Array(numSearchCells).fill(allValues);
  gridState[270] = 1 << 1;   // singletons, both above index 255
  gridState[290] = 1 << 4;

  const { nextDepth, value, count } =
    selector.selectNextCandidate(0, gridState, null, true);

  assert.equal(count, 1, 'a singleton has a single candidate');
  assert.equal(nextDepth, 2, 'both singletons bubble to the front');

  const cellOrder = selector.getCellOrder();
  const prefix = Array.from(cellOrder.subarray(0, nextDepth)).sort((a, b) => a - b);
  assert.deepEqual(prefix, [270, 290], 'high-index singletons are at the front');

  const branchCell = cellOrder[0];
  assert.equal(gridState[branchCell], value, 'branches on a bubbled singleton');
});

await runTest('Decision overrides watch the actual wide guess for demotion', () => {
  const context = new GridTestContext({ gridSize: 9 });
  const { selector } = makeSelector(context);
  const grid = context.createGrid({ fill: context.lookupTables.allValues });
  grid[0] = 3;
  selector.setDecisionHook(() => ({ cell: 1, value: 1 }));
  const [, , count] = select(selector, 0, grid, null, true);
  assert.equal(count, 9);
  assert.equal(selector._prevCandidateCount, 2 + 80 * 9 - 8);
});

await runTest('Decision overrides reject invalid values and replace placement branches completely', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const { selector } = makeSelector(context);
  const grid = context.createGrid({ fill: context.lookupTables.allValues });
  for (const value of [0, 3, 16, -1]) {
    selector.setDecisionHook(() => ({ cell: 0, value }));
    assert.throws(() => select(selector, 0, grid, null, true), /Decision override/);
  }
  // Exercise the same hook with an already nominated placement branch.
  selector._candidateSelectionFlags[0] = 1;
  const placementState = selector._candidateSelectionStates[0];
  placementState.cells[0] = 2;
  placementState.cells[1] = 3;
  placementState.numCells = 2;
  selector.setDecisionHook(() => ({ cell: 1, value: 2 }));
  const choice = selector._consultDecisionHook(0, selector.getCellOrder(), grid, 0, 1, 3, 0, true);
  assert.deepEqual(choice, [1, 2, 4]);
  assert.equal(selector._candidateSelectionFlags[0], 0);
});

await runTest('Decision hook supports undefined return and isolates snapshot().maxValueInfo', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const { selector, conflictScores } = makeSelector(context);
  const grid = context.createGrid({ fill: context.lookupTables.allValues });

  // Build a significant max value score (numValues=4, min=4, max=10).
  for (let i = 0; i < 4; i++) conflictScores.increment(0, 1 << 0);
  for (let i = 0; i < 10; i++) conflictScores.increment(0, 1 << 2);

  let snap = null;
  // Observe-only hook returning undefined (no explicit return null).
  selector.setDecisionHook((d) => {
    snap = d.snapshot();
  });

  const [, value, count] = select(selector, 0, grid, null, true);
  assert.equal(value, 1 << 0);
  assert.equal(count, 4);
  assert.deepEqual(snap.maxValueInfo, { value: 1 << 2, score: 10 });

  // Subsequent conflicts mutate ConflictScores' internal cache; snapshot must stay intact.
  conflictScores.increment(0, 1 << 1);
  assert.deepEqual(snap.maxValueInfo, { value: 1 << 2, score: 10 });
});

await runTest('CandidateSelector ignores step guide whose cell is already fixed', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const allValues = context.lookupTables.allValues;
  // Nominate a non-lowest bit (1 << 2) so overwriting with cellValues & -cellValues is observable.
  const nominatedValue = 1 << 2;

  const finder = {
    cells: [2, 5, 7],
    maybeFindCandidate: (grid, conflictScores, result) => {
      result.score = 1e9;
      result.value = nominatedValue;
      result.cells[0] = 2;
      result.cells[1] = 5;
      result.cells[2] = 7;
      result.numCells = 3;
      return true;
    },
  };
  const handler = {
    candidateFinders: () => [finder],
    linkedSearchCells: () => [],
  };

  const { selector, conflictScores } = makeSelector(context, { handlerSet: [handler] });
  conflictScores.scores[1] = 100;
  conflictScores.scores[2] = 60;
  conflictScores.scores[5] = 70;
  conflictScores.scores[7] = 80;

  const gridState = context.createGrid({ fill: allValues });
  // Cell 0 is fixed at depth 0; cell 0 is no longer in cellOrder[1..].
  gridState[0] = 1 << 0;
  const [depth1] = select(selector, 0, gridState, null, true);
  assert.equal(depth1, 1);

  // Guide at depth 1 points to already-fixed cell 0 (without a value).
  const stepState = {
    step: 0,
    stepGuides: new Map([[0, { cell: 0, depth: 1 }]]),
  };

  const [, value, count] = select(selector, 1, gridState, stepState, true);
  assert.equal(value, nominatedValue);
  assert.equal(count, 3);
  assert.equal(selector._candidateSelectionFlags[1], 1);
});

await runTest('SamplingCandidateSelector does not initialize candidate finders', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const { geometry } = context;
  const numSearchCells = geometry.totalCells();
  let calls = 0;
  const handler = {
    candidateFinders: () => {
      calls++;
      return [];
    },
    linkedSearchCells: () => [],
  };

  const sampler = new SamplingCandidateSelector(
    geometry, numSearchCells, [handler], makeDebugLogger(), 1);
  const conflictScores = new ConflictScores(new Array(numSearchCells).fill(10), geometry.numValues);
  sampler.reset(conflictScores);
  sampler.startSample(Infinity);

  const gridState = context.createGrid({ fill: context.lookupTables.allValues });
  select(sampler, 0, gridState, null, true);

  assert.equal(calls, 0);
  assert.equal(sampler._candidateFinderSet.initialized, false);
});

await runTest('CandidateFinders.RequiredValue skips fixed placements and reflects live domains', () => {
  const value = 1 << 0;
  const finder = new CandidateFinders.RequiredValue([0, 1, 2, 3], value, 1);
  const conflictScores = [10, 20, 30, 40];
  const makeResult = () => ({ score: 0, value: 0, cells: new Uint16Array(4), numCells: 0 });

  // If the value is already fixed in one of the cells, do not branch on it.
  {
    const grid = [value, value | (1 << 1), 1 << 2, 1 << 3];
    const result = makeResult();
    assert.equal(finder.maybeFindCandidate(grid, conflictScores, result), false);
  }

  // Subsequent wider domains must return all eligible cells dynamically.
  {
    const grid = [value | (1 << 1), value | (1 << 2), value | (1 << 3), 1 << 3];
    const result = makeResult();
    assert.equal(finder.maybeFindCandidate(grid, conflictScores, result), true);
    assert.equal(result.value, value);
    assert.deepEqual(Array.from(result.cells.subarray(0, result.numCells)), [0, 1, 2]);
  }
});

await runTest('CandidateSelector ignores invalid or stale step guides atomically', async () => {
  const { SudokuParser } = await import('../../js/sudoku_parser.js');
  const { SudokuBuilder } = await import('../../js/solver/sudoku_builder.js');

  // Out-of-domain guide value must not overwrite a given or fabricate a false solution.
  const solver = SudokuBuilder.build(SudokuParser.parseText('.Shape~1x1~2~Raw.~R1C1_1'));
  const step = solver.nthStep(0, new Map([[1, { depth: 0, cell: 0, value: 2 }]]));
  assert.deepEqual(step.pencilmarks, [1]);
  assert.equal(step.isSolution, true);

  // Unit-level checks for out-of-range values and fixed-cell guides with values.
  const context = new GridTestContext({ gridSize: 4 });
  const allValues = context.lookupTables.allValues;
  const { selector } = makeSelector(context);
  const gridState = context.createGrid({ fill: allValues });
  gridState[0] = 1 << 0;
  gridState[1] = (1 << 1) | (1 << 2);

  // Advance past fixed cell 0 to depth 1.
  const [depth1] = select(selector, 0, gridState, null, true);
  assert.equal(depth1, 1);

  // Stale fixed cell 0 with a value must not apply its value to cell 1.
  {
    const stepState = { step: 0, stepGuides: new Map([[0, { depth: 1, cell: 0, value: 3 }]]) };
    const [, value] = select(selector, 1, gridState, stepState, true);
    assert.equal(selector.getCellAtDepth(1), 1);
    assert.equal(value, 1 << 1);
  }

  // Out-of-range value (33 would alias bit 0) is ignored.
  {
    const stepState = { step: 0, stepGuides: new Map([[0, { depth: 1, cell: 1, value: 33 }]]) };
    const [, value] = select(selector, 1, gridState, stepState, true);
    assert.equal(value, 1 << 1);
  }

  // Non-integer value or cell rejects the entire guide atomically.
  {
    const stepState = { step: 0, stepGuides: new Map([[0, { depth: 1, cell: 2, value: 1.5 }]]) };
    const [, value] = select(selector, 1, gridState, stepState, true);
    assert.equal(selector.getCellAtDepth(1), 1);
    assert.equal(value, 1 << 1);
  }
  {
    const stepState = { step: 0, stepGuides: new Map([[0, { depth: 1, cell: 1.5, value: 3 }]]) };
    const [, value] = select(selector, 1, gridState, stepState, true);
    assert.equal(selector.getCellAtDepth(1), 1);
    assert.equal(value, 1 << 1);
  }

  // Valid guide value in domain is applied.
  {
    const stepState = { step: 0, stepGuides: new Map([[0, { depth: 1, cell: 1, value: 3 }]]) };
    const [, value] = select(selector, 1, gridState, stepState, true);
    assert.equal(selector.getCellAtDepth(1), 1);
    assert.equal(value, 1 << 2);
  }
});

logSuiteComplete('CandidateSelector invariants');
