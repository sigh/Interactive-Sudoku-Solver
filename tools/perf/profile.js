// profile.js — per-method profile of a constraint handler during a solve.
//
// Wraps the chosen handler class's methods to count calls, time them, and track
// how often each returns false (a conflict / failed propagation), then
// solves the given puzzles and prints a per-method breakdown. Works for any
// handler (default ChaosConstruction); use it to find where a handler spends
// its time and which of its rules actually fire.
//
// Usage:
//   node tools/perf/profile.js --max-backtracks <n|none> [options]
//
// Required:
//   --max-backtracks <n|none>  Backtrack cap per solve ("none" = unlimited).
//                              Required and explicit: profiling an unbounded run
//                              on a hard puzzle can hang, and a capped run is a
//                              partial profile — its status is reported as "capped".
//
// Options:
//   --handler <Name|all>   Handler to profile, or "all" to time
//                          enforceConsistency across every active handler.
//                          Default: ChaosConstruction.
//   --methods <a,b,...>    Methods to profile (single handler only). Default:
//                          all of the handler's own methods. Narrow this (e.g.
//                          to the top-level phases) for clean timing — see the
//                          note on inclusive time below.
//   --puzzles <a,b,...>    Names / collections / ladder:<name> / file:<path>.
//                          Default: "Chaos Construction".
//   --input <string>       Profile a raw constraint string.
//   --input-file <path>    Profile a raw constraint string read from a file.
//   --solutions <n|all>    Solutions to search for. Default 2 (proof of uniqueness);
//                          "all" exhausts; "1" is first-solution only (warns).
//   --ablate <a,b,...>     Disable named optimizations during the profiled run.
//   --yield                Untimed pruning-yield pass on enforceConsistency:
//                          calls, false returns, domain-changing calls,
//                          candidates removed, storage-only changes, and yield%.
//                          Defaults --handler to "all" when omitted.
//   --instances            Break down enforceConsistency by handler instance
//                          instead of aggregating by class (top 25 shown).
//   --summary              Only the per-puzzle counter line (no method table).
//   --list-handlers        Print profilable handler names and exit.
//   -h, --help             Print this help and exit.
//
// Note on timing: per-method ms is *inclusive* (a method's time includes time
// spent in any nested method it calls). So times only sum cleanly when the
// profiled methods don't call each other — narrow --methods to the top-level
// phases if you need additive timing. Call counts and false-return counts are
// always exact. --yield skips timing because grid snapshotting skews ms.
//
// Examples:
//   node tools/perf/profile.js --max-backtracks 50000 --puzzles "Chaos Construction - easier"
//   node tools/perf/profile.js --max-backtracks 50000 --handler Sum --puzzles "Killer sudoku"
//   node tools/perf/profile.js --max-backtracks 50000 --yield --puzzles "Killer sudoku"
//   node tools/perf/profile.js --max-backtracks 50000 --yield --handler Sum --instances --puzzles "Killer sudoku"
//   node tools/perf/profile.js --max-backtracks 50000 --summary --puzzles "ladder:Chaos Construction"

import { readFileSync } from 'node:fs';
import {
  resolvePuzzles, materializePuzzles, parseBacktrackLimit, parseSolutionLimit,
  warnIfFirstSolution, runSolve, applyAblations, validateAblations, HANDLERS,
  handlerMethodNames, extraCounters,
} from '../lib/solver_analysis.js';
import { countOnes16bit } from '../../js/util.js';

const MAX_INSTANCE_ROWS = 25;
const parseList = (value) => (value ?? '').split(',').map(v => v.trim()).filter(Boolean);

const parseArgs = (argv) => {
  const args = {
    maxBacktracksRaw: undefined, handler: null, methods: null,
    puzzles: ['Chaos Construction'], solutionsRaw: undefined, ablate: [],
    yieldMode: false, instances: false, summary: false, help: false, listHandlers: false,
  };
  for (let i = 2; i < argv.length; i++) {
    const [key, inlineValue] = argv[i].split(/=(.*)/s);
    const next = () => inlineValue ?? argv[++i];
    switch (key) {
      case '-h': case '--help': args.help = true; break;
      case '--list-handlers': args.listHandlers = true; break;
      case '--summary': args.summary = true; break;
      case '--yield': args.yieldMode = true; break;
      case '--instances': args.instances = true; break;
      case '--max-backtracks': args.maxBacktracksRaw = next(); break;
      case '--handler': args.handler = next(); break;
      case '--methods': args.methods = parseList(next()); break;
      case '--puzzles': args.puzzles = parseList(next()); break;
      case '--input': args.puzzles = ['input:' + next()]; break;
      case '--input-file': args.puzzles = ['input:' + readFileSync(next(), 'utf8').trim()]; break;
      case '--solutions': args.solutionsRaw = next(); break;
      case '--ablate': args.ablate = parseList(next()); break;
      default: throw new Error(`unknown argument: ${argv[i]}`);
    }
  }
  return args;
};

const usage = () => console.log(
  `Usage: node tools/perf/profile.js --max-backtracks <n|none> [options]\n\n` +
  `  --max-backtracks <n|none>  REQUIRED. Backtrack cap per solve; "none" = unlimited.\n` +
  `  --handler <Name|all>       Handler to profile, or "all" for a per-handler enforceConsistency breakdown\n` +
  `                             (default ChaosConstruction, or "all" with --yield; --list-handlers).\n` +
  `  --methods <a,b,...>        Methods to profile (single handler; default: all own methods).\n` +
  `  --puzzles <a,b,...>        Names / collections / ladder:<name> / file:<path>. Default: "Chaos Construction".\n` +
  `  --input <string>           Profile a raw constraint string.\n` +
  `  --input-file <path>        Profile a raw constraint string read from a file.\n` +
  `  --solutions <n|all>        Default 2 = prove uniqueness; "all" exhausts; "1" = first only (warns).\n` +
  `  --ablate <a,b,...>         Disable optimizations during the run.\n` +
  `  --yield                    Untimed enforceConsistency pruning yield (calls, false, domChg, candsRm, storChg).\n` +
  `  --instances                Group enforceConsistency stats by handler instance (top ${MAX_INSTANCE_ROWS}).\n` +
  `  --summary                  Per-puzzle counters only, no method table.\n` +
  `  --list-handlers            List profilable handlers.\n` +
  `\nPer-method ms is inclusive of nested profiled calls; narrow --methods for additive timing.`);

// Build a bucket key for enforceConsistency attribution (class name or concrete instance).
const makeKeySelector = (byInstance) => {
  if (!byInstance) return (self) => self.constructor.name;
  const ids = new WeakMap();
  let nextId = 0;
  return (self) => {
    let key = ids.get(self);
    if (!key) {
      const cells = self.cells;
      const count = cells ? cells.length : 0;
      key = `${self.debugName()}#${++nextId}(${count}c)`;
      ids.set(self, key);
    }
    return key;
  };
};

// Collect distinct prototypes defining enforceConsistency for the requested target(s).
const collectEnforcePrototypes = (targetHandlers) => {
  const protos = [];
  const seen = new Set();
  for (const HandlerClass of targetHandlers) {
    for (let proto = HandlerClass.prototype; proto && proto !== Object.prototype;
      proto = Object.getPrototypeOf(proto)) {
      if (Object.hasOwn(proto, 'enforceConsistency') && typeof proto.enforceConsistency === 'function') {
        if (!seen.has(proto)) { seen.add(proto); protos.push(proto); }
        break;
      }
    }
  }
  return protos;
};

// Wrap one method on `proto` to accumulate call/time/false-return stats into
// the bucket returned by `getStats(instance)`, returning a restore function.
const wrapMethod = (proto, method, getStats) => {
  const orig = proto[method];
  proto[method] = function (...callArgs) {
    const s = getStats(this);
    const t = performance.now();
    let result;
    try { result = orig.apply(this, callArgs); }
    finally { s.ms += performance.now() - t; }
    s.calls++;
    if (result === false) s.falseReturns++;
    return result;
  };
  return () => { proto[method] = orig; };
};

// Wrap each named method on one handler's prototype.
const installProfiler = (HandlerClass, methods) => {
  const proto = HandlerClass.prototype;
  const stats = Object.fromEntries(methods.map(m => [m, { calls: 0, ms: 0, falseReturns: 0 }]));
  const restores = methods.map((name) => {
    if (typeof proto[name] !== 'function') {
      throw new Error(`${HandlerClass.name} has no method ${name}`);
    }
    const s = stats[name];
    return wrapMethod(proto, name, () => s);
  });
  return { stats, restore: () => restores.forEach(fn => fn()) };
};

// Wrap enforceConsistency across the target handler classes, attributing by
// class name or concrete instance.
const installEnforceProfiler = (targetHandlers, filterClass, byInstance) => {
  const stats = {};
  const ignored = { calls: 0, ms: 0, falseReturns: 0 };
  const keyOf = makeKeySelector(byInstance);
  const restores = collectEnforcePrototypes(targetHandlers).map((proto) =>
    wrapMethod(proto, 'enforceConsistency', (self) => {
      if (filterClass && !(self instanceof filterClass)) return ignored;
      const key = keyOf(self);
      return (stats[key] ||= { calls: 0, ms: 0, falseReturns: 0 });
    }));
  return { stats, restore: () => restores.forEach(fn => fn()) };
};

// Untimed pruning-yield profiler on enforceConsistency: snapshots `grid` into
// a reusable depth-indexed buffer stack (supporting nested Or/And calls) and
// counts exact domain changes, candidates removed, and storage-lane changes.
const installYieldProfiler = (targetHandlers, filterClass, byInstance) => {
  const stats = {};
  const keyOf = makeKeySelector(byInstance);
  const snapshots = [];
  let depth = 0;
  let numSearchCells = 0;

  const restores = collectEnforcePrototypes(targetHandlers).map((proto) => {
    const orig = proto.enforceConsistency;
    proto.enforceConsistency = function (grid, pQueue) {
      if (filterClass && !(this instanceof filterClass)) {
        return orig.call(this, grid, pQueue);
      }
      const key = keyOf(this);
      const s = (stats[key] ||= {
        calls: 0, falseReturns: 0, domainChanges: 0, candidatesRemoved: 0, storageChanges: 0,
      });

      const n = grid.length;
      let snap = snapshots[depth];
      if (!snap || snap.length !== n) snap = snapshots[depth] = new Uint16Array(n);
      snap.set(grid);
      depth++;
      let result;
      try { result = orig.call(this, grid, pQueue); }
      finally { depth--; }

      s.calls++;
      if (result === false) {
        s.falseReturns++;
      } else {
        const searchEnd = numSearchCells || n;
        let removed = 0;
        for (let i = 0; i < searchEnd; i++) {
          const diff = snap[i] ^ grid[i];
          if (diff) removed += countOnes16bit(diff);
        }
        if (removed) {
          s.domainChanges++;
          s.candidatesRemoved += removed;
        }
        for (let i = searchEnd; i < n; i++) {
          if (snap[i] !== grid[i]) { s.storageChanges++; break; }
        }
      }
      return result;
    };
    return () => { proto.enforceConsistency = orig; };
  });

  return {
    stats,
    onSolver: (solver) => { numSearchCells = solver._internalSolver._numSearchCells; },
    restore: () => restores.forEach(fn => fn()),
  };
};

const renderYieldTable = (stats, labelCol, limit) => {
  const allRows = Object.entries(stats)
    .map(([label, s]) => ({ label, ...s }))
    .filter(r => r.calls > 0)
    .sort((a, b) => b.calls - a.calls);
  const shown = limit ? allRows.slice(0, limit) : allRows;
  console.log([labelCol, 'calls', 'false', 'domChg', 'candsRm', 'storChg', 'yield%'].join('\t'));
  for (const r of shown) {
    const yieldPct = (100 * (r.falseReturns + r.domainChanges) / r.calls).toFixed(1);
    console.log([
      r.label, r.calls, r.falseReturns, r.domainChanges,
      r.candidatesRemoved, r.storageChanges, yieldPct,
    ].join('\t'));
  }
  if (allRows.length > shown.length) {
    console.log(`... (${allRows.length - shown.length} more instances)`);
  }
};

const renderTimedTable = (stats, labelCol, solveMs, limit) => {
  const allRows = Object.entries(stats)
    .map(([label, s]) => ({ label, ...s }))
    .filter(r => r.calls > 0)
    .sort((a, b) => b.ms - a.ms);
  const shown = limit ? allRows.slice(0, limit) : allRows;
  console.log([labelCol, 'calls', 'false', 'ms(incl)', '%solve', 'us/call'].join('\t'));
  for (const r of shown) {
    const pct = solveMs > 0 ? (100 * r.ms / solveMs).toFixed(1) : '0.0';
    console.log([r.label, r.calls, r.falseReturns, r.ms.toFixed(1), pct,
      (r.calls ? r.ms * 1000 / r.calls : 0).toFixed(2)].join('\t'));
  }
  if (allRows.length > shown.length) {
    console.log(`... (${allRows.length - shown.length} more instances)`);
  }
};

const main = async () => {
  const args = parseArgs(process.argv);
  if (args.help) { usage(); return; }
  if (args.listHandlers) { console.log(Object.keys(HANDLERS).sort().join('\n')); return; }

  const handlerName = args.handler ?? (args.yieldMode ? 'all' : 'ChaosConstruction');
  const allHandlers = handlerName === 'all';
  if (allHandlers && args.methods) {
    throw new Error('--methods cannot be combined with --handler all');
  }
  if (args.yieldMode && args.methods) {
    throw new Error('--methods cannot be combined with --yield (yield profiles enforceConsistency)');
  }
  if (args.instances && args.methods) {
    throw new Error('--methods cannot be combined with --instances');
  }
  const HandlerClass = allHandlers ? null : HANDLERS[handlerName];
  if (!allHandlers && !HandlerClass) {
    throw new Error(`unknown handler: ${handlerName} (see --list-handlers)`);
  }
  const maxBacktracks = parseBacktrackLimit(args.maxBacktracksRaw);
  const maxSolutions = parseSolutionLimit(args.solutionsRaw);
  warnIfFirstSolution(maxSolutions);
  validateAblations(args.ablate);
  const methods = (allHandlers || args.yieldMode || args.instances)
    ? null : (args.methods ?? handlerMethodNames(HandlerClass));
  const puzzles = await materializePuzzles(resolvePuzzles(args.puzzles));

  const targetHandlers = allHandlers ? Object.values(HANDLERS) : [HandlerClass];
  const filterClass = allHandlers ? null : HandlerClass;
  const labelCol = args.instances ? 'instance' : (allHandlers || args.yieldMode ? 'handler' : 'method');
  const rowLimit = args.instances ? MAX_INSTANCE_ROWS : 0;

  const restoreAblations = args.ablate.length ? applyAblations(args.ablate) : null;
  try {
    for (const puzzle of puzzles) {
      const profiler = args.yieldMode
        ? installYieldProfiler(targetHandlers, filterClass, args.instances)
        : (allHandlers || args.instances)
          ? installEnforceProfiler(targetHandlers, filterClass, args.instances)
          : installProfiler(HandlerClass, methods);
      let result;
      try { result = runSolve(puzzle, { maxBacktracks, maxSolutions }, profiler.onSolver); }
      finally { profiler.restore(); }

      const c = result.counters;
      // Experiment-added counters (if any) tag along at the end of the line.
      const extra = extraCounters(c);
      const extraStr = extra
        ? ' ' + Object.entries(extra).map(([k, v]) => `${k}=${v}`).join(' ') : '';
      const timeStr = args.yieldMode ? ' [untimed --yield]' : ` solveMs=${result.elapsedMs.toFixed(1)}`;
      console.log(
        `\n${result.name}  [${handlerName}]  status=${result.status} ` +
        `solutions=${c.solutions} guesses=${c.guesses} backtracks=${c.backtracks} ` +
        `nodes=${c.nodesSearched}${timeStr}${extraStr}`);
      if (args.summary) continue;

      if (args.yieldMode) renderYieldTable(profiler.stats, labelCol, rowLimit);
      else renderTimedTable(profiler.stats, labelCol, result.elapsedMs, rowLimit);
    }
  } finally { restoreAblations?.(); }
};

main().catch((e) => {
  console.error(`error: ${e.message}\n(run with --help for usage)`);
  process.exit(1);
});
