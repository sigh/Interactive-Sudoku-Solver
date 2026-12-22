// Smoke test for the tools/debug CLI tools.
//
// These tools instrument solver internals (e.g. the candidate selector's return
// geometry), so they break silently when an internal API changes — this catches
// that drift. Each tool exports `main(argv)` and throws on failure, so the tests
// run them in-process: the solver module graph loads once, and each case is a
// cheap call. No test spawns a subprocess.

import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import { main as solveMain } from '../../tools/debug/solve.js';
import { main as verifyMain } from '../../tools/debug/verify_solution.js';
import { main as stepMain } from '../../tools/debug/step_analysis.js';
import { main as hotspotsMain } from '../../tools/debug/search_hotspots.js';
import { main as trueCandidateProfileMain } from '../../tools/debug/true_candidate_profile.js';
import { main as traceMain } from '../../tools/debug/decision_trace.js';
import { main as sandboxMain } from '../../tools/debug/run_sandbox.js';
import { main as minimizeMain, ddmin } from '../../tools/debug/minimize.js';
import {
  injectSolutionGivens, injectSolutionGivensForGroup,
} from '../../tools/lib/puzzle_runner.js';
import {
  runSolve, resolvePuzzles, materializePuzzles, parseOrderSeeds, shuffleCellOrder,
} from '../../tools/lib/solver_analysis.js';
import { runAsCli } from '../../tools/lib/cli_entry.js';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

ensureGlobalEnvironment();

const PUZZLE = 'Chaos Construction: 6x6'; // tiny chaos puzzle: ~30 guesses, has var cells

// A classic (no var cells) with a known full solution, for verify_solution.js.
const VERIFY_PUZZLE = 'Anti-knights move';
const VERIFY_SOLUTION =
  '536241897978536241421879635613485972789623514245917368357198426892764153164352789';
const argv = (script, ...args) => ['node', script, ...args];

// Run a tool's main() with output captured and any throw caught. Captures
// console.log (stdout), console.error (stderr), and direct process.stdout.write
// (used by --dump-state to emit the bare constraint string). Async because the
// tool mains are async (they may run a sandbox script to materialize a puzzle);
// tests run sequentially, so the global console swap is never contended.
const capture = async (fn) => {
  const out = [], err = [];
  const { log, error } = console;
  const stdoutWrite = process.stdout.write;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  process.stdout.write = (s) => { out.push(String(s).replace(/\n+$/, '')); return true; };
  let thrown = null;
  try { await fn(); } catch (e) { thrown = e; } finally {
    Object.assign(console, { log, error });
    process.stdout.write = stdoutWrite;
  }
  return { stdout: out.join('\n'), stderr: err.join('\n'), thrown };
};

await runTest('solve.js prints a solution', async () => {
  const { stdout, thrown } = await capture(() =>
    solveMain(argv('solve.js', '--max-backtracks', '5000', '--puzzle', PUZZLE)));
  assert.equal(thrown, null, thrown?.message);
  assert.match(stdout, /Solution 1/);
});

await runTest('solve.js requires an explicit --max-backtracks', async () => {
  const { thrown } = await capture(() => solveMain(argv('solve.js', '--puzzle', PUZZLE)));
  assert.match(thrown?.message ?? '', /backtrack limit is required/);
});

await runTest('verify_solution.js accepts the correct solution', async () => {
  const { stdout, thrown } = await capture(() =>
    verifyMain(argv('verify_solution.js', '--puzzle', VERIFY_PUZZLE, '--solution', VERIFY_SOLUTION)));
  assert.equal(thrown, null, thrown?.message);
  assert.match(stdout, /Result: ACCEPTED/);
  assert.match(stdout, /Backtracks: \d+ \(cap 1\)/);
});

await runTest('verify_solution.js accepts an explicit backtrack cap', async () => {
  const { stdout, thrown } = await capture(() =>
    verifyMain(argv('verify_solution.js', '--puzzle', VERIFY_PUZZLE, '--solution', VERIFY_SOLUTION,
      '--max-backtracks', '5')));
  assert.equal(thrown, null, thrown?.message);
  assert.match(stdout, /Backtracks: \d+ \(cap 5\)/);
  assert.match(stdout, /Result: ACCEPTED/);
});

await runTest('verify_solution.js appends witness constraints only for verification', async () => {
  const good = await capture(() =>
    verifyMain(argv('verify_solution.js', '--puzzle', VERIFY_PUZZLE,
      '--solution', VERIFY_SOLUTION, '--witness-constraints', '.~R1C1_5')));
  assert.equal(good.thrown, null, good.thrown?.message);
  assert.match(good.stdout, /Result: ACCEPTED/);

  const bad = await capture(() =>
    verifyMain(argv('verify_solution.js', '--puzzle', VERIFY_PUZZLE,
      '--solution', VERIFY_SOLUTION, '--witness-constraints', '.~R1C1_6')));
  assert.match(bad.thrown?.message ?? '', /rejected/);
  assert.match(bad.stdout, /Result: REJECTED/);
});

await runTest('verify_solution.js rejects a wrong solution with the default cap', async () => {
  const wrong = '6' + VERIFY_SOLUTION.slice(1); // duplicate a digit in row 1 → conflict
  const { stdout, thrown } = await capture(() =>
    verifyMain(argv('verify_solution.js', '--puzzle', VERIFY_PUZZLE, '--solution', wrong)));
  assert.match(thrown?.message ?? '', /rejected/);
  assert.match(stdout, /Backtracks: \d+ \(cap 1\)/);
  assert.match(stdout, /Result: REJECTED/);
  assert.doesNotMatch(stdout, new RegExp(wrong));
  assert.match(stdout, new RegExp(`Solution: \\(${wrong.length} chars\\)`));
});

await runTest('verify_solution.js rejects a wrong solution with an explicit cap', async () => {
  const wrong = '6' + VERIFY_SOLUTION.slice(1); // duplicate a digit in row 1 → conflict
  const { stdout, thrown } = await capture(() =>
    verifyMain(argv('verify_solution.js', '--puzzle', VERIFY_PUZZLE, '--solution', wrong,
      '--max-backtracks', '5')));
  assert.match(thrown?.message ?? '', /rejected/);
  assert.match(stdout, /Backtracks: \d+ \(cap 5\)/);
  assert.match(stdout, /Result: REJECTED/);
});

// --solution-group pins the answer onto a named cell group rather than the main
// grid, for puzzles the grid cannot hold. The fixture is that shape in miniature:
// a placeholder 1x1 grid whose real cells are the four-cell Var group VX.
// The injector's own rules are unit-tested below; this only checks the CLI wires
// the flag through to a real accept/reject.
const GROUP_PUZZLE = '.Shape~1x1~4.Var~X~Test~4.AllDifferent~VX1~VX2~VX3~VX4';

await runTest('verify_solution.js --solution-group pins the answer onto the group', async () => {
  const good = await capture(() =>
    verifyMain(argv('verify_solution.js', '--input', GROUP_PUZZLE,
      '--solution', '1234', '--solution-group', 'VX')));
  assert.equal(good.thrown, null, good.thrown?.message);
  assert.match(good.stdout, /Result: ACCEPTED/);

  // A repeat breaks the group's AllDifferent, so the pin must actually bind.
  const bad = await capture(() =>
    verifyMain(argv('verify_solution.js', '--input', GROUP_PUZZLE,
      '--solution', '1134', '--solution-group', 'VX')));
  assert.match(bad.thrown?.message ?? '', /rejected/);
  assert.match(bad.stdout, /Result: REJECTED/);
});

// The benchmark's --solution-group reads a found answer back off the groups (#2121):
// the main grid is the 1x1 placeholder, so only the group holds the answer. It must
// come out in the order and spelling the pinning above reads back in.
await runTest('runSolve reads a solution off a Var group, round-tripping the pin', async () => {
  // R1C1 is the placeholder: pinned so the only freedom is the group's.
  const input = GROUP_PUZZLE + '.~R1C1_1.~VX1_4.~VX2_2.~VX3_1';
  const result = runSolve({ name: 'group', input },
    { maxBacktracks: 100, maxSolutions: 2, solutionGroup: ['VX'] });
  assert.equal(result.status, 'unique');
  assert.equal(result.groupSolution, '4213');
  const back = await capture(() =>
    verifyMain(argv('verify_solution.js', '--input', GROUP_PUZZLE,
      '--solution', result.groupSolution, '--solution-group', 'VX')));
  assert.match(back.stdout, /Result: ACCEPTED/);
  assert.equal(runSolve({ name: 'group', input }, { maxBacktracks: 100 }).groupSolution,
    undefined, 'no group asked for, none reported');
});

// A grid playing past 9 has to write each value as one character, and it numbers them
// the way cell ids already number columns: '0'-'9' then 'a' for 10. Parsing the
// character as a decimal digit rejected every such solution with 'Invalid value ID',
// so a widened main grid needed a hand-built witness just to pin its ordinary digits.
await runTest('verify_solution.js --solution pins values past 9', async () => {
  const HEX = '.Shape~2x2~15.AllDifferent~R1C1~R1C2~R2C1~R2C2';
  const good = await capture(() =>
    verifyMain(argv('verify_solution.js', '--input', HEX, '--solution', 'ab1f')));
  assert.equal(good.thrown, null, good.thrown?.message);
  assert.match(good.stdout, /Result: ACCEPTED/);

  // Upper case is the same value: sources are not consistent about it.
  const upper = await capture(() =>
    verifyMain(argv('verify_solution.js', '--input', HEX, '--solution', 'AB1F')));
  assert.match(upper.stdout, /Result: ACCEPTED/);

  // A repeat still has to bind, so the pin is real and not silently dropped.
  const bad = await capture(() =>
    verifyMain(argv('verify_solution.js', '--input', HEX, '--solution', 'aa1f')));
  assert.match(bad.stdout, /Result: REJECTED/);

  // Out of range says so, rather than dying on 'Invalid value ID'.
  const over = await capture(() =>
    verifyMain(argv('verify_solution.js', '--input', HEX, '--solution', 'ab1z')));
  assert.match(over.thrown?.message ?? '', /not a value on this grid \(1-15\)/);

  // '.' is the only placeholder ISS knows; a source that pads with something else is
  // the caller's to translate before it gets here.
  const dotted = await capture(() =>
    verifyMain(argv('verify_solution.js', '--input', HEX, '--solution', 'a.1f')));
  assert.equal(dotted.thrown, null, dotted.thrown?.message);
  assert.match(dotted.stdout, /Result: ACCEPTED/);
});

// Var cells take the grid's value range, so their printout must use the shape's
// valueOffset like the digit grid does. Hard-coding 0 printed every value one too
// high on an offset shape -- and a Var holding the sentinel 0 showed up as a real
// digit, which reads as a modelling error rather than a display one.
await runTest('solve.js prints Var group values at the shape value offset', async () => {
  const { stdout, thrown } = await capture(() =>
    solveMain(argv('solve.js', '--max-backtracks', 'none', '--solutions', '1',
      '--input', '.Shape~9x9~0-9.Var~A~offset~3.~VA1_0~VA2_5~VA3_9')));
  assert.equal(thrown, null, thrown?.message);
  assert.match(stdout, /VA1 = 0/);
  assert.match(stdout, /VA2 = 5/);
  assert.match(stdout, /VA3 = 9/);
  // 10 is not even a legal value on a 0-9 shape.
  assert.doesNotMatch(stdout, /VA3 = 10/);
});

await runTest('solve.js prints an offset Var grid at the shape value offset', async () => {
  // The columns branch renders a grid rather than one line per cell.
  const { stdout, thrown } = await capture(() =>
    solveMain(argv('solve.js', '--max-backtracks', 'none', '--solutions', '1',
      '--input', '.Shape~9x9~0-9.Var~B~grid~2x2.~VB1_0~VB2_1~VB3_2~VB4_3')));
  assert.equal(thrown, null, thrown?.message);
  assert.match(stdout, /\[VB\] grid:\n\s*0\s+1\n\s*2\s+3/);
});

await runTest('solve.js leaves an unoffset Var group unchanged', async () => {
  const { stdout, thrown } = await capture(() =>
    solveMain(argv('solve.js', '--max-backtracks', 'none', '--solutions', '1',
      '--input', '.Var~A~plain~3.~VA1_1~VA2_5~VA3_9')));
  assert.equal(thrown, null, thrown?.message);
  assert.match(stdout, /VA1 = 1/);
  assert.match(stdout, /VA3 = 9/);
});

await runTest('injectSolutionGivens takes the grid dims from the puzzle, not sqrt(length)', () => {
  // 4x6 is not square, so a sqrt(length) reading would mis-shape it (or refuse).
  const givens = injectSolutionGivens('.Shape~4x6', '123456'.repeat(4));
  assert.match(givens, /\.~R1C1_1/);
  assert.match(givens, /\.~R1C6_6/);   // 6 columns, not sqrt(24)
  assert.match(givens, /\.~R4C6_6/);   // 4 rows
  assert.equal(givens.match(/\.~R/g).length, 24);

  assert.throws(() => injectSolutionGivens('.Shape~4x6', '12345'),
    /5 chars but the grid is 4x6/);
});

await runTest("injectSolutionGivens leaves '.' cells unpinned", () => {
  // An irregular grid modelled inside a rectangular Shape has holes: those cells
  // are not part of the answer and must not be pinned as givens.
  const givens = injectSolutionGivens('.Shape~4x6', '..3456' + '123456'.repeat(3));
  assert.doesNotMatch(givens, /\.~R1C1_/);
  assert.doesNotMatch(givens, /\.~R1C2_/);
  assert.match(givens, /\.~R1C3_3/);
  assert.equal(givens.match(/\.~R/g).length, 22);
});

// The injector is a pure string transform: test it directly rather than paying
// for a solver build per case.
await runTest('injectSolutionGivensForGroup maps digits onto the group in order', () => {
  const input = injectSolutionGivensForGroup(GROUP_PUZZLE, '1234', 'VX');
  assert.equal(input, GROUP_PUZZLE + '.~VX1_1.~VX2_2.~VX3_3.~VX4_4');
});

await runTest("injectSolutionGivensForGroup leaves '.' cells unpinned", () => {
  // Same hole convention as the main grid: a group modelling an irregular area
  // has cells outside the answer. Pinning a filler digit instead would verify a
  // different puzzle -- on a 0-9 grid every filler is itself a legal value.
  const input = injectSolutionGivensForGroup(GROUP_PUZZLE, '1.34', 'VX');
  assert.equal(input, GROUP_PUZZLE + '.~VX1_1.~VX3_3.~VX4_4');

  // '.' still occupies a position, so the length check applies to it too.
  assert.throws(
    () => injectSolutionGivensForGroup(GROUP_PUZZLE, '1.3', 'VX'),
    /has 4 cells but the solution has 3 digits/);
});

await runTest('injectSolutionGivensForGroup rejects a bad group or size', () => {
  // `new Var('X', ...)` makes the group VX, so a bare 'X' is the predictable
  // slip: it must name the real groups, not silently pin nothing.
  assert.throws(
    () => injectSolutionGivensForGroup(GROUP_PUZZLE, '1234', 'X'),
    /unknown cell group 'X'.*VX/);
  // The group must BE the answer: a size mismatch would otherwise map the
  // solution onto the wrong cells.
  assert.throws(
    () => injectSolutionGivensForGroup(GROUP_PUZZLE, '123', 'VX'),
    /has 4 cells but the solution has 3 digits/);
});

// One call exercises the whole step-inspection surface: the walk table, the
// candidate-selector instrumentation (--explain, the path that silently broke
// when _selectBestCandidate changed geometry), pencilmarks/var cells, and the
// per-step propagation log (--log).
await runTest('step_analysis.js walk + explain + grid + vars + log', async () => {
  const { stdout, thrown } = await capture(() => stepMain(argv('step_analysis.js',
    '--puzzle', PUZZLE, '--steps', '2', '--explain', '--grid', '--vars', '--log')));
  assert.equal(thrown, null, thrown?.message);
  assert.match(stdout, /step\tguess/);
  assert.match(stdout, /Explain step/);
  assert.match(stdout, /Pencilmarks at step 2/);
  assert.match(stdout, /Extra \(var\) cells/);
  assert.match(stdout, /Constraint propagation at step 2/);
});

// --dump-state must write ONLY the constraint string to stdout (human output to
// stderr), and that string must parse and re-propagate.
await runTest('step_analysis.js --dump-state round-trips', async () => {
  const dump = await capture(() => stepMain(argv('step_analysis.js', '--puzzle', PUZZLE, '--steps', '4', '--dump-state')));
  assert.equal(dump.thrown, null, dump.thrown?.message);
  const stateString = dump.stdout.trim();
  assert.ok(stateString.startsWith('.'), `expected a bare constraint on stdout, got: ${JSON.stringify(stateString)}`);
  assert.equal(stateString.split('\n').length, 1, 'stdout must be a single constraint line');
  assert.match(dump.stderr, /state at step 4/);  // the human summary went to stderr
  const back = await capture(() => stepMain(argv('step_analysis.js', '--input', stateString, '--steps', '2')));
  assert.equal(back.thrown, null, back.thrown?.message);
  assert.match(back.stdout, /step\tguess/);
});

await runTest('step_analysis.js --compare <ablation> runs', async () => {
  const { stdout, thrown } = await capture(() => stepMain(argv('step_analysis.js',
    '--puzzle', PUZZLE, '--steps', '8', '--compare', 'chaos-bottlenecks')));
  assert.equal(thrown, null, thrown?.message);
  assert.match(stdout, /Compare vs --ablate chaos-bottlenecks/);
});

await runTest('step_analysis.js --compare rejects an unknown ablation', async () => {
  const { thrown } = await capture(() => stepMain(argv('step_analysis.js', '--puzzle', PUZZLE, '--compare', 'nonexistent')));
  assert.match(thrown?.message ?? '', /unknown ablation/);
});

await runTest('search_hotspots.js runs', async () => {
  const { stdout, thrown } = await capture(() =>
    hotspotsMain(argv('search_hotspots.js', '--max-backtracks', '5000', '--puzzle', PUZZLE)));
  assert.equal(thrown, null, thrown?.message);
  assert.match(stdout, /CONFLICT/);
  assert.match(stdout, /BRANCH FACTOR/);
  assert.match(stdout, /PROPAGATION YIELD/);
});

await runTest('search_hotspots.js requires --max-backtracks', async () => {
  const { thrown } = await capture(() => hotspotsMain(argv('search_hotspots.js', '--puzzle', PUZZLE)));
  assert.match(thrown?.message ?? '', /backtrack limit is required/);
});

await runTest('true_candidate_profile.js reports bounded all-possibilities work', async () => {
  const { stdout } = await capture(() => trueCandidateProfileMain(argv(
    'true_candidate_profile.js', '--max-backtracks', '100', '--puzzle', PUZZLE)));
  assert.match(stdout, /status=(?:backtrack-cap|complete)/);
  assert.match(stdout, /CANDIDATE DISCOVERY/);
  assert.match(stdout, /HANDLER CLASSES/);
  assert.match(stdout, /BRANCH HOTSPOTS/);
});

await runTest('true_candidate_profile.js requires an explicit bound', async () => {
  const { thrown } = await capture(() => trueCandidateProfileMain(argv(
    'true_candidate_profile.js', '--puzzle', PUZZLE)));
  assert.match(thrown.message, /a bound is required/);
});

await runTest('decision_trace.js exports then self-replays exactly', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'iss-trace-'));
  const traceFile = join(dir, 'trace.ndjson');
  try {
    const exp = await capture(() => traceMain(argv('decision_trace.js',
      '--max-backtracks', 'none', '--puzzle', PUZZLE, '--out', traceFile)));
    assert.equal(exp.thrown, null, exp.thrown?.message);

    // Self-replay reproduces the run exactly: 100% guided, no divergence.
    const rep = await capture(() => traceMain(argv('decision_trace.js',
      '--max-backtracks', 'none', '--puzzle', PUZZLE, '--replay', traceFile)));
    assert.equal(rep.thrown, null, rep.thrown?.message);
    assert.match(rep.stdout, /status=unique/);
    assert.match(rep.stdout, /guided=\d+ \(100\.0%, 0 overriding/);
    assert.match(rep.stdout, /diverged=0/);

    // Replaying under a selection-only ablation stays sound (finds the unique
    // solution) — a forced order can never turn a SAT puzzle UNSAT.
    const abl = await capture(() => traceMain(argv('decision_trace.js',
      '--max-backtracks', 'none', '--puzzle', PUZZLE, '--ablate', 'demote-off', '--replay', traceFile)));
    assert.equal(abl.thrown, null, abl.thrown?.message);
    assert.match(abl.stdout, /status=unique/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await runTest('run_sandbox.js falls back to stdout when --output write fails', async () => {
  const { stdout, stderr, thrown } = await capture(() => sandboxMain(argv('run_sandbox.js',
    '--code', 'return [new Shape("6x6"), new Given("R1C1", 3)];',
    '--output', '/definitely-missing-dir/out.iss')));
  assert.equal(thrown, null, thrown?.message);
  assert.match(stderr, /could not write --output/);
  assert.match(stderr, /printing generated constraint string to stdout/);
  assert.match(stdout.trim(), /^\.Shape~6x6/);
  assert.match(stdout.trim(), /\.~R1C1_3/);
});

await runTest('run_sandbox.js rejects output that fails to build', async () => {
  // A count=1 Var group gets the bare-prefix id ('VM'), so 'VM1' is invalid —
  // the round-trip build must surface that here, not in a downstream tool.
  const { thrown } = await capture(() => sandboxMain(argv('run_sandbox.js',
    '--code', 'return [new Shape("9x9"), new Var("M", "m", 1), new WhiteDot("VM1", "R1C1")];')));
  assert.match(thrown?.message, /fails to build: Invalid cell ID: VM1/);
});

// The shared CLI entry maps a thrown error to a non-zero exit with a clean
// message (the contract scripts/CI rely on). Spawns a lightweight fixture that
// imports only cli_entry.js — no solver module graph — so it stays cheap.
// runAsCli runs main only for the program's entry module, and maps a throw
// (sync or async) to a message and a non-zero exit.
await runTest('CLI entry runs only as the program, and exits non-zero on error', async () => {
  const entry = pathToFileURL('/tools/debug/tool.js').href;
  const { argv: realArgv, exit } = process;
  const exits = [];
  process.argv = ['node', '/tools/debug/tool.js'];
  process.exit = (code) => exits.push(code);
  try {
    let ran = false;
    runAsCli(pathToFileURL('/tools/debug/other.js').href, () => { ran = true; });
    await null;
    assert.equal(ran, false, 'an imported tool does not run');

    for (const main of [
      () => { throw new Error('intentional failure'); },
      async () => { throw new Error('intentional failure'); },
    ]) {
      const { stderr } = await capture(async () => {
        runAsCli(entry, main);
        await new Promise(resolve => setImmediate(resolve));
      });
      assert.match(stderr, /intentional failure\n\(run with --help for usage\)/);
    }
    assert.deepEqual(exits, [1, 1]);
  } finally {
    process.argv = realArgv;
    process.exit = exit;
  }
});

await runTest('searchedFraction sums the resolved share of the tree', async () => {
  const { searchedFraction } = await import('../../tools/lib/solver_analysis.js');

  // Exhausted subtrees plus those skipped as uninteresting, over run segments.
  assert.strictEqual(searchedFraction(
    { progressRatio: 0.25, progressRatioPrev: 0.5, branchesIgnored: 0.25 }), 1);
  assert.strictEqual(searchedFraction({ progressRatio: 0.25 }), 0.25);

  // A capped run on a hard puzzle resolves a tiny share, and that is exactly the
  // number worth reporting -- it must survive to the caller.
  assert.strictEqual(searchedFraction({ progressRatio: 1e-9 }), 1e-9);

  // Missing counters read as zero rather than NaN.
  assert.strictEqual(searchedFraction({}), 0);

  // Accumulated float deltas can drift past 1; a share above 1 means nothing.
  assert.strictEqual(searchedFraction({ progressRatio: 1.0000000002 }), 1);
});

await runTest('resolvePuzzles + materializePuzzles support file: (.iss, .js, .json manifest)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'iss-file-sel-'));
  try {
    const subDir = join(dir, 'sub');
    mkdirSync(subDir);
    const issPath = join(subDir, 'mini.iss');
    const jsPath = join(dir, 'tiny.js');
    const manifestPath = join(dir, 'batch.json');

    writeFileSync(issPath, '.Shape~4x4.~R1C1_1~R1C2_2~R1C3_3~R2C1_3~R2C2_4~R3C1_2~R4C2_3\n');
    writeFileSync(jsPath, 'return [new Shape("4x4"), new Given("R1C1", 1), new Given("R1C2", 2)];\n');
    writeFileSync(manifestPath, JSON.stringify([
      { file: 'sub/mini.iss' },
      { name: 'Scripted', file: 'tiny.js' },
      { name: 'Inline', input: '.Shape~4x4.~R1C1_1' },
      PUZZLE,
    ]));

    const fromIss = resolvePuzzles([`file:${issPath}`]);
    assert.equal(fromIss.length, 1);
    assert.equal(fromIss[0].name, 'mini');
    assert.match(fromIss[0].input, /^\.Shape~4x4/);

    // Direct `.js` script defers execution to materializePuzzles.
    const fromJs = resolvePuzzles([`file:${jsPath}`]);
    assert.equal(fromJs[0].name, 'tiny');
    assert.throws(() => runSolve(fromJs[0], { maxBacktracks: 100 }), /must be materialized/);
    const [matJs] = await materializePuzzles(fromJs);
    assert.equal(matJs.scriptPath, undefined);
    assert.match(matJs.input, /^\.Shape~4x4/);

    // JSON manifest expands relative files, inline inputs, and named selectors.
    const fromManifest = await materializePuzzles(resolvePuzzles([`file:${manifestPath}`]));
    assert.deepEqual(
      fromManifest.map(p => p.name),
      ['mini', 'Scripted', 'Inline', PUZZLE]);
    assert.match(fromManifest[1].input, /^\.Shape~4x4/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await runTest('parseOrderSeeds and shuffleCellOrder are deterministic and preserve solutions', () => {
  assert.deepEqual(parseOrderSeeds(undefined), [0]);
  assert.deepEqual(parseOrderSeeds('0, 1, 7'), [0, 1, 7]);
  assert.throws(() => parseOrderSeeds(''), /invalid --order-seeds/);
  assert.throws(() => parseOrderSeeds('-1'), /invalid --order-seeds/);
  assert.throws(() => parseOrderSeeds('1.5'), /invalid --order-seeds/);

  const base = Uint16Array.from({ length: 16 }, (_, i) => i);
  const unchanged = base.slice();
  shuffleCellOrder(unchanged, 0);
  assert.deepEqual(unchanged, base, 'seed 0 must preserve shipped order');

  const a = base.slice();
  const b = base.slice();
  shuffleCellOrder(a, 1);
  shuffleCellOrder(b, 1);
  assert.deepEqual(a, b, 'same seed must produce identical permutation');
  assert.notDeepEqual(a, base, 'non-zero seed should permute order');
  assert.deepEqual([...a].sort((x, y) => x - y), [...base], 'must remain a bijection');

  const [puzzle] = resolvePuzzles([PUZZLE]);
  const r0 = runSolve(puzzle, { maxBacktracks: 5000, maxSolutions: 2, orderSeed: 0 });
  const r1 = runSolve(puzzle, { maxBacktracks: 5000, maxSolutions: 2, orderSeed: 1 });
  assert.equal(r0.status, 'unique');
  assert.equal(r1.status, 'unique');
  assert.equal(r1.solution, r0.solution);
});

await runTest('minimize.js reduces failing puzzles via ddmin', async () => {
  // Direct ddmin unit check: subset must contain both 3 and 7.
  assert.deepEqual(
    ddmin([1, 2, 3, 4, 5, 6, 7, 8], (s) => s.includes(3) && s.includes(7)),
    [3, 7]);
  assert.deepEqual(ddmin([1, 2, 3], () => true), []);

  // --rejects-solution isolates the single offending Thermo.
  const rej = await capture(() => minimizeMain(argv(
    'minimize.js', '--rejects-solution', '1234341221434321',
    '--input', '.Shape~4x4.~R1C1_1~R1C2_2.Thermo~R1C1~R1C2.Cage~7~R3C1~R3C2.Thermo~R4C1~R4C2')));
  assert.equal(rej.thrown, null, rej.thrown?.message);
  assert.equal(rej.stdout.trim(), '.Shape~4x4.Thermo~R4C1~R4C2');
  assert.match(rej.stderr, /Minimized .* 5 -> 1 constraint/);

  // --no-solution isolates a contradictory pair of constraints.
  const nosol = await capture(() => minimizeMain(argv(
    'minimize.js', '--no-solution', '--max-backtracks', '100',
    '--input', '.Shape~4x4.~R1C1_1~R1C2_2.Thermo~R3C1~R3C2.Cage~10~R1C1~R1C2')));
  assert.equal(nosol.thrown, null, nosol.thrown?.message);
  assert.equal(nosol.stdout.trim(), '.Shape~4x4.Cage~10~R1C1~R1C2');

  // --throws isolates the constraint causing an exception matching regex.
  const thr = await capture(() => minimizeMain(argv(
    'minimize.js', '--throws', 'adjacent',
    '--input', '.Shape~4x4.~R1C1_1.Thermo~R1C1~R1C2.GreaterThan~R1C1~R4C4')));
  assert.equal(thr.thrown, null, thr.thrown?.message);
  assert.equal(thr.stdout.trim(), '.Shape~4x4.GreaterThan~R1C1~R4C4');

  // Non-reproducing initial puzzle fails loudly.
  const ok = await capture(() => minimizeMain(argv(
    'minimize.js', '--rejects-solution', '1234341221434321',
    '--input', '.Shape~4x4.Thermo~R1C1~R1C2')));
  assert.match(ok.thrown?.message ?? '', /does not reproduce/);
});

logSuiteComplete('Debug tools smoke');
