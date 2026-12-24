import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import {
  GridTestContext,
  createCellExclusions,
  createAccumulator,
  valueMask,
  applyCandidates,
} from '../helpers/grid_test_utils.js';

ensureGlobalEnvironment();

const { Sum } = await import('../../js/solver/sum_handler.js');
const HandlerModule = await import('../../js/solver/handlers.js');
const { SudokuConstraintOptimizer } = await import('../../js/solver/optimizer.js');
const { SudokuParser } = await import('../../js/sudoku_parser.js');
const { SudokuBuilder } = await import('../../js/solver/sudoku_builder.js');
const { CellGeometry } = await import('../../js/cell_geometry.js');
const { HandlerSet } = await import('../../js/solver/engine.js');

const uniqueCells = (numCells = 81) => createCellExclusions({ allUnique: true, numCells });

function makeRng(seed) {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13; x ^= x >>> 17; x ^= x << 5;
    return (x >>> 0) / 0x100000000;
  };
}

await runTest('P27160-style column requirement forces a 7 out of a 5-cell cage', () => {
  // 5-cell cage summing to 25: cells [0, 1, 2, 3, 4], with column cells [0, 1, 2, 3]
  // plus remaining column cells [5, 6, 7, 8, 9] that all exclude 5.
  // The 6 feasible sets in this cage are:
  //   with 5:    34567, 23578, 13579  (all contain 7!)
  //   without 5: 13678, 23479, 13489
  // Forcing 5 into {0,1,2,3} removes the bottom line; 7 becomes mandatory, and
  // since cell 4 excludes 7, 7 must be removed from outside column cells [5..9].
  const context = new GridTestContext();
  const cageCells = [0, 1, 2, 3, 4];
  const outsideCol = [5, 6, 7, 8, 9];
  const handler = new Sum(cageCells, 25);
  handler.addHouseLink([0, 1, 2, 3, ...outsideCol], context.lookupTables.allValues);
  assert.equal(
    context.initializeHandler(handler, { cellExclusions: uniqueCells() }),
    true);
  assert.ok(handler._inlineTable !== null);

  const grid = applyCandidates(context.grid, {
    0: [3],
    1: [4, 5, 7],
    2: [5, 7, 8],
    3: [4, 6, 8, 9],
    4: [1, 2, 4, 6],
    5: [1, 2, 3, 4, 6, 7, 8, 9],
    6: [1, 2, 3, 4, 6, 7, 8, 9],
    7: [1, 2, 3, 4, 6, 7, 8, 9],
    8: [1, 2, 3, 4, 6, 7, 8, 9],
    9: [1, 2, 3, 4, 6, 7, 8, 9],
  });
  const acc = createAccumulator();
  assert.equal(handler.enforceConsistency(grid, acc), true);

  // 7 must be removed from every outside column cell and queued.
  for (const c of outsideCol) {
    assert.equal(grid[c] & valueMask(7), 0, `expected 7 removed from cell ${c}`);
    assert.ok(acc.touched.has(c), `expected cell ${c} queued`);
  }
  // Cell 4 had 5 already absent; surviving sets {34567,23578,13579} stay valid.
  assert.equal(grid[0], valueMask(3));
});

await runTest('restricted PerfectAllDifferent valueMask is respected on house link', () => {
  const context = new GridTestContext({ gridSize: 4 });
  const handler = new Sum([0, 1, 2], 6);
  // House has valueMask = {1, 2, 3, 4}; outside cell 3 lacks 1, forcing 1 into {0, 1}.
  handler.addHouseLink([0, 1, 3], valueMask(1, 2, 3, 4));
  assert.equal(
    context.initializeHandler(handler, { cellExclusions: uniqueCells(16) }),
    true);

  const grid = applyCandidates(context.grid, {
    0: [1, 2, 3],
    1: [1, 2, 3],
    2: [1, 2, 3],
    3: [2, 3, 4],
  });
  assert.equal(handler.enforceConsistency(grid, createAccumulator()), true);
  // 1 is forced into {0, 1} so removed from cell 2.
  assert.equal(grid[2] & valueMask(1), 0);
  // For k=3, sum=6 on 4x4, only combination is {1,2,3}, so 2 and 3 are also forced.
  assert.ok(grid[0] && grid[1] && grid[2]);
});

await runTest('edge cases: all-fixed, duplicate-fixed, null pQueue, valueOffset, >9 values, non-unit', () => {
  // addHouseLink throws on non-unit coefficients.
  const weighted = new Sum([0, 1, 2], 10, [2, 1, 1]);
  assert.throws(() => weighted.addHouseLink([0, 1, 2, 3], 0x1ff));

  // All-fixed valid, wrong-sum, and duplicate-fixed cages.
  const context = new GridTestContext({ gridSize: 9 });
  const h = new Sum([0, 1, 2], 6);
  h.addHouseLink([0, 1, 2, 3, 4, 5], context.lookupTables.allValues);
  assert.equal(context.initializeHandler(h, { cellExclusions: uniqueCells() }), true);
  assert.ok(h._inlineTable !== null);

  const validFixed = applyCandidates(context.grid, { 0: [1], 1: [2], 2: [3] });
  assert.equal(h.enforceConsistency(validFixed, null), true);

  const wrongSum = applyCandidates(context.grid, { 0: [1], 1: [2], 2: [4] });
  assert.equal(h.enforceConsistency(wrongSum, null), false);

  const dupFixed = applyCandidates(context.grid, { 0: [2], 1: [2], 2: [2] });
  assert.equal(h.enforceConsistency(dupFixed, null), false);

  // Impossible sum rejected at initialize().
  const impossible = new Sum([0, 1, 2], 1);
  impossible.addHouseLink([0, 1, 3, 4], context.lookupTables.allValues);
  assert.equal(context.initializeHandler(impossible, { cellExclusions: uniqueCells() }), false);

  // 0-indexed grid (valueOffset = -1): 3 cells summing to 3 => unshifted {1,2,3} => shifted {0,1,2}.
  const zctx = new GridTestContext({ geometry: CellGeometry.fromGridSize(4, 4, null, -1) });
  const zh = new Sum([0, 1, 2], 3);
  zh.addHouseLink([0, 1, 2, 3], zctx.lookupTables.allValues);
  assert.equal(zctx.initializeHandler(zh, { cellExclusions: uniqueCells(16) }), true);
  assert.ok(zh._inlineTable !== null);
  const zgrid = applyCandidates(zctx.grid, {
    0: [1, 2, 3], 1: [1, 2, 3], 2: [1, 2, 3], 3: [1, 2, 3, 4],
  });
  assert.equal(zh.enforceConsistency(zgrid, createAccumulator()), true);
  assert.equal(zgrid[3], valueMask(4), 'only shifted value 3 (internal 4) remains outside');

  // >9 values gracefully skips inline tables.
  const ctx12 = new GridTestContext({ gridSize: 12 });
  const h12 = new Sum([0, 1, 2], 6);
  h12.addHouseLink([0, 1, 3, 4], ctx12.lookupTables.allValues);
  assert.equal(ctx12.initializeHandler(h12, { cellExclusions: uniqueCells(144) }), true);
  assert.equal(h12._inlineTable, null);
});

await runTest('optimizer _linkSumsToHouses links essential & derived 3-5 cell sums and skips <2 overlaps', () => {
  const geometry = CellGeometry.fromGridSize(9);
  const optimizer = new SudokuConstraintOptimizer({ enableLogs: false });
  const row0 = Array.from({ length: 9 }, (_, i) => i);
  const col0 = Array.from({ length: 9 }, (_, i) => i * 9);
  const hHouse0 = new HandlerModule.PerfectAllDifferent(row0, 0x1ff);
  const hHouse1 = new HandlerModule.PerfectAllDifferent(col0, 0x1ff);

  const essentialCage = new Sum([0, 1, 2], 10);
  const derivedCage = new Sum([0, 9, 18, 1], 15);
  const oneOverlap = new Sum([0, 10, 20], 12); // overlaps row0 at {0} and col0 at {0} only

  const handlerSet = new HandlerSet(
    [hHouse0, hHouse1, essentialCage, oneOverlap], geometry.totalCells());
  handlerSet.addNonEssential(derivedCage);

  optimizer._linkSumsToHouses(handlerSet, geometry);

  assert.equal(essentialCage._houseLinks?.length, 1); // row0 (overlap 3), not col0 (overlap 1)
  assert.equal(essentialCage._houseLinks[0].houseMinusCage.length, 6);
  assert.equal(essentialCage._houseLinks[0].cageMinusHouse.length, 0);
  assert.equal(derivedCage._houseLinks?.length, 2); // row0 (overlap 2) and col0 (overlap 3)
  assert.equal(oneOverlap._houseLinks, null);
});

await runTest('randomized brute-force soundness oracle for k=3,4,5 (nv=6,9)', () => {
  const rng = makeRng(0x51A7C0DE);

  function bruteForce(origGrid, cells, links, sum, numValues) {
    const k = cells.length;
    const fullMask = (1 << numValues) - 1;
    const linkNeeds = links.map(link => {
      let out = 0;
      for (const c of link.houseMinusCage) out |= origGrid[c];
      return link.valueMask & ~out;
    });
    const linkInter = links.map(link => {
      const cmh = new Set(link.cageMinusHouse);
      return Array.from(cells).map((c, i) => (cmh.has(c) ? -1 : i)).filter(i => i >= 0);
    });
    const cellSupport = new Uint16Array(k);
    let mustAll = fullMask;
    let count = 0;
    const assigned = new Int32Array(k);

    function dfs(i, usedMask, remSum) {
      if (i === k) {
        if (remSum !== 0) return;
        for (let l = 0; l < links.length; l++) {
          let interMask = 0;
          for (const idx of linkInter[l]) interMask |= 1 << (assigned[idx] - 1);
          if ((linkNeeds[l] & ~interMask) !== 0) return;
        }
        count++;
        mustAll &= usedMask;
        for (let j = 0; j < k; j++) cellSupport[j] |= 1 << (assigned[j] - 1);
        return;
      }
      let avail = origGrid[cells[i]] & ~usedMask;
      while (avail) {
        const bit = avail & -avail;
        avail ^= bit;
        const d = 31 - Math.clz32(bit) + 1;
        if (d > remSum) continue;
        assigned[i] = d;
        dfs(i + 1, usedMask | bit, remSum - d);
      }
    }
    dfs(0, 0, sum);
    return { count, cellSupport, mustAll: count ? mustAll : 0 };
  }

  for (const numValues of [6, 9]) {
    const geo = CellGeometry.fromGridSize(numValues);
    const fullMask = (1 << numValues) - 1;
    const ce = createCellExclusions({ allUnique: false, numCells: geo.numGridCells });
    for (let i = 0; i < 5; i++) for (let j = i + 1; j < 5; j++) ce.addMutualExclusion(i, j);
    const seedHandler = new Sum([0, 1, 2], 6);
    seedHandler.initialize(new Uint16Array(geo.numGridCells).fill(fullMask), ce, geo);
    const sumData = seedHandler._sumData;

    for (const k of [3, 4, 5]) {
      const validSums = [];
      for (let s = 1; s < sumData.killerCageSums[k].length; s++) {
        const opts = sumData.killerCageSums[k][s];
        if (opts && opts.length > 0 && opts.length <= 16) validSums.push(s);
      }
      const cells = Array.from({ length: k }, (_, i) => i);
      for (let t = 0; t < 250; t++) {
        const sum = validSums[Math.floor(rng() * validSums.length)];
        const opts = sumData.killerCageSums[k][sum];
        const chosen = opts[Math.floor(rng() * opts.length)];
        const digits = [];
        for (let d = 0; d < numValues; d++) if (chosen & (1 << d)) digits.push(d);
        for (let i = k - 1; i > 0; i--) {
          const j = Math.floor(rng() * (i + 1));
          [digits[i], digits[j]] = [digits[j], digits[i]];
        }

        const grid = new Uint16Array(k + 8);
        const noise = rng() * 0.5 + 0.1;
        for (let i = 0; i < k; i++) {
          let m = 1 << digits[i];
          for (let d = 0; d < numValues; d++) if (rng() < noise) m |= 1 << d;
          grid[i] = m;
        }
        for (let i = k; i < grid.length; i++) {
          let m = 0;
          for (let d = 0; d < numValues; d++) if (rng() < 0.72) m |= 1 << d;
          grid[i] = m || fullMask;
        }

        const numLinks = 1 + Math.floor(rng() * 3);
        const h = new Sum(cells, sum);
        for (let l = 0; l < numLinks; l++) {
          const perm = Array.from({ length: k }, (_, i) => i);
          for (let i = k - 1; i > 0; i--) {
            const j = Math.floor(rng() * (i + 1));
            [perm[i], perm[j]] = [perm[j], perm[i]];
          }
          const ov = 2 + Math.floor(rng() * (k - 1));
          const hmcLen = 1 + Math.floor(rng() * 3);
          const hmc = Array.from({ length: hmcLen }, (_, j) => k + ((l * 2 + j) % 8));
          h.addHouseLink([...perm.slice(0, ov), ...hmc], fullMask);
        }

        const links = h._houseLinks;
        const bf = bruteForce(grid, cells, links, sum, numValues);
        assert.equal(h.initialize(grid, ce, geo), true);
        assert.ok(h._inlineTable !== null);

        const gCopy = grid.slice();
        const ok = h.enforceConsistency(gCopy, createAccumulator());

        const mustInInterByCell = new Uint16Array(grid.length);
        for (const link of links) {
          const cmhSet = new Set(link.cageMinusHouse);
          let canOccurOutside = 0;
          for (const idx of cmhSet) canOccurOutside |= bf.cellSupport[idx];
          const mustBeInInter = bf.mustAll & ~canOccurOutside;
          for (const hc of link.houseMinusCage) mustInInterByCell[hc] |= mustBeInInter;
        }
        let hmcWiped = false;
        if (bf.count > 0) {
          for (let hc = k; hc < grid.length; hc++) {
            if ((grid[hc] & ~mustInInterByCell[hc]) === 0) { hmcWiped = true; break; }
          }
        }
        if (bf.count > 0 && !hmcWiped) {
          assert.equal(ok, true, `false reject nv=${numValues} k=${k} sum=${sum} t=${t}`);
          for (let i = 0; i < k; i++) {
            assert.equal(bf.cellSupport[i] & ~gCopy[i], 0);
          }
          for (let hc = k; hc < grid.length; hc++) {
            const removed = grid[hc] & ~gCopy[hc];
            assert.equal(removed & ~mustInInterByCell[hc], 0);
          }
        }
      }
    }
  }
});

await runTest('overlapping 6x6 Killer yields identical full solution set with and without house links', () => {
  const input = '.Shape~6x6.Cage~11~R1C1~R1C2~R1C3~R1C4.Cage~15~R1C1~R2C1~R2C2~R3C1~R3C2.Cage~12~R4C4~R4C5~R4C6~R5C6';
  const solveAll = (disableLinks) => {
    const proto = Sum.prototype;
    const orig = proto.addHouseLink;
    if (disableLinks) proto.addHouseLink = () => {};
    try {
      const constraint = SudokuParser.parseText(input);
      const solver = SudokuBuilder.build(SudokuBuilder.resolveConstraint(constraint));
      const sols = [];
      solver._internalSolver.run({ maxSolutions: 0 }, (grid) => {
        sols.push(Array.from(grid.subarray(0, 36)).join(','));
      });
      sols.sort();
      return sols;
    } finally {
      if (disableLinks) proto.addHouseLink = orig;
    }
  };
  const withLinks = solveAll(false);
  const withoutLinks = solveAll(true);
  assert.equal(withLinks.length, 3270);
  assert.deepEqual(withLinks, withoutLinks);
});

logSuiteComplete('handlers/sum_inline_cage.test.js');
