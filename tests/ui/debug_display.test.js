import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';
import { makeFakeDocument, makeStorage } from '../helpers/mock_dom.js';

ensureGlobalEnvironment({ needWindow: true, documentValue: makeFakeDocument() });
globalThis.sessionStorage = makeStorage();
globalThis.localStorage = makeStorage();

const { DebugManager, InfoOverlay } = await import('../../js/debug/debug_display.js');
const { DisplayContainer } = await import('../../js/ui/display.js');
const { CellGeometry } = await import('../../js/cell_geometry.js');

const makeFixture = ({
  geometry = CellGeometry.fromGridSize(4),
  preserveStorage = false,
} = {}) => {
  if (!preserveStorage) {
    globalThis.sessionStorage.clear();
    globalThis.localStorage.clear();
  }
  const doc = makeFakeDocument();
  globalThis.document = doc;

  const container = doc.createElement('div');
  container.id = 'debug-container';
  const logView = doc.createElement('div');
  logView.id = 'debug-logs';
  logView.scrollTop = 0;
  logView.scrollHeight = 100;
  logView.offsetHeight = 100;
  const logLevel = doc.createElement('select');
  logLevel.id = 'debug-log-level';
  for (const level of ['0', '1', '2']) {
    const option = doc.createElement('option');
    option.value = level;
    logLevel.append(option);
  }
  const counters = doc.createElement('div');
  counters.id = 'counters-container';
  const heatmapCheckbox = doc.createElement('input');
  heatmapCheckbox.id = 'conflict-heatmap-checkbox';
  const cellIdCheckbox = doc.createElement('input');
  cellIdCheckbox.id = 'debug-cell-id';
  const cellIndexCheckbox = doc.createElement('input');
  cellIndexCheckbox.id = 'debug-cell-index';
  doc.body.append(
    container, logView, logLevel, counters,
    heatmapCheckbox, cellIdCheckbox, cellIndexCheckbox);

  const root = doc.createElement('div');
  doc.body.append(root);
  const displayContainer = new DisplayContainer(root);
  displayContainer.reshape(geometry);

  const openedTabs = [];
  const bottomDrawer = { openTab: (id) => openedTabs.push(id) };

  const debug = new DebugManager(displayContainer, bottomDrawer);
  debug.reshape(geometry);
  debug.setEnabled(true);

  const svg = root.firstChild;
  const group = (cls) => svg.children.find(g => g.classList.contains(cls));
  return {
    debug, displayContainer, container, logView, logLevel, counters,
    heatmapCheckbox, cellIdCheckbox, cellIndexCheckbox, openedTabs, group,
  };
};

await runTest('DebugManager getOptions, setEnabled, and storage persistence', () => {
  const first = makeFixture();
  assert.deepEqual(first.debug.getOptions(), {
    exportConflictHeatmap: false,
    logLevel: 0,
  });

  first.heatmapCheckbox.checked = true;
  first.heatmapCheckbox.dispatch('change');
  first.logLevel.value = '2';
  first.logLevel.dispatch('change');
  assert.deepEqual(first.debug.getOptions(), {
    exportConflictHeatmap: true,
    logLevel: 2,
  });

  // Disabled manager hides container, returns null options, and ignores updates.
  first.debug.setEnabled(false);
  assert.equal(first.container.hidden, true);
  assert.equal(first.debug.getOptions(), null);
  first.debug.getCallback()({ logs: [{ loc: 'x', msg: 'ignored' }] });
  assert.equal(first.logView.children.length, 0);

  // Reconstructing restores persisted options from storage.
  const second = makeFixture({ preserveStorage: true });
  assert.equal(second.heatmapCheckbox.checked, true);
  assert.equal(second.logLevel.value, '2');
  assert.deepEqual(second.debug.getOptions(), {
    exportConflictHeatmap: true,
    logLevel: 2,
  });
});

await runTest('DebugManager renders log messages as spans and deduplicates repeats', () => {
  const { debug, logView } = makeFixture();
  const update = debug.getCallback();

  update({
    timeMs: 1500,
    logs: [
      { loc: 'solver', msg: 'step', args: 'a' },
      { loc: 'solver', msg: 'step', args: 'a' },
      { loc: 'solver', msg: 'step', args: 'a' },
    ],
  });

  assert.equal(logView.children.length, 2);
  const [line, dupSpan] = logView.children;
  assert.equal(line.children[0].tagName, 'SPAN');
  assert.equal(line.children[0].textContent, '[1.500s] solver: ');
  assert.equal(line.children[1].tagName, 'SPAN');
  assert.equal(line.children[1].textContent, 'step a');
  assert.ok(dupSpan.classList.contains('duplicate-log-line'));
  assert.equal(dupSpan.textContent, ' x2 x3');
});

await runTest('DebugManager formats log lines, non-consecutive repeats, duplicate hover, and scroll', () => {
  const { debug, logView, group } = makeFixture();
  const update = debug.getCallback();

  // No/zero timeMs omits timestamp prefix; important adds class; args strips quotes.
  update({
    timeMs: 0,
    logs: [
      { loc: 'a', msg: 'hi', args: { k: 'v' }, important: true },
      { loc: 'b', msg: 'other' },
      { loc: 'a', msg: 'hi', args: { k: 'v' }, cells: [0] },
      { loc: 'a', msg: 'hi', args: { k: 'v' }, cells: [1] },
    ],
  });

  assert.equal(logView.children.length, 4);
  const [first, , third, dupContainer] = logView.children;
  assert.equal(first.children[0].textContent, 'a: ');
  assert.equal(first.children[1].textContent, 'hi {k:v}');
  assert.ok(first.classList.contains('important-log-line'));
  assert.equal(third.children[0].textContent, 'a: ');

  // Hovering a duplicate x2 span uses its own cell highlight.
  const highlightGroup = group('highlight-group');
  const dupRepeat = dupContainer.children[0];
  dupRepeat.dispatch('mouseover');
  const hoverGroup = highlightGroup.children.find(g => g.classList.contains('debug-hover'));
  assert.equal(hoverGroup.children.length, 1);
  dupRepeat.dispatch('mouseout');
  assert.equal(hoverGroup.children.length, 0);

  // Auto-scrolls when already at the bottom.
  logView.scrollTop = 0;
  logView.scrollHeight = 100;
  logView.offsetHeight = 100;
  update({ logs: [{ loc: 's', msg: 'bottom' }] });
  assert.equal(logView.scrollTop, 100);

  // Does not override scrollTop when scrolled up.
  logView.scrollTop = 20;
  logView.scrollHeight = 200;
  logView.offsetHeight = 100;
  update({ logs: [{ loc: 's', msg: 'keep' }] });
  assert.equal(logView.scrollTop, 20);
});

await runTest('DebugManager hover overlays cover cells, candidates, and info text', () => {
  const { debug, logView, group } = makeFixture();
  const update = debug.getCallback();

  update({
    logs: [
      { loc: 'c', msg: 'cells', cells: [0, 2] },
      { loc: 'v', msg: 'cands', candidates: [1, 2, null, null] },
      { loc: 'o', msg: 'info', overlay: ['p', 'q'] },
    ],
  });

  const [cellsLine, candsLine, infoLine] = logView.children;
  const highlightGroup = group('highlight-group');
  const candidatesGroup = group('debug-candidate-group');
  const infoGroup = group('debug-info-group');

  cellsLine.dispatch('mouseover');
  const hoverGroup = highlightGroup.children.find(g => g.classList.contains('debug-hover'));
  assert.equal(hoverGroup.children.length, 2);
  cellsLine.dispatch('mouseout');
  assert.equal(hoverGroup.children.length, 0);

  candsLine.dispatch('mouseover');
  assert.equal(candidatesGroup.children.length, 2);
  candsLine.dispatch('mouseout');
  assert.equal(candidatesGroup.children.length, 0);

  infoLine.dispatch('mouseover');
  assert.equal(infoGroup.children.length, 2);
  infoLine.dispatch('mouseout');
  assert.equal(infoGroup.children.length, 0);
});

await runTest('DebugManager updates sorted counters and conflict heatmap', () => {
  const { debug, counters, openedTabs, group } = makeFixture();
  const update = debug.getCallback();

  update({
    counters: new Map([['z', 2], ['a', 1]]),
    conflictHeatmap: [0, 500, 1000],
  });

  assert.deepEqual(
    counters.children.map(row => [row.children[0].textContent, row.children[1].textContent]),
    [['a', '1'], ['z', '2']]);
  assert.deepEqual(openedTabs, ['counters']);

  const highlightGroup = group('highlight-group');
  assert.deepEqual(
    highlightGroup.children.map(c => c.getAttribute('opacity')),
    [0, 0.5, 1]);
  assert.ok(highlightGroup.children.every(c => c.getAttribute('fill') === 'rgb(255, 0, 0)'));
});

await runTest('DebugManager cell-id and cell-index checkboxes manage annotations exclusively', () => {
  const { cellIdCheckbox, cellIndexCheckbox, group } = makeFixture({
    geometry: CellGeometry.fromGridSize(2),
  });
  const infoGroup = group('debug-info-group');

  cellIdCheckbox.checked = true;
  cellIdCheckbox.dispatch('change');
  assert.deepEqual(
    infoGroup.children.map(c => c.textContent),
    ['R1C1', 'R1C2', 'R2C1', 'R2C2']);

  // Checking cell-index replaces annotations and auto-unchecks cell-id.
  cellIndexCheckbox.checked = true;
  cellIndexCheckbox.dispatch('change');
  assert.equal(cellIdCheckbox.checked, false);
  assert.deepEqual(
    infoGroup.children.map(c => c.textContent),
    ['0', '1', '2', '3']);

  // Unchecking clears annotations.
  cellIndexCheckbox.checked = false;
  cellIndexCheckbox.dispatch('change');
  assert.equal(infoGroup.children.length, 0);
});

await runTest('DebugManager clear and disable clear candidate overlays', () => {
  const { debug, logView, group } = makeFixture();
  const update = debug.getCallback();
  const candidatesGroup = group('debug-candidate-group');

  update({
    logs: [{ loc: 'opt', msg: 'hover', candidates: [1, 2, null, null] }],
  });
  logView.children[0].dispatch('mouseover');
  assert.equal(candidatesGroup.children.length, 2);

  debug.clear();
  assert.equal(candidatesGroup.children.length, 0);
  assert.equal(logView.children.length, 0);

  update({
    logs: [{ loc: 'opt', msg: 'hover', candidates: [3] }],
  });
  logView.children[0].dispatch('mouseover');
  assert.equal(candidatesGroup.children.length, 1);

  debug.setEnabled(false);
  assert.equal(candidatesGroup.children.length, 0);
});

await runTest('InfoOverlay renders heatmap opacity and isolates annotations from values', () => {
  const doc = makeFakeDocument();
  globalThis.document = doc;
  const root = doc.createElement('div');
  doc.body.append(root);
  const displayContainer = new DisplayContainer(root);
  const geometry = CellGeometry.fromGridSize(2);
  displayContainer.reshape(geometry);

  const overlay = new InfoOverlay(displayContainer);
  overlay.reshape(geometry);

  overlay.setHeatmapValues([0, 250, 500, 1000]);
  const svg = root.firstChild;
  const highlightGroup = svg.children.find(g => g.classList.contains('highlight-group'));
  assert.deepEqual(
    highlightGroup.children.map(c => c.getAttribute('opacity')),
    [0, 0.25, 0.5, 1]);

  let unchecked = 0;
  overlay.setAnnotations(['a', 'b'], () => { unchecked++; });
  const infoGroup = svg.children.find(g => g.classList.contains('debug-info-group'));
  const valueGroup = svg.children.find(g => g.classList.contains('debug-value-group'));
  assert.equal(infoGroup.children.length, 2);

  // Updating values leaves annotations and their callback alone.
  overlay.setValues([1, 2]);
  assert.equal(valueGroup.children.length, 2);
  assert.equal(infoGroup.children.length, 2);
  assert.equal(unchecked, 0);

  // Clearing values leaves annotations alone.
  overlay.setValues(null);
  assert.equal(valueGroup.children.length, 0);
  assert.equal(infoGroup.children.length, 2);
  assert.equal(unchecked, 0);

  // Replacing annotations fires the previous callback and registers the new one.
  let secondUnchecked = 0;
  overlay.setAnnotations(['c'], () => { secondUnchecked++; });
  assert.equal(unchecked, 1);
  assert.equal(secondUnchecked, 0);
  assert.deepEqual(infoGroup.children.map(c => c.textContent), ['c']);

  // Clearing annotations fires the new onChange callback once.
  overlay.setAnnotations();
  assert.equal(infoGroup.children.length, 0);
  assert.equal(secondUnchecked, 1);

  // reshape clears heatmap, values, and annotations (firing pending onChange).
  let reshapeUnchecked = 0;
  overlay.setValues([1]);
  overlay.setAnnotations(['x'], () => { reshapeUnchecked++; });
  const bigger = CellGeometry.fromGridSize(3);
  displayContainer.reshape(bigger);
  overlay.reshape(bigger);
  assert.equal(highlightGroup.children.length, 0);
  assert.equal(valueGroup.children.length, 0);
  assert.equal(infoGroup.children.length, 0);
  assert.equal(reshapeUnchecked, 1);

  overlay.setAnnotations(['r1c1']);
  assert.deepEqual(infoGroup.children.map(c => c.textContent), ['r1c1']);
  overlay.clear();
  assert.equal(infoGroup.children.length, 0);
  assert.equal(unchecked, 1);
});

logSuiteComplete('ui/debug_display.test.js');
