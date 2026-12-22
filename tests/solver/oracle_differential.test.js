// Differential tests verifying the solver (including optimizer rewrites and
// solveAllPossibilities witnesses) against an independent small-grid oracle.

import assert from 'node:assert/strict';
import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import {
  enumerateSudoku4x4,
  enumerateLatin,
  enumerateRaw,
  verifySolverAgainstOracle,
  verifyPropagationSoundness,
} from '../helpers/small_grid_oracle.js';

ensureGlobalEnvironment();

const { SudokuParser } = await import('../../js/sudoku_parser.js');
const { SudokuConstraint } = await import('../../js/sudoku_constraint.js');
const { CellExclusions, HandlerSet } = await import('../../js/solver/engine.js');
const { RequiredValues } = await import('../../js/solver/handlers.js');
const { Sum } = await import('../../js/solver/sum_handler.js');
const { regexToNFA } = await import('../../js/nfa_builder.js');
const { compressNFA, NFAConstraint } = await import('../../js/solver/nfa_handler.js');
const { RandomIntGenerator } = await import('../../js/util.js');

const SUDOKU_4X4 = enumerateSudoku4x4();
assert.equal(SUDOKU_4X4.length, 288);

// Helper: visible count for Skyscraper along a sequence of cell indices.
const visibleCount = (b, cells) => {
  let max = -Infinity, seen = 0;
  for (const c of cells) {
    if (b[c] > max) { max = b[c]; seen++; }
  }
  return seen;
};

// Helper: rank of R1 (L->R) for FullRank under default ONLY_UNCLUED tie mode
// (R1 cannot tie with any of the other 15 row/col reading directions).
const fullRankOfRow0 = (b) => {
  const toNum = (cells) => cells.reduce((acc, c) => acc * 10 + b[c], 0);
  const lines = [];
  for (let r = 0; r < 4; r++) {
    const row = [r * 4, r * 4 + 1, r * 4 + 2, r * 4 + 3];
    lines.push(toNum(row), toNum([...row].reverse()));
  }
  for (let c = 0; c < 4; c++) {
    const col = [c, 4 + c, 8 + c, 12 + c];
    lines.push(toNum(col), toNum([...col].reverse()));
  }
  const target = lines[0];
  let rank = 1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === target) return -1; // tie forbidden on clued entry
    if (lines[i] < target) rank++;
  }
  return rank;
};

// =============================================================================
// 4x4 Sudoku variant differential suite
// =============================================================================

const SUDOKU_4X4_CASES = [
  [
    'Empty 4x4',
    '.Shape~4x4',
    () => true,
    [1, 2, 3],
  ],
  [
    'Thermo + Palindrome',
    '.Shape~4x4.Thermo~R1C1~R1C2~R1C3.Palindrome~R2C1~R3C2~R4C3',
    (b) => b[0] < b[1] && b[1] < b[2] && b[4] === b[14],
  ],
  [
    'Whisper (diff >= 2) + Renban',
    '.Shape~4x4.Whisper~2~R1C1~R2C2~R3C3.Renban~R1C4~R2C4~R3C4',
    (b) => {
      if (Math.abs(b[0] - b[5]) < 2 || Math.abs(b[5] - b[10]) < 2) return false;
      const vals = [b[3], b[7], b[11]].sort((x, y) => x - y);
      return vals[1] === vals[0] + 1 && vals[2] === vals[1] + 1;
    },
  ],
  [
    'Killer cages exercising law-of-leftovers & sum combinations',
    '.Shape~4x4.Cage~5~R1C1~R1C2.Cage~7~R2C1~R2C2~R3C1.Cage~6~R3C3~R4C3',
    (b) => b[0] + b[1] === 5 && b[4] + b[5] + b[8] === 7 && b[10] + b[14] === 6 &&
      b[4] !== b[5] && b[4] !== b[8] && b[5] !== b[8],
  ],
  [
    'Arrow + LittleKiller',
    '.Shape~4x4.Arrow~R1C1~R1C2~R2C2.LittleKiller~8~R1C4',
    (b) => b[0] === b[1] + b[5] && b[3] + b[6] + b[9] + b[12] === 8,
  ],
  [
    'Sandwich',
    '.Shape~4x4.Sandwich~5~R1.Sandwich~3~C2',
    (b) => {
      const sandwichSum = (cells) => {
        const i1 = cells.findIndex(c => b[c] === 1);
        const i4 = cells.findIndex(c => b[c] === 4);
        const lo = Math.min(i1, i4), hi = Math.max(i1, i4);
        let sum = 0;
        for (let i = lo + 1; i < hi; i++) sum += b[cells[i]];
        return sum;
      };
      return sandwichSum([0, 1, 2, 3]) === 5 && sandwichSum([1, 5, 9, 13]) === 3;
    },
  ],
  [
    'Skyscraper + XSum + NumberedRoom',
    '.Shape~4x4.Skyscraper~R1~3.XSum~C1~7.NumberedRoom~R4~3',
    (b) => {
      if (visibleCount(b, [0, 1, 2, 3]) !== 3) return false;
      const xCount = b[0];
      let xSum = 0;
      for (let r = 0; r < xCount; r++) xSum += b[r * 4];
      if (xSum !== 7) return false;
      const pos = b[12] - 1;
      return b[12 + pos] === 3;
    },
  ],
  [
    'FullRank (R1 rank 3)',
    '.Shape~4x4.FullRank~R1~3',
    (b) => fullRankOfRow0(b) === 3,
    [1, 2, 3],
  ],
  [
    'AntiKnight + Diagonal',
    '.Shape~4x4.AntiKnight.Diagonal~1.Diagonal~-1',
    (b) => {
      const d1 = new Set([b[0], b[5], b[10], b[15]]);
      const d2 = new Set([b[3], b[6], b[9], b[12]]);
      if (d1.size !== 4 || d2.size !== 4) return false;
      const jumps = [[-2, -1], [-2, 1], [-1, -2], [-1, 2], [1, -2], [1, 2], [2, -1], [2, 1]];
      for (let r = 0; r < 4; r++) {
        for (let c = 0; c < 4; c++) {
          for (const [dr, dc] of jumps) {
            const nr = r + dr, nc = c + dc;
            if (nr >= 0 && nr < 4 && nc >= 0 && nc < 4 && b[r * 4 + c] === b[nr * 4 + nc]) {
              return false;
            }
          }
        }
      }
      return true;
    },
  ],
  [
    'Or composite + Regex + EqualSum',
    `.Shape~4x4.Or.Thermo~R1C1~R1C2.Cage~3~R1C1~R1C2.End.Regex~${SudokuConstraint.Regex.encodePattern('1.*4')}~R2C1~R2C2~R2C3~R2C4.EqualSum~R3C1~R3C2~-~R4C3~R4C4`,
    (b) => {
      if (!(b[0] < b[1] || b[0] + b[1] === 3)) return false;
      const r2 = `${b[4]}${b[5]}${b[6]}${b[7]}`;
      if (!/^1.*4$/.test(r2)) return false;
      return b[8] + b[9] === b[14] + b[15];
    },
  ],
  [
    'Zipper + ValueIndexing',
    '.Shape~4x4.Zipper~R1C1~R2C2~R3C3.ValueIndexing~R3C1~R4C1~R4C2~R4C3~R4C4',
    (b) => {
      if (b[0] + b[10] !== b[5]) return false;
      const ctrl = b[12];
      return ctrl >= 1 && ctrl <= 3 && b[12 + ctrl] === b[8];
    },
  ],
];

for (const [name, constraintStr, predicate, thresholds = [1, 2]] of SUDOKU_4X4_CASES) {
  await runTest(`oracle 4x4: ${name}`, () => {
    verifySolverAgainstOracle(constraintStr, SUDOKU_4X4, predicate, { thresholds, label: name });
  });
}

// =============================================================================
// Non-standard alphabets, 0-indexed grids, and Raw grids
// =============================================================================

await runTest('oracle 3x3 0-indexed Latin: sums, cages, and required values', () => {
  const latin3x3Zero = enumerateLatin(3, 3, 0, 3);
  assert.equal(latin3x3Zero.length, 12);

  verifySolverAgainstOracle(
    '.Shape~3x3~0-2.Sum~2~R1C1~R1C2.Cage~3~R2C2~R2C3',
    latin3x3Zero,
    (b) => b[0] + b[1] === 2 && b[4] + b[5] === 3 && b[4] !== b[5],
    { thresholds: [1, 2], label: '3x3 0-2 Sum+Cage' },
  );

  // Single-cell sum at 0 (valid) and out-of-range sum (0 solutions).
  verifySolverAgainstOracle(
    '.Shape~3x3~0-2.Sum~0~R1C1',
    latin3x3Zero,
    (b) => b[0] === 0,
    { thresholds: [1, 2], label: '3x3 0-2 single-cell sum 0' },
  );
  verifySolverAgainstOracle(
    '.Shape~3x3~0-2.Sum~5~R1C1',
    latin3x3Zero,
    () => false,
    { thresholds: [1], label: '3x3 0-2 impossible single-cell sum' },
  );
});

await runTest('oracle 2x3 Raw 0-indexed: Sum, SumLine, and Indexing', () => {
  const raw2x3 = enumerateRaw(6, [0, 1, 2]);
  assert.equal(raw2x3.length, 729);

  verifySolverAgainstOracle(
    '.Shape~2x3~0-2~Raw.Sum~3~R1C1~R1C2~R1C3.Sum~2~R2C1~R2C2',
    raw2x3,
    (b) => b[0] + b[1] + b[2] === 3 && b[3] + b[4] === 2,
    { thresholds: [1, 2], label: '2x3 0-2 Raw Sums' },
  );

  verifySolverAgainstOracle(
    '.Shape~2x3~1-3~Raw.SumLine~3~R1C1~R1C2~R1C3~R2C3',
    enumerateRaw(6, [1, 2, 3]),
    (b) => {
      // Partition [b[0], b[1], b[2], b[5]] into contiguous segments summing to 3.
      const seq = [b[0], b[1], b[2], b[5]];
      let acc = 0;
      for (const v of seq) {
        acc += v;
        if (acc > 3) return false;
        if (acc === 3) acc = 0;
      }
      return acc === 0;
    },
    { thresholds: [1, 2], label: '2x3 1-3 Raw SumLine' },
  );
});

// =============================================================================
// Handler propagation soundness on random partial domains
// =============================================================================

await runTest('oracle propagation soundness: Sum, RequiredValues, NFAConstraint', () => {
  const raw4 = enumerateRaw(4, [1, 2, 3, 4]);
  const geom = SudokuParser.parseString('.Shape~2x2~1-4~Raw').getGeometry();
  const rng = new RandomIntGenerator(12345);
  const randomDomains = () => Uint16Array.from({ length: 4 }, () => 1 + rng.randomInt(14));

  const makeExclusions = () => new CellExclusions(new HandlerSet([], geom), 4);

  // 1. Weighted Sum: 2*c0 + c1 - c2 + c3 = 5
  {
    const h = new Sum([0, 1, 2, 3], 5, [2, 1, -1, 1]);
    const init = new Uint16Array(4).fill(0b1111);
    assert.equal(h.initialize(init, makeExclusions(), geom), true);
    const pred = (b) => 2 * b[0] + b[1] - b[2] + b[3] === 5;
    for (let t = 0; t < 40; t++) {
      verifyPropagationSoundness(h, randomDomains(), raw4, pred, { numCells: 4, label: `Sum#${t}` });
    }
  }

  // 2. RequiredValues: [1, 2, 2] across 4 cells (non-strict & strict)
  for (const strict of [false, true]) {
    const h = new RequiredValues([0, 1, 2, 3], [1, 2, 2], strict);
    const init = new Uint16Array(4).fill(0b1111);
    assert.equal(h.initialize(init, makeExclusions(), geom), true);
    const pred = (b) => {
      let c1 = 0, c2 = 0;
      for (const v of b) { if (v === 1) c1++; if (v === 2) c2++; }
      return strict ? (c1 === 1 && c2 === 2) : (c1 >= 1 && c2 >= 2);
    };
    for (let t = 0; t < 40; t++) {
      verifyPropagationSoundness(
        h, randomDomains(), raw4, pred, { numCells: 4, label: `RequiredValues(strict=${strict})#${t}` });
    }
  }

  // 3. NFAConstraint: regex `(1[23]|42)[1-4]{2}` (exercises memo narrow & widen)
  {
    const cnfa = compressNFA(regexToNFA('(1[23]|42)[1-4]{2}', 4));
    const h = new NFAConstraint([[0, 1, 2, 3]], cnfa);
    const init = new Uint16Array(4).fill(0b1111);
    assert.equal(h.initialize(init, makeExclusions(), geom), true);
    const pred = (b) => /^(1[23]|42)[1-4]{2}$/.test(b.join(''));
    for (let t = 0; t < 40; t++) {
      verifyPropagationSoundness(h, randomDomains(), raw4, pred, { numCells: 4, label: `NFA#${t}` });
    }
  }
});

// =============================================================================
// SameValues exact solutions and supports (with var cells, offsets 0 and -1)
// =============================================================================

{
  // Enumerate assignments directly, without asking the solver which are valid.
  const assignments = [];
  for (let code = 0; code < 3 ** 9; code++) {
    let remaining = code;
    const values = Array.from({ length: 9 }, () => {
      const value = remaining % 3 + 1;
      remaining = Math.floor(remaining / 3);
      return value;
    });
    const groups = [values.slice(0, 3), values.slice(3, 6), values.slice(6, 9)];
    const signature = group => group.slice().sort().join(',');
    if (!groups.every(group => signature(group) === signature(groups[0]))) continue;
    const distinct = groups.reduce((mask, group, i) =>
      mask | (new Set(group).size === 3 ? 1 << i : 0), 0);
    assignments.push({ values, distinct });
  }
  assert.equal(assignments.length, 381);

  const C = SudokuConstraint;
  for (const offset of [0, -1]) {
    for (let distinctGroups = 0; distinctGroups < 8; distinctGroups++) {
      await runTest(`oracle SameValues: distinct groups ${distinctGroups}, offset ${offset}`, () => {
        const variables = new C.Var('A', '', 9);
        const cells = variables.cells();
        const fixedGrid = Array.from({ length: 9 }, (_, i) =>
          1 + ((i / 3 | 0) + i % 3) % 3 + offset);
        const constraint = new C.Container([
          new C.Shape('3x3', offset ? '0-2' : undefined), variables,
          ...fixedGrid.map((v, i) => new C.Given(`R${1 + (i / 3 | 0)}C${1 + i % 3}`, v)),
          ...[0, 1, 2].filter(i => distinctGroups & (1 << i))
            .map(i => new C.AllDifferent(...cells.slice(i * 3, i * 3 + 3))),
          new C.SameValues(3, ...cells),
        ]);
        const universe = assignments
          .filter(a => (a.distinct & distinctGroups) === distinctGroups)
          .map(a => [...fixedGrid, ...a.values.map(v => v + offset)]);
        assert.equal(universe.length, distinctGroups ? 216 : 381);
        verifySolverAgainstOracle(
          constraint,
          universe,
          () => true,
          {
            thresholds: [1, 2, 3, 255],
            includeVarCells: true,
            label: `SameValues(distinctGroups=${distinctGroups}, offset=${offset})`,
          },
        );
      });
    }
  }
}

logSuiteComplete('Small-grid oracle differential');
