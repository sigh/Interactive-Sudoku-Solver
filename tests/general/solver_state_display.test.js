import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, runTestCases, logSuiteComplete } from '../helpers/test_runner.js';
import { installFakeRaf, makeFakeDocument } from '../helpers/mock_dom.js';

ensureGlobalEnvironment({ needWindow: true, documentValue: makeFakeDocument() });

const { pending, runFrames } = installFakeRaf();

const storage = new Map();
globalThis.sessionStorage = {
  getItem: (k) => storage.get(k) ?? null,
  setItem: (k, v) => storage.set(k, String(v)),
};

const { SolverStateDisplay, StateHistoryDisplay } = await import('../../js/ui/solver_state_display.js');

// A display with the stats charts closed, so no chart library loads.
const makeDisplay = () => new SolverStateDisplay({
  openTab() { }, closeTab() { }, onTabClose() { },
});

// A solver state, as the worker sends it.
const makeState = ({ counters = {}, ...rest } = {}) => ({
  counters: {
    solutions: 0, guesses: 0, valuesTried: 0, constraintsProcessed: 0,
    progressRatio: 0, branchesIgnored: 0, ...counters,
  },
  timeMs: 0,
  ...rest,
});

const show = (display, state) => {
  display.setState(state);
  runFrames();
};

// The row of the state output with this label, and the value it shows.
const row = (display, label) => display._elements.stateOutput.children
  .find(r => r.children[1].textContent === label);
const value = (display, label) => row(display, label).children[0].textContent;

// ============================================================================
// Solve status
// ============================================================================

await runTest('setSolveStatus shows the method label while solving', () => {
  const display = makeDisplay();
  display.setSolveStatus(true, 'solveAllPossibilities');
  assert.equal(display._elements.solveStatus.textContent, 'Solving');

  display.setSolveStatus(true, 'countSolutions');
  assert.equal(display._elements.solveStatus.textContent, 'Counting');
});

await runTest('setSolveStatus clears the label when the solve stops', () => {
  const display = makeDisplay();
  display.setSolveStatus(true, 'solveAllPossibilities');
  // Normal completion reports (false, <real method>), not 'terminate'.
  display.setSolveStatus(false, 'solveAllPossibilities');
  assert.equal(display._elements.solveStatus.textContent, '',
    'label must not linger after the solve completes');
});

await runTest('setSolveStatus shows no label for methods without one', () => {
  const display = makeDisplay();
  // 'init' is not in the status map; it must not render as "undefined".
  display.setSolveStatus(true, 'init');
  assert.equal(display._elements.solveStatus.textContent, '');
  // 'nthStep' maps to an intentional empty label.
  display.setSolveStatus(true, 'nthStep');
  assert.equal(display._elements.solveStatus.textContent, '');
});

await runTest('setSolveStatus shows Aborted with the error class on terminate', () => {
  const display = makeDisplay();
  display.setSolveStatus(false, 'terminate');
  assert.equal(display._elements.solveStatus.textContent, 'Aborted');
  assert.ok(display._elements.progressContainer.classList.contains('solver-status-error'));
});

await runTest('setSolveStatus clears the error class when solving resumes', () => {
  const display = makeDisplay();
  display.setSolveStatus(false, 'terminate');
  display.setSolveStatus(true, 'solveAllPossibilities');
  assert.ok(!display._elements.progressContainer.classList.contains('solver-status-error'));
});

// ============================================================================
// State output
// ============================================================================

await runTest('counters are shown in groups of three digits', () => {
  const display = makeDisplay();
  show(display, makeState({ counters: { guesses: 1234567, valuesTried: 12 } }));

  assert.equal(value(display, 'Guesses'), '1234567');
  const gaps = row(display, 'Guesses').children[0].children
    .filter(n => n.classList?.contains('number-gap'));
  assert.equal(gaps.length, 2);
  assert.equal(value(display, 'Values tried'), '12');
});

await runTest('the solution count has + until the search is complete', () => {
  const display = makeDisplay();
  show(display, makeState({ counters: { solutions: 3 } }));
  assert.equal(value(display, 'Solutions'), '3+');

  show(display, makeState({ counters: { solutions: 3, branchesIgnored: 0.5 }, done: true }));
  assert.equal(value(display, 'Solutions'), '3+', 'parts of the search were skipped');

  show(display, makeState({ counters: { solutions: 3 }, done: true }));
  assert.equal(value(display, 'Solutions'), '3');
});

await runTest('the search explored is a percentage, 100% once complete', () => {
  const display = makeDisplay();
  show(display, makeState({ counters: { progressRatio: 0.123456 } }));
  assert.equal(value(display, 'Search space explored'), '12.3%');

  show(display, makeState({ counters: { progressRatio: 0.99 }, done: true }));
  assert.equal(value(display, 'Search space explored'), '100%');
});

await runTest('setup time and runtime are formatted', () => {
  const display = makeDisplay();
  show(display, makeState({ timeMs: 1500 }));
  assert.equal(value(display, 'Puzzle setup time'), '?');
  assert.equal(value(display, 'Runtime'), '1.50 s');

  show(display, makeState({ puzzleSetupTime: 12 }));
  assert.equal(value(display, 'Puzzle setup time'), '12.0 ms');
});

await runTest('the progress bar counts skipped branches, and is full when done', () => {
  const display = makeDisplay();
  const { progressBar, progressPercentage } = display._elements;

  show(display, makeState({ counters: { progressRatio: 0.2, branchesIgnored: 0.1 } }));
  assert.equal(progressBar.getAttribute('value'), 0.2 + 0.1);
  assert.equal(progressPercentage.textContent, '30%');

  show(display, makeState({ counters: { progressRatio: 0.2 }, done: true }));
  assert.equal(progressBar.getAttribute('value'), 1);
  assert.equal(progressPercentage.textContent, '100%');
});

await runTest('estimate mode shows the estimate rows instead of the search rows', () => {
  const display = makeDisplay();
  const shown = (label) => row(display, label).style.display;

  display.setEstimateMode(true);
  assert.deepEqual(
    ['Estimated solutions', 'Estimate samples', 'Solutions', 'Search space explored'].map(shown),
    ['block', 'block', 'none', 'none']);
  assert.equal(display._elements.progressPercentage.style.display, 'none');

  // The progress bar is left alone while estimating.
  show(display, makeState({ counters: { progressRatio: 0.5 } }));
  assert.equal(display._elements.progressPercentage.textContent, '');

  display.setEstimateMode(false);
  assert.deepEqual(
    ['Estimated solutions', 'Estimate samples', 'Solutions', 'Search space explored'].map(shown),
    ['none', 'none', 'block', 'block']);
});

await runTest('clear empties the output and the progress', () => {
  const display = makeDisplay();
  show(display, makeState({ counters: { guesses: 5, progressRatio: 0.5 } }));
  display.setSolveStatus(true, 'countSolutions');

  display.clear();
  assert.equal(value(display, 'Guesses'), '');
  assert.equal(display._elements.progressBar.getAttribute('value'), 0);
  assert.equal(display._elements.progressPercentage.textContent, '');
  assert.equal(display._elements.solveStatus.textContent, '');
});

await runTest('clear cancels a pending state update frame', () => {
  const display = makeDisplay();
  display.setState(makeState({ counters: { guesses: 42, progressRatio: 0.5 } }));
  display.clear();
  runFrames();

  assert.equal(value(display, 'Guesses'), '');
  assert.equal(display._elements.progressBar.getAttribute('value'), 0);
  assert.equal(display._elements.progressPercentage.textContent, '');
});

// ============================================================================
// Estimates
// ============================================================================

await runTest('estimate renders with ~ and scientific notation when sampled', () => {
  const display = makeDisplay();
  const container = document.createElement('span');
  display._renderSolutionEstimate(container, { solutions: 3.2e9, exact: false });
  assert.equal(container.textContent, '~3.200×109');
  assert.equal(container.children.at(-1).tagName, 'SUP');
});

await runTest('estimate renders as a plain count when exact', () => {
  const display = makeDisplay();
  const container = document.createElement('span');
  display._renderSolutionEstimate(container, { solutions: 28200, exact: true });
  assert.equal(container.textContent, '28200');
});

await runTestCases('estimate display respects known solutions', [
  ['no solution discovered', 0, false, 0, '~0'],
  ['solution in an unfinished tail', 0, false, 1, '~1'],
  ['repeated discoveries are not distinct solutions', 0, false, 100, '~1'],
  ['positive estimate rounds up to one', 0.1, false, 0, '~1'],
  ['larger estimate is preserved', 3.2, false, 100, '~3'],
  ['exact zero stays exact', 0, true, 0, '0'],
  ['exact one stays exact', 1, true, 100, '1'],
], (solutions, exact, discoveries, expected) => {
  const display = makeDisplay();
  const estimate = { solutions, exact, samples: 1 };
  show(display, makeState({ counters: { solutions: discoveries }, estimate }));
  assert.equal(value(display, 'Estimated solutions'), expected);
  assert.equal(estimate.solutions, solutions, 'rendering must not change the raw estimate');
});

await runTest('batched state snapshots render the final exact estimate', () => {
  const display = makeDisplay();
  const estimated = () => value(display, 'Estimated solutions');

  show(display, makeState({ estimate: { solutions: 0, samples: 1, exact: false } }));
  assert.equal(estimated(), '~0');

  const finalStatus = makeState({
    done: true, estimate: { solutions: 1, samples: 258, exact: true },
  });
  display.setState({ ...finalStatus, extra: { solutions: [[1]] } });
  const queued = pending.size;
  display.setState(finalStatus);
  assert.equal(pending.size, queued, 'final updates share one animation frame');
  assert.equal(estimated(), '~0', 'nothing renders until the frame');
  runFrames();
  assert.equal(estimated(), '1');
  assert.equal(finalStatus.extra, undefined, 'incoming state is not mutated');

  display.clear();
  show(display, makeState());
  assert.equal(estimated(), '', 'the next run must not reuse the estimate');
});

await runTest('large numbers roll the exponent over when rounding hits 10', () => {
  const display = makeDisplay();
  const container = document.createElement('span');
  display._renderLargeNumber(container, 9999999);
  assert.equal(container.textContent, '1.000×107');
});

await runTest('StateHistoryDisplay compresses bursts after a long gap', () => {
  const history = new StateHistoryDisplay({
    openTab() { }, closeTab() { }, onTabClose() { },
  });
  history.MAX_NUM_STATES = 20;

  // One point at t=0, a long pause to t=100s, then a tight burst.
  history.add(makeState({ timeMs: 0 }));
  for (let i = 0; i < 40; i++) {
    history.add(makeState({ timeMs: 100_000 + i * 10 }));
  }

  assert.ok(history._states.length <= history.MAX_NUM_STATES);
  assert.equal(history._states.at(-1).timeMs, 100.39);
});

const makeFakeChart = (ctx, config) => {
  ctx.offsetParent = {};
  const chart = {
    canvas: ctx,
    data: config.data,
    updates: 0,
    renders: 0,
    hoverLookups: 0,
    activeCalls: [],
    tooltipCalls: [],
    tooltip: { setActiveElements(els) { chart.tooltipCalls.push(els); } },
    getElementsAtEventForMode() { chart.hoverLookups++; return [{ index: 0 }]; },
    setActiveElements(els) { chart.activeCalls.push(els); },
    render() { chart.renders++; },
    update() { chart.updates++; },
  };
  return chart;
};

const withStatsDom = async (createChart, fn) => {
  const origDocument = globalThis.document;
  const origChart = globalThis.Chart;
  storage.delete('show-stats-charts-input');
  const doc = makeFakeDocument();
  const toggle = doc.createElement('input');
  toggle.id = 'show-stats-charts-input';
  const container = doc.createElement('div');
  container.id = 'stats-container';
  const loadingNotice = doc.createElement('div');
  loadingNotice.className = 'loading-notice notice-info';
  const lazyBody = doc.createElement('div');
  lazyBody.className = 'lazy-body';
  lazyBody.hidden = true;
  container.append(loadingNotice, lazyBody);
  doc.body.append(toggle, container);
  globalThis.document = doc;
  globalThis.Chart = class FakeChart {
    constructor(ctx, config) { return createChart(ctx, config); }
    static Ticks = { formatters: { numeric: (v) => String(v) } };
  };
  const opened = [];
  const closed = [];
  let onClose = null;
  const drawer = {
    openTab(id) { opened.push(id); },
    closeTab(id) { closed.push(id); },
    onTabClose(_id, cb) { onClose = cb; },
    opened,
    closed,
    closeFromDrawer() { onClose?.(); },
  };
  try {
    const history = new StateHistoryDisplay(drawer);
    await fn({ history, toggle, drawer, loadingNotice, lazyBody });
  } finally {
    globalThis.Chart = origChart;
    globalThis.document = origDocument;
  }
};

await runTest('StateHistoryDisplay maps state fields and defaults missing estimates', () => {
  const history = new StateHistoryDisplay({
    openTab() { }, closeTab() { }, onTabClose() { },
  });

  history.add(makeState({
    timeMs: 2500,
    counters: {
      guesses: 12, solutions: 3, progressRatio: 0.25, branchesIgnored: 0.1,
    },
  }));
  history.add(makeState({
    timeMs: 5000,
    counters: {
      guesses: 20, solutions: 4, progressRatio: 0.5, branchesIgnored: 0,
    },
    estimate: { solutions: 150, samples: 8, exact: false },
  }));

  assert.deepEqual(history._states, [
    {
      timeMs: 2.5,
      guesses: 12,
      searchedPercentage: 25,
      skippedPercentage: 10,
      solutions: 3,
      estimatedSolutions: 0,
      estimationSamples: 0,
    },
    {
      timeMs: 5,
      guesses: 20,
      searchedPercentage: 50,
      skippedPercentage: 0,
      solutions: 4,
      estimatedSolutions: 150,
      estimationSamples: 8,
    },
  ]);
});

await runTest('StateHistoryDisplay compresses uniformly, throttles in place, and clears in place', () => {
  const history = new StateHistoryDisplay({
    openTab() { }, closeTab() { }, onTabClose() { },
  });
  const statesRef = history._states;
  history.MAX_NUM_STATES = 20;

  // 21 states from t=0..20s trigger compression (targetCount = 10, deltaT = 2).
  for (let i = 0; i <= 20; i++) {
    history.add(makeState({ timeMs: i * 1000, counters: { guesses: i } }));
  }
  assert.ok(history._states.length <= history.MAX_NUM_STATES / 2 + 2);
  assert.equal(history._states[0].timeMs, 0);
  assert.equal(history._states.at(-1).timeMs, 20);

  // Before nextT (22s), updates overwrite the last point in place.
  const compressedLen = history._states.length;
  history.add(makeState({ timeMs: 21_000, counters: { guesses: 99 } }));
  assert.equal(history._states.length, compressedLen);
  assert.equal(history._states.at(-1).timeMs, 21);
  assert.equal(history._states.at(-1).guesses, 99);

  // At/after nextT (22s), a new point is appended.
  history.add(makeState({ timeMs: 22_000, counters: { guesses: 100 } }));
  assert.equal(history._states.length, compressedLen + 1);
  assert.equal(history._states.at(-1).timeMs, 22);

  // clear() keeps the same array instance and resets throttling.
  history.clear();
  assert.equal(history._states, statesRef);
  assert.equal(history._states.length, 0);
  history.add(makeState({ timeMs: 100 }));
  history.add(makeState({ timeMs: 200 }));
  assert.equal(history._states.length, 2);
});

await runTest('StateHistoryDisplay setEstimateMode toggles chart containers before and after init', async () => {
  const charts = [];
  await withStatsDom((ctx, config) => {
    const chart = makeFakeChart(ctx, config);
    charts.push(chart);
    return chart;
  }, async ({ history, toggle }) => {
    const displayFor = (label) => charts
      .find(c => c.data.datasets[0].label === label)
      .canvas.parentNode.parentNode.style.display;

    // Mode set before init is applied once charts are created.
    history.setEstimateMode(true);
    toggle.checked = true;
    await toggle.onchange();
    runFrames();

    assert.equal(displayFor('estimatedSolutions'), 'block');
    assert.equal(displayFor('solutions'), 'none');
    assert.equal(displayFor('searchedPercentage'), 'none');
    assert.equal(displayFor('guesses'), '');

    history.setEstimateMode(false);
    assert.equal(displayFor('estimatedSolutions'), 'none');
    assert.equal(displayFor('solutions'), 'block');
    assert.equal(displayFor('searchedPercentage'), 'block');
    assert.equal(displayFor('guesses'), '');
  });
});

await runTestCases('StateHistoryDisplay._formatTooltipLabel formats values by magnitude', [
  ['zero', 'solutions', 0, 'solutions: 0'],
  ['plain integer', 'guesses', 42, 'guesses: 42'],
  ['lower boundary', 'x', 0.001, `x: ${(0.001).toLocaleString()}`],
  ['upper boundary', 'x', 1e6, `x: ${(1e6).toLocaleString()}`],
  ['very small positive', 'x', 0.0001, 'x: 1.000e-4'],
  ['very large', 'x', 2e6, 'x: 2.000e+6'],
  ['missing label', '', 7, ': 7'],
], (label, value, expected) => {
  assert.equal(
    StateHistoryDisplay._formatTooltipLabel({
      dataset: { label },
      parsed: { y: value },
    }),
    expected);
});

await runTest('StateHistoryDisplay synchronizes tooltips across visible charts only', async () => {
  const charts = [];
  await withStatsDom((ctx, config) => {
    const chart = makeFakeChart(ctx, config);
    charts.push(chart);
    return chart;
  }, async ({ history, toggle }) => {
    toggle.checked = true;
    await toggle.onchange();
    runFrames();

    // Hide the estimatedSolutions chart (second chart).
    const hiddenChart = charts.find(c => c.data.datasets[0].label === 'estimatedSolutions');
    hiddenChart.canvas.offsetParent = null;
    const progressChart = charts.find(c => c.data.datasets.length === 2);

    history.add(makeState({ timeMs: 100 }));
    runFrames();

    const visibleCharts = charts.filter(c => c !== hiddenChart);
    const rendersBefore = visibleCharts.map(c => c.renders);

    // Hovering activates the index on all visible charts (both datasets on progress chart).
    charts[0].canvas.onmousemove({});
    assert.equal(hiddenChart.renders, 0);
    assert.deepEqual(progressChart.activeCalls.at(-1), [
      { index: 0, datasetIndex: 0 },
      { index: 0, datasetIndex: 1 },
    ]);
    assert.deepEqual(progressChart.tooltipCalls.at(-1), [
      { index: 0, datasetIndex: 0 },
      { index: 0, datasetIndex: 1 },
    ]);
    assert.deepEqual(visibleCharts.map(c => c.renders), rendersBefore.map(r => r + 1));

    // Moving within the same index is a no-op.
    charts[0].canvas.onmousemove({});
    assert.deepEqual(visibleCharts.map(c => c.renders), rendersBefore.map(r => r + 1));

    // Leaving clears active elements on visible charts; re-entering re-activates.
    charts[0].canvas.onmouseleave();
    assert.deepEqual(progressChart.activeCalls.at(-1), []);
    assert.deepEqual(progressChart.tooltipCalls.at(-1), []);
    assert.deepEqual(visibleCharts.map(c => c.renders), rendersBefore.map(r => r + 2));

    charts[0].canvas.onmousemove({});
    assert.deepEqual(progressChart.activeCalls.at(-1), [
      { index: 0, datasetIndex: 0 },
      { index: 0, datasetIndex: 1 },
    ]);
    assert.deepEqual(visibleCharts.map(c => c.renders), rendersBefore.map(r => r + 3));

    // Adding a state while hovered replays the lookup on the next frame.
    const lookupsBefore = charts[0].hoverLookups;
    history.add(makeState({ timeMs: 200 }));
    runFrames();
    assert.equal(charts[0].hoverLookups, lookupsBefore + 1);
  });
});

await runTest('StateHistoryDisplay toggle reuses charts, cancels pending updates, and syncs drawer close', async () => {
  let created = 0;
  await withStatsDom((ctx, config) => {
    created++;
    return makeFakeChart(ctx, config);
  }, async ({ history, toggle, drawer }) => {
    toggle.checked = true;
    await toggle.onchange();
    const initialCount = created;
    assert.ok(initialCount > 0);
    assert.equal(drawer.opened.at(-1), 'stats');

    // Close and reopen reuses the same chart instances.
    toggle.checked = false;
    await toggle.onchange();
    assert.equal(drawer.closed.at(-1), 'stats');

    toggle.checked = true;
    await toggle.onchange();
    assert.equal(created, initialCount);

    // Unchecking cancels a queued chart update frame.
    history.add(makeState({ timeMs: 100 }));
    assert.ok(pending.size > 0);
    toggle.checked = false;
    await toggle.onchange();
    assert.equal(pending.size, 0);

    // Closing from the drawer unchecks the toggle and closes the tab.
    toggle.checked = true;
    await toggle.onchange();
    const closedCount = drawer.closed.length;
    drawer.closeFromDrawer();
    assert.equal(toggle.checked, false);
    assert.equal(drawer.closed.length, closedCount + 1);
  });
});

await runTest('StateHistoryDisplay clear updates visible charts and clears active tooltip', async () => {
  const charts = [];
  await withStatsDom((ctx, config) => {
    const chart = makeFakeChart(ctx, config);
    charts.push(chart);
    return chart;
  }, async ({ history, toggle }) => {
    toggle.checked = true;
    await toggle.onchange();
    runFrames();

    history.add(makeState({ timeMs: 100 }));
    runFrames();

    const chart = charts[0];
    chart.canvas.onmousemove({});
    assert.equal(chart.hoverLookups, 1);
    assert.deepEqual(chart.tooltipCalls.at(-1), [{ index: 0, datasetIndex: 0 }]);

    const updatesBefore = chart.updates;
    history.clear();
    runFrames();
    assert.equal(history._states.length, 0);
    assert.equal(chart.updates, updatesBefore + 1);
    assert.deepEqual(chart.tooltipCalls.at(-1), []);
    // Stale hover event must not be replayed against cleared data.
    assert.equal(chart.hoverLookups, 1);
  });
});

await runTest('StateHistoryDisplay retries chart initialization after a load error', async () => {
  let shouldThrow = true;
  await withStatsDom((ctx, config) => {
    if (shouldThrow) throw new Error('boom');
    return makeFakeChart(ctx, config);
  }, async ({ history, loadingNotice, lazyBody }) => {
    await history._initStatsContainer();
    assert.equal(history._statsInitPromise, null);
    assert.equal(history._charts.length, 0);
    assert.match(loadingNotice.textContent, /boom/);

    shouldThrow = false;
    await history._initStatsContainer();
    assert.ok(history._charts.length > 0);
    assert.equal(loadingNotice.hidden, true);
    assert.equal(lazyBody.hidden, false);
  });
});

logSuiteComplete('SolverStateDisplay');
