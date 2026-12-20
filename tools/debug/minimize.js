// minimize.js — delta-debug (ddmin) a failing puzzle down to a 1-minimal repro.
//
// Automates the manual constraint-removal workflow in tools/debug/README.md:
// parses a puzzle into top-level constraints, keeps Shape pinned, and drops
// chunks of constraints via ddmin while preserving the target failure. Emits
// ONLY the reduced constraint string on stdout (diagnostics go to stderr) so
// it pipes straight into `step_analysis.js --input -` or `solve.js --input -`.
//
// Usage:
//   node tools/debug/minimize.js <predicate> (--puzzle <name> | --input <str> | --input-file <path>) [options]
//
// Predicate (pick one):
//   --rejects-solution <digits>  Preserve rejection of a known solution (default
//                                --max-backtracks 1; capped runs do NOT match).
//   --no-solution                Preserve exhausted 0-solution result (requires
//                                --max-backtracks <n|none>).
//   --throws [regex]             Preserve an exception during build or solve
//                                (optional JS regex matched against error message).
//
// Puzzle source (pick one):
//   --puzzle <name>              Named puzzle from data/collections.js.
//   --input <string>             Raw constraint string (use "-" for stdin).
//   --input-file <path>          Read the constraint string from a file.
//
// Options:
//   --max-backtracks <n|none>    Backtrack cap per probe (default 1 for
//                                --rejects-solution and --throws; required for
//                                --no-solution).
//   --witness-constraints <str>  Appended only during --rejects-solution checks.
//   --solution-group <p,...>     Pin --rejects-solution onto Var/solver groups.
//   -h, --help                   Print this help and exit.
//
// Examples:
//   node tools/debug/minimize.js --rejects-solution 1234... --input-file puzzle.iss
//   node tools/debug/minimize.js --no-solution --max-backtracks 1000 --input-file broken.iss
//   node tools/debug/minimize.js --throws "Invalid" --input-file bad.iss

import { runAsCli } from '../lib/cli_entry.js';
import {
  loadPuzzle, buildSolver, injectSolutionGivens, injectSolutionGivensForGroup,
} from '../lib/puzzle_runner.js';

const { SudokuParser } = await import('../../js/sudoku_parser.js' + self.VERSION_PARAM);
const { SudokuConstraint } = await import('../../js/sudoku_constraint.js' + self.VERSION_PARAM);

const parseArgs = (argv) => {
  const args = {
    puzzle: null, input: null, inputFile: null,
    rejectsSolution: null, noSolution: false, throwsMode: false, throwsPattern: null,
    witnessConstraints: null, solutionGroup: null,
    maxBacktracksRaw: undefined, help: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const [key, inlineValue] = argv[i].split(/=(.*)/s);
    const next = () => inlineValue ?? argv[++i];
    switch (key) {
      case '-h': case '--help': args.help = true; break;
      case '--puzzle': args.puzzle = next(); break;
      case '--input': args.input = next(); break;
      case '--input-file': args.inputFile = next(); break;
      case '--rejects-solution': args.rejectsSolution = next(); break;
      case '--no-solution': args.noSolution = true; break;
      case '--throws':
        args.throwsMode = true;
        if (inlineValue !== undefined) {
          args.throwsPattern = inlineValue;
        } else if (i + 1 < argv.length && !argv[i + 1].startsWith('-')) {
          args.throwsPattern = argv[++i];
        }
        break;
      case '--witness-constraints': args.witnessConstraints = next(); break;
      case '--solution-group': args.solutionGroup = next(); break;
      case '--max-backtracks': args.maxBacktracksRaw = next(); break;
      default: throw new Error(`Unknown argument: ${argv[i]}\nRun with --help for usage.`);
    }
  }
  return args;
};

const printUsage = () => console.log(`\
Usage: node tools/debug/minimize.js <predicate> (--puzzle <name> | --input <str> | --input-file <path>) [options]

Delta-debugs (ddmin) a puzzle to a 1-minimal constraint string preserving the
chosen failure. Prints only the reduced constraint string to stdout.

Predicate (pick one):
  --rejects-solution <digits>  Preserve rejection of a known solution (default cap 1).
  --no-solution                Preserve exhausted 0-solution result (requires --max-backtracks).
  --throws [regex]             Preserve a build/solve exception (optional message regex).

Puzzle source (pick one):
  --puzzle <name>              Named puzzle from data/collections.js.
  --input <string>             Raw constraint string (or "-" for stdin).
  --input-file <path>          Read the constraint string from a file.

Options:
  --max-backtracks <n|none>    Backtrack cap per probe (default 1 except --no-solution).
  --witness-constraints <str>  Appended only during --rejects-solution probes.
  --solution-group <p,...>     Pin --rejects-solution onto named cell groups.
  -h, --help                   Print this help and exit.`);

const parseBacktracks = (raw, defaultValue) => {
  if (raw === undefined || raw === '') {
    if (defaultValue === undefined) {
      throw new Error('--no-solution requires --max-backtracks <n|none>');
    }
    return defaultValue;
  }
  if (raw === 'none' || raw === 'unlimited' || raw === '0') return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`invalid --max-backtracks: ${raw} (expected a non-negative integer or "none")`);
  }
  return n;
};

// Classic Zeller ddmin: reduces `items` to a 1-minimal subset where `testFn`
// still returns true.
export const ddmin = (items, testFn) => {
  let subset = items.slice();
  let n = 2;

  while (subset.length >= 2) {
    const chunkSize = Math.ceil(subset.length / n);
    let reduced = false;

    // 1. Try keeping a single chunk (fast leap when the culprit is small).
    if (n > 2) {
      for (let start = 0; start < subset.length; start += chunkSize) {
        const chunk = subset.slice(start, start + chunkSize);
        if (chunk.length < subset.length && testFn(chunk)) {
          subset = chunk;
          n = 2;
          reduced = true;
          break;
        }
      }
      if (reduced) continue;
    }

    // 2. Try removing each chunk (complement).
    for (let start = 0; start < subset.length; start += chunkSize) {
      const end = Math.min(start + chunkSize, subset.length);
      const complement = [...subset.slice(0, start), ...subset.slice(end)];
      if (testFn(complement)) {
        subset = complement;
        n = Math.max(n - 1, 2);
        reduced = true;
        break;
      }
    }

    if (!reduced) {
      if (n >= subset.length) break;
      n = Math.min(subset.length, n * 2);
    }
  }

  // Final check: can the last single item also be removed?
  if (subset.length === 1 && testFn([])) return [];
  return subset;
};

const serializeConstraints = (pinned, removable) => (
  new SudokuConstraint.Container([...pinned, ...removable]).toString() || '.'
);

const makePredicate = (args) => {
  const modes = [args.rejectsSolution !== null, args.noSolution, args.throwsMode].filter(Boolean);
  if (modes.length !== 1) {
    throw new Error('Specify exactly one predicate: --rejects-solution, --no-solution, or --throws.');
  }

  if (args.rejectsSolution !== null) {
    const cap = parseBacktracks(args.maxBacktracksRaw, 1);
    const groupPrefixes = args.solutionGroup
      ? args.solutionGroup.split(',').map((s) => s.trim()).filter(Boolean) : null;
    const mode = cap ? { maxSolutions: 1, maxBacktracks: cap } : { maxSolutions: 1 };
    return (constraintStr) => {
      try {
        const withWitness = args.witnessConstraints
          ? constraintStr + args.witnessConstraints : constraintStr;
        const pinnedStr = groupPrefixes
          ? injectSolutionGivensForGroup(withWitness, args.rejectsSolution, groupPrefixes)
          : injectSolutionGivens(withWitness, args.rejectsSolution);
        const { internal } = buildSolver(pinnedStr);
        internal.reset();
        let found = false;
        internal.run(mode, () => { found = true; });
        const exhausted = internal.state === internal.constructor.STATE_EXHAUSTED;
        return !found && exhausted;
      } catch {
        // Dropping a Var referenced by another constraint or breaking syntax is
        // not a valid solution-rejection reproduction.
        return false;
      }
    };
  }

  if (args.noSolution) {
    const cap = parseBacktracks(args.maxBacktracksRaw, undefined);
    const mode = cap ? { maxSolutions: 1, maxBacktracks: cap } : { maxSolutions: 1 };
    return (constraintStr) => {
      try {
        const { internal } = buildSolver(constraintStr);
        internal.reset();
        let found = false;
        internal.run(mode, () => { found = true; });
        const exhausted = internal.state === internal.constructor.STATE_EXHAUSTED;
        return !found && exhausted;
      } catch {
        return false;
      }
    };
  }

  const cap = parseBacktracks(args.maxBacktracksRaw, 1);
  const regex = args.throwsPattern ? new RegExp(args.throwsPattern) : null;
  const mode = cap ? { maxSolutions: 1, maxBacktracks: cap } : { maxSolutions: 1 };
  return (constraintStr) => {
    try {
      const { internal } = buildSolver(constraintStr);
      internal.reset();
      internal.run(mode, () => {});
      return false;
    } catch (e) {
      const msg = e?.message ?? String(e);
      return regex ? regex.test(msg) : true;
    }
  };
};

export const main = async (argv = process.argv) => {
  const args = parseArgs(argv);
  if (args.help) { printUsage(); return; }

  const loaded = await loadPuzzle(args);
  const parsed = SudokuParser.parseText(loaded.input);
  const predicate = makePredicate(args);

  const pinned = [];
  const removable = [];
  for (const c of parsed.constraints) {
    if (c.type === 'Shape') pinned.push(c);
    else removable.push(c);
  }

  const initialStr = serializeConstraints(pinned, removable);
  const start = performance.now();
  if (!predicate(initialStr)) {
    throw new Error('Initial puzzle does not reproduce the specified failure.');
  }

  let probes = 1;
  const reduced = ddmin(removable, (candidate) => {
    probes++;
    return predicate(serializeConstraints(pinned, candidate));
  });
  const minimalStr = serializeConstraints(pinned, reduced);
  const elapsedMs = (performance.now() - start).toFixed(1);

  console.error(
    `Minimized ${loaded.name}: ${removable.length} -> ${reduced.length} constraint(s) ` +
    `(${probes} probes, ${elapsedMs} ms)`);
  process.stdout.write(minimalStr + '\n');
};

runAsCli(import.meta.url, main);
