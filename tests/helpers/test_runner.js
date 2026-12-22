let _suiteStart = performance.now();
let _suiteCount = 0;
let _totalCount = 0;
let _totalFailures = 0;
let _suiteFailures = [];
const _verbose = process.argv.includes('--verbose');
const _quiet = process.argv.includes('--quiet');
const _timings = process.argv.includes('--timings');

const parseTestFilters = (argv) => {
  const filters = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--test') {
      const value = argv[++i];
      if (!value) throw new Error('--test requires a value');
      filters.push(value);
    } else if (arg.startsWith('--test=')) {
      filters.push(arg.slice('--test='.length));
    }
  }
  return filters;
};

const _testFilters = parseTestFilters(process.argv.slice(2));

export class TestSuiteFailure extends Error {
  constructor(suiteName, failures, testCount, elapsedMs) {
    super(`${suiteName}: ${failures.length} ${failures.length === 1 ? 'test' : 'tests'} failed`);
    this.name = 'TestSuiteFailure';
    this.suiteName = suiteName;
    this.failures = failures;
    this.testCount = testCount;
    this.elapsedMs = elapsedMs;
  }
}

export const formatError = (error) => {
  if (error?.stack) return error.stack;
  if (error?.message) return error.message;
  return String(error);
};

export const formatFailureLocation = (error) => {
  const stack = error?.stack;
  if (typeof stack !== 'string') return '';
  for (const rawLine of stack.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('at ')) continue;
    if (line.includes('node:assert') || line.includes('node:internal') ||
      line.includes('tests/helpers/test_runner.js')) {
      continue;
    }
    return line;
  }
  return '';
};

const resetSuiteState = () => {
  _suiteCount = 0;
  _suiteFailures = [];
  _suiteStart = performance.now();
};

export const runTest = async (name, fn) => {
  if (_testFilters.length > 0 && !_testFilters.some(f => name.includes(f))) {
    return;
  }
  _suiteCount++;
  _totalCount++;

  const _t0 = _timings ? performance.now() : 0;
  try {
    await fn();
    if (_timings) console.log(`  [${(performance.now() - _t0).toFixed(0)}ms] ${name}`);
    else if (_verbose) console.log(`  ✓ ${name}`);
  } catch (error) {
    _totalFailures++;
    _suiteFailures.push({ name, error });
    console.error(`  ✗ ${name}`);
    if (_verbose) {
      console.error(formatError(error));
    } else {
      console.error(`    ${error?.message ?? String(error)}`);
      const location = formatFailureLocation(error);
      if (location) console.error(`    ${location}`);
    }
  }
};

export const runTestCases = async (name, cases, fn) => {
  for (const testCase of cases) {
    const [label, ...args] = testCase;
    await runTest(`${name}: ${label}`, () => fn(...args));
  }
};

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

export const logSuiteComplete = (suiteName, count) => {
  const elapsed = performance.now() - _suiteStart;
  const ms = elapsed.toFixed(0);
  const effectiveCount = _testFilters.length > 0 ? undefined : count;
  if (effectiveCount !== undefined) {
    _totalCount += effectiveCount - _suiteCount;
    _suiteCount = effectiveCount;
  }
  const n = effectiveCount ?? _suiteCount;

  if (_suiteFailures.length > 0) {
    const failures = _suiteFailures;
    resetSuiteState();
    throw new TestSuiteFailure(suiteName, failures, n, elapsed);
  }

  if (_testFilters.length > 0 && n === 0) {
    resetSuiteState();
    return;
  }

  if (!_quiet) console.log(`All ${suiteName} tests passed. (${plural(n, 'test')} in ${ms}ms)`);
  resetSuiteState();
};

export const getTotalCount = () => _totalCount;

export const getTestStats = () => ({
  total: _totalCount,
  failed: _totalFailures,
  passed: _totalCount - _totalFailures,
});

export const resetCurrentSuite = () => {
  resetSuiteState();
};

export const logInfo = (...args) => {
  if (!_quiet) console.log(...args);
};
