# tests/ — Test Suite

Tests use Node.js with the native `assert/strict` module and a custom test runner. No external test framework.

The full suite requires the development dependencies in `package.json`:
the sandbox linter tests import Acorn, a JavaScript parser. Coverage uses c8.

## Running Tests

```sh
npm ci                  # install development dependencies before the first run
npm test                # default: per-file and per-suite summaries
npm run test:quiet      # final summary only
npm run test:coverage   # with c8 code coverage
```

Flags can also be passed directly:

```sh
node tests/run_all_tests.js             # same as npm test
node tests/run_all_tests.js --quiet     # suppress per-file/suite output
node tests/run_all_tests.js --verbose   # also print each passing test name
node tests/run_all_tests.js --list      # list selected test files without running them
node tests/run_all_tests.js solver      # run files whose relative path contains "solver"
node tests/run_all_tests.js --filter sum.test.js
node tests/run_all_tests.js --fail-fast # stop after the first failing file
node tests/run_all_tests.js --isolate   # run each file in a fresh Node process
node tests/run_all_tests.js --shuffle   # randomize file order (prints seed)
node tests/run_all_tests.js --seed 42   # replay a shuffled file order
```

## Interpreting Output

- Each file prints `▶ Running <path>` before execution.
- Each suite prints: `All <name> tests passed. (<N> tests in <ms>ms)`
- Final line: `✓ All tests passed. (<total> tests across <files> files in <ms>ms)`
- On `runTest` failure: the current suite continues running remaining tests, then the runner prints each failed test name, continues remaining files, and exits with code 1.
- On top-level import/setup failure: the runner reports the file-level failure and continues remaining files unless `--fail-fast` is used.

## Directories

| Directory | Purpose |
| --- | --- |
| [handlers/](handlers/) | Per-handler tests. Each file tests one constraint handler in isolation. |
| [general/](general/) | Application-level tests. Utilities, NFA builder, parser, solver runner and worker, grid shapes, sandbox environment, and the simple solver API. |
| [solver/](solver/) | Solver internals. Candidate selection, exclusion groups, conflict scores, lookup tables, optimizer, and builder. |
| [ui/](ui/) | UI component tests with a mock DOM. Constraint input and display, the solution controller (playback, solving, inputs), and undo/redo history. |
| [e2e/](e2e/) | End-to-end tests. Solves full puzzle collections and checks solutions. Runs last. |
| [helpers/](helpers/) | Test utilities (not tests). `test_runner.js` provides `runTest`/`logSuiteComplete`. `test_env.js` sets up globals. `grid_test_utils.js` provides grid/handler helpers. `small_grid_oracle.js` independently enumerates 4×4 Sudoku, Latin, and Raw grids for differential and propagation-soundness checks. `scripted_step_solver.js` is a step solver whose results the test releases. `mock_dom.js` is the fake DOM the ui/ tests share, and `page_markup.js` the page's constraint panels built on it. |

Developer CLIs (solve, verify, benchmark, profile, step-analysis, bisect, …) live
in [`../tools/`](../tools/), not here. `tools.test.js` (a smoke test that drives
those CLIs) stays in this tree so the runner discovers it.

## Test Helpers

From `helpers/test_runner.js`:

- `runTest(name, fn)` — run a single test. Increments the suite counter. Prints name only with `--verbose`.
- `runTestCases(name, cases, fn)` — run parameterized cases. Each case is `[label, ...args]` and becomes `<name>: <label>`.
- `logSuiteComplete(suiteName, count?)` — log suite result. Uses internal counter by default; pass `count` to override. Suppressed with `--quiet`.
- `logInfo(...args)` — log informational output. Suppressed with `--quiet`.
- `getTestStats()` — aggregate `{ total, passed, failed }` across all suites.

## Writing Tests

Each `*.test.js` file imports modules directly (ESM), calls `runTest(name, fn)` for each test, and ends with `logSuiteComplete('SuiteName')`.

Use `runTestCases` when the same behavior should be checked across several shapes, constraints, or candidate sets:

```js
await runTestCases('box count', [
  ['4x4 default', '4x4', 4],
  ['6x6 region size 4', '6x6', 9, 4],
], (shapeSpec, expectedBoxes, regionSize = null) => {
  // test body
});
```

### Handler Tests

Handler tests live in [handlers/](handlers/):

```js
import { GridTestContext, createAccumulator, valueMask }
  from '../helpers/grid_test_utils.js';

const context = new GridTestContext({ gridSize: [1, 4] });
const handler = new MyHandler([0, 1], someParam);
context.initializeHandler(handler);

const grid = context.grid;
grid[0] = valueMask(1, 2);
grid[1] = valueMask(1, 2, 3);

const acc = createAccumulator();
const result = handler.enforceConsistency(grid, acc);

assert.equal(result, true);
assert.equal(grid[1], valueMask(/* expected */));
assert.ok(acc.touched.has(1));
```

- `GridTestContext({ gridSize })` — creates grid with all-candidates bitmask. Use `[rows, cols]`.
- `context.initializeHandler(handler)` — calls `initialize` with defaults.
- `valueMask(1, 2, 3)` — bitmask for 1-indexed values.
- `createAccumulator()` — mock with `touched` set tracking modified cells.

## Representative Tests by Change Type

Use this table to choose the narrowest useful tests.

| Change | Start with |
| --- | --- |
| Parser, serialization, or grid IDs | [general/sudoku_parser.test.js](general/sudoku_parser.test.js), [general/sudoku_constraint.test.js](general/sudoku_constraint.test.js), [general/cell_geometry.test.js](general/cell_geometry.test.js) |
| Constraint-to-handler mapping | [solver/sudoku_builder.test.js](solver/sudoku_builder.test.js), [solver/sudoku_builder_or_and.test.js](solver/sudoku_builder_or_and.test.js) |
| Handler propagation | The matching file in [handlers/](handlers/), [solver/oracle_differential.test.js](solver/oracle_differential.test.js), plus [solver/handler_util.test.js](solver/handler_util.test.js) when shared helper behavior changes |
| Search, candidate ordering, or exclusions | [solver/sudoku_solver.test.js](solver/sudoku_solver.test.js), [solver/solver_parity_contract.test.js](solver/solver_parity_contract.test.js), [solver/engine.test.js](solver/engine.test.js), [solver/solver_sequences.test.js](solver/solver_sequences.test.js), [solver/candidate_selector_invariants.test.js](solver/candidate_selector_invariants.test.js), [solver/cell_exclusions.test.js](solver/cell_exclusions.test.js), [solver/conflict_scores.test.js](solver/conflict_scores.test.js) |
| Solver modes or worker-facing calls | [general/solver_runner.test.js](general/solver_runner.test.js), [general/simple_solver.test.js](general/simple_solver.test.js) |
| Sandbox or custom JavaScript | [general/user_script_executor.test.js](general/user_script_executor.test.js), [general/user_script_worker.test.js](general/user_script_worker.test.js), [general/sandbox_env.test.js](general/sandbox_env.test.js) |
| Example data or broad behavior | [general/data_validation.test.js](general/data_validation.test.js), [e2e/e2e.test.js](e2e/e2e.test.js) |
