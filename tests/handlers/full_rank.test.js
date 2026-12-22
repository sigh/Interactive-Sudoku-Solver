import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import {
  GridTestContext,
  createAccumulator,
  assertTouched,
  valueMask,
} from '../helpers/grid_test_utils.js';

ensureGlobalEnvironment();

const { SimpleSolver } = await import('../../js/sandbox/simple_solver.js');
const { FullRank } = await import('../../js/solver/handlers.js');
const { CellGeometry } = await import('../../js/cell_geometry.js');
const { SudokuParser } = await import('../../js/sudoku_parser.js');
const { SudokuBuilder } = await import('../../js/solver/sudoku_builder.js');

await runTest('FullRank.buildEntries should create correct entries for 9x9', () => {
  const geometry = CellGeometry.fromGridSize(9);
  const entries = FullRank.buildEntries(geometry);

  // 9 rows * 2 directions + 9 cols * 2 directions = 36 entries
  assert.equal(entries.length, 36);

  // First row forward: cells 0-8
  assert.deepEqual([...entries[0]], [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  // First row reversed
  assert.deepEqual([...entries[1]], [8, 7, 6, 5, 4, 3, 2, 1, 0]);
  // First column forward: cells 0, 9, 18, 27, 36, 45, 54, 63, 72
  assert.deepEqual([...entries[18]], [0, 9, 18, 27, 36, 45, 54, 63, 72]);
  // First column reversed
  assert.deepEqual([...entries[19]], [72, 63, 54, 45, 36, 27, 18, 9, 0]);
});

await runTest('FullRank.buildEntries should create correct entries for 4x4', () => {
  const geometry = CellGeometry.fromGridSize(4);
  const entries = FullRank.buildEntries(geometry);

  // 4 rows * 2 directions + 4 cols * 2 directions = 16 entries
  assert.equal(entries.length, 16);

  // All entries should have 4 cells
  for (const entry of entries) {
    assert.equal(entry.length, 4);
  }

  // First row: cells 0-3
  assert.deepEqual([...entries[0]], [0, 1, 2, 3]);
  // Second row: cells 4-7
  assert.deepEqual([...entries[2]], [4, 5, 6, 7]);
  // First column: cells 0, 4, 8, 12
  assert.deepEqual([...entries[8]], [0, 4, 8, 12]);
  // Second column: cells 1, 5, 9, 13
  assert.deepEqual([...entries[10]], [1, 5, 9, 13]);
});

//////////////////////////////////////////////////////////////////////////////
// initialize tests
//////////////////////////////////////////////////////////////////////////////

await runTest('FullRank initialize should fail for invalid clue line', () => {
  const context = new GridTestContext({ gridSize: 4 });

  // [0,2] is not the start of any entry (rows/cols are contiguous).
  const handler = new FullRank(16, [{ rank: 1, line: [0, 2] }]);
  assert.equal(
    context.initializeHandler(handler),
    false,
  );
});

await runTest('FullRank initialize should fail for duplicate entry clues or out-of-range ranks', () => {
  {
    const context = new GridTestContext({ gridSize: 4 });
    const handler = new FullRank(16, [
      { rank: 1, line: [0, 1] },
      { rank: 2, line: [0, 1] },
    ]);
    assert.equal(context.initializeHandler(handler), false);
  }

  for (const rank of [0, -1, 17, 129]) {
    const context = new GridTestContext({ gridSize: 4 });
    const handler = new FullRank(16, [{ rank, line: [0, 1] }]);
    assert.equal(context.initializeHandler(handler), false, `rank ${rank} should fail`);
  }
});

await runTest('FullRank initialize should restrict clue start cell to rank-set value', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const grid = context.grid;

  // rank=5 => valueIndex=(5+3)>>2 = 2 => start cell must include only value 2.
  const handler = new FullRank(16, [{ rank: 5, line: [4, 5] }]);
  assert.equal(
    context.initializeHandler(handler),
    true,
  );
  assert.equal(grid[4], valueMask(2));
});

await runTest('FullRank enforceConsistency should prune based on clued rank ordering', () => {
  // Use a 4x4 grid so the entries are short and easy to reason about.
  // Provide a full rank-set (4 clues) so enforceConsistency does not need to
  // reason about unclued-entry counts.
  const context = new GridTestContext({ gridSize: 4 });
  const value1 = valueMask(1);

  const clues = [
    { rank: 1, line: [0, 1] },  // row 0 (forward)
    { rank: 2, line: [4, 5] },  // row 1 (forward)
    { rank: 3, line: [8, 9] },  // row 2 (forward)
    { rank: 4, line: [12, 13] }, // row 3 (forward)
  ];
  const handler = new FullRank(16, clues);
  const grid = context.grid;
  assert.equal(context.initializeHandler(handler), true);

  // Row0 must be < Row1. Force Row1[1] to 2, allow Row0[1] to be {2,3,4}.
  // Ensure the tie is broken later (Row0[2]=3, Row1[2]=4) so strictness is satisfiable.
  grid[1] = valueMask(2, 3, 4);
  grid[5] = valueMask(2);
  grid[2] = valueMask(3);
  grid[6] = valueMask(4);

  // Sanity: clue start cells should already be fixed to value 1.
  assert.equal(grid[0], value1);
  assert.equal(grid[4], value1);

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);

  // Ordering should prune Row0[1] down to value 2.
  assert.equal(grid[1], valueMask(2));
  assertTouched(acc, [1]);
});

await runTest('FullRank enforceConsistency should reject forced tie between consecutive clued ranks', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const clues = [
    { rank: 1, line: [0, 1] },
    { rank: 2, line: [4, 5] },
    { rank: 3, line: [8, 9] },
    { rank: 4, line: [12, 13] },
  ];

  const handler = new FullRank(16, clues);
  const grid = context.grid;
  assert.equal(context.initializeHandler(handler), true);

  // Force Row0 and Row1 to tie completely (identical fixed digits).
  // First cells are already fixed to 1 by initialize.
  grid[1] = valueMask(2);
  grid[2] = valueMask(3);
  grid[3] = valueMask(4);

  grid[5] = valueMask(2);
  grid[6] = valueMask(3);
  grid[7] = valueMask(4);

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), false);
});

await runTest('FullRank clued ranks should still reject forced ties when globallyUnique=true', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const clues = [
    { rank: 1, line: [0, 1] },
    { rank: 2, line: [4, 5] },
    { rank: 3, line: [8, 9] },
    { rank: 4, line: [12, 13] },
  ];

  const handler = new FullRank(16, clues, FullRank.TIE_MODE.NONE);
  const grid = context.grid;
  assert.equal(context.initializeHandler(handler), true);

  // Force Row0 and Row1 to tie completely (identical fixed digits).
  grid[1] = valueMask(2);
  grid[2] = valueMask(3);
  grid[3] = valueMask(4);
  grid[5] = valueMask(2);
  grid[6] = valueMask(3);
  grid[7] = valueMask(4);

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), false);
});

await runTest('FullRank should reject whole-entry fixed ties within a rank set', () => {
  const context = new GridTestContext({ gridSize: 9 });
  const handler = new FullRank(81, [], FullRank.TIE_MODE.NONE);
  assert.equal(
    context.initializeHandler(handler),
    true,
    'constraint handler should initialize'
  );

  const grid = context.grid;

  // Force two different rows to be assigned to the same rank-set value and
  // to be identical, fully fixed entries.
  const row1 = [0, 1, 2, 3, 4, 5, 6, 7, 8];
  const row2 = [9, 10, 11, 12, 13, 14, 15, 16, 17];
  for (let i = 0; i < 9; i++) {
    const v = valueMask(i + 1);
    grid[row1[i]] = v;
    grid[row2[i]] = v;
  }

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), false);
});

await runTest('FullRankTies none should reject a row equal to a column', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const handler = new FullRank(16, [], FullRank.TIE_MODE.NONE);
  const grid = context.grid;
  assert.equal(context.initializeHandler(handler), true);

  // Make row 0 forward and col 0 forward identical, fully fixed entries.
  // row0: [0,1,2,3]
  // col0: [0,4,8,12]
  const row0 = [0, 1, 2, 3];
  const col0 = [0, 4, 8, 12];
  const digits = [1, 2, 3, 4];
  for (let i = 0; i < 4; i++) {
    const v = valueMask(digits[i]);
    grid[row0[i]] = v;
    grid[col0[i]] = v;
  }

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), false);
});

await runTest('FullRankTies none should reject a row equal to a column reversed', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const handler = new FullRank(16, [], FullRank.TIE_MODE.NONE);
  const grid = context.grid;
  assert.equal(context.initializeHandler(handler), true);

  // Make row 0 forward equal to col 3 reverse.
  // row0:        [0, 1, 2, 3]
  // col3 reverse: [15,11,7,3]
  const row0 = [0, 1, 2, 3];
  const col3rev = [15, 11, 7, 3];
  const digits = [1, 2, 3, 4];
  for (let i = 0; i < 4; i++) {
    grid[row0[i]] = valueMask(digits[i]);
    grid[col3rev[i]] = valueMask(digits[i]);
  }

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), false);
});

await runTest('FullRankTies none should allow a partial whole-entry tie (not fully fixed)', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const handler = new FullRank(16, [], FullRank.TIE_MODE.NONE);
  const grid = context.grid;
  assert.equal(context.initializeHandler(handler), true);

  // Two rows share the same fixed endpoints (1 and 4) and the same fixed mid cell.
  // But they are NOT fully fixed: at least one interior cell remains multi-valued.
  // This should be considered valid (uniqueness enforcement is fixed-only).
  // row0 forward: [0,1,2,3]
  // row1 forward: [4,5,6,7]
  grid[0] = valueMask(1);
  grid[1] = valueMask(2);
  grid[2] = valueMask(2, 3);
  grid[3] = valueMask(4);

  grid[4] = valueMask(1);
  grid[5] = valueMask(2);
  grid[6] = valueMask(2, 3);
  grid[7] = valueMask(4);

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
});

await runTest('FullRankTies none should allow a partial reversed tie (not fully fixed)', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const handler = new FullRank(16, [], FullRank.TIE_MODE.NONE);
  const grid = context.grid;
  assert.equal(context.initializeHandler(handler), true);

  // row0 forward: [0,1,2,3] => [1,2,?,4]
  grid[0] = valueMask(1);
  grid[1] = valueMask(2);
  grid[2] = valueMask(2, 3);
  grid[3] = valueMask(4);

  // row1 forward: [4,5,6,7] => [4,2,?,1]
  // Its reverse entry [7,6,5,4] shares endpoints [1,4] and mid fixed.
  grid[4] = valueMask(4);
  grid[5] = valueMask(2, 3);
  grid[6] = valueMask(2);
  grid[7] = valueMask(1);

  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);
});

await runTest('FullRank should throw when clue ranks are duplicated', () => {
  assert.throws(() => {
    new FullRank(16, [
      { rank: 1, line: [0, 1] },
      { rank: 1, line: [4, 5] },
    ]);
  }, /not unique/i);
});

await runTest('FullRank initialize should fail when two clues force different rank-set values on the same entry', () => {
  const context = new GridTestContext({ gridSize: 4 });

  // Two clues point at the same entry start, but belong to different rank sets:
  // rank 1 => value 1 rank set; rank 5 => value 2 rank set.
  const handler = new FullRank(16, [
    { rank: 1, line: [0, 1] },
    { rank: 5, line: [0, 1] },
  ]);

  assert.equal(
    context.initializeHandler(handler),
    false,
  );
});

await runTest('FullRank initialize should fail for out-of-range rank', () => {
  const context = new GridTestContext({ gridSize: 4 });

  // For a 4x4 grid, ranks are grouped into 4 rank sets of 4 (1..16).
  // rank 17 implies a rank-set value of 5, which cannot exist.
  const handler = new FullRank(16, [{ rank: 17, line: [0, 1] }]);

  assert.equal(
    context.initializeHandler(handler),
    false,
  );
});

await runTest('FullRankTies none should reject a row equal to another row reversed', async () => {
  const solver = new SimpleSolver();
  const base =
    '.Shape~4x4.' +
    '.~R1C1_3.~R1C2_4.~R1C3_2.~R1C4_1.' +
    '.~R2C1_1.~R2C2_2.~R2C3_4.~R2C4_3.';

  assert.notEqual(await solver.solution(base), null);
  assert.equal(await solver.solution('.Shape~4x4.FullRankTies~none' + base.slice('.Shape~4x4'.length)), null);
});

await runTest('FullRank 4x4 regression: provided constraint string has no solutions', async () => {
  const solver = new SimpleSolver();
  const puzzle =
    '.Shape~4x4.FullRankTies~none.FullRank~C1~10~.FullRank~C2~15~.FullRank~C4~3~.FullRank~C3~~4.';

  assert.equal(await solver.solution(puzzle), null);
});

await runTest('FullRank 4x4 regression: FullRankTies any should allow a solution (solver)', async () => {
  const solver = new SimpleSolver();
  const puzzle = '.Shape~4x4.FullRank~C1~10~.FullRank~C2~15~.FullRank~R4~5~.FullRankTies~any';

  assert.notEqual(await solver.solution(puzzle), null);
});

await runTest('FullRankTies only-unclued vs any: any can be solvable when only-unclued is not (solver)', async () => {
  const solver = new SimpleSolver();
  const anyPuzzle = '.Shape~4x4.FullRankTies~any.FullRank~R1~2~..FullRank~C3~15~.';
  const onlyPuzzle = '.Shape~4x4.FullRankTies~only-unclued.FullRank~R1~2~..FullRank~C3~15~.';

  assert.notEqual(await solver.solution(anyPuzzle), null);
  assert.equal(await solver.solution(onlyPuzzle), null);
});

await runTest('FullRank optimizer should dedupe same-rank clues and enforce equality (solver)', async () => {
  const solver = new SimpleSolver();
  // Two FullRank clues with the same rank imply the corresponding entries are tied,
  // so the optimizer should add equality constraints and keep only one of them
  // in the final FullRank handler.
  const puzzle = '.Shape~4x4.FullRankTies~any.FullRank~R1~1~..FullRank~R2~~1.';

  assert.notEqual(await solver.solution(puzzle), null);
});

await runTest('FullRank retains complete placement choices across estimatedCountSolutions and reuse', () => {
  const build = (text) => SudokuBuilder.build(SudokuParser.parseText(text));
  const collectSolutions = (solver) => {
    const solutions = [];
    for (let i = 0; ; i++) {
      const sol = solver.nthSolution(i);
      if (!sol) break;
      solutions.push(Array.from(sol).join(','));
    }
    return solutions.sort();
  };

  // Direct regressions where restricted tail searches previously cached
  // filtered RequiredValue cell lists and dropped solutions.
  {
    const solver = build('.Shape~4x4.FullRank~R1~3');
    const est = solver.estimatedCountSolutions(500, 15);
    assert.equal(est, 9);
    assert.equal(solver.state().estimate.exact, true);
    assert.equal(solver.countSolutions(), 9);
  }

  const cases = [
    ['.Shape~4x4.FullRank~R1~1', 150, 3],
    ['.Shape~4x4.FullRank~R1~3', 500, 15],
    ['.Shape~4x4.FullRank~R1~~3', 500, 15],
    ['.Shape~4x4.FullRank~C4~~7', 500, 7],
    ['.Shape~4x4.FullRank~R1~3.FullRank~C4~10', 500, 5],
    ['.Shape~4x4.FullRankTies~none.FullRank~R1~3', 500, 15],
    ['.Shape~4x4.FullRankTies~any.FullRank~R1~3', 500, 15],
  ];

  for (const [puzzle, maxSamples, seed] of cases) {
    const expectedSolutions = collectSolutions(build(puzzle));
    const expectedSupport = Array.from(build(puzzle).solveAllPossibilities());

    const solver = build(puzzle);
    const est = solver.estimatedCountSolutions(maxSamples, seed);
    if (solver.state().estimate.exact) {
      assert.equal(est, expectedSolutions.length, `${puzzle} exact estimate mismatch`);
    }
    assert.equal(solver.countSolutions(), expectedSolutions.length, `${puzzle} count mismatch after estimate`);
    assert.deepEqual(collectSolutions(solver), expectedSolutions, `${puzzle} solution set mismatch after estimate`);
    assert.deepEqual(
      Array.from(solver.solveAllPossibilities()),
      expectedSupport,
      `${puzzle} support mismatch after estimate`,
    );
  }
});

await runTest('FullRank retains complete placement choices when validateLayout precedes search', () => {
  const build = (text) => SudokuBuilder.build(SudokuParser.parseText(text));

  for (const puzzle of [
    '.Shape~4x4.NoBoxes.FullRank~R2~6',
    '.Shape~4x4.NoBoxes.FullRank~R3~7',
    '.Shape~4x4.NoBoxes.FullRank~R3~5',
    '.Shape~4x4.FullRank~R1~3',
  ]) {
    const expected = build(puzzle).countSolutions();
    const solver = build(puzzle);
    solver.validateLayout();
    assert.equal(solver.countSolutions(), expected, `${puzzle} count mismatch after validateLayout`);
  }
});

logSuiteComplete('FullRank handler');
