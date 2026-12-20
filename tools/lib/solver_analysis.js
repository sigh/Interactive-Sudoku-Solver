// Shared helpers for the solver analysis CLIs (benchmark_puzzles.js, profile.js).
//
// Centralises: puzzle resolution (named puzzles, ladder selectors, or raw
// input), running a single solve under an explicit backtrack/solution budget,
// the ablation registry (toggle a named optimization off for A/B runs), and the
// handler-class registry used by the profiler.
//
// Design note: solving is always bounded by an *explicit* backtrack limit. The
// CLIs require the caller to pass one (`none` for unlimited), because an
// accidental unbounded run on a hard puzzle can hang for minutes, and — worse —
// a silently-capped run looks like a completed solve. Every result carries a
// `status` that flags `capped` so a truncated run is never mistaken for a real
// one.

import { readdir } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { ensureGlobalEnvironment } from '../../tests/helpers/test_env.js';
import { buildSolutionGivenLadder, DEFAULT_LADDER_COUNTS } from './ladder.js';
import { runSandboxToConstraint } from './sandbox_runner.js';
import { groupCellIndexes, solutionChar } from './puzzle_runner.js';

ensureGlobalEnvironment();

const PROJECT_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

// A puzzle's `input` may be a file path (leading '/'): a '.js' sandbox script
// that generates the constraint, or a raw constraint-text file. Script inputs
// are executed once by materializePuzzles() before solving; a '.js' path reaching
// here means that step was skipped, so fail loudly rather than parse JS as
// constraint text.
const resolveInput = (input) => {
  if (!input.startsWith('/')) return input;
  if (input.endsWith('.js')) {
    throw new Error(
      `script puzzle '${input}' must be materialized before solving ` +
      `(call materializePuzzles on resolved puzzles first)`);
  }
  return readFileSync(join(PROJECT_ROOT, input), 'utf8');
};

const COLLECTIONS = await import('../../data/collections.js' + self.VERSION_PARAM);
const { PUZZLE_INDEX, resolvePuzzleConfig } = await import('../../data/example_puzzles.js' + self.VERSION_PARAM);
const { SudokuParser, toShortSolution } = await import('../../js/sudoku_parser.js' + self.VERSION_PARAM);
const { SudokuBuilder } = await import('../../js/solver/sudoku_builder.js' + self.VERSION_PARAM);
const { LookupTables } = await import('../../js/solver/lookup_tables.js' + self.VERSION_PARAM);
const { RandomIntGenerator, shuffleArray } = await import('../../js/util.js' + self.VERSION_PARAM);

// --- Extensions (pluggable) ---------------------------------------------------
//
// Puzzle/handler-specific contributions live in ./extensions/*.js and are loaded
// dynamically here, so a new ablation or a newly-profilable handler module can be
// added by dropping in a file — no edits to the core scripts. Each extension file
// may export any of:
//   - `ablations`:      { name: { description, apply() -> restore() } }
//   - `handlerModules`: [moduleNamespace, ...] whose handler classes the profiler
//                       can target (profile.js --handler / --list-handlers)
const EXTENSIONS_DIR = new URL('./extensions/', import.meta.url);
const { ABLATIONS, HANDLER_MODULES } = await (async () => {
  const ablations = {};
  const handlerModules = [];
  let files = [];
  try { files = await readdir(EXTENSIONS_DIR); } catch { /* no extensions dir */ }
  for (const file of files.filter(f => f.endsWith('.js')).sort()) {
    const mod = await import(new URL(file, EXTENSIONS_DIR).href);
    for (const [name, ablation] of Object.entries(mod.ablations ?? {})) {
      if (ablations[name]) throw new Error(`duplicate ablation '${name}' in extensions/${file}`);
      ablations[name] = ablation;
    }
    if (mod.handlerModules) handlerModules.push(...mod.handlerModules);
  }
  return { ABLATIONS: ablations, HANDLER_MODULES: handlerModules };
})();

// Ablation registry, populated from the extensions above. Each disables one
// optimization by patching a prototype method (returning a restore fn); disabling
// must keep the solver SOUND — these measure a feature's search impact, not change
// answers. To add one, drop a file in extensions/ exporting an `ablations` map.
export { ABLATIONS };

// --- Puzzle resolution --------------------------------------------------------

// All named puzzles (collections.js merges its puzzles into PUZZLE_INDEX on
// import), used for name lookup and as the base puzzles for ladders.
const ALL_EXAMPLES = [...PUZZLE_INDEX.values()];

// Look up a single named example puzzle.
const findExample = (name) => {
  const puzzle = ALL_EXAMPLES.find((e) => e.name === name);
  if (!puzzle) throw new Error(`Unknown puzzle: ${name}`);
  return puzzle;
};

// Expand a collections.js export name (e.g. 'TAREK_ALL', 'EXTREME_KILLERS') into
// its puzzle objects. Entries may be raw constraint strings, PUZZLE_INDEX puzzle
// names, or already-shaped { name, input, solution? } objects — resolution is
// delegated to the data layer (resolvePuzzleConfig / PuzzleCollection.configFor)
// so every entry shape the app accepts works here too. Entries without a
// distinct name (raw constraint strings) are labelled by position.
const expandCollection = (name) => {
  const collection = COLLECTIONS[name];
  return collection.map((entry, i) => {
    const config = typeof collection.configFor === 'function'
      ? collection.configFor(entry)
      : resolvePuzzleConfig(entry);
    if (!config.name || config.name === config.input) {
      return { ...config, name: `${name}#${i}` };
    }
    return config;
  });
};

// Build a difficulty ladder from a base puzzle. Spec forms:
//   ladder:<puzzle name>            — default given counts
//   ladder:<puzzle name>@25-15-5    — explicit revealed-given counts
// '@' separates the counts (not ':') because puzzle names can contain ':', and
// the counts are dash-separated (not ',') because the caller's --puzzles list is
// already comma-split before it reaches here.
const resolveLadder = (spec) => {
  const at = spec.lastIndexOf('@');
  const name = at === -1 ? spec : spec.slice(0, at);
  const counts = at === -1
    ? DEFAULT_LADDER_COUNTS
    : spec.slice(at + 1).split(/\D+/).filter(Boolean).map(Number);
  if (!counts.length || counts.some((n) => !Number.isInteger(n) || n <= 0)) {
    throw new Error(`ladder counts must be positive integers (e.g. @25-15-5): ${spec}`);
  }
  const puzzle = findExample(name);
  const geometry = SudokuParser.parseText(resolveInput(puzzle.input)).getGeometry();
  return buildSolutionGivenLadder(puzzle, geometry.numRows, geometry.numCols, counts);
};

// Resolve a single external file: `.js` sandbox script (deferred to
// materializePuzzles via `scriptPath`) or raw constraint text (`.iss`/`.txt`).
const resolveSingleFile = (absPath, { name, solution } = {}) => {
  const ext = extname(absPath).toLowerCase();
  const label = name ?? basename(absPath, ext);
  const extra = solution !== undefined ? { solution } : {};
  if (ext === '.js') return [{ name: label, scriptPath: absPath, ...extra }];
  return [{ name: label, input: readFileSync(absPath, 'utf8').trim(), ...extra }];
};

// Expand a `.json` array manifest of selectors or `{ name?, input | file, solution? }`
// entries. Relative `file` paths resolve against the manifest's directory.
const resolveManifest = (absPath) => {
  const entries = JSON.parse(readFileSync(absPath, 'utf8'));
  if (!Array.isArray(entries)) {
    throw new Error(`puzzle manifest must be a JSON array: ${absPath}`);
  }
  const manifestDir = dirname(absPath);
  const manifestName = basename(absPath, extname(absPath));
  return entries.flatMap((entry, i) => {
    if (typeof entry === 'string') {
      return entry.startsWith('file:')
        ? resolveFilePath(entry.slice('file:'.length), manifestDir)
        : resolvePuzzles([entry]);
    }
    if (!entry || typeof entry !== 'object') {
      throw new Error(`invalid manifest entry #${i} in ${absPath}`);
    }
    if (entry.file !== undefined) {
      return resolveSingleFile(resolve(manifestDir, entry.file), entry);
    }
    if (typeof entry.input === 'string') {
      const extra = entry.solution !== undefined ? { solution: entry.solution } : {};
      return [{ name: entry.name ?? `${manifestName}#${i}`, input: entry.input, ...extra }];
    }
    throw new Error(`manifest entry #${i} in ${absPath} needs 'input' or 'file'`);
  });
};

// Resolve a `file:<path>` selector: `.json` manifest, `.js` script, or text.
const resolveFilePath = (filePath, baseDir = process.cwd()) => {
  const absPath = resolve(baseDir, filePath);
  return extname(absPath).toLowerCase() === '.json'
    ? resolveManifest(absPath)
    : resolveSingleFile(absPath);
};

// Resolve a list of selectors into puzzle objects ({ name, input, solution? }).
// A selector is one of:
//   - a puzzle name ('Chaos Construction', 'Count Different', ...)
//   - 'ladder:<name>[@counts]' — a difficulty ladder built by revealing solution
//     givens from that puzzle (works for any solved puzzle, not just chaos)
//   - a collections.js set name ('TAREK_ALL', 'EXTREME_KILLERS', ...) which
//     expands to every puzzle in that set
//   - 'input:<puzzle-string>' to solve a raw constraint string directly
//   - 'file:<path>' for an external constraint file (.iss/.txt), sandbox script
//     (.js), or JSON array manifest (.json)
export const resolvePuzzles = (selectors) => selectors.flatMap((selector) => {
  if (selector.startsWith('input:')) {
    return [{ name: 'input', input: selector.slice('input:'.length) }];
  }
  if (selector.startsWith('file:')) {
    return resolveFilePath(selector.slice('file:'.length));
  }
  if (selector.startsWith('ladder:')) {
    return resolveLadder(selector.slice('ladder:'.length));
  }
  if (Array.isArray(COLLECTIONS[selector])) {
    return expandCollection(selector);
  }
  return [findExample(selector)];
});

// Resolve any script-file puzzle (`scriptPath` from `file:*.js`, or a
// repo-relative '/…/*.js' `input`) to the constraint string it generates.
// Done once, up front: the script runs outside the timed solve, and the
// generated constraint is reused across every repeat. Non-script puzzles pass
// through untouched. Async because sandbox scripts may await.
export const materializePuzzles = async (puzzles) => Promise.all(
  puzzles.map(async (puzzle) => {
    if (puzzle.scriptPath) {
      const { scriptPath, ...rest } = puzzle;
      const source = readFileSync(scriptPath, 'utf8');
      return { ...rest, input: await runSandboxToConstraint(source) };
    }
    const { input } = puzzle;
    if (typeof input === 'string' && input.startsWith('/') && input.endsWith('.js')) {
      const source = readFileSync(join(PROJECT_ROOT, input), 'utf8');
      return { ...puzzle, input: await runSandboxToConstraint(source) };
    }
    return puzzle;
  }));

// --- Backtrack / solution budgets --------------------------------------------

// Parse an *explicit* backtrack limit. Returns a count, or 0 for "unlimited"
// (only when the caller wrote 'none'/'unlimited'/'0'). Throws when the value is
// missing or malformed — there is deliberately no default, so a run is never
// silently bounded or silently unbounded.
export const parseBacktrackLimit = (raw) => {
  if (raw === undefined || raw === '') {
    throw new Error(
      'a backtrack limit is required: pass --max-backtracks <n> (or "none" for unlimited)');
  }
  if (raw === 'none' || raw === 'unlimited' || raw === '0') return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`invalid --max-backtracks: ${raw} (expected a non-negative integer or "none")`);
  }
  return n;
};

// Number of solutions to search for. Defaults to 2 — proof of uniqueness, the
// metric that matters for handler optimization: an expected-unique puzzle must
// exhaust the search to confirm there is no second solution, so a completed run
// finding exactly one solution ('unique') is the success condition. 'all'
// exhausts (counts every solution). '1' is first-solution only — first-solution
// timing/geometry is NOT valid evidence for an optimization (see README.md
// "Methodology"); it is offered for convenience, not comparison, and the CLIs warn
// when it is used.
export const parseSolutionLimit = (raw) => {
  if (raw === undefined) return 2;
  if (raw === 'all') return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) {
    throw new Error(`invalid --solutions: ${raw} (expected a positive integer or "all")`);
  }
  return n;
};

// Warn (without failing) when a run is configured for first-solution only, which
// is not a valid basis for an optimization comparison.
export const warnIfFirstSolution = (maxSolutions) => {
  if (maxSolutions === 1) {
    console.error(
      'note: --solutions 1 measures first-solution behaviour, which is not valid ' +
      'evidence for an optimization. Use the default (proof of uniqueness) or --solutions all.');
  }
};

// Parse comma-separated non-negative integer seeds for initial cell-order
// shuffles (`0` = shipped order). Defaults to [0] when omitted.
export const parseOrderSeeds = (raw) => {
  if (raw === undefined) return [0];
  const parts = String(raw).split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) {
    throw new Error('invalid --order-seeds: expected comma-separated non-negative integers (e.g. 0,1,2,3)');
  }
  return parts.map((p) => {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0) {
      throw new Error(`invalid --order-seeds value: ${p} (expected a non-negative integer)`);
    }
    return n >>> 0;
  });
};

// Deterministic Fisher-Yates shuffle of `cellOrder` in place.
// Seed 0 is a no-op so it always represents the solver's shipped order.
export const shuffleCellOrder = (cellOrder, seed) => {
  if (!seed) return;
  shuffleArray(cellOrder, new RandomIntGenerator(seed));
};

// --- Running a single solve ---------------------------------------------------

// 'capped' is an *incomplete* proof (hit the backtrack cap) — never read it as a
// win or loss by how much work it did. 'unique' = search completed with exactly
// one (expected) solution. 'multiple' = a 2nd solution exists. 'first' = found a
// solution but the search did not exhaust (only possible under --solutions 1).
const STATUS = {
  CAPPED: 'capped', NO_SOLUTION: 'no-solution', WRONG: 'wrong',
  MULTIPLE: 'multiple', UNIQUE: 'unique', FIRST: 'first',
};

// Decode the mask grid to values and let the app format it. String(value) per cell
// broke above 9 -- a widened shape's value of 10 took two characters, so the string
// came out longer than the board (blocker 1496) -- and the result is compared against
// puzzle.solution, which is stored in the app's own short format.
const solutionString = (grid, geometry) => {
  if (!grid) return '';
  const values = new Array(geometry.numGridCells).fill(null);
  for (let cell = 0; cell < geometry.numGridCells; cell++) {
    const mask = grid[cell];
    if (mask && !(mask & (mask - 1))) {
      values[cell] = LookupTables.toOffsetValue(mask, geometry.valueOffset);
    }
  }
  return toShortSolution(values, geometry);
};

// Build and run one puzzle under the given budgets, returning a result with
// counters, wall time, and a status. `maxBacktracks`/`maxSolutions` of 0 mean
// unlimited. The solver is built fresh, so prototype patches (ablations) applied
// beforehand take effect. The optional `onSolver` hook (used by the profiler)
// runs after build but before search; it may return a cleanup function, called
// even if search throws.
// With `collectSolutions`, the result gains `solutionSet`: every solution found,
// as sorted digit strings — sorted because two runs that explore the tree in a
// different order enumerate the same solutions in a different order.
// With `solutionGroup` (Var group prefixes), the result also gains `groupSolution`:
// the first solution read off those groups, for an answer the main grid does not
// hold (#2121).
export const runSolve = (puzzle, { maxBacktracks, maxSolutions, collectSolutions, solutionGroup, projectAnswer = false, orderSeed = 0 }, onSolver) => {
  // Witness assignments are existential only when the caller explicitly opts
  // in. Exhaust the original search: a prefix cannot prove projected uniqueness.
  if (projectAnswer && maxSolutions !== 0) {
    throw new Error('projectAnswer requires an all-solutions search');
  }
  if (puzzle.scriptPath) {
    throw new Error(
      `script puzzle '${puzzle.scriptPath}' must be materialized before solving ` +
      `(call materializePuzzles on resolved puzzles first)`);
  }
  const constraint = SudokuParser.parseText(resolveInput(puzzle.input));
  const geometry = constraint.getGeometry();
  // Reconstruct constraint instances from their type+args, as the worker and
  // SimpleSolver do after a constraint crosses a serialization boundary. A no-op
  // for a freshly parsed constraint; kept so this path matches production.
  const resolved = SudokuBuilder.resolveConstraint(constraint);
  const solver = SudokuBuilder.build(resolved);
  const internal = solver._internalSolver;
  if (orderSeed) {
    shuffleCellOrder(internal._candidateSelector.getCellOrder(), orderSeed);
  }
  const cleanup = onSolver?.(solver);

  const mode = {};
  if (maxBacktracks) mode.maxBacktracks = maxBacktracks;
  if (maxSolutions) mode.maxSolutions = maxSolutions;

  let firstGrid = null;
  const solutionSet = collectSolutions ? [] : null;
  const answers = projectAnswer ? new Set() : null;
  const start = performance.now();
  try {
    internal.run(Object.keys(mode).length ? mode : null, (grid) => {
      if (!firstGrid) firstGrid = grid.slice(0, solutionGroup ? undefined : geometry.numGridCells);
      if (solutionSet) solutionSet.push(solutionString(grid, geometry));
      if (answers) answers.add(solutionGroup
        ? groupSolutionString(grid, solver.geometry(), solutionGroup)
        : solutionString(grid, geometry));
    });
  } finally { cleanup?.(); }
  const elapsedMs = performance.now() - start;
  solutionSet?.sort();

  const counters = { ...internal.counters };
  const solutionAssignments = counters.solutions;
  if (answers) counters.solutions = answers.size;
  const exhausted = internal.state === internal.constructor.STATE_EXHAUSTED;
  const capped = !exhausted && maxBacktracks > 0 && counters.backtracks >= maxBacktracks;
  const actual = solutionString(firstGrid, geometry);
  const expected = puzzle.solution ?? '';

  let status;
  if (capped) status = STATUS.CAPPED;
  else if (!firstGrid) status = STATUS.NO_SOLUTION;
  else if (expected && actual !== expected) status = STATUS.WRONG;
  else if (counters.solutions > 1) status = STATUS.MULTIPLE;
  else if (exhausted) status = STATUS.UNIQUE;
  else status = STATUS.FIRST;

  const result = {
    name: puzzle.name, geometry, counters, elapsedMs, exhausted, capped, status,
    solution: actual,
  };
  if (solutionSet) result.solutionSet = solutionSet;
  if (answers) result.solutionAssignments = solutionAssignments;
  // The solver's own geometry: the one its var cells were registered on, so the
  // indexes are the grid's.
  if (solutionGroup) result.groupSolution = groupSolutionString(firstGrid, solver.geometry(), solutionGroup);
  return result;
};

// The first solution over the named Var groups, spelt the way a solution is pinned
// back onto them (puzzle_runner.js), with '.' for a cell the grid left unfixed.
const groupSolutionString = (grid, geometry, prefixes) => {
  if (!grid) return '';
  return groupCellIndexes(geometry, prefixes).map((cell) => {
    const mask = grid[cell];
    if (!mask || (mask & (mask - 1))) return '.';
    return solutionChar(LookupTables.toOffsetValue(mask, geometry.valueOffset), geometry);
  }).join('');
};

// --- Ablations ---------------------------------------------------------------

// Throw (with the valid list) if any name is not a known ablation. Call this up
// front so a typo fails before any solving / partial output.
export const validateAblations = (names) => {
  for (const name of names) {
    if (!ABLATIONS[name]) {
      throw new Error(
        `unknown ablation: ${name}\nknown: ${Object.keys(ABLATIONS).join(', ') || '(none)'}`);
    }
  }
};

// Apply the named ablations and return a single restore function. Throws on an
// unknown name (with the list of valid ones) rather than silently no-op-ing.
export const applyAblations = (names) => {
  const restores = names.map((name) => {
    const ablation = ABLATIONS[name];
    if (!ablation) {
      throw new Error(
        `unknown ablation: ${name}\nknown: ${Object.keys(ABLATIONS).join(', ') || '(none)'}`);
    }
    return ablation.apply();
  });
  return () => { for (let i = restores.length - 1; i >= 0; i--) restores[i](); };
};

// --- Handler registry (for the profiler) -------------------------------------

// Map of class name -> handler class, for every handler exported by a registered
// handler module (see extensions/).
export const HANDLERS = (() => {
  const map = {};
  for (const mod of HANDLER_MODULES) {
    for (const [name, value] of Object.entries(mod)) {
      if (typeof value === 'function' && value.prototype &&
        typeof value.prototype.enforceConsistency === 'function') {
        map[name] = value;
      }
    }
  }
  return map;
})();

// All instance methods on a handler's prototype (and its bases up to, but not
// including, the abstract SudokuConstraintHandler) — the default set to profile.
export const handlerMethodNames = (HandlerClass) => {
  const names = new Set();
  for (let proto = HandlerClass.prototype; proto && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto)) {
    // Stop before the abstract base so its generic methods aren't profiled.
    if (proto.constructor && proto.constructor.name === 'SudokuConstraintHandler') break;
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor') continue;
      if (typeof proto[name] === 'function') names.add(name);
    }
  }
  return [...names];
};

// --- Small shared formatting --------------------------------------------------

export const COUNTER_COLUMNS = ['status', 'solutions', 'guesses', 'backtracks', 'nodesSearched'];

// The counters the engine always defines (see InternalSolver.reset()). Anything
// else on a result's `counters` was added by experiment code (a prototype patch
// or a branch under test adding e.g. `probes`); the reporting CLIs pass such
// "extra" counters through so an experiment can attribute its own cost/effect
// without touching the tools. If the engine grows a new standard counter, add it
// here — until then it just shows up as an extra, which is harmless.
const ENGINE_COUNTERS = new Set([
  'valuesTried', 'nodesSearched', 'backtracks', 'guesses', 'solutions',
  'constraintsProcessed', 'progressRatio', 'progressRatioPrev', 'branchesIgnored',
]);

// Return the non-standard counters of a result as a plain object, or null if
// there are none (the common case — callers can cheaply skip the plumbing).
export const extraCounters = (counters) => {
  let extra = null;
  for (const key of Object.keys(counters)) {
    if (!ENGINE_COUNTERS.has(key)) (extra ??= {})[key] = counters[key];
  }
  return extra;
};

// The share of the search tree a run resolved, in [0, 1]: subtrees exhausted
// (`progressRatio`, plus `progressRatioPrev` for earlier run segments) and
// subtrees skipped as holding nothing interesting (`branchesIgnored`).
//
// An ESTIMATE of tree share, not of remaining time: the engine splits a node's
// remaining progress evenly over its value options (see InternalSolver's
// progressDelta), so unequal subtrees skew it, and the tree's cost per unit
// share is not uniform. Useful for the question it answers directly -- a capped
// run that resolved 0.9 was close, one that resolved 1e-6 was not.
export const searchedFraction = (counters) => {
  const total = (counters.progressRatioPrev || 0) + (counters.progressRatio || 0)
    + (counters.branchesIgnored || 0);
  // Accumulating float deltas can drift a hair past 1; a share above 1 is
  // meaningless to a reader, so clamp rather than report it.
  return Math.max(0, Math.min(1, total));
};

export const counterRow = (result) =>
  [result.status, result.counters.solutions, result.counters.guesses,
  result.counters.backtracks, result.counters.nodesSearched];
