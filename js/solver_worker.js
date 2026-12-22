const isWorkerScope = typeof WorkerGlobalScope !== 'undefined' && self instanceof WorkerGlobalScope;

let resolveWorkerLoaded;
let workerHandler;
let startInitWorker = 0;

if (isWorkerScope) {
  // Set up onmessage handler now so that it can be called immediately (before the
  // worker is fully loaded), but ensure it waits for the worker to load before
  // doing anything else.
  const workerLoadedPromise = new Promise(resolve => {
    resolveWorkerLoaded = resolve;
  });
  self.onmessage = async (msg) => {
    await workerLoadedPromise;
    workerHandler.handleMessage(msg);
  };

  startInitWorker = performance.now();

  self.VERSION_PARAM = self.location.search;
  if (!self.VERSION_PARAM.endsWith('&sync')) {
    // Preload all required modules asynchronously, unless we've been told
    // otherwise via the &sync parameter.
    import('./util.js' + self.VERSION_PARAM);
    import('./solver/lookup_tables.js' + self.VERSION_PARAM);
    import('./solver/handlers.js' + self.VERSION_PARAM);
    import('./solver/engine.js' + self.VERSION_PARAM);
    import('./solver/optimizer.js' + self.VERSION_PARAM);
    import('./solver/candidate_selector.js' + self.VERSION_PARAM);
    import('./solver/chaos_handler.js' + self.VERSION_PARAM);
    import('./solver/connected_handler.js' + self.VERSION_PARAM);
    import('./solver/sum_handler.js' + self.VERSION_PARAM);
    import('./solver/nfa_handler.js' + self.VERSION_PARAM);
    import('./cell_geometry.js' + self.VERSION_PARAM);
    import('./sudoku_constraint.js' + self.VERSION_PARAM);
  }
}

const { SudokuBuilder } = await import('./solver/sudoku_builder.js' + self.VERSION_PARAM);
const { Timer } = await import('./util.js' + self.VERSION_PARAM);

export const createWorkerMessageHandler = (
  postMessage,
  buildSolver = (constraint, debugOptions) => SudokuBuilder.build(constraint, debugOptions),
) => {
  let workerSolver = null;
  let workerSolverSetUpTime = 0;

  const sendState = (extraState) => {
    const state = workerSolver.state();
    state.extra = extraState;
    state.puzzleSetupTime = workerSolverSetUpTime;
    postMessage({
      type: 'state',
      state: state,
    });
    const debugState = workerSolver.debugState();
    if (debugState && Object.keys(debugState).length) {
      debugState.timeMs = state.timeMs;
      postMessage({
        type: 'debug',
        data: debugState,
      });
    }
  };

  const handleMethod = (method, payload) => {
    switch (method) {
      case 'init': {
        const timer = new Timer();
        timer.runTimed(() => {
          const constraint = SudokuBuilder.resolveConstraint(payload.constraint);
          workerSolver = buildSolver(constraint, payload.debugOptions);
        });
        workerSolverSetUpTime = timer.elapsedMs();

        if (payload.logUpdateFrequency) {
          workerSolver.setProgressCallback(sendState, payload.logUpdateFrequency);
        }

        return true;
      }

      case 'solveAllPossibilities':
        return workerSolver.solveAllPossibilities(payload.candidateSupportThreshold);

      case 'validateLayout':
        return workerSolver.validateLayout();

      case 'nthSolution':
        return workerSolver.nthSolution(payload);

      case 'nthStep':
        return workerSolver.nthStep(...payload);

      case 'countSolutions':
        return workerSolver.countSolutions(payload);

      case 'estimatedCountSolutions':
        return workerSolver.estimatedCountSolutions();
    }
    throw new Error(`Unknown method ${method}`);
  };

  const handleMessage = (msg) => {
    try {
      const result = handleMethod(msg.data.method, msg.data.payload);
      sendState();
      postMessage({
        type: 'result',
        result: result,
      });
    } catch (e) {
      const error = (e instanceof Error)
        ? { name: e.name, message: e.message, stack: e.stack }
        : { name: 'Error', message: String(e), stack: null };
      postMessage({
        type: 'exception',
        method: msg?.data?.method,
        error,
      });
    }
  };

  const debugCount = (key, value) => {
    workerSolver?.debugLogger()?.incCounter(key, value);
  };

  const debugSet = (key, value) => {
    workerSolver?.debugLogger()?.setCounter(key, value);
  };

  return { handleMessage, debugCount, debugSet };
};

if (isWorkerScope) {
  workerHandler = createWorkerMessageHandler((msg) => self.postMessage(msg));

  globalThis.debugCount = workerHandler.debugCount;
  globalThis.debugSet = workerHandler.debugSet;

  const endInitWorker = performance.now();
  const workerSetupMs = Math.ceil(endInitWorker - startInitWorker);

  console.log(`Worker initialized in ${Math.ceil(workerSetupMs)}ms`);

  // Resolve the promise to indicate the worker is fully loaded.
  resolveWorkerLoaded();
}
