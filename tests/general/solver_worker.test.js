import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, runTestCases, logSuiteComplete } from '../helpers/test_runner.js';

ensureGlobalEnvironment({ locationValue: { search: '' } });

const { SudokuConstraint } = await import('../../js/sudoku_constraint.js');
const { createWorkerMessageHandler } = await import('../../js/solver_worker.js');

const makeWorker = (buildSolver) => {
  const messages = [];
  const handler = createWorkerMessageHandler(
    (message) => messages.push(message), buildSolver);
  const send = (method, payload) => {
    messages.length = 0;
    handler.handleMessage({ data: { method, payload } });
    return messages.slice();
  };
  // Constraints reach the worker as structured clones, not class instances.
  const init = (constraint, logUpdateFrequency = 0, debugOptions = undefined) => send('init', {
    constraint: structuredClone(constraint), logUpdateFrequency, debugOptions,
  });
  return { handler, send, init, messages };
};

const empty4x4 = () => new SudokuConstraint.Container([new SudokuConstraint.Shape('4x4')]);

await runTest('init builds the solver and replies with a result', () => {
  const worker = makeWorker();
  const replies = worker.init(empty4x4());
  assert.deepEqual(replies.at(-1), { type: 'result', result: true });
});

await runTest('a call sends the solver state, then its result', () => {
  const worker = makeWorker();
  worker.init(empty4x4());
  const replies = worker.send('nthSolution', 0);

  assert.deepEqual(replies.map(m => m.type), ['state', 'result']);
  assert.equal(replies[0].state.counters.solutions, 1);
  assert.equal(replies[1].result.length, 16);
});

await runTest('progress states are sent while the call runs', () => {
  const worker = makeWorker();
  worker.init(empty4x4(), 1);
  const replies = worker.send('countSolutions');

  assert.ok(replies.length > 2, 'progress states precede the final state');
  assert.ok(replies.slice(0, -1).every(m => m.type === 'state'));
  assert.deepEqual(replies.at(-1), { type: 'result', result: 288 });
});

await runTestCases('reporting frequency preserves final worker results and stats', [
  ['count', 'countSolutions'],
  ['estimate', 'estimatedCountSolutions'],
  ['possibilities', 'solveAllPossibilities', { candidateSupportThreshold: 2 }],
  ['solutions', 'nthSolution', 2],
  ['steps', 'nthStep', [5, new Map()]],
  ['layout', 'validateLayout'],
], (method, payload) => {
  const run = (frequency) => {
    const worker = makeWorker();
    const constraint = empty4x4();
    constraint.constraints.push(new SudokuConstraint.Given('R1C1', 1));
    worker.init(constraint, frequency);
    const replies = worker.send(method, payload);
    assert.equal(replies.at(-1).type, 'result');
    assert.equal(replies.at(-2).type, 'state', 'the worker must send final stats before the result');
    const state = replies.at(-2).state;
    return {
      result: replies.at(-1).result,
      counters: state.counters,
      estimate: state.estimate,
      done: state.done,
      updates: replies.filter(m => m.type === 'state').length,
    };
  };

  const { updates: frequentUpdates, ...frequent } = run(1);
  const { updates: sparseUpdates, ...sparse } = run(25);
  assert.ok(frequentUpdates > sparseUpdates, 'periodic stats must still arrive during search');
  assert.deepEqual(sparse, frequent);
});

await runTest('an error is sent as an exception with its name, message and stack', () => {
  const worker = makeWorker();
  // A jigsaw piece of the wrong size fails to build.
  const replies = worker.init(new SudokuConstraint.Jigsaw('R1C1', 'R1C2'));

  assert.equal(replies.length, 1);
  const [reply] = replies;
  assert.equal(reply.type, 'exception');
  assert.equal(reply.method, 'init');
  assert.equal(reply.error.name, 'InvalidConstraintError');
  assert.equal(typeof reply.error.message, 'string');
  assert.equal(typeof reply.error.stack, 'string');
});

await runTest('an unknown method is sent as an exception', () => {
  const worker = makeWorker();
  const [reply] = worker.send('noSuchMethod');
  assert.equal(reply.type, 'exception');
  assert.match(reply.error.message, /Unknown method noSuchMethod/);
});

await runTest('minimal definitions preserve compound-rule counts, candidates and step output', () => {
  const C = SudokuConstraint;
  const geometry = empty4x4().getGeometry();
  const target = C.Replicate.encodeTargetCells(['R1C1', 'R2C1'], 'R1C1', geometry);
  const constraint = new C.Container([
    new C.Shape('4x4'),
    new C.Or([
      new C.And([new C.Given('R1C1', 1, 2), new C.Given('R1C1', 2, 3)]),
      new C.Given('R1C1', 1),
    ]),
    new C.Replicate([new C.Thermo('R1C1', 'R1C2')], target, 'R1C1'),
    new C.EqualSum(['R1C1', 'R1C2'], ['R2C1', 'R2C2']),
    new C.Regex('[12]', 'R1C1'),
  ]);
  const run = (definition, method, payload) => {
    const worker = makeWorker();
    const replies = worker.init(definition, 2);
    assert.equal(replies.at(-1).type, 'result');
    const output = worker.send(method, payload);
    assert.equal(output.at(-1).type, 'result');
    return {
      result: output.at(-1).result,
      states: output.filter(m => m.type === 'state').map(m => ({
        counters: m.state.counters, done: m.state.done, extra: m.state.extra,
      })),
    };
  };
  for (const [method, payload] of [
    ['countSolutions'], ['solveAllPossibilities', { candidateSupportThreshold: 3 }],
    ['nthStep', [3, new Map()]],
  ]) {
    const full = run(constraint, method, payload);
    const minimal = run(constraint.toWorkerData(), method, payload);
    assert.deepEqual(minimal, full);
    if (method === 'countSolutions') assert.ok(full.result > 0 && full.result < 288);
  }
});

await runTest('minimal definitions preserve worker errors and allow subsequent valid initialization', () => {
  const worker = makeWorker();
  const constraint = new SudokuConstraint.Jigsaw('R1C1', 'R1C2');
  const full = worker.init(constraint)[0];
  const minimal = worker.init(constraint.toWorkerData())[0];
  for (const key of ['type', 'method']) assert.equal(minimal[key], full[key]);
  for (const key of ['name', 'message']) assert.equal(minimal.error[key], full.error[key]);
  assert.equal(worker.init(empty4x4().toWorkerData()).at(-1).type, 'result');
  assert.equal(worker.send('countSolutions').at(-1).result, 288);
});

await runTest('createWorkerMessageHandler supports custom buildSolver injection', () => {
  const calls = [];
  const fakeSolver = {
    state: () => ({ timeMs: 7, done: true, counters: { solutions: 42 } }),
    debugState: () => null,
    setProgressCallback: (cb, freq) => calls.push(['progress', typeof cb, freq]),
    countSolutions: (limit) => { calls.push(['count', limit]); return 42; },
  };
  const worker = makeWorker((constraint, debugOptions) => {
    calls.push(['build', constraint.type, debugOptions]);
    return fakeSolver;
  });
  assert.deepEqual(worker.init(empty4x4(), 5, { logLevel: 1 }).at(-1), { type: 'result', result: true });
  const replies = worker.send('countSolutions', 10);
  assert.deepEqual(replies.map(m => m.type), ['state', 'result']);
  assert.equal(replies[1].result, 42);
  assert.deepEqual(calls, [
    ['build', 'Container', { logLevel: 1 }],
    ['progress', 'function', 5],
    ['count', 10],
  ]);
});

await runTest('debugCount and debugSet forward to solver debugLogger and emit debug messages', () => {
  const worker = makeWorker();
  worker.init(empty4x4());
  worker.handler.debugCount('hits', 2);
  worker.handler.debugSet('tag', 9);
  const replies = worker.send('nthSolution', 0);
  const debugMsg = replies.find(m => m.type === 'debug');
  assert.ok(debugMsg, 'expected debug message when counters are set');
  assert.equal(debugMsg.data.counters.get('hits'), 2);
  assert.equal(debugMsg.data.counters.get('tag'), 9);
  assert.equal(typeof debugMsg.data.timeMs, 'number');
});

logSuiteComplete('solver_worker');
