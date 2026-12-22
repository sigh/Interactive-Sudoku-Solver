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

const makeFixture = (geometry = CellGeometry.fromGridSize(4)) => {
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
  return { debug, displayContainer, logView, counters, openedTabs, group };
};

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

  // Clearing annotations fires the onChange callback once.
  overlay.setAnnotations();
  assert.equal(infoGroup.children.length, 0);
  assert.equal(valueGroup.children.length, 2);
  assert.equal(unchecked, 1);

  overlay.clear();
  assert.equal(valueGroup.children.length, 0);
  assert.equal(highlightGroup.children.length, 0);
  assert.equal(unchecked, 1);
});

logSuiteComplete('ui/debug_display.test.js');
