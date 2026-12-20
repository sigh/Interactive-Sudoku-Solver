// Seeded operation-sequence tests for stateful SudokuSolver reuse invariants.
//
// Exercises public SudokuSolver operations in randomized, reproducible orders
// on a single live solver instance, plus double-build immutability and
// interleaved multi-solver runs, catching stale state, aliased snapshots, and
// static scratch-buffer leaks.

import assert from 'node:assert/strict';
import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';

ensureGlobalEnvironment();

const { SudokuParser } = await import('../../js/sudoku_parser.js' + self.VERSION_PARAM);
const { SudokuConstraint } = await import('../../js/sudoku_constraint.js' + self.VERSION_PARAM);
const { SudokuBuilder } = await import('../../js/solver/sudoku_builder.js' + self.VERSION_PARAM);
const { RandomIntGenerator } = await import('../../js/util.js' + self.VERSION_PARAM);

const PUZZLES = [
  ['4x4-givens', '.Shape~4x4.~R1C1_1~R2C3_2'],
  ['4x4-full-rank', '.Shape~4x4.FullRank~R1~3'],
  ['4x4-or', '.Shape~4x4.Or.Thermo~R1C1~R1C2.Cage~3~R1C1~R1C2.End.~R4C4_4'],
  ['4x4-sumline-loop', '.Shape~4x4.SumLine~5~R1C1~R1C2~R2C2~R2C1~LOOP.~R4C4_1'],
  ['4x4-chaos', '.Shape~4x4.ChaosConstruction.~R1C1_1~R2C2_2~R3C3_3'],
  ['4x4-yinyang', '.Shape~4x4~2~YinYang.~R1C1_1~R4C4_2'],
  ['4x4-regex', `.Shape~4x4.Regex~${SudokuConstraint.Regex.encodePattern('1.*4')}~R1C1~R1C2~R1C3~R1C4.~R4C4_2`],
  ['3x3-zero-indexed', '.Shape~3x3~0-2.Sum~2~R1C1~R1C2'],
];

const solutionKey = (sol) => Array.from(sol).join(',');

// Build ground-truth expectations from isolated fresh solvers (one per query)
// so sequence reuse bugs cannot contaminate the reference.
const buildReference = (constraintStr) => {
  const fresh = () => SudokuBuilder.build(SudokuParser.parseString(constraintStr));
  const count = fresh().countSolutions();
  const solSet = new Set();
  {
    const s = fresh();
    for (let i = 0; i < count; i++) {
      const sol = s.nthSolution(i);
      assert.ok(sol, `reference missing solution ${i} for ${constraintStr}`);
      solSet.add(solutionKey(sol));
    }
    assert.equal(s.nthSolution(count), null);
  }
  const supportByK = new Map();
  for (const k of [1, 2, 3]) {
    supportByK.set(k, fresh().solveAllPossibilities(k).slice());
  }
  const hasLayout = fresh().validateLayout() !== null;
  const geom = fresh().geometry();
  return { count, solSet, supportByK, hasLayout, maxVal: geom.maxValue() };
};

const runSeededSequence = (name, constraintStr, ref, seed, numOps) => {
  const rng = new RandomIntGenerator(seed);
  const solver = SudokuBuilder.build(SudokuParser.parseString(constraintStr));
  const retainedSnapshots = []; // [{ expected, actual }] to catch aliasing/mutation
  const history = [];
  const ctx = () => `${name} seed=${seed} ops=[${history.join(', ')}]`;

  for (let step = 0; step < numOps; step++) {
    const op = rng.randomInt(6);
    if (op === 0) {
      history.push('count');
      assert.equal(solver.countSolutions(), ref.count, `${ctx()}: countSolutions mismatch`);
      assert.equal(solver.state().done, true, `${ctx()}: countSolutions must finish done=true`);
    } else if (op === 1) {
      const idx = ref.count > 0 && rng.randomInt(3) > 0
        ? rng.randomInt(ref.count - 1) : ref.count;
      history.push(`nth(${idx})`);
      const sol = solver.nthSolution(idx);
      if (idx >= ref.count) {
        assert.equal(sol, null, `${ctx()}: expected null out-of-range solution`);
      } else {
        assert.ok(sol, `${ctx()}: expected non-null solution`);
        assert.ok(ref.solSet.has(solutionKey(sol)), `${ctx()}: invalid solution`);
        // Mutating caller's returned array must not corrupt solver state.
        sol[0] = 99;
      }
    } else if (op === 2) {
      const k = 1 + rng.randomInt(2);
      history.push(`poss(${k})`);
      const counts = solver.solveAllPossibilities(k);
      assert.deepEqual(counts, ref.supportByK.get(k), `${ctx()}: support mismatch`);
      retainedSnapshots.push({ actual: counts, expected: counts.slice() });
    } else if (op === 3) {
      const samples = 4 + rng.randomInt(12);
      const estSeed = 1 + rng.randomInt(99);
      history.push(`est(${samples},${estSeed})`);
      const est = solver.estimatedCountSolutions(samples, estSeed);
      assert.ok(Number.isFinite(est) && est >= 0, `${ctx()}: bad estimate ${est}`);
      if (solver.state().estimate.exact) {
        assert.equal(est, ref.count, `${ctx()}: exact estimate disagrees with count`);
      }
    } else if (op === 4) {
      history.push('layout');
      assert.equal(solver.validateLayout() !== null, ref.hasLayout, `${ctx()}: layout mismatch`);
    } else if (op === 5) {
      // Valid and intentionally invalid step guides (C07 guard).
      const guides = new Map();
      if (rng.randomInt(1) === 1) {
        guides.set(0, { depth: 0, value: ref.maxVal + 5 }); // out-of-range
        guides.set(999, { depth: 0, value: 1 }); // out-of-bounds cell
      }
      const n = rng.randomInt(3);
      history.push(`step(${n})`);
      solver.nthStep(n, guides);
    } else {
      // Throw inside progress callback and verify clean recovery.
      history.push('throw-cb');
      solver.setProgressCallback(() => { throw new Error('boom'); }, 1);
      try {
        solver.solveAllPossibilities(1);
      } catch (e) {
        assert.match(e.message, /boom/);
      } finally {
        solver.setProgressCallback(null, 0);
      }
      assert.equal(solver.countSolutions(), ref.count, `${ctx()}: corrupted after callback throw`);
    }

    // Verify no previously returned solveAllPossibilities snapshot was mutated.
    for (let i = 0; i < retainedSnapshots.length; i++) {
      assert.deepEqual(
        retainedSnapshots[i].actual,
        retainedSnapshots[i].expected,
        `${ctx()}: retained snapshot #${i} was mutated by later operation`);
    }
  }

  // Final end-of-sequence sanity check.
  assert.equal(solver.countSolutions(), ref.count, `${ctx()}: final countSolutions mismatch`);
};

// =============================================================================
// 1. Seeded operation sequences on each puzzle
// =============================================================================

for (const [name, constraintStr] of PUZZLES) {
  await runTest(`seeded operation sequences: ${name}`, () => {
    const ref = buildReference(constraintStr);
    for (const seed of [1, 7, 42]) {
      runSeededSequence(name, constraintStr, ref, seed, 14);
    }
  });
}

// =============================================================================
// 2. Double-build immutability from a single parsed SudokuConstraint
// =============================================================================

await runTest('building twice from one parsed constraint preserves identical solution sets', () => {
  for (const [name, constraintStr] of PUZZLES) {
    const parsed = SudokuParser.parseString(constraintStr);
    const s1 = SudokuBuilder.build(parsed);
    const s2 = SudokuBuilder.build(parsed);

    const c1 = s1.countSolutions();
    const c2 = s2.countSolutions();
    assert.equal(c2, c1, `${name}: second build count mismatch`);

    const set1 = new Set();
    const set2 = new Set();
    for (let i = 0; i < c1; i++) {
      set1.add(solutionKey(s1.nthSolution(i)));
      set2.add(solutionKey(s2.nthSolution(i)));
    }
    assert.deepEqual(set2, set1, `${name}: second build solution set mismatch`);
  }
});

// =============================================================================
// 3. Interleaved multi-solver runs (guards static scratch-buffer aliasing)
// =============================================================================

await runTest('interleaved operations across distinct live solvers do not interfere', () => {
  const pairs = [
    [PUZZLES[1], PUZZLES[5]], // 4x4-full-rank <-> 4x4-yinyang
    [PUZZLES[6], PUZZLES[7]], // 4x4-regex <-> 3x3-zero-indexed
    [PUZZLES[3], PUZZLES[4]], // 4x4-sumline-loop <-> 4x4-chaos
  ];

  for (const [[nameA, strA], [nameB, strB]] of pairs) {
    const refA = buildReference(strA);
    const refB = buildReference(strB);
    const solverA = SudokuBuilder.build(SudokuParser.parseString(strA));
    const solverB = SudokuBuilder.build(SudokuParser.parseString(strB));

    const possA = solverA.solveAllPossibilities(2);
    const possB = solverB.solveAllPossibilities(2);
    assert.deepEqual(possA, refA.supportByK.get(2), `${nameA} poss mismatch`);
    assert.deepEqual(possB, refB.supportByK.get(2), `${nameB} poss mismatch`);

    solverA.estimatedCountSolutions(8, 3);
    solverB.estimatedCountSolutions(8, 5);
    assert.equal(solverA.countSolutions(), refA.count, `${nameA} count after interleaved estimate`);
    assert.equal(solverB.countSolutions(), refB.count, `${nameB} count after interleaved estimate`);

    // Interleave nthSolution stepping across both solvers.
    const steps = Math.min(4, Math.max(refA.count, refB.count));
    for (let i = 0; i < steps; i++) {
      const solA = solverA.nthSolution(i);
      const solB = solverB.nthSolution(i);
      if (i < refA.count) assert.ok(refA.solSet.has(solutionKey(solA)), `${nameA} nth(${i})`);
      else assert.equal(solA, null);
      if (i < refB.count) assert.ok(refB.solSet.has(solutionKey(solB)), `${nameB} nth(${i})`);
      else assert.equal(solB, null);
    }
  }
});

logSuiteComplete('Solver operation sequences');
