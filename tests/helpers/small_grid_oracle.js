// Independent small-grid ground-truth oracle for differential solver testing.
//
// Enumerates small Sudoku, Latin rectangle, and Raw universes directly from
// first principles (without touching js/solver/), filters by simple predicate
// functions, and verifies counts, full solution sets, solveAllPossibilities(k)
// support counts + callback witnesses, and handler propagation soundness.

import assert from 'node:assert/strict';
import { ensureGlobalEnvironment } from './test_env.js';

ensureGlobalEnvironment();

const { SudokuParser } = await import('../../js/sudoku_parser.js');
const { SudokuBuilder } = await import('../../js/solver/sudoku_builder.js');
const { LookupTables } = await import('../../js/solver/lookup_tables.js');

// --- Independent universe enumerators ----------------------------------------

let cachedSudoku4x4 = null;

// All 288 valid 4x4 Sudoku grids (values 1..4 in row-major order).
export const enumerateSudoku4x4 = () => {
  if (cachedSudoku4x4) return cachedSudoku4x4;
  const boards = [];
  const grid = new Uint8Array(16);
  const rowUsed = new Uint8Array(4);
  const colUsed = new Uint8Array(4);
  const boxUsed = new Uint8Array(4);

  const dfs = (idx) => {
    if (idx === 16) {
      boards.push(grid.slice());
      return;
    }
    const r = idx >> 2;
    const c = idx & 3;
    const b = ((r >> 1) << 1) | (c >> 1);
    const used = rowUsed[r] | colUsed[c] | boxUsed[b];
    for (let d = 1; d <= 4; d++) {
      const bit = 1 << d;
      if (used & bit) continue;
      grid[idx] = d;
      rowUsed[r] |= bit;
      colUsed[c] |= bit;
      boxUsed[b] |= bit;
      dfs(idx + 1);
      rowUsed[r] ^= bit;
      colUsed[c] ^= bit;
      boxUsed[b] ^= bit;
    }
  };
  dfs(0);
  cachedSudoku4x4 = boards;
  return boards;
};

const latinCache = new Map();

// All Latin rectangles of size numRows x numCols over
// minValue .. minValue + numValues - 1 (row- and column-distinct).
export const enumerateLatin = (numRows, numCols, minValue = 1, numValues = Math.max(numRows, numCols)) => {
  const key = `${numRows}x${numCols}:${minValue}:${numValues}`;
  if (latinCache.has(key)) return latinCache.get(key);
  const total = numRows * numCols;
  const boards = [];
  const grid = new Uint8Array(total);
  const rowUsed = new Uint32Array(numRows);
  const colUsed = new Uint32Array(numCols);

  const dfs = (idx) => {
    if (idx === total) {
      boards.push(grid.slice());
      return;
    }
    const r = (idx / numCols) | 0;
    const c = idx % numCols;
    const used = rowUsed[r] | colUsed[c];
    for (let v = 0; v < numValues; v++) {
      const bit = 1 << v;
      if (used & bit) continue;
      grid[idx] = minValue + v;
      rowUsed[r] |= bit;
      colUsed[c] |= bit;
      dfs(idx + 1);
      rowUsed[r] ^= bit;
      colUsed[c] ^= bit;
    }
  };
  dfs(0);
  latinCache.set(key, boards);
  return boards;
};

// All values.length ** numCells tuples for small Raw grids.
export const enumerateRaw = (numCells, values) => {
  const boards = [];
  const grid = new Uint8Array(numCells);
  const dfs = (idx) => {
    if (idx === numCells) {
      boards.push(grid.slice());
      return;
    }
    for (let i = 0; i < values.length; i++) {
      grid[idx] = values[i];
      dfs(idx + 1);
    }
  };
  dfs(0);
  return boards;
};

// --- Support counts & differential checks ------------------------------------

export const boardKey = (board) => Array.from(board).join(',');

// Exact candidate-support array matching solveAllPossibilities(threshold):
// flat Uint8Array(numCells * numValues) where entry [cell * numValues + (v - minValue)]
// is min(threshold, frequency of value v at cell across `solutions`).
export const expectedSupportCounts = (solutions, numCells, numValues, minValue, threshold) => {
  const counts = new Uint8Array(numCells * numValues);
  for (const sol of solutions) {
    for (let c = 0; c < numCells; c++) {
      const idx = c * numValues + (sol[c] - minValue);
      if (counts[idx] < threshold) counts[idx]++;
    }
  }
  return counts;
};

// Verify a constraint (string or SudokuConstraint instance) against an
// independent universe + predicate: checks countSolutions(), full solution set
// equality, and solveAllPossibilities(k) counts + callback witness
// soundness/uniqueness for each threshold in `thresholds`.
export const verifySolverAgainstOracle = (
  constraint,
  universe,
  predicate,
  {
    thresholds = [1, 2],
    includeVarCells = false,
    label = typeof constraint === 'string' ? constraint : 'constraint',
  } = {},
) => {
  const expected = universe.filter(predicate);
  const expectedKeys = new Set(expected.map(boardKey));
  assert.equal(expectedKeys.size, expected.length, `${label}: duplicate boards in universe`);

  const parsed = typeof constraint === 'string'
    ? SudokuParser.parseString(constraint)
    : constraint;
  const solver = SudokuBuilder.build(parsed);
  const geometry = solver.geometry();
  const numCells = includeVarCells ? geometry.totalCells() : geometry.numGridCells;
  const numValues = geometry.numValues;
  const minValue = geometry.minValue();

  // 1. Exact countSolutions()
  assert.equal(solver.countSolutions(), expected.length, `${label}: countSolutions mismatch`);

  // 2. Full enumerated solution set (projected onto main grid cells by default,
  //    or all cells including var cells when includeVarCells is true).
  const actualKeys = new Set();
  for (let i = 0; ; i++) {
    const sol = solver.nthSolution(i);
    if (!sol) break;
    const key = Array.from(sol.slice(0, numCells)).join(',');
    assert.ok(!actualKeys.has(key), `${label}: duplicate solution from nthSolution(${i}): ${key}`);
    assert.ok(expectedKeys.has(key), `${label}: invalid solution from nthSolution(${i}): ${key}`);
    actualKeys.add(key);
  }
  assert.equal(actualKeys.size, expectedKeys.size, `${label}: missing solutions`);

  // 3. solveAllPossibilities(k) + callback witnesses
  for (const k of thresholds) {
    const expCounts = expectedSupportCounts(expected, numCells, numValues, minValue, k);
    const seenWitnesses = new Set();
    const observedCounts = new Uint8Array(numCells * numValues);

    solver.setProgressCallback((data) => {
      for (const sol of data?.solutions ?? []) {
        const slice = sol.slice(0, numCells);
        const key = Array.from(slice).join(',');
        assert.ok(expectedKeys.has(key), `${label} k=${k}: invalid witness ${key}`);
        assert.ok(!seenWitnesses.has(key), `${label} k=${k}: duplicate witness ${key}`);
        seenWitnesses.add(key);
        for (let c = 0; c < numCells; c++) {
          const idx = c * numValues + (slice[c] - minValue);
          if (observedCounts[idx] < k) observedCounts[idx]++;
        }
      }
    }, 1);

    const actualCounts = solver.solveAllPossibilities(k).slice(0, numCells * numValues);
    solver.setProgressCallback(null, 0);

    assert.deepEqual(actualCounts, expCounts, `${label} k=${k}: support counts mismatch`);
    assert.deepEqual(observedCounts, expCounts, `${label} k=${k}: callback witnesses do not reconstruct support`);
  }

  return expected;
};

// Verify that a handler's enforceConsistency() never prunes a value supported
// by any valid completion of `initialDomains`, and never returns false when a
// valid completion exists.
export const verifyPropagationSoundness = (
  handler,
  initialDomains,
  universe,
  predicate,
  { numCells, valueOffset = 0, label = handler.constructor.name } = {},
) => {
  const valid = universe.filter((board) => {
    if (!predicate(board)) return false;
    for (let c = 0; c < numCells; c++) {
      const bit = LookupTables.fromOffsetValue(board[c], valueOffset);
      if (!(initialDomains[c] & bit)) return false;
    }
    return true;
  });

  const grid = Uint16Array.from(initialDomains);
  const pQueue = { addForCell() { }, addForFixedCell() { } };
  const ok = handler.enforceConsistency(grid, pQueue);

  if (!ok) {
    assert.equal(
      valid.length, 0,
      `${label}: enforceConsistency returned false despite ${valid.length} valid completion(s)`);
    return;
  }

  // Supported union of all valid completions must remain a subset of `grid`.
  for (const board of valid) {
    for (let c = 0; c < numCells; c++) {
      const bit = LookupTables.fromOffsetValue(board[c], valueOffset);
      assert.ok(
        (grid[c] & bit) !== 0,
        `${label}: pruned supported value ${board[c]} from cell ${c}`);
    }
  }
};
