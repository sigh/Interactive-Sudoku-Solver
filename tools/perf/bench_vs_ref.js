// bench_vs_ref.js — A/B the working tree against a baseline git revision.
//
// benchmark_puzzles.js only A/Bs *within* one code version (ablations patch a
// prototype at runtime). To compare two code versions you must run each version
// in its own process from its own checkout. This runs the SAME workload twice:
// once against the working tree, once against a clean export of <ref> (via
// `git archive`), then reports per-puzzle the wall-time delta AND any
// change in the search counters.
//
// Two ways to read the result:
//   - Behaviour-preserving refactor: you expect the counters to stay identical
//     and only wall time to move. Pass --require-identical to turn any counter
//     change into a hard failure (a CI-style gate). When counters are identical a
//     `capped` run is a valid timing harness — same work on both sides.
//   - Intentional change (a heuristic/propagation tweak): the counters are
//     *meant* to move. The default just reports the deltas; the per-puzzle guess
//     ratio shows how the search shifted. Note the wall-time ratio then compares
//     *different* work, so read total ms as an end-to-end number, not a
//     like-for-like speedup.
//
// Seam: this consumes benchmark_puzzles.js `--json` (a stable, machine-readable
// contract) rather than scraping its human TSV. For a baseline <ref> old enough
// to predate --json it falls back to parsing TSV columns, so it still works
// against historical revisions.
//
// Usage:
//   node tools/perf/bench_vs_ref.js [--ref <git-ref>] [--require-identical] <benchmark_puzzles args...>
//
//   --ref <git-ref>      Baseline to compare against. Default: HEAD.
//   --require-identical  Fail (exit 1) if any search counter differs.
//   everything else      Passed through verbatim to benchmark_puzzles.js, so all
//                        of its flags work (--max-backtracks, --puzzles, --input,
//                        --solutions, --repeat, ...).
//
// Examples:
//   node tools/perf/bench_vs_ref.js --max-backtracks none --puzzles TAREK_ALL --repeat 5
//   node tools/perf/bench_vs_ref.js --ref main --max-backtracks 200000 --solutions all \
//       --input "................................................................................." --repeat 5

import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

// benchmark_puzzles.js moved tests/bench → tools/perf; resolve it per checkout
// so A/B against a pre-move baseline still runs that ref's own copy.
const SCRIPT_CANDIDATES = ['tools/perf/benchmark_puzzles.js', 'tests/bench/benchmark_puzzles.js'];
const scriptIn = (cwd) => {
  const found = SCRIPT_CANDIDATES.find((p) => existsSync(join(cwd, p)));
  if (!found) throw new Error(`no benchmark_puzzles.js under ${cwd}`);
  return found;
};

const parseArgs = (argv) => {
  let ref = 'HEAD';
  let requireIdentical = false;
  const passthrough = [];
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--ref') { ref = argv[++i]; continue; }
    if (argv[i] === '--require-identical') { requireIdentical = true; continue; }
    if (argv[i] === '-h' || argv[i] === '--help') { return { help: true }; }
    passthrough.push(argv[i]);
  }
  return { ref, requireIdentical, passthrough };
};

const usage = () => console.log(
  `Usage: node tools/perf/bench_vs_ref.js [--ref <git-ref>] [--require-identical] <benchmark_puzzles args...>\n\n` +
  `  --ref <git-ref>      Baseline revision to compare the current changes against (default HEAD).\n` +
  `  --require-identical  Fail if any search counter differs (behaviour-preserving gate).\n` +
  `  <rest>               Forwarded to benchmark_puzzles.js (--max-backtracks is still required).\n\n` +
  `Reports per puzzle the current/baseline time ratio on both the best (min) and\n` +
  `median time, plus any change in search counters. Use --repeat <n> for the median.`);

// The comparable search counters (ms is excluded — it is what we measure).
// Newly added counters (e.g. constraintsProcessed) are compared only when BOTH
// revisions report them, keeping older baseline refs compatible.
const COUNTERS = [
  'status', 'solutions', 'guesses', 'backtracks', 'nodesSearched',
  'constraintsProcessed',
];

// Normalise a row's counters (types coerced so a JSON row and a TSV row compare
// equal). `extra` holds experiment-added counters passed through by
// benchmark_puzzles --json (absent from TSV rows and from refs predating them).
const normCounters = (row) => {
  const out = {
    status: String(row.status),
    solutions: Number(row.solutions),
    guesses: Number(row.guesses),
    backtracks: Number(row.backtracks),
    nodesSearched: Number(row.nodesSearched),
    extra: row.extra ?? {},
  };
  if (row.constraintsProcessed !== undefined) {
    out.constraintsProcessed = Number(row.constraintsProcessed);
  }
  return out;
};

// Keys present on BOTH sides (handles experiment-only extra counters and newly
// added standard counters absent from older refs).
const comparableCounters = (a, b) =>
  COUNTERS.filter((k) => a[k] !== undefined && b[k] !== undefined);
const sharedExtraKeys = (a, b) =>
  Object.keys(a.extra).filter((k) => k in b.extra);

const countersEqual = (a, b) =>
  comparableCounters(a, b).every((k) => a[k] === b[k]) &&
  sharedExtraKeys(a, b).every((k) => Number(a.extra[k]) === Number(b.extra[k]));

// Compact description of which counters changed, e.g. "nodesSearched 100→80".
const countersDiff = (a, b) => [
  ...comparableCounters(a, b).filter((k) => a[k] !== b[k]).map((k) => `${k} ${a[k]}→${b[k]}`),
  ...sharedExtraKeys(a, b).filter((k) => Number(a.extra[k]) !== Number(b.extra[k]))
    .map((k) => `${k} ${a.extra[k]}→${b.extra[k]}`),
].join(' ');

const absolutizeFileSelectors = (list) => list.split(',')
  .map((item) => {
    const trimmed = item.trim();
    return trimmed.startsWith('file:') ? 'file:' + resolve(trimmed.slice('file:'.length)) : item;
  })
  .join(',');

// Resolve relative file paths before running the baseline in a temp cwd.
const absolutizePassthrough = (args) => {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].split(/=(.*)/s);
    const transform = flag === '--input-file' ? resolve
      : flag === '--puzzles' ? absolutizeFileSelectors : null;
    if (!transform || (inline === undefined && i + 1 >= args.length)) {
      out.push(args[i]);
    } else if (inline !== undefined) {
      out.push(`${flag}=${transform(inline)}`);
    } else {
      out.push(flag, transform(args[++i]));
    }
  }
  return out;
};

// Materialise `ref` into `dest` via `git archive` (read-only on `.git/`, so it
// works inside sandboxes and leaves no worktree metadata on interrupt).
const extractRef = (root, ref, dest) => {
  const tar = execFileSync('git', ['archive', '--format=tar', ref], {
    cwd: root,
    maxBuffer: 128 * 1024 * 1024,
  });
  execFileSync('tar', ['-xf', '-', '-C', dest], { input: tar });
};

// Parse benchmark_puzzles.js tab-separated output (fallback for refs predating
// --json; those older revisions still emit real TSV). Columns are looked up by
// header name, so column order/additions don't matter.
const parseTsv = (out) => {
  const lines = out.trim().split('\n');
  const header = lines[0].split('\t');
  const idx = (name) => header.indexOf(name);
  const [pi, si, soli, gi, bi, ni] =
    ['puzzle', 'status', 'sols', 'guesses', 'backtracks', 'nodes'].map(idx);
  const mi = idx('ms');
  return lines.slice(1).map((line) => {
    const f = line.split('\t');
    return {
      puzzle: f[pi], status: f[si], solutions: f[soli], guesses: f[gi],
      backtracks: f[bi], nodesSearched: f[ni], ms: f[mi],
    };
  });
};

// Run benchmark_puzzles.js in `cwd` and return rows keyed by puzzle, each with a
// normalised counter key and ms. Prefers --json; falls back to TSV if the ref's
// benchmark_puzzles is too old to know that flag.
const run = (cwd, passthrough) => {
  const script = scriptIn(cwd);
  const exec = (extra) => execFileSync('node', [script, ...extra, ...passthrough], {
    cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
    // Capture child stderr (don't inherit) so the --json probe against an old
    // ref doesn't leak its "unknown argument" message to our terminal.
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let rows;
  try {
    rows = JSON.parse(exec(['--json']));
  } catch {
    // Either the ref predates --json, or the run failed. Retry plain TSV; if that
    // also fails, surface a concise message (not the child's whole stack trace).
    try {
      rows = parseTsv(exec([]));
    } catch (e) {
      const stderr = (e.stderr || '').toString().trim().split('\n').slice(-3).join('\n');
      throw new Error(`benchmark_puzzles.js failed in ${cwd}:\n${stderr || e.message}`);
    }
  }
  const map = new Map();
  for (const row of rows) {
    const key = row.orderSeed !== undefined
      ? `${row.puzzle} [order=${row.orderSeed}]` : row.puzzle;
    map.set(key, {
      counters: normCounters(row),
      // ms is the best (min) time. median/max come from benchmark_puzzles' new
      // spread fields; an older ref predating them reports only ms, so fall back
      // to it (median == max == min ⇒ that side contributes no spread signal).
      ms: Number(row.ms),
      median: Number(row.msMedian ?? row.ms),
      max: Number(row.msMax ?? row.ms),
    });
  }
  return map;
};

const medianOf = (sorted) => {
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
};

const renderSummary = (comparable, excludedCapped, statusFlips) => {
  const lines = [];
  if (excludedCapped.length) {
    lines.push(
      `excluded ${excludedCapped.length} capped pair(s): ${excludedCapped.join(', ')}`);
  }
  for (const flip of statusFlips) lines.push(`status flip: ${flip}`);

  const ratios = comparable
    .filter((p) => p.bMs > 0)
    .map((p) => ({ name: p.name, ratio: p.hMs / p.bMs }));
  if (ratios.length >= 2) {
    const sorted = ratios.map((r) => r.ratio).sort((a, b) => a - b);
    let faster = 0, slower = 0, flat = 0;
    for (const r of sorted) {
      if (r < 0.99) faster++; else if (r > 1.01) slower++; else flat++;
    }
    lines.push(
      `per-puzzle min ratio: median=${medianOf(sorted).toFixed(3)} ` +
      `(faster ${faster}, slower ${slower}, flat ${flat})`);
    const worst = ratios
      .filter((r) => r.ratio > 1.02)
      .sort((a, b) => b.ratio - a.ratio)
      .slice(0, 3);
    if (worst.length) {
      lines.push(
        'worst regressions: ' + worst.map((w) => `${w.name} (${w.ratio.toFixed(3)}x)`).join(', '));
    }
  }
  if (comparable.length >= 5) {
    const trimmed = [...comparable]
      .sort((a, b) => Math.abs(b.hMs - b.bMs) - Math.abs(a.hMs - a.bMs))
      .slice(2);
    const tB = trimmed.reduce((s, p) => s + p.bMs, 0);
    const tH = trimmed.reduce((s, p) => s + p.hMs, 0);
    const tBMed = trimmed.reduce((s, p) => s + p.bMed, 0);
    const tHMed = trimmed.reduce((s, p) => s + p.hMed, 0);
    if (tB > 0 && tBMed > 0) {
      lines.push(
        `excl. top 2 ms movers: min=${(tH / tB).toFixed(3)} med=${(tHMed / tBMed).toFixed(3)}`);
    }
  }
  return lines.join('\n');
};

// Render rows as a space-aligned table (same approach as benchmark_puzzles): the
// named columns in `leftCols` are left-justified, the rest right-justified so
// numbers line up regardless of puzzle-name width.
const renderTable = (header, rows, leftCols) => {
  const matrix = [header, ...rows];
  const widths = header.map((_, c) => Math.max(...matrix.map((r) => (r[c] ?? '').length)));
  return matrix.map((r) => r
    .map((cell, c) => (leftCols.has(c) ? (cell ?? '').padEnd(widths[c]) : (cell ?? '').padStart(widths[c])))
    .join('  ').trimEnd()).join('\n');
};

const main = () => {
  const args = parseArgs(process.argv);
  if (args.help) { usage(); return; }

  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const refSha = execFileSync('git', ['rev-parse', '--short', args.ref], { cwd: root, encoding: 'utf8' }).trim();

  // The baseline must contain the benchmark harness — bench_vs_ref runs the ref's
  // own copy of benchmark_puzzles.js. Fail clearly if the ref predates it.
  const refHasScript = SCRIPT_CANDIDATES.some((p) => {
    try {
      execFileSync('git', ['cat-file', '-e', `${args.ref}:${p}`], { cwd: root, stdio: 'ignore' });
      return true;
    } catch { return false; }
  });
  if (!refHasScript) {
    console.error(`error: ${args.ref} (${refSha}) does not contain benchmark_puzzles.js — ` +
      `bench_vs_ref needs the baseline revision to include the benchmark harness.`);
    process.exit(1);
  }

  console.error(`current changes vs baseline ${args.ref} (${refSha})`);

  // Materialise the baseline ref in a throwaway dir so the comparison never
  // touches the working tree (which holds the change under test).
  const passthrough = absolutizePassthrough(args.passthrough);
  const baseDir = mkdtempSync(join(tmpdir(), 'iss-bench-'));
  let base, head;
  try {
    extractRef(root, args.ref, baseDir);
    base = run(baseDir, passthrough);
    head = run(root, passthrough);
  } finally {
    rmSync(baseDir, { recursive: true, force: true });
  }

  // One row per puzzle (or puzzle × orderSeed). ref_ms / cur_ms are the best
  // (min) times for baseline and current; `min` and `med` are current/ref ratios;
  // `guesses` is the search-size ratio; `status` is ok or which counters moved.
  // Pairs where counters changed and either side hit the backtrack cap are
  // excluded from pooled totals (a capped run with different work isn't comparable).
  const header = ['puzzle', 'ref_ms', 'cur_ms', 'min', 'med', 'guesses', 'status'];
  const tableRows = [];
  let changed = false, missing = false;
  let baseSum = 0, headSum = 0, baseMedSum = 0, headMedSum = 0, baseGuesses = 0, headGuesses = 0;
  const comparable = [];
  const excludedCapped = [];
  const statusFlips = [];
  for (const [name, b] of base) {
    const h = head.get(name);
    if (!h) { tableRows.push([name, 'MISSING in current run']); missing = true; continue; }
    const eq = countersEqual(b.counters, h.counters);
    if (!eq) changed = true;
    if (b.counters.status !== h.counters.status) {
      statusFlips.push(`${name}: ${b.counters.status} -> ${h.counters.status}`);
    }
    const cappedMismatch = !eq && (b.counters.status === 'capped' || h.counters.status === 'capped');
    if (cappedMismatch) {
      excludedCapped.push(name);
    } else {
      baseSum += b.ms; headSum += h.ms;
      baseMedSum += b.median; headMedSum += h.median;
      baseGuesses += b.counters.guesses; headGuesses += h.counters.guesses;
      comparable.push({ name, bMs: b.ms, hMs: h.ms, bMed: b.median, hMed: h.median });
    }
    const fmtRatio = (num, den) => (den > 0 ? (num / den).toFixed(3) : '-');
    tableRows.push([
      name, b.ms.toFixed(1), h.ms.toFixed(1),
      fmtRatio(h.ms, b.ms),
      fmtRatio(h.median, b.median),
      (h.counters.guesses / Math.max(1, b.counters.guesses)).toFixed(3),
      eq ? 'ok' : countersDiff(b.counters, h.counters),
    ]);
  }
  // For multiple comparable puzzles add a pooled row: times summed, ratios over those sums.
  if (base.size > 1 && comparable.length > 0) {
    const label = excludedCapped.length
      ? `comparable (${comparable.length}/${base.size})` : 'all puzzles';
    tableRows.push([
      label, baseSum.toFixed(1), headSum.toFixed(1),
      baseSum > 0 ? (headSum / baseSum).toFixed(3) : '-',
      baseMedSum > 0 ? (headMedSum / baseMedSum).toFixed(3) : '-',
      (headGuesses / Math.max(1, baseGuesses)).toFixed(3),
      changed ? 'COUNTERS CHANGED' : 'counters identical',
    ]);
  }
  console.log(renderTable(header, tableRows, new Set([0, header.length - 1])));

  // A missing puzzle means the two runs aren't comparable — always a failure.
  if (missing) {
    console.error('\nFAIL: some puzzles were missing from the current run.');
    process.exit(1);
  }

  if (base.size > 1) {
    const summary = renderSummary(comparable, excludedCapped, statusFlips);
    if (summary) console.error('\n' + summary);
  }

  if (changed) {
    if (args.requireIdentical) {
      console.error('\nFAIL: search counters differ, but --require-identical was set ' +
        '(expected a behaviour-preserving refactor).');
      process.exit(1);
    }
    console.error('\nNote: search counters changed between revisions, so the wall-time ratio ' +
      'compares different work — read total ms as an end-to-end number, not a like-for-like ' +
      'speedup. Pass --require-identical to treat any counter change as a failure.');
    return;
  }
  if (baseSum <= 0) return;
  const speed = (ratio) => ratio < 1
    ? `${((1 - ratio) * 100).toFixed(1)}% faster`
    : `${((ratio - 1) * 100).toFixed(1)}% slower`;
  const minRatio = headSum / baseSum;
  const medRatio = headMedSum / baseMedSum;
  console.error(`\ncurrent vs ${args.ref} (${refSha}): ${speed(minRatio)} on best time, ` +
    `${speed(medRatio)} on median.`);
};

try {
  main();
} catch (e) {
  console.error(`error: ${e.message}\n(run with --help for usage)`);
  process.exit(1);
}
