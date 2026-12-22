// SolverRunner - Decoupled solver execution and mode handling.
//
// This module provides a DOM-independent way to run the solver with
// different modes (all-possibilities, step-by-step, count, etc.)

class AbortedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AbortedError';
  }
}

// Session management for abort control.
class SolverSession {
  constructor() {
    this._abortController = new AbortController();
    this._solver = null;
    // Number of result fetches in flight for this session.
    this.fetchesInFlight = 0;
  }

  isAborted() {
    return this._abortController.signal.aborted;
  }

  getAbortSignal() {
    return this._abortController.signal;
  }

  terminate() {
    this._abortController.abort();
    this._solver?.terminate();
  }

  getSolver() {
    if (this.isAborted()) return null;
    return this._solver;
  }

  setSolver(solver) {
    if (this._solver !== null) {
      throw new Error('Solver already set for session');
    }
    this._solver = solver;
    if (this.isAborted()) {
      solver.terminate();
    }
  }
}

// Base class for mode handlers.
class ModeHandler {
  static NAME = '';
  static DESCRIPTION = '';

  ITERATION_CONTROLS = false;
  ALLOW_DOWNLOAD = false;
  ALLOW_STEP_GUIDES = false;

  constructor() {
    this._solver = null;
    this._solutions = [];
    this._done = false;
    this._listener = () => { };
    // Default rethrows so an unwired handler fails loudly; the runner wires it.
    this._errorListener = (e) => { throw e; };
  }

  async run(solver) {
    this._solver = solver;
  }

  setDone() {
    this._done = true;
    this._listener();
  }

  add() {
    this._listener();
  }

  isDone() {
    return this._done;
  }

  solutionCount() {
    return this._solutions.length;
  }

  maxIndex() {
    return Math.max(0, this.solutionCount() - 1);
  }

  async get(i) {
    const count = this.solutionCount();
    if (count === 0) return {};

    let description = `Solution ${i + 1}`;
    if (count === 1 && this.isDone()) description = 'Unique solution';
    return {
      solution: this._solutions[i],
      description: description,
    }
  }

  solutions() {
    return Array.from(this._solutions);
  }

  setUpdateListener(fn) {
    this._listener = fn;
  }

  setErrorListener(fn) {
    this._errorListener = fn;
  }

  // Returns true if the threshold change was handled, false if re-solve needed.
  setCandidateSupportThreshold(candidateSupportThreshold) {
    // Return true by default since most modes are unaffected and should
    // *not* trigger a re-solve.
    return true;
  }

}

class AllPossibilitiesModeHandler extends ModeHandler {
  static NAME = 'all-possibilities';
  static DESCRIPTION =
    `Show all values which are present in any valid solution.
     Values are colored by how many solutions they are in.`;

  ITERATION_CONTROLS = true;
  ALLOW_DOWNLOAD = true;

  constructor(candidateSupportThreshold) {
    super();
    this._pencilmarks = [];
    this._solverThreshold = candidateSupportThreshold || 1;
    this._displayThreshold = this._solverThreshold;
    this._counts = [];
  }

  setCandidateSupportThreshold(candidateSupportThreshold) {
    if (candidateSupportThreshold <= this._solverThreshold) {
      this._displayThreshold = candidateSupportThreshold;
      this._listener();
      return true;
    }
    return false;
  }

  async run(solver) {
    await super.run(solver);
    await this._solver.solveAllPossibilities(this._solverThreshold);
  }

  maxIndex() {
    const c = this.solutionCount();
    // If we have a unique solution, we show it at index 0.
    // Otherwise, index 0 is the summary, and solutions are at indices 1..c.
    return (this.isDone() && c === 1) ? 0 : c;
  }

  setDone() {
    for (let i = 0; i < this._pencilmarks.length; i++) {
      if (this._pencilmarks[i].size === 1) {
        this._pencilmarks[i] = this._pencilmarks[i].values().next().value;
      }
    }
    super.setDone();
  }

  add(...solutions) {
    this._solutions.push(...solutions);

    if (this._pencilmarks.length === 0) {
      this._pencilmarks = Array.from(solutions[0]).map(() => new Set());
      const numCells = solutions[0].length;
      this._counts = Array.from({ length: numCells }, () => []);
    }

    for (const solution of solutions) {
      for (let i = 0; i < solution.length; i++) {
        const value = solution[i];
        this._pencilmarks[i].add(value);
        this._counts[i][value] = (this._counts[i][value] ?? 0) + 1;
      }
    }

    super.add(...solutions);
  }

  async get(i) {
    // If we have a unique solution, we want to show it at index 0.
    // This overrides the default behavior where index 0 is the summary.
    if (this.isDone() && this.solutionCount() === 1) {
      return {
        solution: this._solutions[0],
        description: 'Unique solution',
      };
    }
    // Index 0 is the summary view (pencilmarks).
    if (i === 0) return {
      solution: this._pencilmarks,
      description: 'All possibilities',
      counts: this._counts,
      candidateSupportThreshold: this._displayThreshold,
    }
    return super.get(i - 1);
  }
}

class AllSolutionsModeHandler extends ModeHandler {
  static NAME = 'solutions';
  static DESCRIPTION = 'View each solution.';

  ITERATION_CONTROLS = true;
  ALLOW_DOWNLOAD = true;

  constructor() {
    super();
    this._pending = null;
    this._targetCount = 2;
  }

  async run(solver) {
    await super.run(solver);
    await this._fetchSolutions();
  }

  add(...solutions) {
    this._solutions.push(...solutions);
    super.add(...solutions);
  }

  async _fetchSolutions() {
    while (!this.isDone()) {
      // We are already waiting for results.
      if (this._pending) return;
      // If we've already reached the target count then return.
      if (this.solutionCount() >= this._targetCount) return;

      this._pending = this._solver.nthSolution(this.solutionCount());
      const solution = await this._pending;
      this._pending = null;

      if (solution) {
        this.add(solution);
      } else {
        this.setDone();
      }
    }
  }

  async get(i) {
    // Ensure we have at least one past the solution being asked for.
    this._targetCount = i + 2;
    // Detached prefetch, so route its errors instead of letting them reject.
    this._fetchSolutions().catch((e) => this._errorListener(e));

    return super.get(i);
  }
}

class StepByStepModeHandler extends ModeHandler {
  static NAME = 'step-by-step';
  static DESCRIPTION = `
      Step through the solving process, stopping at each guess.
      Alt-click on a cell to force the solver to resolve it next.`;

  ITERATION_CONTROLS = true;
  ALLOW_STEP_GUIDES = true;

  constructor() {
    super();
    this._pending = null;
    this._numSteps = 0;
    this._stepGuides = new Map();
    this._currentDepth = -1;
  }

  // No-op: notifying the listener here would refresh while a step is in flight.
  setDone() { }

  async run(solver) {
    await super.run(solver);
  }

  maxIndex() {
    return this._numSteps;
  }

  handleAltClick(step, cell) {
    this._addStepGuideCell(step, cell);
    this._listener();
  }

  handleValueSelect(step, value) {
    this._addStepGuideValue(step, value);
    this._listener();
  }

  _invalidateStepGuides(minStep) {
    for (const [s,] of this._stepGuides) {
      if (s >= minStep) this._stepGuides.delete(s);
    }
    this._done = false;
  }

  _addStepGuideCell(step, cell) {
    // Invalidate step guides, including the current step.
    // We don't want the current value to remain.
    this._invalidateStepGuides(step);
    this._stepGuides.set(
      step, {
      cell: cell,
      depth: this._currentDepth,
    });
  }

  _addStepGuideValue(step, value) {
    // Invalid step guides which come after this step.
    // We still want to keep any cell guides on this step.
    this._invalidateStepGuides(step + 1);
    if (!this._stepGuides.has(step)) {
      this._stepGuides.set(step, {});
    }
    // Don't overwrite cell guide if present.
    const guide = this._stepGuides.get(step);
    guide.value = value;
    guide.depth = this._currentDepth;
  }

  _handleStep(i, result) {
    if (result === null) {
      this._numSteps = i;
      this._done = true;
      return {
        description: `Step ${i} [Done]`,
        diff: [],
        solution: null,
        // Structured data instead of DOM element
        statusData: null,
        highlightCells: [],
      };
    }

    const statusData = {
      values: result.values || [],
      isSolution: result.isSolution,
      hasConflict: result.hasConflict,
    };

    // Update numSteps if we have a new max.
    if (i + 1 > this._numSteps) {
      this._numSteps = i + 1;
    }
    this._currentDepth = result.branchCells.length - 1;
    return {
      solution: result.pencilmarks,
      diff: result.diffPencilmarks || [],
      statusData: statusData,
      description: `Step ${i}`,
      highlightCells: result.guessCell ? [result.guessCell] : [],
      branchCells: new Set(result.branchCells),
    }
  }

  async get(i) {
    this._pending = this._solver.nthStep(i, this._stepGuides);
    const result = await this._pending;
    this._pending = null;
    return this._handleStep(i, result);
  }
}

class CountSolutionsModeHandler extends ModeHandler {
  static NAME = 'count-solutions';
  static DESCRIPTION =
    `Count the total number of solutions by iterating over all solutions.`;

  add(...solutions) {
    this._solutions = [solutions.pop()];
    super.add(...solutions);
  }

  async run(solver) {
    await super.run(solver);
    await this._solver.countSolutions();
  }

  async get(i) {
    if (this._solutions.length === 0) return {};
    return {
      solution: this._solutions[0],
      description: 'Sample solution',
    }
  }
}

class ValidateLayoutModeHandler extends ModeHandler {
  static NAME = 'validate-layout';
  static DESCRIPTION = `Check if there are any possible solutions given the
      current layout constraints, especially jigsaw pieces.
      Non-layout constraints are ignored (including givens).`;

  constructor() {
    super();
    this._result = null;
  }

  async run(solver) {
    await super.run(solver);
    this._result = await this._solver.validateLayout();
    this._listener();
    return this._result;
  }

  async get(i) {
    if (!this._done) return {};
    return {
      solution: this._result,
      description: this._result
        ? 'Valid layout [Sample solution]'
        : 'Invalid layout'
    };
  }
}

class EstimatedCountSolutionsModeHandler extends ModeHandler {
  static NAME = 'estimate-solutions';
  static DESCRIPTION =
    'Estimate the total number of solutions using monte carlo sampling.';

  add(...solutions) {
    this._solutions = [solutions.pop()];
    super.add(...solutions);
  }

  async run(solver) {
    await super.run(solver);
    await this._solver.estimatedCountSolutions();
  }

  async get(i) {
    if (this._solutions.length === 0) return {};
    return {
      solution: this._solutions[0],
      description: 'Sample solution',
    }
  }
}

// Registry of available modes.
export const Modes = {
  ALL_POSSIBILITIES: AllPossibilitiesModeHandler,
  SOLUTIONS: AllSolutionsModeHandler,
  COUNT_SOLUTIONS: CountSolutionsModeHandler,
  ESTIMATE_SOLUTIONS: EstimatedCountSolutionsModeHandler,
  STEP_BY_STEP: StepByStepModeHandler,
  VALIDATE_LAYOUT: ValidateLayoutModeHandler,
};

export const DEFAULT_MODE = AllPossibilitiesModeHandler.NAME;

// Get handler class by mode name.
export function getHandlerClass(modeName) {
  for (const handler of Object.values(Modes)) {
    if (handler.NAME === modeName) return handler;
  }
  return null;
}

// Get description for a mode.
export function getModeDescription(modeName) {
  return getHandlerClass(modeName)?.DESCRIPTION;
}

/**
 * SolverRunner - DOM-independent solver execution manager.
 *
 * Manages solver lifecycle, mode handling, and iteration state.
 * Uses callbacks to communicate state changes to the UI layer.
 */
export class SolverRunner {
  constructor(options = {}) {
    this._stateHandler = options.stateHandler || (() => { });
    this._statusHandler = options.statusHandler || (() => { });
    this._onError = options.onError || ((e) => console.error(e));
    this._onUpdate = options.onUpdate || (() => { });
    this._onIterationChange = options.onIterationChange || (() => { });
    this._onFetchStart = options.onFetchStart || (() => { });

    this._session = null;
    this._handler = null;
    this._isSolving = false;

    // Iteration state
    // _index is the position shown; _requestedIndex the position last fetched.
    this._index = 0;
    this._requestedIndex = 0;
    this._follow = false;
    this._currentResult = null;
  }

  _handleException(e) {
    if (e instanceof AbortedError) return;
    if (e?.name === 'InvalidConstraintError') {
      this._onError('Invalid Constraint: ' + (e?.message ?? String(e)));
    } else {
      this._onError('Internal Solver Error: ' + (e?.toString?.() ?? String(e)));
    }
  }

  // --- Solver state ---

  isSolving() {
    return this._isSolving;
  }

  // Apply a new threshold to the current solve. Returns true if it was handled,
  // false if a re-solve is needed (including when there is no current solve).
  // Later solves take theirs from solve().
  setCandidateSupportThreshold(candidateSupportThreshold) {
    return this._handler?.setCandidateSupportThreshold(
      candidateSupportThreshold) ?? false;
  }

  // --- Solver control ---

  async solve(constraints, options = {}) {
    this.abort();

    const mode = options.mode || DEFAULT_MODE;
    const debugHandler = options.debugHandler || null;

    const session = new SolverSession();
    this._session = session;

    const handlerClass = getHandlerClass(mode);
    if (!handlerClass) {
      this._onError(`Unknown mode: ${mode}`);
      return;
    }

    const handler = new handlerClass(options.candidateSupportThreshold);
    this._handler = handler;

    // Reset iteration state
    this._index = 0;
    this._requestedIndex = 0;
    this._follow = false;
    this._currentResult = null;

    let solver = null;
    try {
      solver = await SolverProxy.makeSolver(
        constraints,
        (state) => {
          if (session.isAborted()) return;
          this._stateHandler(state);
          if (state.extra?.solutions) {
            handler.add(...state.extra.solutions);
          }
          if (state.done) {
            handler.setDone();
          }
        },
        (isSolving, method) => {
          if (session.isAborted()) return;
          this._isSolving = isSolving;
          this._statusHandler(isSolving, method);
        },
        debugHandler,
        session.getAbortSignal()
      );
    } catch (e) {
      if (session.isAborted()) return;
      this._handleException(e);
      this._statusHandler(false, 'terminate');
      return;
    }

    session.setSolver(solver);
    if (session.isAborted()) return;

    // Set up handler update listener
    handler.setUpdateListener(() => this._update());
    handler.setErrorListener((e) => this._handleException(e));

    handler.run(solver).catch((e) => this._handleException(e));

    // Initial update
    this._update();

    return handler;
  }

  abort() {
    this._session?.terminate();
    this._session = null;
    this._handler = null;
    this._currentResult = null;
    this._follow = false;
    if (this._isSolving) {
      this._isSolving = false;
      this._statusHandler(false, 'terminate');
    }
  }

  // --- Iteration control ---
  //
  // Moves and guides start a fetch, so they are ignored while one is in
  // flight. This keeps at most one solver request outstanding. The UI is told
  // when a fetch starts (onFetchStart) and when it finishes
  // (onIterationChange), and disables these controls to match.

  _isFetching() {
    return this._session?.fetchesInFlight > 0;
  }

  next() { this._move(this._index + 1); }
  previous() { this._move(this._index - 1); }
  toStart() { this._move(0); }
  // While following, the index is replaced by the last available one.
  toEnd() { this._move(this._index, true); }

  // Stopping starts no fetch, so it is allowed mid-fetch.
  toggleFollowing() {
    if (!this._follow) {
      this.toEnd();
      return;
    }
    this._follow = false;
    this._notifyIterationChange();
  }

  _move(index, follow = false) {
    if (this._isFetching()) return;
    this._follow = follow;
    this._update(index);
  }

  // --- Step guides ---

  handleAltClick(cellIndex) {
    if (this._isFetching()) return;
    if (!this._handler?.ALLOW_STEP_GUIDES) return;
    if (!this._currentResult?.solution) return;

    // Check if the cell has multiple possibilities (iterable)
    const cellValue = this._currentResult.solution[cellIndex];
    if (!cellValue || typeof cellValue[Symbol.iterator] !== 'function' ||
      typeof cellValue === 'string') {
      return;
    }

    this._handler.handleAltClick(this._index, cellIndex);
  }

  // Select one of the guess values listed for the displayed step.
  selectValue(value) {
    if (this._isFetching()) return;
    if (!this._handler?.ALLOW_STEP_GUIDES) return;
    this._handler.handleValueSelect(this._index, value);
  }

  // --- Internal ---

  // Show the result at index. By default, refresh the position last requested,
  // which may still be in flight.
  _update(index = this._requestedIndex) {
    this._uncheckUpdate(index).catch((e) => { this._handleException(e); });
  }

  async _uncheckUpdate(index) {
    const handler = this._handler;
    const session = this._session;

    if (!handler || !session || session.isAborted()) return;

    // Update index based on mode and bounds
    if (this._follow) {
      index = handler.maxIndex();
    } else {
      index = Math.max(0, Math.min(index, handler.maxIndex()));
    }

    // Fetch and show the result. Report the fetch starting and finishing
    // (whether it succeeded or failed).
    this._requestedIndex = index;
    session.fetchesInFlight++;
    if (handler.ITERATION_CONTROLS) this._onFetchStart(this._follow);
    try {
      const result = await handler.get(index);
      if (session.isAborted()) return;
      this._index = index;
      this._currentResult = result || null;
      this._onUpdate(this._currentResult);
      if (this._follow && index >= handler.maxIndex() && handler.isDone()) {
        this._follow = false;
      }
    } catch (e) {
      this._requestedIndex = this._index;
      throw e;
    } finally {
      session.fetchesInFlight--;
      this._notifyIterationChange();
    }

    // Continue following if needed
    if (this._follow && this._index < handler.maxIndex() && !session.isAborted()) {
      this._update();
    }
  }

  // Report the displayed position, and whether a fetch is in flight.
  _notifyIterationChange() {
    const handler = this._handler;
    if (!handler?.ITERATION_CONTROLS) return;

    const index = this._index;
    const result = this._currentResult;
    this._onIterationChange({
      index: index,
      maxIndex: handler.maxIndex(),
      isAtStart: index === 0,
      isAtEnd: index >= handler.maxIndex(),
      fetching: this._isFetching(),
      following: this._follow,
      description: result?.description || '',
      statusData: result?.statusData || null,
    });
  }
}

/**
 * SolverProxy - Manages communication with the solver web worker.
 */
export class SolverProxy {
  // Ask for a state update every 2**13 iterations.
  // NOTE: Using a non-power of 10 makes the display look faster :)
  static LOG_UPDATE_FREQUENCY = 13;

  static _unusedWorkers = [];
  static _workerFactory = () => new Worker(
    'js/solver_worker.js' + self.VERSION_PARAM, { type: 'module' });

  static setWorkerFactory(factory) {
    const previous = this._workerFactory;
    this._workerFactory = factory;
    return previous;
  }

  static async makeSolver(constraints, stateHandler, statusHandler, debugHandler, abortSignal = null) {
    // Ensure any pending terminations are enacted.
    await new Promise(r => setTimeout(r, 0));
    const debugCallback = debugHandler?.getCallback();
    const debugOptions = debugHandler?.getOptions();
    if (abortSignal?.aborted) throw new AbortedError('Aborted solver initialization');

    if (!this._unusedWorkers.length) {
      const worker = this._workerFactory();
      this._unusedWorkers.push(worker);
    }
    const worker = this._unusedWorkers.pop();
    worker.release = () => this._unusedWorkers.push(worker);

    const solverProxy = new SolverProxy(
      worker, stateHandler, statusHandler,
      debugCallback);
    // During init the session has no proxy yet; its signal owns cancellation.
    const onAbort = () => solverProxy.terminate();
    abortSignal?.addEventListener('abort', onAbort, { once: true });
    try {
      await solverProxy.init(
        constraints, this.LOG_UPDATE_FREQUENCY,
        debugOptions);
    } catch (error) {
      solverProxy.terminate();
      if (abortSignal?.aborted) throw new AbortedError('Aborted solver initialization');
      throw error;
    } finally {
      abortSignal?.removeEventListener('abort', onAbort);
    }
    return solverProxy;
  }

  constructor(worker, stateHandler, statusHandler, debugHandler) {
    if (!worker) {
      throw new Error('Must provide worker');
    }

    this._worker = worker;
    this._messageHandler = (msg) => this._handleMessage(msg);
    this._worker.addEventListener('message', this._messageHandler);
    this._waiting = null;

    this._initialized = false;
    this._stateHandler = stateHandler || (() => null);
    this._debugHandler = debugHandler || (() => null);
    this._statusHandler = statusHandler || (() => null);
  }

  async solveAllPossibilities(candidateSupportThreshold) {
    return this._callWorker('solveAllPossibilities', { candidateSupportThreshold });
  }

  async validateLayout() {
    return this._callWorker('validateLayout');
  }

  async nthSolution(n) {
    return this._callWorker('nthSolution', n);
  }

  async nthStep(n, stepGuides) {
    return this._callWorker('nthStep', [n, stepGuides]);
  }

  async countSolutions(limit) {
    return this._callWorker('countSolutions', limit);
  }

  async estimatedCountSolutions() {
    return this._callWorker('estimatedCountSolutions');
  }

  _handleMessage(response) {
    // Solver has been terminated.
    if (!this._worker) return;

    let data = response.data;

    switch (data.type) {
      case 'result':
        this._waiting.resolve(data.result);
        this._statusHandler(false, this._waiting.method);
        this._waiting = null;
        break;
      case 'exception':
        {
          // Worker exceptions are serialized as a plain object { name, message, stack }.
          // Keep this intentionally minimal.
          const message = data.error?.message ?? String(data.error);
          const err = new Error(message);
          if (data.error?.name) err.name = data.error.name;
          if (data.error?.stack) err.stack = data.error.stack;
          err.workerMethod = data.method ?? this._waiting.method;
          this._waiting.reject(err);
        }

        this._statusHandler(false, this._waiting.method);
        this._waiting = null;
        break;
      case 'state':
        this._stateHandler(data.state);
        break;
      case 'debug':
        this._debugHandler(data.data, data.counters);
        break;
    }
  }

  _callWorker(method, payload) {
    if (!this._initialized) {
      throw new Error('SolverProxy not initialized.');
    }
    if (!this._worker) {
      throw new Error('SolverProxy has been terminated.');
    }
    if (this._waiting) {
      throw new Error(`Can't call worker while a method is in progress. (${this._waiting.method})`);
    }

    this._statusHandler(true, method);

    let promise = new Promise((resolve, reject) => {
      this._waiting = {
        method: method,
        payload: payload,
        resolve: resolve,
        reject: reject,
      }
    });

    try {
      this._worker.postMessage({
        method: method,
        payload: payload,
      });
    } catch (error) {
      this._waiting.reject(error);
      this._waiting = null;
      this._statusHandler(false, method);
    }

    return promise;
  }

  async init(constraint, logUpdateFrequency, debugOptions) {
    this._initialized = true;
    await this._callWorker(
      'init',
      { constraint: constraint.toWorkerData(), logUpdateFrequency, debugOptions });
  }

  terminate() {
    if (!this._worker) return;
    const worker = this._worker;
    this._worker = null;

    worker.removeEventListener('message', this._messageHandler);
    // If we are waiting, we have to kill it because we don't know how long
    // we'll be waiting. Otherwise we can just release it to be reused.
    if (this._waiting) {
      worker.terminate();
      this._waiting.reject(new AbortedError('Aborted worker running: ' + this._waiting.method));
      this._statusHandler(false, 'terminate');
    } else {
      worker.release();
    }
  }

  isTerminated() {
    return this._worker === null;
  }
}
