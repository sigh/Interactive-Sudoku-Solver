import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';

ensureGlobalEnvironment();

const { SudokuParser } = await import('../../js/sudoku_parser.js');
const { SudokuBuilder } = await import('../../js/solver/sudoku_builder.js');
const HandlerModule = await import('../../js/solver/handlers.js');
const SumModule = await import('../../js/solver/sum_handler.js');
const NFAModule = await import('../../js/solver/nfa_handler.js');
const ConnectedModule = await import('../../js/solver/connected_handler.js');
const ChaosModule = await import('../../js/solver/chaos_handler.js');

const { SudokuConstraintHandler } = HandlerModule;
const NOOP_ENFORCE = SudokuConstraintHandler.prototype.enforceConsistency;
const NOOP_PQUEUE = { addForCell() {} };

// Minimal inline constraints covering every active SudokuConstraintHandler
// subclass without loading full example puzzles. Adding a new active handler
// class requires covering it here so it gets swept by the checks below.
const CONTRACT_CORPUS = [
  ['4x4-core',
    '.Shape~4x4' +
    '.Cage~5~R1C1~R1C2' +
    '.Renban~R1C1~R1C2~R1C3' +
    '.Thermo~R2C1~R2C2~R2C3' +
    '.Between~R3C1~R3C2~R3C3' +
    '.Lockout~2~R4C1~R4C2~R4C3' +
    '.Sandwich~3~R1' +
    '.Skyscraper~C1~2' +
    '.HiddenSkyscraper~C2~2' +
    '.RellikCage~5~R1C1~R1C2~R1C3' +
    '.Quad~R1C1~1~2~3~4' +
    '.SameValues~2~R1C1~R1C2~R2C1~R2C2' +
    '.SumLine~5~R1C1~R2C1~R3C1' +
    '.Indexing~R~R1C1' +
    '.ValueIndexing~R1C1~R1C2~R1C3' +
    '.CountDistinct~R1C1~R2C1~R2C2~R2C3' +
    '.CountingCircles~R1C1~R2C2' +
    '.EqualityCage~R1C1~R1C2~R2C1~R2C2' +
    '.FullRank~R1~1' +
    '.Regex~MTI~R1C1~R1C2' +
    '.Or.WhiteDot~R4C3~R4C4.And.BlackDot~R4C3~R4C4.WhiteDot~R3C4~R4C4.End.End'],
  ['4x4-chaos', '.Shape~4x4.NoBoxes.ChaosConstruction.ChaosArrow~R1C1~0~CC1~CC2~CC3.ChaosCount~R2C1~0~CC5~CC6~CC7'],
  ['4x4-yinyang', '.Shape~4x4~1-2~Raw.YinYang'],
  ['4x4-false', '.Shape~4x4.Or.End'],
  ['4x4-doppelganger', '.Shape~4x4~0-4.Doppelganger'],
  ['4x4-antitaxicab', '.Shape~4x4.AntiTaxicab'],
  ['4x5-boxless', '.Shape~4x5.NoBoxes'],
  ['9x9-globals', '.GlobalEntropy.GlobalMod.DutchFlatmates'],
];

const collectActiveHandlers = (handler, out) => {
  if (handler.enforceConsistency !== NOOP_ENFORCE) out.push(handler);
  if (handler._handlers) {
    for (const child of handler._handlers) collectActiveHandlers(child, out);
  }
};

const builtSolvers = CONTRACT_CORPUS.map(([label, input]) => {
  const internal = SudokuBuilder.build(SudokuParser.parseString(input))._internalSolver;
  const activeHandlers = [];
  for (const h of internal._handlerSet.getAll()) collectActiveHandlers(h, activeHandlers);
  return { label, internal, activeHandlers };
});

await runTest('contract corpus covers every active SudokuConstraintHandler subclass', () => {
  const allActive = new Set();
  for (const mod of [HandlerModule, SumModule, NFAModule, ConnectedModule, ChaosModule]) {
    for (const [name, value] of Object.entries(mod)) {
      if (typeof value === 'function'
        && value.prototype instanceof SudokuConstraintHandler
        && value.prototype.enforceConsistency !== NOOP_ENFORCE) {
        allActive.add(name);
      }
    }
  }

  const covered = new Set();
  for (const { activeHandlers } of builtSolvers) {
    for (const h of activeHandlers) covered.add(h.constructor.name);
  }

  const missing = [...allActive].filter(name => !covered.has(name)).sort();
  assert.deepEqual(
    missing,
    [],
    `Active handler classes missing from contract corpus: ${missing.join(', ')}`);
});

await runTest('every active handler keeps cells as an in-bounds Uint16Array', () => {
  for (const { label, internal, activeHandlers } of builtSolvers) {
    const numSearchCells = internal._numSearchCells;
    for (const handler of activeHandlers) {
      assert.ok(
        handler.cells instanceof Uint16Array,
        `${label} / ${handler.constructor.name}: expected Uint16Array cells`);
      for (let i = 0; i < handler.cells.length; i++) {
        const cell = handler.cells[i];
        assert.ok(
          cell >= 0 && cell < numSearchCells,
          `${label} / ${handler.constructor.name}: cell ${cell} out of [0, ${numSearchCells})`);
      }
    }
  }
});

await runTest('every DEDUPES handler returns a non-empty dedupId()', () => {
  for (const { label, activeHandlers } of builtSolvers) {
    for (const handler of activeHandlers) {
      if (!handler.constructor.DEDUPES) continue;
      const id = handler.dedupId();
      assert.ok(
        typeof id === 'string' && id.length > 0,
        `${label} / ${handler.constructor.name}: invalid dedupId()`);
    }
  }
});

await runTest('enforceConsistency never widens cell domains', () => {
  for (const { label, internal, activeHandlers } of builtSolvers) {
    const initialGrid = internal._initialGridState;
    const numSearchCells = internal._numSearchCells;
    const gridCopy = new Uint16Array(initialGrid.length);
    const before = new Uint16Array(numSearchCells);

    for (const handler of activeHandlers) {
      gridCopy.set(initialGrid);
      if (handler.constructor.SINGLETON_HANDLER) {
        const trigger = handler.cells[0];
        const v = gridCopy[trigger];
        if (!v) continue;
        gridCopy[trigger] = v & -v;
      }
      before.set(gridCopy.subarray(0, numSearchCells));

      const ok = handler.enforceConsistency(gridCopy, NOOP_PQUEUE);
      assert.equal(typeof ok, 'boolean', `${label} / ${handler.constructor.name}`);
      if (!ok) continue;
      for (let c = 0; c < numSearchCells; c++) {
        assert.equal(
          gridCopy[c] & ~before[c],
          0,
          `${label} / ${handler.constructor.name}: widened cell ${c}`);
      }
    }
  }
});

await runTest('handlers do not mutate cells or add own properties during search', () => {
  for (const { label, internal, activeHandlers } of builtSolvers) {
    const snapshots = activeHandlers.map((handler) => ({
      handler,
      keys: Object.keys(handler),
      cells: Array.from(handler.cells),
    }));

    internal.reset();
    internal.run({ maxSolutions: 1, maxBacktracks: 5 }, () => {});

    for (const { handler, keys, cells } of snapshots) {
      assert.deepEqual(
        Object.keys(handler),
        keys,
        `${label} / ${handler.constructor.name}: own properties changed during search`);
      assert.deepEqual(
        Array.from(handler.cells),
        cells,
        `${label} / ${handler.constructor.name}: mutated this.cells during search`);
    }
  }
});

await runTest('handler constructor validation rejects NaN/out-of-range inputs and preserves invariants', () => {
  const { InvalidConstraintError } = HandlerModule;
  assert.throws(() => new HandlerModule.Skyscraper([0, 1], NaN), InvalidConstraintError);
  assert.throws(() => new HandlerModule.Skyscraper([0, 1], 1.5), InvalidConstraintError);
  assert.throws(() => new HandlerModule.HiddenSkyscraper([0, 1], NaN), InvalidConstraintError);
  assert.throws(() => new HandlerModule.Lockout(NaN, [0, 1, 2]), InvalidConstraintError);
  assert.throws(() => new HandlerModule.Lockout(-1, [0, 1, 2]), InvalidConstraintError);
  assert.throws(() => new HandlerModule.SumLine([0, 1], false, NaN), InvalidConstraintError);
  assert.throws(() => new HandlerModule.SumLine([0, 1], false, 0), InvalidConstraintError);
  assert.throws(() => new HandlerModule.SumLine([0, 1], false, 31), InvalidConstraintError);
  assert.throws(() => new HandlerModule.Indexing(0, [1, 2], NaN), InvalidConstraintError);
  assert.throws(() => new HandlerModule.SearchPriority([0], -1), InvalidConstraintError);
  assert.throws(() => new HandlerModule.SearchPriority([0], NaN), InvalidConstraintError);
  assert.throws(() => new HandlerModule.SearchPriority([0], 1.5), InvalidConstraintError);
  assert.throws(() => new HandlerModule.SearchPriority([0], 0x20000000), InvalidConstraintError);

  // JigsawPiece stores cells as Uint16Array like all other handlers.
  const jigsaw = new HandlerModule.JigsawPiece([0, 1, 2, 3]);
  assert.ok(jigsaw.cells instanceof Uint16Array);

  // Rellik with a sum beyond the max possible sum for its cell count and geometry
  // skips remainder bitset allocation during initialize.
  const solver = SudokuBuilder.build(
    SudokuParser.parseString('.Shape~9x9.RellikCage~25~R1C1~R1C2~R1C3'));
  const rellik = solver._internalSolver._handlerSet.getAllofType(HandlerModule.Rellik)[0];
  assert.equal(rellik._wordCount, 0);
});

await runTest('out-of-range required digits do not alias valid mask bits', () => {
  const build = (text) => SudokuBuilder.build(SudokuParser.parseString(text));

  const impossible = [
    '.Shape~4x4.Sum~33~R1C1',
    '.Shape~4x4.Sum~65~R1C1',
    '.Shape~4x4.Sum~-31~R1C1',
    '.Shape~4x4~0-3.Sum~32~R1C1',
    '.Shape~4x4.NumberedRoom~R1~33',
    '.Shape~4x4.NumberedRoom~R1~0',
    '.Shape~4x4~0-3.NumberedRoom~R1~32',
    '.Shape~4x4.ContainAtLeast~33~R1C1~R1C2',
    '.Shape~4x4.ContainAtLeast~2_33~R1C1~R1C2',
    '.Shape~4x4.ContainExact~33~R1C1~R1C2',
    '.Shape~4x4~0-3.ContainAtLeast~32~R1C1~R1C2',
    '.Shape~4x4.HiddenSkyscraper~R1~33',
    '.Shape~4x4.HiddenSkyscraper~R1~0',
    '.Shape~4x4~0-3.HiddenSkyscraper~R1~32',
  ];
  for (const puzzle of impossible) {
    assert.equal(build(puzzle).countSolutions(), 0, puzzle);
  }
});

logSuiteComplete('Handler structural contracts');
