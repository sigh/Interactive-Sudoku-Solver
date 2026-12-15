import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, runTestCases, logSuiteComplete } from '../helpers/test_runner.js';

ensureGlobalEnvironment();

const { SudokuBuilder } = await import('../../js/solver/sudoku_builder.js');
const { SudokuParser } = await import('../../js/sudoku_parser.js');
const { SudokuConstraint, SudokuConstraintBase } = await import('../../js/sudoku_constraint.js');
const HandlerModule = await import('../../js/solver/handlers.js');
const SumHandlerModule = await import('../../js/solver/sum_handler.js');

// ============================================================================
// Helpers
// ============================================================================

const buildHandlers = (constraint) => {
  const { geometry, constraintMap } = SudokuBuilder.buildGeometry(constraint);
  return [...SudokuBuilder._handlers(constraintMap, geometry)];
};

const handlerTypes = (handlers) => handlers.map(h => h.constructor.name);

const hasHandler = (handlers, typeName) =>
  handlers.some(h => h.constructor.name === typeName);

const countHandlers = (handlers, typeName) =>
  handlers.filter(h => h.constructor.name === typeName).length;

const nestedHandlers = (handler) => handler._handlers
  ? [handler, ...handler._handlers.flatMap(nestedHandlers)]
  : [handler];

const countHandlersDeep = (handlers, typeName) => handlers
  .flatMap(nestedHandlers)
  .filter(handler => handler.constructor.name === typeName).length;

const regionShardParent = (handler, grid, cell) => grid[handler._regionShardOffset + cell];

// ============================================================================
// build() basics
// ============================================================================

await runTest('build returns SudokuSolver for simple constraint', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Given('R1C1', 5),
  ]);
  const solver = SudokuBuilder.build(constraint);
  assert.ok(solver);
  assert.equal(typeof solver.countSolutions, 'function');
  assert.equal(typeof solver.nthSolution, 'function');
});

await runTest('build returns solver that can solve', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Given('R1C1', 5),
  ]);
  const solver = SudokuBuilder.build(constraint);
  const solution = solver.nthSolution(0);
  assert.ok(solution);
  assert.equal(solution[0], 5);
});

// ============================================================================
// resolveConstraint
// ============================================================================

await runTest('resolveConstraint resolves Given', () => {
  const raw = { type: 'Given', args: ['R1C1', 5] };
  const resolved = SudokuBuilder.resolveConstraint(raw);
  assert.ok(resolved instanceof SudokuConstraint.Given);
});

await runTest('resolveConstraint resolves composite Container', () => {
  const raw = {
    type: 'Container',
    args: [[
      { type: 'Given', args: ['R1C1', 5] },
      { type: 'Given', args: ['R1C2', 3] },
    ]],
    constraints: [
      { type: 'Given', args: ['R1C1', 5] },
      { type: 'Given', args: ['R1C2', 3] },
    ],
  };
  const resolved = SudokuBuilder.resolveConstraint(raw);
  assert.ok(resolved instanceof SudokuConstraint.Container);
});

// ============================================================================
// _rowColHandlers
// ============================================================================

await runTest('default 9x9 produces row and column AllDifferent handlers', () => {
  const constraint = new SudokuConstraint.Container([]);
  const handlers = buildHandlers(constraint);
  // 9 rows + 9 cols + 9 boxes = 27 AllDifferent, plus BoxRegionInfo.
  const adCount = countHandlers(handlers, 'AllDifferent');
  assert.equal(adCount, 27, `Expected 27 AllDifferent, got ${adCount}`);
  assert.ok(hasHandler(handlers, 'BoxRegionInfo'));
});

await runTest('4x4 produces correct number of AllDifferent handlers', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
  ]);
  const handlers = buildHandlers(constraint);
  // 4 rows + 4 cols + 4 boxes = 12.
  const adCount = countHandlers(handlers, 'AllDifferent');
  assert.equal(adCount, 12, `Expected 12 AllDifferent, got ${adCount}`);
});

await runTestCases('RegionSize controls generated box handlers', [
  ['6x6 default boxes', '6x6', null, 18],
  ['6x6 four-cell boxes', '6x6', 4, 21],
  ['4x6 four-cell boxes', '4x6', 4, 16],
], (shapeSpec, regionSize, expectedAllDifferent) => {
  const constraints = [new SudokuConstraint.Shape(shapeSpec)];
  if (regionSize !== null) constraints.push(new SudokuConstraint.RegionSize(regionSize));

  const handlers = buildHandlers(new SudokuConstraint.Container(constraints));
  const adCount = countHandlers(handlers, 'AllDifferent');
  assert.equal(adCount, expectedAllDifferent,
    `Expected ${expectedAllDifferent} AllDifferent handlers for ${shapeSpec}`);
});

// ============================================================================
// _boxHandlers with NoBoxes
// ============================================================================

await runTest('NoBoxes suppresses box AllDifferent handlers', () => {
  const withBoxes = new SudokuConstraint.Container([]);
  const withoutBoxes = new SudokuConstraint.Container([
    new SudokuConstraint.NoBoxes(),
  ]);
  const handlersWithBoxes = buildHandlers(withBoxes);
  const handlersWithout = buildHandlers(withoutBoxes);
  const adWith = countHandlers(handlersWithBoxes, 'AllDifferent');
  const adWithout = countHandlers(handlersWithout, 'AllDifferent');
  // Without boxes should have 9 fewer (no box handlers).
  assert.equal(adWith - adWithout, 9);
});

// ============================================================================
// Raw grid type
// ============================================================================

await runTest('a Raw grid keeps the grid but adds no implicit constraints', () => {
  const constraint = SudokuParser.parseString('.Shape~9x9~~Raw');
  const { geometry } = SudokuBuilder.buildGeometry(constraint);
  assert.equal(geometry.gridType, 'Raw');
  assert.equal(geometry.numGridCells, 81);
  assert.equal(geometry.parseCellId('R1C1').cellIndex, 0);

  assert.equal(countHandlers(buildHandlers(constraint), 'AllDifferent'), 0);
});

await runTest('a Raw grid keeps constraint-provided handlers on var cells', () => {
  const constraint = SudokuParser.parseString(
    '.Shape~2x2~4~Raw.Var~B~~4'
    + '.Cage~6~VB1~VB2.AllDifferent~VB3~VB4');
  const { geometry } = SudokuBuilder.buildGeometry(constraint);
  assert.equal(geometry.totalCells(), 8);

  const handlers = buildHandlers(constraint);
  assert.equal(countHandlers(handlers, 'AllDifferent'), 2);
  assert.ok(hasHandler(handlers, 'Sum'));
});

const SUDOKU_GRID_ONLY_CASES = [
  ['Sandwich', '.Sandwich~8~C1'],
  ['Skyscraper', '.Skyscraper~C5~5'],
  ['HiddenSkyscraper', '.HiddenSkyscraper~R8~7~4'],
  ['LittleKiller', '.LittleKiller~10~R1C1'],
  ['XSum', '.XSum~C1~10~'],
  ['NumberedRoom', '.NumberedRoom~C1~4~'],
  ['FullRank', '.FullRank~C1~33~'],
  ['FullRankTies', '.FullRankTies~any'],
  ['RegionSameValues', '.RegionSameValues'],
  ['RegionSize', '.RegionSize~4'],
  ['NoBoxes', '.NoBoxes'],
  ['Windoku', '.Windoku'],
  ['DisjointSets', '.DisjointSets'],
  ['Diagonal', '.Diagonal~1'],
  ['Doppelganger', '.Doppelganger'],
  ['AntiKnight', '.AntiKnight'],
  ['AntiKing', '.AntiKing'],
  ['ChaosConstruction', '.ChaosConstruction'],
  ['Indexing', '.Indexing~C~R1C1'],
  // Blocked types nested inside composites must also be caught.
  ['Sandwich inside Or', '.Or.Sandwich~8~C1.Sandwich~4~C2.End'],
  ['Skyscraper inside And', '.And.Skyscraper~C5~5.End'],
];

await runTestCases(
  'a Raw grid rejects constraints defined on the Sudoku grid',
  SUDOKU_GRID_ONLY_CASES, (input) => {
    const constraint = SudokuParser.parseString('.Shape~9x9~~Raw' + input);
    assert.throws(
      () => buildHandlers(constraint),
      { name: 'InvalidConstraintError', message: /Sudoku grid/ },
    );
  });

// Global constraints are positional (adjacent pairs, 2x2 windows, column
// lines) rather than house-based, so they stay valid on a Raw grid.
await runTestCases(
  'global constraints build on a Raw grid',
  [
    ['StrictKropki', '.StrictKropki'],
    ['StrictXV', '.StrictXV'],
    ['AntiTaxicab', '.AntiTaxicab'],
    ['AntiConsecutive', '.AntiConsecutive'],
    ['GlobalEntropy', '.GlobalEntropy'],
    ['GlobalMod', '.GlobalMod'],
    ['DutchFlatmates', '.DutchFlatmates'],
  ], (input) => {
    const constraint = SudokuParser.parseString('.Shape~9x9~~Raw' + input);
    assert.ok(buildHandlers(constraint).length > 0);
  });

await runTest('a Raw grid rejects Jigsaw', () => {
  const constraint = SudokuParser.parseString(
    '.Shape~9x9~~Raw.Jigsaw~'
    + '000111222000111222000111222333444555333444555'
    + '333444555666777888666777888666777888');
  assert.throws(
    () => buildHandlers(constraint),
    { name: 'InvalidConstraintError', message: /Sudoku grid/ });
});

// ============================================================================
// Constraint type → handler mapping
// ============================================================================

await runTest('AntiKnight produces additional AllDifferent handlers', () => {
  const base = new SudokuConstraint.Container([]);
  const withAntiKnight = new SudokuConstraint.Container([
    new SudokuConstraint.AntiKnight(),
  ]);
  const baseCount = countHandlers(buildHandlers(base), 'AllDifferent');
  const akCount = countHandlers(buildHandlers(withAntiKnight), 'AllDifferent');
  // AntiKnight adds 2-cell AllDifferent for knight-move pairs.
  assert.ok(akCount > baseCount, `Expected more AllDifferent with AntiKnight`);
});

await runTest('AntiKing produces additional AllDifferent handlers', () => {
  const base = new SudokuConstraint.Container([]);
  const withAntiKing = new SudokuConstraint.Container([
    new SudokuConstraint.AntiKing(),
  ]);
  const baseCount = countHandlers(buildHandlers(base), 'AllDifferent');
  const akCount = countHandlers(buildHandlers(withAntiKing), 'AllDifferent');
  assert.ok(akCount > baseCount, `Expected more AllDifferent with AntiKing`);
});

await runTest('Cage produces Sum and AllDifferent handlers', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Cage(10, 'R1C1', 'R1C2', 'R1C3'),
  ]);
  const handlers = buildHandlers(constraint);
  assert.ok(hasHandler(handlers, 'Sum'));
  // 27 base + 1 cage AllDifferent = 28.
  const adCount = countHandlers(handlers, 'AllDifferent');
  assert.equal(adCount, 28);
});

await runTest('Cage with sum=0 produces AllDifferent only (no Sum)', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Cage(0, 'R1C1', 'R1C2', 'R1C3'),
  ]);
  const handlers = buildHandlers(constraint);
  // Sum handler count should stay at 0 from cage (base has none).
  const sumCount = countHandlers(handlers, 'Sum');
  assert.equal(sumCount, 0, 'Sum=0 cage should not produce Sum handler');
});

await runTest('Sum with coefficients produces Sum handler preserving coefficients', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Sum('0_=_2_-1', 'R1C1', 'R1C2'),
  ]);
  const sumHandlers = buildHandlers(constraint)
    .filter(h => h instanceof SumHandlerModule.Sum);

  assert.equal(sumHandlers.length, 1);
  assert.deepEqual([...sumHandlers[0].cells], [0, 1]);
  assert.deepEqual(sumHandlers[0].coefficients(), [2, -1]);
  assert.equal(sumHandlers[0].sum(), 0);
});

await runTest('Arrow produces Sum handler', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Arrow('R1C1', 'R1C2', 'R1C3'),
  ]);
  const handlers = buildHandlers(constraint);
  assert.ok(hasHandler(handlers, 'Sum'));
});

await runTest('PillArrow produces place-value Sum coefficients', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.PillArrow(2, 'R1C2', 'R1C1', 'R1C3'),
  ]);
  const sumHandlers = buildHandlers(constraint)
    .filter(h => h instanceof SumHandlerModule.Sum);

  assert.equal(sumHandlers.length, 1);
  assert.deepEqual([...sumHandlers[0].cells], [0, 1, 2]);
  assert.deepEqual(sumHandlers[0].coefficients(), [-10, -1, 1]);
  assert.equal(sumHandlers[0].sum(), 0);
});

// Applies all GivenCandidates handlers to a fresh grid, returning the
// resulting candidate masks.
const applyGivenCandidates = (constraint) => {
  const geometry = constraint.getGeometry();
  const grid = new Uint16Array(geometry.totalCells()).fill(
    (1 << geometry.numValues) - 1);
  for (const h of buildHandlers(constraint)) {
    if (h instanceof HandlerModule.GivenCandidates) {
      h.applyValues(grid, geometry.valueOffset);
    }
  }
  return grid;
};

await runTest('PillArrow clamps non-leading pill cells to decimal digits', () => {
  const constraint = SudokuParser.parseString(
    '.Shape~16x16.PillArrow~2~R1C1~R1C2~R1C3~R1C4~R1C5');
  const grid = applyGivenCandidates(constraint);
  assert.equal(grid[1], 0x01FF);  // R1C2 restricted to 1-9.
  assert.equal(grid[0], 0xFFFF);  // Leading cell is unrestricted.
});

await runTest('PillArrow decimal-digit clamp includes 0 on 0-based grids', () => {
  const constraint = SudokuParser.parseString(
    '.Shape~16x16~0-15.PillArrow~2~R1C1~R1C2~R1C3~R1C4~R1C5');
  const grid = applyGivenCandidates(constraint);
  assert.equal(grid[1], 0x03FF);  // R1C2 restricted to 0-9.
  assert.equal(grid[0], 0xFFFF);  // Leading cell is unrestricted.
});

await runTest('PillArrow adds no digit clamp when all values are digits', () => {
  const constraint = SudokuParser.parseString(
    '.Shape~9x9~0-9.PillArrow~2~R1C1~R1C2~R1C3~R1C4');
  const handlers = buildHandlers(constraint);
  assert.ok(!hasHandler(handlers, 'GivenCandidates'));
});

await runTest('PillArrow rejects pills with ambiguous reading order', () => {
  const build = (input) => buildHandlers(SudokuParser.parseString(input));
  // Anti-diagonal pill: "top beats left" contradicts left-to-right reading.
  assert.throws(
    () => build('.PillArrow~2~R2C1~R1C2~R1C3~R1C4'),
    /reading order/);
  // Bent pill that backtracks left in scan order.
  assert.throws(
    () => build('.PillArrow~3~R2C1~R2C2~R1C2~R3C2~R4C2'),
    /reading order/);
  // Non-contiguous pill.
  assert.throws(
    () => build('.PillArrow~2~R1C1~R1C3~R2C3~R2C4'),
    /reading order/);
  // Repeated pill cell.
  assert.throws(
    () => build('.PillArrow~2~R1C1~R1C1~R1C2~R1C3'),
    /reading order/);
  // Mixed grid/var-cell pill.
  assert.throws(
    () => build('.Var~X~X~2.PillArrow~2~R9C9~VX1~R1C1~R1C2'),
    /reading order/);
  // A straight pill drawn in reverse order is still valid.
  assert.ok(build('.PillArrow~2~R2C1~R1C1~R2C2~R2C3').length);
  // A down-right diagonal pill reads from its top-left end: valid.
  assert.ok(build('.PillArrow~2~R1C1~R2C2~R2C3~R2C4').length);
  // A monotone bend (right, then down) follows reading order: valid.
  assert.ok(build('.PillArrow~3~R1C1~R1C2~R2C2~R3C2~R4C2').length);
});

await runTest('PillArrow allows 0 as a non-leading pill digit', () => {
  // Pill reads "10"; shaft sums to 4 + 6.
  const constraint = SudokuParser.parseString(
    '.Shape~9x9~0-9.PillArrow~2~R1C1~R1C2~R1C3~R1C4' +
    '.~R1C1_1~R1C2_0~R1C3_4~R1C4_6');
  const solver = SudokuBuilder.build(constraint);
  assert.ok(solver.nthSolution(0));
});

await runTest('PillArrow allows 0 as the leading pill digit', () => {
  // Pill reads "05" = 5; shaft sums to 1 + 4.
  const satisfiable = SudokuParser.parseString(
    '.Shape~9x9~0-8.PillArrow~2~R1C1~R1C2~R1C3~R1C4' +
    '.~R1C1_0~R1C2_5~R1C3_1~R1C4_4');
  assert.ok(SudokuBuilder.build(satisfiable).nthSolution(0));

  // Shaft sums to 5 - 1 = 4: the pill must still be enforced, not vacuously
  // accepted, when the leading digit is 0.
  const unsatisfiable = SudokuParser.parseString(
    '.Shape~9x9~0-8.PillArrow~2~R1C1~R1C2~R1C3~R1C4' +
    '.~R1C1_0~R1C2_5~R1C3_1~R1C4_3');
  assert.ok(!SudokuBuilder.build(unsatisfiable).nthSolution(0));
});

await runTest('Thermo produces a Thermo handler', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Thermo('R1C1', 'R2C1', 'R3C1'),
  ]);
  const handlers = buildHandlers(constraint);
  assert.equal(countHandlers(handlers, 'Thermo'), 1);
});

await runTest('Thermo with a repeated cell is unsatisfiable', () => {
  // The handler relies on the cells being distinct.
  for (const input of ['.Thermo~R1C1~R1C1', '.Thermo~R1C1~R1C2~R1C1']) {
    const constraint = SudokuParser.parseString(input);
    assert.ok(!SudokuBuilder.build(constraint).nthSolution(0));
  }
});

await runTest('Diagonal produces AllDifferent handler', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Diagonal(1),
  ]);
  const handlers = buildHandlers(constraint);
  // 27 base + 1 diagonal = 28.
  const adCount = countHandlers(handlers, 'AllDifferent');
  assert.equal(adCount, 28);
});

await runTest('Whisper produces BinaryConstraint handlers', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Whisper('R1C1', 'R2C1', 'R3C1'),
  ]);
  const handlers = buildHandlers(constraint);
  assert.ok(hasHandler(handlers, 'BinaryConstraint'));
});

await runTest('Renban produces BinaryPairwise handler', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Renban('R1C1', 'R2C1', 'R3C1'),
  ]);
  const handlers = buildHandlers(constraint);
  assert.ok(hasHandler(handlers, 'BinaryPairwise'));
});

await runTest('Modular mod>=2 produces all-different-mod BinaryPairwise', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Modular(2, 'R1C1', 'R1C2', 'R1C3'),
  ]);
  const handlers = buildHandlers(constraint);
  assert.ok(hasHandler(handlers, 'BinaryPairwise'));
});

await runTest('Modular mod=1 is satisfiable', () => {
  // A window of one cell is trivially all-different mod 1, so the constraint is
  // vacuous. The single-cell all-different-mod handler must behave as a no-op
  // rather than spuriously reporting the puzzle unsatisfiable.
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Modular(1, 'R1C1', 'R1C2'),
  ]);
  const solver = SudokuBuilder.build(constraint);
  assert.ok(solver.nthSolution(0), 'mod=1 Modular should be satisfiable');
});

await runTest('Modular mod=3 enforces every window on lines of any length', () => {
  // Cells are in distinct rows and columns, and box-mates hold distinct
  // digits, so only the Modular line decides validity.
  const cells = ['R1C1', 'R2C3', 'R3C5', 'R4C7', 'R5C9', 'R6C2', 'R7C4', 'R8C6'];
  const solvable = (digits) => {
    const givens = cells.slice(0, digits.length).map(
      (c, i) => `${c}_${digits[i]}`).join('~');
    const constraint = SudokuParser.parseString(
      `.Modular~3~${cells.slice(0, digits.length).join('~')}.~${givens}`);
    return !!SudokuBuilder.build(constraint).nthSolution(0);
  };

  // Invalid: the 5 at position 6 shares a residue with the 8 at position 4
  // (and for 4 cells the 8 at position 3 shares one with the 5 at position 1).
  assert.equal(solvable([6, 5, 7, 9, 8, 1, 5, 2]), false, '8 cells');
  assert.equal(solvable([6, 5, 7, 9, 8, 1, 5]), false, '7 cells');
  assert.equal(solvable([6, 5, 7, 9, 8, 1, 5, 2, 7]), false, '9 cells');
  assert.equal(solvable([6, 5, 7, 8]), false, '4 cells');
  // The same prefixes with a consistent residue pattern are fine.
  assert.equal(solvable([6, 5, 7, 9, 8, 1, 3, 2]), true, '8 cells');
  assert.equal(solvable([6, 5, 7, 9, 8, 1, 3]), true, '7 cells');
  assert.equal(solvable([6, 5, 7, 9, 8, 1, 3, 2, 4]), true, '9 cells');
  assert.equal(solvable([6, 5, 7, 9]), true, '4 cells');
});

await runTest('Quad supports var-cell 2x2 squares', () => {
  const constraint = SudokuParser.parseString(
    '.Var~X~X~81.BlackDot~VX1~VX2~VX3~VX10.Quad~VX13~1~2~3~4');
  const handlers = buildHandlers(constraint);
  const requiredHandlers = handlers.filter(h =>
    h instanceof HandlerModule.RequiredValues &&
    h.values().join(',') === '1,2,3,4');

  assert.equal(requiredHandlers.length, 1);
  assert.deepEqual([...requiredHandlers[0].cells], [93, 94, 102, 103]);
});

await runTest('LookAndSay produces strict RequiredValues handler', () => {
  const constraint = SudokuParser.parseString('.LookAndSay~23~R1C1~R1C2~R1C3');
  const handlers = buildHandlers(constraint);
  const requiredHandlers = handlers.filter(h =>
    h instanceof HandlerModule.RequiredValues);

  assert.equal(requiredHandlers.length, 1);
  assert.deepEqual(requiredHandlers[0].values(), [3, 3]);
  assert.ok(requiredHandlers[0].isStrict());
  assert.deepEqual([...requiredHandlers[0].cells], [0, 1, 2]);
});

await runTest('LookAndSay expands multi-pair clues', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.LookAndSay('1223', 'R1C1', 'R1C2', 'R1C3'),
  ]);
  const handlers = buildHandlers(constraint);
  const requiredHandlers = handlers.filter(h =>
    h instanceof HandlerModule.RequiredValues);

  assert.equal(requiredHandlers.length, 1);
  assert.deepEqual(requiredHandlers[0].values(), [2, 3, 3]);
});

await runTest('LookAndSay zero count excludes the value', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.LookAndSay('2103', 'R1C1', 'R1C2', 'R1C3'),
  ]);
  const handlers = buildHandlers(constraint);
  const requiredHandlers = handlers.filter(h =>
    h instanceof HandlerModule.RequiredValues);
  assert.equal(requiredHandlers.length, 1);
  assert.deepEqual(requiredHandlers[0].values(), [1, 1]);
  assert.ok(hasHandler(handlers, 'GivenCandidates'));

  // A zero count over a full row is unsatisfiable.
  const rowConstraint = new SudokuConstraint.Container([
    new SudokuConstraint.LookAndSay(
      '03', ...Array.from({ length: 9 }, (_, i) => `R1C${i + 1}`)),
  ]);
  const solver = SudokuBuilder.build(rowConstraint);
  assert.equal(solver.nthSolution(0), null);
});

await runTestCases('LookAndSay invalid clue throws', [
  ['multiple counted pairs for one value', '1313'],
], (clue) => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.LookAndSay(clue, 'R1C1', 'R1C2'),
  ]);
  assert.throws(
    () => buildHandlers(constraint),
    { name: 'InvalidConstraintError' },
  );
});

await runTestCases('LookAndSay unsatisfiable clue has no solution', [
  ['more values than cells', '33'],
  ['required value outside grid range', '10'],
  ['contradictory zero and non-zero pairs', '0313'],
], (clue) => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.LookAndSay(clue, 'R1C1', 'R1C2'),
  ]);
  const solver = SudokuBuilder.build(constraint);
  assert.equal(solver.nthSolution(0), null);
});

await runTest('Between produces Between handler', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Between('R1C1', 'R2C1', 'R3C1'),
  ]);
  const handlers = buildHandlers(constraint);
  assert.ok(hasHandler(handlers, 'Between'));
});

await runTest('Lockout produces Lockout handler', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Lockout(4, 'R1C1', 'R2C1', 'R3C1'),
  ]);
  const handlers = buildHandlers(constraint);
  assert.ok(hasHandler(handlers, 'Lockout'));
});

await runTest('Given produces GivenCandidates handler', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Given('R1C1', 5),
  ]);
  const handlers = buildHandlers(constraint);
  assert.ok(hasHandler(handlers, 'GivenCandidates'));
});

// ============================================================================
// InvalidConstraintError
// ============================================================================

const OUTSIDE_LINE_TYPES = [
  'XSum', 'Sandwich', 'Skyscraper', 'HiddenSkyscraper', 'NumberedRoom', 'FullRank',
];

await runTestCases('outside clue rejects unresolved geometry',
  OUTSIDE_LINE_TYPES.map(type => [type, type]), (type) => {
    for (const arrowId of ['R10,1', 'C10,1', 'R1,0', 'C1,2']) {
      const constraint = new SudokuConstraint.Container([
        new SudokuConstraint[type](arrowId, 3),
      ]);
      assert.throws(() => buildHandlers(constraint), {
        name: 'InvalidConstraintError',
        message: `Invalid ${SudokuConstraint[type].displayName()} line: ${arrowId}`,
      });
    }
  });

await runTestCases('outside clue validates against the selected grid',
  OUTSIDE_LINE_TYPES.map(type => [type, type]), (type) => {
    const constraint = new SudokuConstraint.Container([
      new SudokuConstraint.Shape('4x4'),
      new SudokuConstraint[type]('R5,1', 3),
    ]);
    assert.throws(() => buildHandlers(constraint), { name: 'InvalidConstraintError' });
  });

await runTest('outside clue geometry is checked inside composites', () => {
  const constraint = SudokuParser.parseString(
    '.Or.XSum~R10~10.XSum~R1~10.End');
  assert.throws(() => buildHandlers(constraint), {
    name: 'InvalidConstraintError', message: /Invalid X-Sum line: R10,1/,
  });
});

await runTest('LittleKiller preserves its invalid-line error', () => {
  const constraint = SudokuParser.parseString('.LittleKiller~10~R0C0');
  assert.throws(() => buildHandlers(constraint), {
    name: 'InvalidConstraintError', message: 'Invalid Little Killer line: R0C0',
  });
});

// WhiteDot and BlackDot have been guarded for a while; X, V and GreaterThan pair
// their cells the same way and were not, so a non-adjacent cell list built them into
// zero handlers and the clue enforced nothing -- no error, and verify_solution would
// accept a grid that plainly violated it. The guard belongs to the pairing behaviour,
// not to any one class, so every class that pairs by adjacency is covered here.
await runTestCases('adjacency-paired clue with no adjacent pairs throws', [
  ['WhiteDot', () => new SudokuConstraint.WhiteDot('R1C1', 'R5C5')],
  ['BlackDot', () => new SudokuConstraint.BlackDot('R1C1', 'R5C5')],
  ['GreaterThan', () => new SudokuConstraint.GreaterThan('R1C1', 'R5C5')],
  ['X', () => new SudokuConstraint.X('R1C1', 'R5C5')],
  ['V', () => new SudokuConstraint.V('R1C1', 'R5C5')],
], (make) => {
  assert.throws(
    () => buildHandlers(new SudokuConstraint.Container([make()])),
    { name: 'InvalidConstraintError' });
});

// The mirror of the above: adjacent cells are what these classes are for, so the
// guard must not fire on them.
await runTestCases('adjacency-paired clue with adjacent cells builds a handler', [
  ['WhiteDot', () => new SudokuConstraint.WhiteDot('R1C1', 'R1C2')],
  ['BlackDot', () => new SudokuConstraint.BlackDot('R1C1', 'R1C2')],
  ['GreaterThan', () => new SudokuConstraint.GreaterThan('R1C1', 'R1C2')],
  ['X', () => new SudokuConstraint.X('R1C1', 'R1C2')],
  ['V', () => new SudokuConstraint.V('R1C1', 'R1C2')],
], (make) => {
  const handlers = buildHandlers(new SudokuConstraint.Container([make()]));
  assert.ok(handlers.length > 0, 'should build at least one handler');
});

await runTest('Diagonal on non-square grid throws InvalidConstraintError', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x6'),
    new SudokuConstraint.Diagonal(1),
  ]);
  assert.throws(
    () => buildHandlers(constraint),
    { name: 'InvalidConstraintError' },
  );
});

// ============================================================================
// Jigsaw
// ============================================================================

await runTest('Jigsaw produces AllDifferent and JigsawPiece handlers', () => {
  // Build a valid 4x4 jigsaw with 4 pieces of size 4.
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.NoBoxes(),
    new SudokuConstraint.Jigsaw('4x4', 'R1C1', 'R1C2', 'R2C1', 'R2C2'),
    new SudokuConstraint.Jigsaw('4x4', 'R1C3', 'R1C4', 'R2C3', 'R2C4'),
    new SudokuConstraint.Jigsaw('4x4', 'R3C1', 'R3C2', 'R4C1', 'R4C2'),
    new SudokuConstraint.Jigsaw('4x4', 'R3C3', 'R3C4', 'R4C3', 'R4C4'),
  ]);
  const handlers = buildHandlers(constraint);
  assert.ok(hasHandler(handlers, 'JigsawPiece'));
  // 4 rows + 4 cols + 4 jigsaw pieces = 12 AllDifferent (no boxes).
  assert.equal(countHandlers(handlers, 'AllDifferent'), 12);
});

await runTest('ChaosConstruction produces handler, extra cells, and box handlers', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.ChaosConstruction(),
  ]);

  const geometry = constraint.getGeometry();
  geometry.addVarCellsForConstraints([new SudokuConstraint.ChaosConstruction()]);
  assert.equal(geometry.totalCells(), 32);
  assert.equal(geometry.varCellsForGroup('CC').length, 16);

  const handlers = buildHandlers(constraint);
  assert.ok(hasHandler(handlers, 'ChaosConstruction'));
  assert.equal(countHandlers(handlers, 'ChaosFixedValueRegionExclusion'), 0);
  // 4 rows + 4 columns + 4 boxes. Chaos Construction coexists with default boxes.
  assert.equal(countHandlers(handlers, 'AllDifferent'), 12);
});

await runTest('ChaosConstruction rejects region count exceeding number of values', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('6x6'),
    new SudokuConstraint.RegionSize(4),
    new SudokuConstraint.ChaosConstruction(),
  ]);

  assert.throws(
    () => buildHandlers(constraint),
    /region count cannot exceed the number of values/);
});

await runTest('ChaosArrow produces ChaosArrow handler', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.ChaosConstruction(),
    new SudokuConstraint.ChaosArrow('R2C1', 0, ['CC16']),
  ]);

  const handlers = buildHandlers(constraint);
  assert.ok(hasHandler(handlers, 'ChaosArrow'));
});

await runTest('ChaosArrow accepts var control cells', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.ChaosConstruction(),
    new SudokuConstraint.Var('X', 'Control', 1),
    new SudokuConstraint.ChaosArrow('VX', 0, ['CC6', 'CC16']),
  ]);

  const handler = buildHandlers(constraint).find(h => h.constructor.name === 'ChaosArrow');
  assert.ok(handler);
  assert.equal(handler._controlCell, 32);
});

await runTest('ChaosCount produces ChaosCount handler', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.ChaosConstruction(),
    new SudokuConstraint.ChaosCount('R2C1', 0, 'CC6', 'CC10', 'CC16'),
  ]);

  const handlers = buildHandlers(constraint);
  assert.ok(hasHandler(handlers, 'ChaosCount'));
});

await runTest('ChaosCount accepts var control cells', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.ChaosConstruction(),
    new SudokuConstraint.Var('X', 'Control', 1),
    new SudokuConstraint.ChaosCount('VX', 0, 'CC6', 'CC10', 'CC16'),
  ]);

  const handler = buildHandlers(constraint).find(h => h.constructor.name === 'ChaosCount');
  assert.ok(handler);
  assert.equal(handler._controlCell, 32);
});

await runTest('ChaosCount requires ChaosConstruction', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.ChaosCount('R2C1', 0, 'CC6', 'CC10'),
  ]);

  assert.throws(
    () => buildHandlers(constraint),
    /ChaosCount requires Chaos Construction/);
});

await runTest('ChaosArrow expands control-only arrows before handler creation', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.ChaosConstruction(),
    new SudokuConstraint.ChaosArrow('R2C2'),
  ]);

  const handler = buildHandlers(constraint).find(h => h.constructor.name === 'ChaosArrow');

  assert.deepEqual(
    handler._regionArms.map(arm => [...arm].map(c => c - handler._regionCellOffset)), [
      [5, 4],
      [5, 6, 7],
      [5, 1],
      [5, 9, 13],
    ]);
});

await runTest('ChaosArrow requires chaos cells after control cell', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.ChaosConstruction(),
    new SudokuConstraint.ChaosArrow('R2C1', 0, ['R4C4']),
  ]);

  assert.throws(
    () => buildHandlers(constraint),
    /ChaosArrow cells after the control cell must be Chaos Construction region cells/);
});

await runTest('ChaosArrow requires ChaosConstruction', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.ChaosArrow('R2C1', 'R2C2'),
  ]);

  assert.throws(
    () => buildHandlers(constraint),
    /ChaosArrow requires Chaos Construction/);
});

await runTest('ChaosArrow produces ChaosArrow handler', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.ChaosConstruction(),
    new SudokuConstraint.ChaosArrow('R2C1', 0, ['CC6', 'CC10'], ['CC6', 'CC7', 'CC8']),
  ]);

  const handlers = buildHandlers(constraint);
  assert.ok(hasHandler(handlers, 'ChaosArrow'));
});

await runTest('ChaosArrow requires ChaosConstruction', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.ChaosArrow('R2C1', 0, ['CC6', 'CC7']),
  ]);

  assert.throws(
    () => buildHandlers(constraint),
    /ChaosArrow requires Chaos Construction/);
});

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

await runTest('ChaosConstruction accepts explicit region size smaller than numValues', () => {
  // regionSize=3 on 3x4: 12 cells / 3 = 4 regions <= numValues=4, regionSize=3 < numValues=4 — valid.
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('3x4'),
    new SudokuConstraint.RegionSize(3),
    new SudokuConstraint.ChaosConstruction(),
  ]);

  assert.doesNotThrow(() => buildHandlers(constraint));
  assert.ok(SudokuBuilder.build(constraint).nthSolution(0));
});

await runTest('ChaosConstruction accepts numValues greater than region size', () => {
  // Relaxed: numValues > numCols is valid; region size comes from grid geometry.
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('6x6~9'),
    new SudokuConstraint.ChaosConstruction(),
  ]);

  assert.doesNotThrow(() => buildHandlers(constraint));
});

await runTest('ChaosConstruction rejects RegionSumLine', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('4x4'),
    new SudokuConstraint.ChaosConstruction(),
    new SudokuConstraint.RegionSumLine('R1C1', 'R1C2', 'R1C3'),
  ]);

  assert.throws(
    () => buildHandlers(constraint),
    /RegionSumLine is not supported with Chaos Construction/);
});

await runTest('ChaosConstruction solves through builder with canonical labels', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Shape('2x2'),
    new SudokuConstraint.ChaosConstruction(),
  ]);

  const solver = SudokuBuilder.build(constraint);
  assert.equal(solver.countSolutions(20), 4);

  const firstSolution = SudokuBuilder.build(constraint).nthSolution(0);
  assert.equal(firstSolution.length, 8);
  assert.equal(firstSolution[4], 1);
});

// ============================================================================
// SearchPriority
// ============================================================================

await runTest('SearchPriority constraint produces SearchPriority handler', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.SearchPriority(5, 'R1C1', 'R1C2'),
  ]);
  const handlers = buildHandlers(constraint);
  assert.ok(hasHandler(handlers, 'SearchPriority'));
  const priorityHandler = handlers.find(h => h.constructor.name === 'SearchPriority');
  assert.equal(priorityHandler.priority(), 5);
  assert.equal(priorityHandler.priorityCells().length, 2);
});

// ============================================================================
// Replicate
// ============================================================================

const givenCells = (handlers) => {
  const cells = new Map();
  for (const h of handlers.filter(h => h instanceof HandlerModule.GivenCandidates)) {
    for (const [cell, values] of h._valueMap) {
      cells.set(cell, Array.isArray(values) ? values : [values]);
    }
  }
  return cells;
};

await runTest('Replicate with no child constraints yields no extra handlers', () => {
  const geometry = new SudokuConstraint.Container([]).getGeometry();
  const bitset = SudokuConstraint.Replicate.encodeTargetCells(
    ['R1C1', 'R1C2'], 'R1C1', geometry);
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Replicate([], bitset),
  ]);
  assert.equal(countHandlers(buildHandlers(constraint), 'GivenCandidates'), 0);
});

await runTest('Replicate with empty target bitset yields no extra handlers', () => {
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Replicate([new SudokuConstraint.Given('R1C1', 5)], ''),
  ]);
  assert.equal(countHandlers(buildHandlers(constraint), 'GivenCandidates'), 0);
});

await runTest('Replicate shifts multiple child constraints to each target', () => {
  // Template: Given R1C1=5, R1C2=3 at origin R1C1.
  // Targets R1C1 and R2C1 shift the pair to rows 1 and 2.
  const geometry = new SudokuConstraint.Container([]).getGeometry();
  const bitset = SudokuConstraint.Replicate.encodeTargetCells(
    ['R1C1', 'R2C1'], 'R1C1', geometry);
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Replicate([
      new SudokuConstraint.Given('R1C1', 5),
      new SudokuConstraint.Given('R1C2', 3),
    ], bitset),
  ]);
  const cells = givenCells(buildHandlers(constraint));
  // R1C1=0, R1C2=1, R2C1=9, R2C2=10
  assert.deepEqual(cells.get(0), [5]);
  assert.deepEqual(cells.get(1), [3]);
  assert.deepEqual(cells.get(9), [5]);
  assert.deepEqual(cells.get(10), [3]);
});

await runTest('Replicate throws when shifted cell is out of bounds', () => {
  // Origin R1C1, target R8C8 (+7,+7). Child at R3C3 (+2,+2) → R10C10 out of bounds.
  const geometry = new SudokuConstraint.Container([]).getGeometry();
  const bitset = SudokuConstraint.Replicate.encodeTargetCells(['R8C8'], 'R1C1', geometry);
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Replicate([new SudokuConstraint.Given('R3C3', 5)], bitset),
  ]);
  assert.throws(() => buildHandlers(constraint), {
    name: 'InvalidConstraintError',
    message: 'Replicate: R3C3 is out of bounds when shifted to target R8C8.',
  });
});

await runTest('Replicate throws when a target is in a different subgraph', () => {
  // VX1 (index 81) and R1C1 (index 0) are in different subgraphs.
  const setupRoot = new SudokuConstraint.Container([
    new SudokuConstraint.Var('X', 'X', 2),
  ]);
  const setupGeometry = setupRoot.getGeometry();
  setupGeometry.addVarCellsForConstraints([new SudokuConstraint.Var('X', 'X', 2)]);
  const bitset = SudokuConstraint.Replicate.encodeTargetCells(
    ['VX1'], 'R1C1', setupGeometry);
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Var('X', 'X', 2),
    new SudokuConstraint.Replicate([new SudokuConstraint.Given('R1C1', 5)], bitset),
  ]);
  assert.throws(() => buildHandlers(constraint), { name: 'InvalidConstraintError', message: /same/ });
});

await runTest('Replicate throws when a child constraint cell is in a different subgraph', () => {
  // Origin and target are grid cells, but the child Given references a var cell.
  const geometry = new SudokuConstraint.Container([]).getGeometry();
  const bitset = SudokuConstraint.Replicate.encodeTargetCells(['R1C2'], 'R1C1', geometry);
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Var('X', 'X', 2),
    new SudokuConstraint.Replicate([new SudokuConstraint.Given('VX1', 5)], bitset),
  ]);
  assert.throws(() => buildHandlers(constraint), { name: 'InvalidConstraintError', message: /same/ });
});

await runTest('Replicate works with var cells in the same subgraph', () => {
  // Var('X','X',2): VX1 at [0,0], VX2 at [0,1] in the var-cell subgraph.
  // Origin VX1, target VX2: Given at VX1 shifts to VX2.
  const setupRoot = new SudokuConstraint.Container([
    new SudokuConstraint.Var('X', 'X', 2),
  ]);
  const setupGeometry = setupRoot.getGeometry();
  setupGeometry.addVarCellsForConstraints([new SudokuConstraint.Var('X', 'X', 2)]);
  const vx2Idx = setupGeometry.parseCellId('VX2').cellIndex;
  const bitset = SudokuConstraint.Replicate.encodeTargetCells(
    ['VX2'], 'VX1', setupGeometry);
  const constraint = new SudokuConstraint.Container([
    new SudokuConstraint.Var('X', 'X', 2),
    new SudokuConstraint.Replicate([new SudokuConstraint.Given('VX1', 5)], bitset, 'VX1'),
  ]);
  const cells = givenCells(buildHandlers(constraint));
  assert.deepEqual(cells.get(vx2Idx), [5]);
  assert.equal(cells.get(vx2Idx - 1), undefined); // VX1 not a target
});

logSuiteComplete('SudokuBuilder');
