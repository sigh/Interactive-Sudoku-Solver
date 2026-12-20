import { spawn } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RandomIntGenerator, shuffleArray } from '../js/util.js';
import { ensureGlobalEnvironment } from './helpers/test_env.js';
import { guardListExclusions } from './helpers/cell_exclusion_guard.js';
import {
  TestSuiteFailure,
  formatError,
  getTestStats,
  resetCurrentSuite,
} from './helpers/test_runner.js';

const testsDirUrl = new URL('.', import.meta.url);
const testsDirPath = fileURLToPath(testsDirUrl);

const largeTests = [
  'e2e/e2e.test.js',
];

const parseSeed = (raw) => {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`--seed requires a non-negative integer, got: ${raw}`);
  }
  return n >>> 0;
};

const parseArgs = (argv) => {
  const options = {
    failFast: false,
    filters: [],
    isolate: false,
    list: false,
    quiet: false,
    seed: null,
    shuffle: false,
    childFlags: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--fail-fast') {
      options.failFast = true;
    } else if (arg === '--filter') {
      const filter = argv[++i];
      if (!filter) throw new Error('--filter requires a value');
      options.filters.push(filter);
    } else if (arg.startsWith('--filter=')) {
      options.filters.push(arg.slice('--filter='.length));
    } else if (arg === '--isolate') {
      options.isolate = true;
    } else if (arg === '--shuffle') {
      options.shuffle = true;
    } else if (arg === '--seed') {
      const raw = argv[++i];
      if (raw === undefined) throw new Error('--seed requires a value');
      options.seed = parseSeed(raw);
      options.shuffle = true;
    } else if (arg.startsWith('--seed=')) {
      options.seed = parseSeed(arg.slice('--seed='.length));
      options.shuffle = true;
    } else if (arg === '--list') {
      options.list = true;
    } else if (arg === '--quiet') {
      options.quiet = true;
    } else if (arg === '--verbose' || arg === '--timings') {
      // Handled in test_runner.js from process.argv (also forwarded in --isolate).
      options.childFlags.push(arg);
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      options.filters.push(arg);
    }
  }
  if (options.shuffle && options.seed === null) {
    options.seed = ((Date.now() ^ (process.pid << 8)) >>> 0);
  }
  return options;
};

const runFileIsolated = (testFile, childFlags) => new Promise((resolve) => {
  const child = spawn(
    process.execPath,
    [join(testsDirPath, testFile), ...childFlags],
    { stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  child.on('close', (code, signal) => {
    resolve({ file: testFile, ok: code === 0 && !signal, code, signal, stdout, stderr });
  });
});

const runIsolatedSuite = async (testFiles, options) => {
  const failures = [];
  let filesRun = 0;
  let nextIndex = 0;
  let stop = false;
  const concurrency = options.failFast ? 1 : Math.max(1, Math.min(4, availableParallelism()));

  const worker = async () => {
    while (!stop) {
      const idx = nextIndex++;
      if (idx >= testFiles.length) return;
      const testFile = testFiles[idx];
      const res = await runFileIsolated(testFile, options.childFlags);
      filesRun++;
      if (res.ok) {
        if (!options.quiet) {
          console.log(`▶ Passed ${testFile}`);
          if (options.childFlags.length && res.stdout.trim()) {
            console.log(indent(res.stdout.trimEnd(), 2));
          }
        }
      } else {
        failures.push(res);
        console.error(`▶ FAILED ${testFile} (exit ${res.code ?? res.signal})`);
        if (res.stdout.trim()) console.error(indent(res.stdout.trimEnd(), 2));
        if (res.stderr.trim()) console.error(indent(res.stderr.trimEnd(), 2));
        if (options.failFast) stop = true;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, testFiles.length) }, worker));
  return { failures, filesRun };
};

const matchesFilters = (testFile, filters) => (
  filters.length === 0 || filters.some(filter => testFile.includes(filter))
);

const indent = (text, spaces = 4) => text
  .split('\n')
  .map(line => `${' '.repeat(spaces)}${line}`)
  .join('\n');

const logFailure = (error) => {
  if (error instanceof TestSuiteFailure) {
    console.error(`  FAIL: ${error.failures.length} ${error.failures.length === 1 ? 'test' : 'tests'} failed`);
    for (const failure of error.failures) {
      const message = failure.error?.message ?? String(failure.error);
      console.error(`    - ${failure.name}: ${message}`);
    }
    return;
  }

  console.error(`  FAIL: ${error.message}`);
  console.error(indent(formatError(error)));
  resetCurrentSuite();
};

const findTests = async (dir, relativePath = '') => {
  const entries = await readdir(dir, { withFileTypes: true });
  const tests = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      tests.push(...await findTests(join(dir, entry.name), join(relativePath, entry.name)));
    } else if (entry.name.endsWith('.test.js')) {
      tests.push(join(relativePath, entry.name));
    }
  }
  return tests;
};

let options;
try {
  options = parseArgs(process.argv.slice(2));
} catch (error) {
  console.error(error.message);
  process.exit(1);
}

const discoveredTests = await findTests(testsDirPath);

let orderedTests = [
  ...discoveredTests
    .filter((name) => !largeTests.includes(name))
    .sort(),
  ...largeTests.filter((name) => discoveredTests.includes(name)),
].filter(testFile => matchesFilters(testFile, options.filters));

if (options.shuffle) {
  shuffleArray(orderedTests, new RandomIntGenerator(options.seed));
}

if (orderedTests.length === 0) {
  console.warn(options.filters.length
    ? 'No test files matched the provided filters.'
    : 'No test files (*.test.js) found under tests/.');
  process.exit(0);
}

if (options.list) {
  for (const testFile of orderedTests) console.log(testFile);
  process.exit(0);
}

if (options.shuffle && !options.quiet) {
  console.log(`Shuffle seed: ${options.seed}`);
}

const totalStart = performance.now();

if (options.isolate) {
  const { failures, filesRun } = await runIsolatedSuite(orderedTests, options);
  const totalMs = (performance.now() - totalStart).toFixed(0);
  if (failures.length > 0) {
    console.error(`\n✗ ${failures.length} isolated test file(s) failed (${filesRun} run, ${totalMs}ms elapsed):`);
    for (const { file } of failures) console.error(`  - ${file}`);
    if (options.shuffle) console.error(`  Reproduce order with: --isolate --shuffle --seed ${options.seed}`);
    process.exit(1);
  }
  console.log(`✓ All ${filesRun} test files passed in isolation (${totalMs}ms)`);
  process.exit(0);
}

const failures = [];
let filesRun = 0;

ensureGlobalEnvironment();
const { CellExclusions } = await import('../js/solver/engine.js');
CellExclusions.prototype.getListExclusions = guardListExclusions(
  CellExclusions.prototype.getListExclusions);

for (const testFile of orderedTests) {
  filesRun++;
  if (!options.quiet) console.log(`▶ Running ${testFile}`);
  try {
    await import(pathToFileURL(join(testsDirPath, testFile)));
  } catch (error) {
    failures.push({ file: testFile, error });
    logFailure(error);
    if (options.failFast) break;
  }
}

const totalMs = (performance.now() - totalStart).toFixed(0);
const { failed, passed, total } = getTestStats();

if (failures.length > 0) {
  const failureCount = failed || failures.length;
  console.error(`\n✗ ${failureCount} ${failureCount === 1 ? 'failure' : 'failures'} in ${failures.length} file(s):`);
  for (const { file } of failures) {
    console.error(`  - ${file}`);
  }
  if (options.shuffle) console.error(`  Reproduce order with: --shuffle --seed ${options.seed}`);
  console.error(`  (${passed}/${total} tests passed across ${filesRun} file(s), ${totalMs}ms elapsed)`);
  process.exit(1);
}

if (!options.quiet) console.log('\n');
const seedNote = options.shuffle ? `, seed ${options.seed}` : '';
console.log(`✓ All tests passed. (${passed} tests across ${filesRun} files in ${totalMs}ms${seedNote})`);
