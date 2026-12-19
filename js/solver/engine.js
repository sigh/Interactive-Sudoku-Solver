"use strict";

const {
  Timer,
  arraysAreEqual,
  BitSet,
} = await import('../util.js' + self.VERSION_PARAM);
const { LookupTables } = await import('./lookup_tables.js' + self.VERSION_PARAM);
const { SudokuConstraintOptimizer } = await import('./optimizer.js' + self.VERSION_PARAM);
const { CandidateSelector, SamplingCandidateSelector, ConflictScores, SeenCandidateSet } = await import('./candidate_selector.js' + self.VERSION_PARAM);
const HandlerModule = await import('./handlers.js' + self.VERSION_PARAM);

export class SudokuSolver {
  constructor(handlers, geometry, debugOptions) {
    this._debugLogger = new DebugLogger(this, debugOptions);
    this._geometry = geometry;
    this._numSearchCells = geometry.totalCells();

    this._internalSolver = new InternalSolver(
      handlers, geometry, this._debugLogger);

    this._progressExtraStateFn = null;
    this._progressCallback = null;
    this._timer = new Timer();
    this._inSolutionSearch = false;
  }

  geometry() {
    return this._geometry;
  }

  _reset() {
    this._internalSolver.reset();
    this._timer = new Timer();
    this._inSolutionSearch = false;
  }

  setProgressCallback(callback, logFrequency) {
    this._progressCallback = callback || null;
    this._internalSolver.setProgressCallback(
      this._progressCallback && (() => this._sendProgress()),
      logFrequency);
  }

  _sendProgress() {
    if (!this._progressCallback) return;
    this._progressCallback(this._progressExtraStateFn?.() ?? null);
  }

  countSolutions(limit) {
    return this._runCountFn(() => {
      this._internalSolver.run(limit ? { maxSolutions: limit } : null, () => { });
      return this._internalSolver.counters.solutions;
    });
  }

  estimatedCountSolutions(maxSamples, seed) {
    return this._runCountFn(() => {
      return this._internalSolver.estimatedCountSolutions(maxSamples, seed);
    });
  }

  _runCountFn(countFn) {
    this._reset();

    // Add a sample solution to the state updates, but only if a different
    // solution is ready.
    this._internalSolver.unsetSampleSolution();
    this._progressExtraStateFn = () => {
      const sampleSolution = this._internalSolver.getSampleSolution();
      if (!sampleSolution) return null;
      const solution = SudokuSolverUtil.gridToSolution(
        sampleSolution.subarray(0, this._numSearchCells), this._geometry.valueOffset);
      this._internalSolver.unsetSampleSolution();
      return { solutions: [solution] };
    };

    try {
      let result = 0;
      this._timer.runTimed(() => {
        result = countFn();
      });

      // Send progress one last time to ensure the last solution is sent.
      this._sendProgress();
      return result;
    } finally {
      this._progressExtraStateFn = null;
    }
  }

  nthSolution(n) {
    if (!(n >= 0)) return null;
    n++;  // Convert to 1-indexed target.

    // Restart if going backwards or switching from another solver mode.
    const internal = this._internalSolver;
    if ((!this._inSolutionSearch && internal.state !== InternalSolver.STATE_UNSTARTED) ||
      n <= internal.counters.solutions) {
      this._reset();
    }
    this._inSolutionSearch = false;

    let grid = null;
    this._timer.runTimed(() => {
      if (internal.state !== InternalSolver.STATE_EXHAUSTED) {
        internal.run({ maxSolutions: n }, (g) => { grid = g; });
      }
    });
    this._inSolutionSearch = true;

    if (!grid || internal.counters.solutions < n) return null;
    return SudokuSolverUtil.gridToSolution(
      grid.subarray(0, this._numSearchCells), this._geometry.valueOffset);
  }

  nthStep(n, stepGuides) {
    n++;  // Convert to 1-indexed target.

    // Copy the guides, converting user-visible values to solver values.
    const offset = this._geometry.valueOffset;
    const guides = new Map();
    for (const [k, guide] of stepGuides) {
      const g = { ...guide };
      if (Number.isInteger(g.value)) g.value -= offset;
      guides.set(k, g);
    }

    // Continue the paused run if moving forward with the same guides,
    // otherwise run from scratch.
    if (!this._internalSolver.canContinueSteps(n, guides)) this._reset();

    const prevEnableStepLogs = this._debugLogger.enableStepLogs;
    this._debugLogger.enableStepLogs = false;
    if (this._debugLogger.enableLogs) {
      this._debugLogger.log({
        loc: 'nthStep',
        msg: 'Step ' + (n - 1),
        important: true,
      });
    }

    let result = null;
    try {
      this._timer.runTimed(() => {
        this._internalSolver.run(
          { step: { n, stepGuides: guides, onStep: (r) => { result = r; } } },
          () => { });
      });
    } finally {
      this._debugLogger.enableStepLogs = prevEnableStepLogs;
    }
    if (!result) return null;

    const pencilmarks = SudokuSolverUtil.makePencilmarks(
      result.grid.subarray(0, this._numSearchCells), offset);

    const returnValue = {
      pencilmarks: pencilmarks,
      branchCells: result.cellOrder.slice(0, result.guessDepth + 1),
      isSolution: result.isSolution,
      hasConflict: result.hasConflict,
    };

    if (result.guessDepth !== -1) {
      // The guess cell is the last item in branchCells.
      const guessCellIndex = result.cellOrder[result.guessDepth];
      // The options are the values that existed in the old grid for the guess
      // cell.
      returnValue.values = LookupTables.toOffsetValuesArray(
        result.oldGrid[guessCellIndex], offset);

      returnValue.diffPencilmarks = SudokuSolverUtil.makeDiffPencilmarks(
        result.oldGrid, result.grid, offset);
      returnValue.guessCell = this._geometry.makeCellIdFromIndex(guessCellIndex);
    }

    return returnValue;
  }

  solveAllPossibilities(candidateSupportThreshold) {
    this._reset();

    const solutions = [];

    // Send the current values with the progress update, if there have
    // been any changes.
    this._progressExtraStateFn = () => {
      if (!solutions.length) return null;
      return {
        solutions: solutions.splice(0).map(
          s => SudokuSolverUtil.gridToSolution(s, this._geometry.valueOffset)),
      };
    };

    try {
      let result = null;
      this._timer.runTimed(() => {
        result = this._internalSolver.solveAllPossibilities(
          solutions, candidateSupportThreshold ?? 1);
      });

      // Send progress one last time to ensure all the solutions are sent.
      this._sendProgress();
      return result;
    } finally {
      this._progressExtraStateFn = null;
    }
  }

  validateLayout() {
    this._reset();

    let result = null;
    this._timer.runTimed(() => {
      result = this._internalSolver.validateLayout();
    });

    return result;
  }

  debugState() {
    return this._debugLogger.getDebugState();
  }

  debugLogger() {
    return this._debugLogger;
  }

  state() {
    const counters = { ...this._internalSolver.counters };

    const state = {
      counters: counters,
      timeMs: this._timer.elapsedMs(),
      done: this._internalSolver.state === InternalSolver.STATE_EXHAUSTED,
    };

    if (this._internalSolver.estimationState) {
      state.estimate = { ...this._internalSolver.estimationState };
    }

    return state;
  }

}

export class SudokuSolverUtil {
  static gridToSolution(grid, valueOffset) {
    const solution = new Uint16Array(grid.length);
    for (let i = 0; i < grid.length; i++) {
      const value = grid[i];
      if (value) solution[i] = LookupTables.toOffsetValue(value, valueOffset);
    }
    return solution;
  }

  static makePencilmarks(grid, valueOffset) {
    const pencilmarks = [];
    for (let i = 0; i < grid.length; i++) {
      const v = grid[i];
      pencilmarks.push(v && (v & (v - 1)) === 0
        ? LookupTables.toOffsetValue(v, valueOffset)
        : new Set(LookupTables.toOffsetValuesArray(v, valueOffset)));
    }
    return pencilmarks;
  }

  static makeDiffPencilmarks(oldGrid, newGrid, valueOffset) {
    const pencilmarks = [];
    for (let i = 0; i < oldGrid.length; i++) {
      pencilmarks.push(
        new Set(LookupTables.toOffsetValuesArray(oldGrid[i] & ~newGrid[i], valueOffset)));
    }
    return pencilmarks;
  }
}

class DebugLogger {
  constructor(solver, debugOptions) {
    this._solver = solver;
    const opts = debugOptions || {};
    this._debugOptions = {
      logLevel: Math.max(0, +opts.logLevel || 0),
      enableStepLogs: !!opts.enableStepLogs,
      exportConflictHeatmap: !!opts.exportConflictHeatmap,
      exportStackTrace: !!opts.exportStackTrace,
    };
    this._pendingDebugLogs = [];
    this._adHocCounters = new Map();

    this.logLevel = this._debugOptions.logLevel;
    this.enableLogs = this.logLevel > 0;
    this.enableStepLogs = this.enableLogs && this._debugOptions.enableStepLogs;
    this._hasAnyDebugging = this.enableLogs ||
      this._debugOptions.exportConflictHeatmap ||
      this._debugOptions.exportStackTrace;
  }

  setCounter(name, value) {
    this._hasAnyDebugging = true;
    this._adHocCounters.set(name, value);
  }

  incCounter(name, value = 1) {
    this._hasAnyDebugging = true;
    this._adHocCounters.set(
      name, (this._adHocCounters.get(name) || 0) + value);
  }

  log(data, level) {
    if (!this.enableLogs) {
      // We throw so we catch accidentally unchecked calls to log() because
      // they would hurt performance (even just creating the data object).
      throw new Error('Debug logs are not enabled');
    }

    level ||= 1;
    if (level > this.logLevel) return;

    if (data.cells) data.cells = Uint16Array.from(data.cells);

    this._pendingDebugLogs.push(data);
  }

  cellId(cell) {
    return this._solver.geometry().makeCellIdFromIndex(cell);
  }

  value(mask) {
    return LookupTables.toOffsetValue(mask, this._solver.geometry().valueOffset);
  }

  values(mask) {
    return LookupTables.toOffsetValuesArray(
      mask, this._solver.geometry().valueOffset);
  }

  getDebugState() {
    if (!this._hasAnyDebugging) return null;

    const result = {};
    if (this._pendingDebugLogs.length) {
      result.logs = this._pendingDebugLogs.splice(0);
    }
    if (this._debugOptions.exportConflictHeatmap) {
      result.conflictHeatmap =
        this._solver._internalSolver.getConflictScores().scores.slice();
    }
    if (this._debugOptions.exportStackTrace) {
      result.stackTrace = this._solver._internalSolver.getStackTrace();
    }
    if (this._adHocCounters.size) {
      result.counters = this._adHocCounters;
    }
    return result;
  }
}

class InternalSolver {

  constructor(handlerGen, geometry, debugLogger) {
    this._geometry = geometry;
    this._numSearchCells = geometry.totalCells();
    this._debugLogger = debugLogger;

    this._progress = {
      frequencyMask: -1,
      callback: null,
    };

    this._handlerSet = this._setUpHandlers(Array.from(handlerGen));

    this._seenCandidateSet = new SeenCandidateSet(this._numSearchCells, geometry.numValues);

    this._propagationQueue = new PropagationQueue(this._handlerSet);
    this._candidateSelector = new CandidateSelector(
      geometry, this._numSearchCells, this._handlerSet, debugLogger);

    this._recStack = this._initStack();
    this._sampleSolution = new Uint16Array(this._numSearchCells);
    this._debugValueBuffer = new Uint16Array(this._numSearchCells);
    this._debugGridBuffer = new Uint16Array(this._numSearchCells);

    this.reset();
  }

  _setUpHandlers(handlers) {
    // Sort initial handlers so that the solver performance doesn't
    // depend on the input order.
    // TODO: Do this in a more principled way. Consider doing this
    //       twice - once now and once after the optimizer runs.
    // Read the sort keys out first: handlers of many different classes reach
    // the comparator, making every property load on them megamorphic.
    const keyed = handlers.map((h) => ({
      handler: h,
      numCells: h.cells.length,
      name: h.constructor.name,
      cells: h.cells,
    }));
    keyed.sort((a, b) => {
      // Put the handlers with the least cells first.
      // This just worked out better.
      // Most puzzles don't seem to depend too much on this order, but
      // it makes a 2x difference for some.
      if (a.numCells !== b.numCells) {
        return a.numCells - b.numCells;
      }
      // After this it doesn't matter, as long as it is deterministic.
      // Use locale-independent code-unit order on class names and numeric
      // order on cells. There still might be equal handlers after comparing
      // cells and the handler type, but that is ok.
      if (a.name !== b.name) {
        return a.name < b.name ? -1 : 1;
      }
      const aCells = a.cells;
      const bCells = b.cells;
      for (let i = 0; i < aCells.length; i++) {
        if (aCells[i] !== bCells[i]) return aCells[i] - bCells[i];
      }
      return 0;
    });
    for (let i = 0; i < keyed.length; i++) handlers[i] = keyed[i].handler;

    const handlerSet = new HandlerSet(handlers, this._numSearchCells);

    if (this._debugLogger.logLevel >= 2) {
      for (const h of handlerSet) {
        this._debugLogger.log({
          loc: '_setUpHandlers',
          msg: 'Handler: ' + h.constructor.name,
          cells: h.cells,
        }, 2);
      }
    }

    // Create lookups for which cells must have mutually exclusive values.
    const cellExclusions = new CellExclusions(
      handlerSet, this._numSearchCells);

    // Optimize handlers.
    const optimizer = new SudokuConstraintOptimizer(this._debugLogger);
    this._cellPriorities = optimizer.optimize(
      handlerSet, cellExclusions, this._geometry);

    const stateAllocator = new GridStateAllocator(
      this._geometry, this._numSearchCells);

    // Add the exclusion handlers for all search cells.
    for (let i = 0; i < this._numSearchCells; i++) {
      handlerSet.addSingletonHandlers(
        new HandlerModule.UniqueValueExclusion(i));
    }

    // Initialize handlers.
    for (const handler of handlerSet) {
      const initialCells = handler.cells;
      if (!handler.initialize(stateAllocator.mutableGridCells(), cellExclusions, this._geometry, stateAllocator)) {
        if (this._debugLogger.enableLogs) {
          this._debugLogger.log({
            loc: '_setUpHandlers',
            msg: handler.constructor.name + ' returned false',
            cells: handler.cells,
          });
        }

        stateAllocator.invalidateGrid(handler);
      }

      if (initialCells !== handler.cells) {
        handlerSet.updateCells(
          handlerSet.getIndex(handler),
          initialCells,
          handler.cells);
      }
    }

    this._initialGridState = stateAllocator.makeGridState();

    const scratchPool = new ScratchPool();
    for (const handler of handlerSet) {
      handler.postInitialize(this._initialGridState, scratchPool);
    }

    return handlerSet;
  }

  reset() {
    this._stepState = null;
    this._currentRecFrame = null;
    this.estimationState = null;
    this.counters = {
      valuesTried: 0,
      nodesSearched: 0,
      backtracks: 0,
      guesses: 0,
      solutions: 0,
      constraintsProcessed: 0,
      progressRatio: 0,
      progressRatioPrev: 0,
      branchesIgnored: 0,
    };

    // _conflictScores are initialized to the cell priorities so that
    // the initial part of the search is still able to prioritize cells
    // which may lead to a conflict.
    this._conflictScores = new ConflictScores(
      this._cellPriorities,
      this._geometry.numValues);
    this._seenCandidateSet.reset();

    // Setup sample solution in a set state, so that by default we don't
    // populate it.
    this._sampleSolution[0] = 1;

    this._resetRun();
  }

  _resetRun() {
    // Preserve conflict scores between runs (since this is currently only
    // used internally).
    // Candidate selector must be made aware of the new conflict scores.
    this._stepState = null;
    this._candidateSelector.reset(this._conflictScores);
    this._resumePosition = { recDepth: 0, iterationCounter: 0, selection: null };

    this._state = InternalSolver.STATE_UNSTARTED;
  }

  getStackTrace() {
    const s = this._state;
    if (s === InternalSolver.STATE_UNSTARTED ||
      s === InternalSolver.STATE_EXHAUSTED ||
      !this._currentRecFrame) return null;

    const stackFrame = this._currentRecFrame;
    const cellDepth = stackFrame.cellDepth;
    const values = this._debugValueBuffer.subarray(0, cellDepth);

    const cells = this._candidateSelector.getCellOrder(cellDepth);
    const offset = this._geometry.valueOffset;
    for (let i = 0; i < cellDepth; i++) {
      values[i] = LookupTables.toOffsetValue(stackFrame.gridCells[cells[i]], offset);
    }

    return { cells, values };
  }

  getConflictScores() {
    return this._conflictScores;
  }

  getSampleSolution() {
    return this._sampleSolution[0] ? this._sampleSolution : null;
  }

  unsetSampleSolution() {
    this._sampleSolution[0] = 0;
  }

  _debugEnforceConsistency(loc, gridState, handler, pQueue) {
    const numSearchCells = this._numSearchCells;
    const oldGridCells = this._debugGridBuffer.subarray(0, numSearchCells);
    oldGridCells.set(gridState.subarray(0, numSearchCells));

    const result = handler.enforceConsistency(gridState, pQueue);
    const handlerName = handler.debugName();

    if (!arraysAreEqual(oldGridCells, gridState.subarray(0, numSearchCells))) {
      const diff = {};
      const candidates = new Array(numSearchCells);
      candidates.fill(null);
      for (let i = 0; i < numSearchCells; i++) {
        if (oldGridCells[i] !== gridState[i]) {
          candidates[i] = this._debugLogger.values(
            oldGridCells[i] & ~gridState[i]);
          diff[this._debugLogger.cellId(i)] = candidates[i];
        }
      }

      this._debugLogger.log({
        loc: loc,
        msg: `${handlerName} removed: `,
        args: diff,
        cells: handler.cells,
        candidates: candidates,
      });
    } else if (this._debugLogger.logLevel >= 2) {
      this._debugLogger.log({
        loc: loc,
        msg: `${handlerName} ran`,
        cells: handler.cells,
      }, 2);
    }
    if (!result) {
      this._debugLogger.log({
        loc: loc,
        msg: `${handlerName} returned false`,
        cells: handler.cells,
      });
    }

    return result;
  }

  _enforceConstraints(gridState, pQueue) {
    const counters = this.counters;
    const logSteps = this._debugLogger.enableStepLogs;

    let constraintsProcessed = 0;
    while (!pQueue.isEmpty()) {
      const c = pQueue.takeNext();
      constraintsProcessed++;
      if (logSteps) {
        if (!this._debugEnforceConsistency('_enforceConstraints', gridState, c, pQueue)) {
          counters.constraintsProcessed += constraintsProcessed;
          return false;
        }
      } else {
        if (!c.enforceConsistency(gridState, pQueue)) {
          counters.constraintsProcessed += constraintsProcessed;
          return false;
        }
      }
    }

    counters.constraintsProcessed += constraintsProcessed;
    return true;
  }

  _initStepState(stepMode) {
    this._stepState = {
      stepGuides: stepMode.stepGuides,
      stepTarget: stepMode.n,
      step: 1,
      oldGrid: new Uint16Array(this._numSearchCells),
      pendingGuess: {
        cellDepth: -1,
        guess: 0,
      },
    };
    if (this._debugLogger.enableLogs) {
      this._debugLogger.enableStepLogs = (1 === stepMode.n);
    }
  }

  // Whether a paused step run can continue to step n, instead of restarting.
  canContinueSteps(n, stepGuides) {
    const stepState = this._stepState;
    if (this._state !== InternalSolver.STATE_RESUMABLE || stepState === null ||
      n <= stepState.step) {
      return false;
    }
    const prevGuides = stepState.stepGuides;
    if (stepGuides.size !== prevGuides.size) return false;
    for (const [k, g] of stepGuides) {
      const prev = prevGuides.get(k);
      if (!prev || g.cell !== prev.cell || g.value !== prev.value || g.depth !== prev.depth) {
        return false;
      }
    }
    return true;
  }

  _continueSteps(stepMode) {
    const stepState = this._stepState;
    stepState.stepTarget = stepMode.n;
    // Count the step it paused at, unless that node is about to be re-run.
    if (this._resumePosition.selection === null) this._incStep();
  }

  // Save the loop position, so the next run() continues from it.
  _saveResumePosition(recDepth, iterationCounter, selection = null) {
    this._resumePosition = { recDepth, iterationCounter, selection };
    this._state = InternalSolver.STATE_RESUMABLE;
  }

  _incStep() {
    const step = ++this._stepState.step;
    if (this._debugLogger.enableLogs) {
      this._debugLogger.enableStepLogs = (step === this._stepState.stepTarget);
    }
  }

  _makeStepYieldResult(grid, stepType) {
    return {
      grid: grid,
      oldGrid: this._stepState.oldGrid,
      isSolution: stepType === InternalSolver.STEP_RESULT_SOLUTION,
      cellOrder: this._candidateSelector.getCellOrder(),
      guessDepth: this._stepState.pendingGuess.cellDepth,
      hasConflict: stepType === InternalSolver.STEP_RESULT_CONFLICT,
    };
  }

  _initStack() {
    const numSearchCells = this._numSearchCells;
    const gridStateSize = this._initialGridState.length;

    const stateBuffer = new ArrayBuffer(
      (numSearchCells + 1) * gridStateSize * Uint16Array.BYTES_PER_ELEMENT);

    const recStack = [];
    for (let i = 0; i < numSearchCells + 1; i++) {
      recStack.push({
        cellDepth: 0,
        progressRemaining: 1.0,
        lastConflictCell: -1,
        newNode: true,
        gridState: new Uint16Array(
          stateBuffer,
          i * gridStateSize * Uint16Array.BYTES_PER_ELEMENT,
          gridStateSize),
        // Grid is a subset of state.
        gridCells: new Uint16Array(
          stateBuffer,
          i * gridStateSize * Uint16Array.BYTES_PER_ELEMENT,
          numSearchCells),
      });
    }

    return recStack;
  }

  static STATE_UNSTARTED = 0;
  static STATE_INCOMPLETE = 1;
  static STATE_RESUMABLE = 2;
  static STATE_EXHAUSTED = 3;

  get state() {
    return this._state;
  }

  static STEP_RESULT_GUESS = 0;
  static STEP_RESULT_SOLUTION = 1;
  static STEP_RESULT_CONFLICT = 2;

  // Run the solver.
  //
  // If in STATE_RESUMABLE, continues from the saved position; mode must be
  // { maxSolutions } with maxSolutions exceeding the current solution count,
  // or { step } when paused in a step run.
  // If in STATE_UNSTARTED, starts a fresh search; mode may be null for
  // exhaustive, { maxSolutions }, { maxBacktracks }, or { step } (internal
  // callers may also pass skipInitPropagation when _initialGridState is
  // already propagated).
  // Any other state throws — call reset() first.
  //
  // onSolution(grid) is called for each solution found.
  run(mode, onSolution) {
    if (this._state === InternalSolver.STATE_UNSTARTED) {
      this._initRun(mode);
    } else if (this._state === InternalSolver.STATE_RESUMABLE) {
      if (this._stepState) {
        if (!mode?.step) {
          throw new Error('run() from paused step state requires step mode');
        }
        this._continueSteps(mode.step);
      } else {
        if (mode?.step) {
          throw new Error('run() cannot switch to step mode from a paused non-step search');
        }
        if (!mode?.maxSolutions) {
          throw new Error('run() from resumable state requires maxSolutions');
        }
        if (mode.maxSolutions <= this.counters.solutions) {
          throw new Error(
            `run() maxSolutions (${mode.maxSolutions}) must exceed ` +
            `current solution count (${this.counters.solutions})`);
        }
      }
    } else {
      throw new Error('run() requires STATE_UNSTARTED or STATE_RESUMABLE; call reset() first');
    }

    this._state = InternalSolver.STATE_INCOMPLETE;
    this._runLoop(mode, onSolution);
  }

  _initRun(mode) {
    const counters = this.counters;
    counters.progressRatioPrev += counters.progressRatio;
    counters.progressRatio = 0;

    const recStack = this._recStack;
    const frame0 = recStack[0];
    frame0.gridState.set(this._initialGridState);
    frame0.cellDepth = 0;
    frame0.lastConflictCell = -1;
    frame0.progressRemaining = 1.0;
    frame0.newNode = true;

    if (mode?.step) {
      this._initStepState(mode.step);
    }

    // Enforce constraints for all cells, unless the caller passed a state
    // already propagated from the root (or initialization left an empty cell,
    // which also avoids dispatching uninitialized handlers).
    const valid = mode?.skipInitPropagation
      ? true
      : this._propagateAllCells(frame0.gridState);

    if (this._debugLogger.logLevel >= 2) {
      this._debugLogger.log({ loc: 'run', msg: 'Start run-loop' }, 2);
    }

    counters.nodesSearched++;
    if (valid) {
      this._resumePosition.recDepth = 1;
    } else {
      counters.progressRatio = 1;
      this._resumePosition.recDepth = 0;
    }
  }

  // Run full-grid propagation on gridState, returning false on contradiction
  // or if any search cell already has an empty domain.
  _propagateAllCells(gridState) {
    const numSearchCells = this._numSearchCells;
    const pQueue = this._propagationQueue;
    pQueue.reset(false);
    for (let i = 0; i < numSearchCells; i++) {
      if (gridState[i] === 0) return false;
      pQueue.addForCell(i);
    }
    return this._enforceConstraints(gridState, pQueue);
  }

  // Pure search loop — no initialisation, no state restoration.
  // Reads starting position from this._resumePosition.
  _runLoop(mode, onSolution) {
    const stepState = mode?.step ? this._stepState : null;
    const maxBacktracks = mode?.maxBacktracks ?? 0;
    const maxSolutions = mode?.maxSolutions ?? 0;
    const progressFrequencyMask = this._progress.frequencyMask;
    const recStack = this._recStack;
    const counters = this.counters;
    const seenCandidateSet = this._seenCandidateSet;
    let { recDepth, iterationCounter, selection: resumeSelection } =
      this._resumePosition;

    while (recDepth) {
      let recFrame = recStack[--recDepth];

      const cellDepth = recFrame.cellDepth;
      this._currentRecFrame = recFrame;
      let grid = recFrame.gridCells;
      const isNewNode = recFrame.newNode;
      // When revisiting a parent frame, grid holds the union of all remaining
      // siblings (tried options were already removed). If every remaining
      // candidate is already saturated, skip all remaining siblings at once.
      if (seenCandidateSet.enabledInSolver && !isNewNode &&
          !seenCandidateSet.hasInterestingSolutions(grid)) {
        counters.branchesIgnored += recFrame.progressRemaining;
        continue;
      }

      const { nextDepth, value, count } = resumeSelection ??
        this._candidateSelector.selectNextCandidate(
          cellDepth, recFrame.gridState, stepState, isNewNode);
      resumeSelection = null;
      recFrame.newNode = false;

      if (count === 0) continue;

      if (stepState) {
        // Only stop when we are at a new node with multiple options.
        // If it is not a new node then we just backtracked, so there is
        // nothing interesting to show.
        if (count > 1 && isNewNode) {
          if (stepState.step >= stepState.stepTarget) {
            mode.step.onStep(
              this._makeStepYieldResult(grid, InternalSolver.STEP_RESULT_GUESS));
            recFrame.newNode = true;
            this._saveResumePosition(
              recDepth + 1, iterationCounter, { nextDepth, value, count });
            return;
          }
          this._incStep();
        }
        if (!isNewNode || count !== 1) {
          stepState.oldGrid.set(grid);
          stepState.pendingGuess.cellDepth = cellDepth;
          stepState.pendingGuess.guess = value;
        }
      }

      // Assume the remaining progress is evenly distributed among the value
      // options.
      const progressDelta = recFrame.progressRemaining / count;
      recFrame.progressRemaining -= progressDelta;

      // We are enforcing several values at once.
      counters.valuesTried += nextDepth - cellDepth;

      // Determine the set of cells/constraints to enforce next.
      const pQueue = this._propagationQueue;
      pQueue.reset(nextDepth === this._numSearchCells);
      for (let i = cellDepth; i < nextDepth; i++) {
        pQueue.addForFixedCell(
          this._candidateSelector.getCellAtDepth(i));
      }
      // Queue up extra constraints based on prior backtracks. The idea being
      // that constraints that apply to the conflict cell are likely
      // to turn up a conflict here if it exists.
      // NOTE: This must use the value of lastConflictCell before recFrame
      //       is updated.
      if (recFrame.lastConflictCell >= 0) {
        pQueue.addForCell(recFrame.lastConflictCell);
      }

      const cell = this._candidateSelector.getCellAtDepth(cellDepth);

      if (count !== 1) {
        // We only need to start a new recursion frame when there is more than
        // one value to try.

        const oldGridState = recFrame.gridState;
        recFrame = recStack[++recDepth];
        counters.guesses++;

        // Remove the value from our set of candidates.
        // NOTE: We only have to do this because we will return back to this
        //       stack frame.
        grid[cell] ^= value;

        recFrame.gridState.set(oldGridState);
        grid = recFrame.gridCells;
      }

      // NOTE: Set this even when count == 1 to allow for other candidate
      //       selection methods.
      grid[cell] = value;

      iterationCounter++;
      if ((iterationCounter & progressFrequencyMask) === 0) {
        if (progressFrequencyMask >= 0) this._progress.callback();
        iterationCounter &= (1 << 30) - 1;
      }

      // Propagate constraints.
      if (!this._enforceConstraints(recFrame.gridState, pQueue)) {
        // Store the current cells, so that the level immediately above us
        // can act on this information to run extra constraints.
        if (recDepth > 0) {
          recStack[recDepth - 1].lastConflictCell = cell;
        }
        counters.progressRatio += progressDelta;
        counters.backtracks++;
        this._conflictScores.increment(cell, value);

        if (stepState) {
          // Ensure that the pending guess is visible in the grid.
          if (stepState.pendingGuess.guess) {
            const guessCell = this._candidateSelector.getCellAtDepth(
              stepState.pendingGuess.cellDepth);
            grid[guessCell] = stepState.pendingGuess.guess;
          }
          if (stepState.step >= stepState.stepTarget) {
            mode.step.onStep(
              this._makeStepYieldResult(grid, InternalSolver.STEP_RESULT_CONFLICT));
            this._saveResumePosition(recDepth, iterationCounter);
            return;
          }
          this._incStep();
        }

        if (maxBacktracks && recDepth && counters.backtracks >= maxBacktracks) {
          return;
        }
        continue;
      }

      if (seenCandidateSet.enabledInSolver &&
          !seenCandidateSet.hasInterestingSolutions(grid)) {
        counters.branchesIgnored += progressDelta;
        continue;
      }

      // If we've enforced all cells, then we have a solution!
      if (nextDepth === this._numSearchCells) {
        counters.progressRatio += progressDelta;
        // We've set all the values, and we haven't found a conflict.
        // This is a solution!
        counters.solutions++;
        counters.backtracks++;
        if (this._sampleSolution[0] === 0) {
          this._sampleSolution.set(grid);
        }
        onSolution(grid);
        if (stepState) {
          if (stepState.step >= stepState.stepTarget) {
            mode.step.onStep(
              this._makeStepYieldResult(grid, InternalSolver.STEP_RESULT_SOLUTION));
            this._saveResumePosition(recDepth, iterationCounter);
            return;
          }
          this._incStep();
        }
        if (maxSolutions && counters.solutions >= maxSolutions) {
          this._saveResumePosition(recDepth, iterationCounter);
          return;
        }
        if (maxBacktracks && recDepth && counters.backtracks >= maxBacktracks) {
          return;
        }
        continue;
      }

      // Recurse to the new cell, skipping past all the cells we enforced.
      counters.nodesSearched++;
      recFrame.cellDepth = nextDepth;
      recFrame.newNode = true;
      recFrame.progressRemaining = progressDelta;
      recFrame.lastConflictCell = -1;
      recDepth++;
    }

    this._currentRecFrame = null;
    this._state = InternalSolver.STATE_EXHAUSTED;

    if (this._debugLogger.logLevel >= 2) {
      this._debugLogger.log({ loc: 'run', msg: 'Done' }, 2);
    }
  }

  solveAllPossibilities(solutions, candidateSupportThreshold) {
    const counters = this.counters;

    const seenCandidateSet = this._seenCandidateSet;
    seenCandidateSet.resetWithThreshold(candidateSupportThreshold);

    // Once we have threshold + 1 solutions, start ignoring branches which may
    // be duplicating existing solutions (up to threshold, no branch can be
    // saturated across all cells).
    const enableThreshold = candidateSupportThreshold + 1;
    try {
      this.run(null, (grid) => {
        seenCandidateSet.addSolutionGrid(grid);
        solutions.push(grid.slice());

        if (counters.solutions === enableThreshold) {
          seenCandidateSet.enabledInSolver = true;
        }
      });
    } finally {
      seenCandidateSet.enabledInSolver = false;
    }

    return seenCandidateSet.getCandidateCounts().slice();
  }

  validateLayout() {
    const originalInitialGridState = this._initialGridState;
    this._initialGridState = originalInitialGridState.slice();
    try {
      return this._validateLayout(originalInitialGridState);
    } finally {
      this._initialGridState = originalInitialGridState;
      this._state = InternalSolver.STATE_EXHAUSTED;
    }
  }

  _validateLayout(originalInitialGridState) {
    // Only choose the full houses.
    const houseHandlers = this._handlerSet.getAllofType(
      HandlerModule.PerfectAllDifferent).filter(
        h => h.cells.length === this._geometry.numValues);

    const finalize = (grid) => {
      if (!grid) return null;

      this.counters.branchesIgnored = 1 - this.counters.progressRatio;
      return SudokuSolverUtil.gridToSolution(
        grid.subarray(0, this._geometry.numGridCells), this._geometry.valueOffset);
    };

    // Non-standard grids may not have any house handlers (e.g. when there are
    // more values than rows/cols). In that case, validate by simply finding any
    // solution under the full constraint set.
    if (houseHandlers.length === 0) {
      let grid = null;
      this._resetRun();
      this.run({ maxSolutions: 1 }, (g) => { grid = g; });
      return finalize(grid);
    }

    // Function to fill a house with all values.
    const fillHouse = (house) => {
      this._initialGridState.set(originalInitialGridState);
      house.cells.forEach((c, i) => this._initialGridState[c] &= 1 << i);
    };

    const attemptLog = [];
    // Arbitrary search limit. Too much lower and there are some cases which get
    // stuck for too long.
    const SEARCH_LIMIT = 200;

    // Function to attempt to solve with one house fixed.
    // Returns: a grid (solution found), null (exhausted, no solution),
    //          or undefined (hit SEARCH_LIMIT backtracks, search inconclusive).
    const attempt = (house) => {
      this._resetRun();
      fillHouse(house);
      // Reduce backtrack triggers so that we don't weight the last runs too
      // heavily.
      // TODO: Do this in a more principled way.
      this._conflictScores.decay();

      let grid = null;
      // Stop at first solution OR SEARCH_LIMIT backtracks for this house.
      this.run(
        { maxSolutions: 1, maxBacktracks: this.counters.backtracks + SEARCH_LIMIT },
        (g) => { grid = g; });

      if (grid) return grid;
      if (this._state === InternalSolver.STATE_EXHAUSTED) return null;
      attemptLog.push([house, this.counters.progressRatio]);
      return undefined;
    };

    // Try doing a short search from every house.
    for (const house of houseHandlers) {
      const result = attempt(house);
      // If the search completed, then we can return the result immediately.
      if (result !== undefined) {
        return finalize(result);
      }
    }

    // None of the searches completed. Choose the house which had the most
    // progress (i.e. the search covered more of the search space), and do
    // a full search from there.

    // Find the house with the best score.
    attemptLog.sort((a, b) => b[1] - a[1]);
    const bestHouse = attemptLog[0][0];

    this._resetRun();
    fillHouse(bestHouse);

    // Run the final search until we find a solution or prove that one doesn't
    // exist.
    let finalGrid = null;
    this.run({ maxSolutions: 1 }, (g) => { finalGrid = g; });
    return finalize(finalGrid);
  }

  setProgressCallback(callback, logFrequency) {
    const enabled = !!(callback && logFrequency > 0);
    this._progress.callback = enabled ? callback : null;
    this._progress.frequencyMask = enabled ? (1 << Math.min(logFrequency, 30)) - 1 : -1;
  }

  // Number of samples between doublings of the tail budget limit and sample weight.
  static ESTIMATE_SAMPLES_PER_LEVEL = 64;
  // Fraction of backtracks so far allowed for each sample's first exact search.
  static ESTIMATE_SAMPLE_WORK_FRACTION = 1 / 16;

  // Knuth sampling with exact tails; see ESTIMATION.md.
  estimatedCountSolutions(maxSamples, seed = 0) {
    const estimationState = this.estimationState = {
      solutions: 0,
      samples: 0,
      tails: 0,
      exact: false,
    };
    // Propagate the root once and reuse the snapshot across all samples.
    // Includes variable cells and all handler state lanes.
    const rootState = this._initialGridState.slice();
    if (!this._propagateAllCells(rootState)) {
      this.counters.nodesSearched++;
      this.counters.progressRatioPrev += this.counters.progressRatio;
      this.counters.progressRatio = 1;
      this._state = InternalSolver.STATE_EXHAUSTED;
      estimationState.exact = true;
      return 0;
    }

    const exactSelector = this._candidateSelector;
    const sampler = new SamplingCandidateSelector(
      this._geometry, this._numSearchCells, this._handlerSet, this._debugLogger, seed);
    const sizes = new SubtreeSizeEstimates(this._numSearchCells);
    const samplesPerLevel = InternalSolver.ESTIMATE_SAMPLES_PER_LEVEL;
    const workFraction = InternalSolver.ESTIMATE_SAMPLE_WORK_FRACTION;
    const samplingStart = this.counters.backtracks;

    let weightedSum = 0;
    let weightSum = 0;
    let sampleWeight = 1;
    const progress = this._progress;
    let nodesAtLastSampleReport = this.counters.nodesSearched;

    while (true) {
      const numSamples = estimationState.samples;
      const levelBudget = 2 ** Math.floor(numSamples / samplesPerLevel);
      const work = this.counters.backtracks - samplingStart;
      const budget = Math.max(1, Math.min(levelBudget, Math.floor(work * workFraction)));

      const sample = this._estimateSample(
        sampler, exactSelector, sizes.affordableDepth(budget), budget, sizes, rootState);
      // Finishing a subtree does not mean the whole puzzle has been counted.
      this._state = sample.exact
        ? InternalSolver.STATE_EXHAUSTED : InternalSolver.STATE_INCOMPLETE;
      if (sample.countedTail) estimationState.tails++;

      if (sample.exact) {
        estimationState.solutions = sample.solutions;
        estimationState.exact = true;
        return sample.solutions;
      }

      // Give each new batch twice the weight of the previous batch.
      // Halve the accumulated sums instead of growing the weights.
      if (numSamples > 0 && numSamples % samplesPerLevel === 0) {
        weightedSum /= 2;
        weightSum /= 2;
      }
      if (Number.isFinite(weightedSum) && Number.isFinite(sample.solutions) &&
        !Number.isFinite(weightedSum + sample.solutions * sampleWeight)) {
        weightedSum /= 2;
        weightSum /= 2;
        sampleWeight /= 2;
      }
      weightedSum += sample.solutions * sampleWeight;
      weightSum += sampleWeight;
      estimationState.solutions = weightedSum / weightSum;
      estimationState.samples++;

      if (maxSamples && estimationState.samples >= maxSamples) {
        return estimationState.solutions;
      }

      // Report across short sampling runs that never reach the search loop's
      // per-run interval. Longer searches retain their normal progress reports.
      if (progress.frequencyMask >= 0 &&
        this.counters.nodesSearched - nodesAtLastSampleReport > progress.frequencyMask) {
        nodesAtLastSampleReport = this.counters.nodesSearched;
        progress.callback();
      }
    }
  }

  // Make tailDepth random guesses, then count the remaining solutions exactly.
  // If the search exceeds its budget, guess once more and retry with half.
  _estimateSample(sampler, exactSelector, tailDepth, budget, sizes, rootState = null) {
    const counters = this.counters;
    sampler.startSample(tailDepth);
    let solutionCount = 0;
    const onSolution = () => { solutionCount++; };
    this._runFrom(
      rootState ?? this._initialGridState, sampler, 1, onSolution, rootState !== null);

    let endLeaves = 1;  // A random path ends at one solution or conflict.
    let failedDepth = -1;  // Where the first exact search ran out of budget.
    let failedBudget = 0;
    let tailBudget = budget;
    let countedTail = false;
    while (sampler.hasTail) {
      sampler.hasTail = false;
      const backtracksBefore = counters.backtracks;
      if (this._runFrom(sampler.tailState, exactSelector, tailBudget, onSolution)) {
        endLeaves = counters.backtracks - backtracksBefore;
        countedTail = true;
        break;
      }
      if (failedDepth < 0) {
        failedDepth = sampler.guesses;
        failedBudget = tailBudget;
      }
      // Discard the partial count and resume guessing from the saved grid.
      solutionCount = 0;
      tailBudget = Math.floor(tailBudget / 2);
      sampler.resumeSample(tailBudget > 0 ? sampler.guesses + 1 : Infinity);
      this._runFrom(sampler.tailState, sampler, 1, onSolution);
    }

    // Learn where future samples can afford exact counting. A search that
    // ran out of budget must cost at least that budget to finish.
    sizes.observePath(
      sampler.weights, sampler.guesses, endLeaves, failedDepth, failedBudget);
    const endWeight = sampler.getPathWeight();
    return {
      solutions: solutionCount ? endWeight * solutionCount : 0,
      exact: sampler.guesses === 0,
      countedTail,
    };
  }

  // Search from `state` for up to maxBacktracks additional backtracks (≥ 1).
  // True means no branches remain for this selector. The sampler also returns
  // true when it saves a grid for exact counting and stops choosing values.
  _runFrom(state, selector, maxBacktracks, onSolution, skipInitPropagation = false) {
    if (!(maxBacktracks >= 1)) throw new Error(`invalid backtrack cap ${maxBacktracks}`);
    const initialGridState = this._initialGridState;
    const candidateSelector = this._candidateSelector;
    this._initialGridState = state;
    this._candidateSelector = selector;
    try {
      this._resetRun();
      this.run(
        { maxBacktracks: this.counters.backtracks + maxBacktracks, skipInitPropagation },
        onSolution);
      return this._state === InternalSolver.STATE_EXHAUSTED;
    } finally {
      this._initialGridState = initialGridState;
      this._candidateSelector = candidateSelector;
    }
  }
}

// Estimates how many backtracks exact counting needs after a given number of guesses.
class SubtreeSizeEstimates {
  constructor(maxDepth) {
    this._sum = new Float64Array(maxDepth + 1);
    this._count = new Uint32Array(maxDepth + 1);
  }

  static _scaleLeaves(weights, hiDepth, loDepth, baseLeaves) {
    if (!baseLeaves) return 0;
    if (hiDepth === loDepth) return baseLeaves;
    const denom = weights[loDepth];
    return Number.isFinite(denom) ? weights[hiDepth] / denom * baseLeaves : Infinity;
  }

  observePath(weights, endDepth, endLeaves, failedDepth, failedBudget) {
    const sum = this._sum;
    const count = this._count;
    for (let g = 0; g <= endDepth; g++) {
      let leaves = SubtreeSizeEstimates._scaleLeaves(weights, endDepth, g, endLeaves);
      if (g <= failedDepth) {
        leaves = Math.max(
          leaves,
          SubtreeSizeEstimates._scaleLeaves(weights, failedDepth, g, failedBudget));
      }
      sum[g] += leaves;
      count[g]++;
    }
  }

  // First depth where estimated cost fits the budget; Infinity means keep guessing.
  affordableDepth(budget) {
    const sum = this._sum;
    const count = this._count;
    for (let g = 0; g < count.length; g++) {
      if (count[g] > 0 && sum[g] < budget * count[g]) return g;
    }
    return Infinity;
  }
}

class PropagationQueue {
  // NOTE: This is intended to be created once, and reused.
  constructor(handlerSet) {
    this._allHandlers = handlerSet.getAll().slice();

    const singletonMap = handlerSet.getSingletonHandlerMap();
    this._singletonHandlers = new Uint16Array(singletonMap.length);
    for (let i = 0; i < singletonMap.length; i++) {
      const handlers = singletonMap[i];
      const index = handlers[0];
      this._singletonHandlers[i] = index;
      if (handlers.length > 1) {
        const sortedHandlers = [...handlers].sort((a, b) => {
          const aIsUnique = this._allHandlers[a].constructor === HandlerModule.UniqueValueExclusion;
          const bIsUnique = this._allHandlers[b].constructor === HandlerModule.UniqueValueExclusion;
          return bIsUnique - aIsUnique;
        });
        this._allHandlers[index] = new HandlerModule.And(
          ...sortedHandlers.map(j => this._allHandlers[j]));
      }
    }

    // Filter out no-op handlers (e.g. JigsawPiece, True) and build separate
    // maps for all ordinary handlers, essential-only handlers, and fixed-cell
    // handlers (aux handlers prepended to ordinary handlers).
    const noopEnforce = HandlerModule.SudokuConstraintHandler.prototype.enforceConsistency;
    const rawOrdinaryHandlers = handlerSet.getOrdinaryHandlerMap();
    const auxHandlers = handlerSet.getAuxHandlerMap();
    const allOrdinaryHandlers = [];
    const essentialOrdinaryHandlers = [];
    const allFixedHandlers = [];
    for (let i = 0; i < rawOrdinaryHandlers.length; i++) {
      const list = rawOrdinaryHandlers[i].filter(
        index => this._allHandlers[index].enforceConsistency !== noopEnforce);
      allOrdinaryHandlers.push(list);
      essentialOrdinaryHandlers.push(
        list.filter(index => this._allHandlers[index].essential));
      allFixedHandlers.push(
        auxHandlers[i].length ? [...auxHandlers[i], ...list] : list);
    }

    // We have two lookups for ordinary/fixed handlers, depending on whether we
    // want to include non-essential handlers.
    this._ordinaryHandlersByEssential = [
      allOrdinaryHandlers,
      essentialOrdinaryHandlers,
    ];
    this._fixedHandlersByEssential = [
      allFixedHandlers,
      essentialOrdinaryHandlers,
    ];

    this._linkedList = new Int32Array(this._allHandlers.length);
    this._linkedList.fill(-2);  // -2 = Not in list.
    this._head = -1;  // -1 = null pointer.
    this._tail = -1;  // If list is empty, tail can be any value.

    // The index of the last handler returned by takeNext().
    // This is stored so that we can avoid adding it back to the queue while
    // it is being processed.
    this._activeHandlerIndex = -1;

    this._ordinaryHandlers = allOrdinaryHandlers;
    this._fixedHandlers = allFixedHandlers;
  }

  // Reset and clear the queue.
  // If `skipNonEssential` is set then only essential handlers will be
  // enqueued. This is useful when only fixed values remain.
  reset(skipNonEssential) {
    const idx = skipNonEssential ? 1 : 0;
    this._ordinaryHandlers = this._ordinaryHandlersByEssential[idx];
    this._fixedHandlers = this._fixedHandlersByEssential[idx];
    this._clear();
    this._activeHandlerIndex = -1;
  }

  // Add handlers for a fixed cell (cell with a known/single value).
  addForFixedCell(cell) {
    // Push exclusion handlers to the front of the queue.
    this._pushIndex(this._singletonHandlers[cell]);
    // Enqueue aux + ordinary handlers (or essential-only when skipping).
    this._enqueueIndexes(this._fixedHandlers[cell], -1);
  }

  // Add handlers for ordinary updates to a cell.
  // This is not a soundness requirement: omitting it is valid (and often
  // intentional when it changes the branch shape in a way that regresses
  // search).
  addForCell(cell) {
    this._enqueueIndexes(
      this._ordinaryHandlers[cell],
      this._activeHandlerIndex);
  }

  _clear() {
    const ll = this._linkedList;
    let head = this._head;
    while (head >= 0) {
      const newHead = ll[head];
      ll[head] = -2;
      head = newHead;
    }
    this._head = -1;
  }


  // Enqueue indexes to the back of the queue.
  _enqueueIndexes(indexes, ignore) {
    const ll = this._linkedList;
    let head = this._head;
    let tail = this._tail;
    const numHandlers = indexes.length;
    for (let j = 0; j < numHandlers; j++) {
      const i = indexes[j];
      if (i === ignore || ll[i] !== -2) continue;

      if (head === -1) {
        head = i;
      } else {
        ll[tail] = i;
      }
      tail = i;
      ll[i] = -1;
    }
    this._head = head;
    this._tail = tail;
  }

  // Push an index to the front of the queue.
  _pushIndex(index) {
    if (this._linkedList[index] === -2) {
      if (this._head === -1) {
        this._tail = index;
      }
      this._linkedList[index] = this._head;
      this._head = index;
    }
  }

  isEmpty() {
    return this._head === -1;
  }

  takeNext() {
    const oldHead = this._head;
    this._head = this._linkedList[oldHead];
    this._linkedList[oldHead] = -2;
    this._activeHandlerIndex = oldHead;

    return this._allHandlers[oldHead];
  }
}

export class CellExclusions {
  constructor(handlerSet, numSearchCells) {
    this._numSearchCells = numSearchCells;
    // One bitset of excluded cells per cell, over a single backing buffer so
    // that clone() is a typed-array copy.
    ({ bitsets: this._exclusions, words: this._exclusionWords } =
      BitSet.allocatePool(numSearchCells, numSearchCells));
    if (handlerSet !== null) {
      this._addHandlerExclusions(handlerSet);
    }

    this._cellExclusionArrays = [];

    // Indexing of pairs:
    //   pairExclusions[(i << 16) | j] = [cells which are excluded by both i and j]
    // 16 bits per cell index (cells span grid + var cells). The packers in
    // handlers.js must use the same width.
    this._pairExclusions = new Map();
    // Indexing of lists:
    //   listExclusions[obj] = [cells which are excluded by all cells in obj]
    //   obj must match exactly.
    this._listExclusions = new Map();

    this._sealed = false;
  }

  // Additional handler exclusions belong only to the clone. Its caches are
  // fresh, so they can be added even when the source graph is sealed.
  clone(additionalHandlers = null) {
    const clone = new CellExclusions(null, this._numSearchCells);
    clone._exclusionWords.set(this._exclusionWords);
    if (additionalHandlers?.length) {
      clone._addHandlerExclusions(additionalHandlers);
    }
    return clone;
  }

  _addHandlerExclusions(handlerSet) {
    const group = new BitSet(this._numSearchCells);
    for (const h of handlerSet) {
      const exclusionCells = h.exclusionCells();
      if (exclusionCells.length <= 1) continue;

      // Union the whole group into each member at once, rather than walking
      // every pair. A cell never excludes itself.
      group.clear();
      group.addAll(exclusionCells);
      for (const c of exclusionCells) {
        this._exclusions[c].union(group);
        this._exclusions[c].remove(c);
      }
    }
  }

  addMutualExclusion(cell1, cell2) {
    if (cell1 === cell2) return;
    if (this._sealed) {
      throw new Error('Cannot add exclusions after caching.');
    }
    this._exclusions[cell1].add(cell2);
    this._exclusions[cell2].add(cell1);
  }

  // Assume cell0 and cell1 are the same value, and hence can share exclusions.
  areSameValue(cell0, cell1) {
    if (cell0 === cell1) return;
    if (this._sealed) {
      throw new Error('Cannot add exclusions after caching.');
    }
    const set0 = this._exclusions[cell0];
    const set1 = this._exclusions[cell1];
    // Union both sets, keep no self-exclusions, and preserve graph symmetry.
    set1.union(set0);
    set0.copyFrom(set1);
    set0.remove(cell0);
    set1.remove(cell1);
    set0.forEachBit((c) => this._exclusions[c].add(cell0));
    set1.forEachBit((c) => this._exclusions[c].add(cell1));
  }

  isMutuallyExclusive(cell1, cell2) {
    return this._exclusions[cell1].has(cell2);
  }

  areMutuallyExclusive(cells) {
    const numCells = cells.length;
    for (let i = 0; i < numCells; i++) {
      const iSet = this._exclusions[cells[i]];
      for (let j = i + 1; j < numCells; j++) {
        if (!iSet.has(cells[j])) return false;
      }
    }
    return true;
  }

  getArray(cell) {
    if (this._cellExclusionArrays.length === 0) {
      this._sealed = true;
      // Store an array version for fast iteration.
      this._cellExclusionArrays = this._exclusions.map(b => b.toSortedArray());
    }

    return this._cellExclusionArrays[cell];
  }

  // The returned BitSet is the live exclusion set: callers must not modify it.
  getBitSet(cell) {
    this._sealed = true;
    return this._exclusions[cell];
  }

  getPairExclusions(pairIndex) {
    let result = this._pairExclusions.get(pairIndex);
    if (result === undefined) {
      this._sealed = true;
      // Unsigned shift: the key may be a negative int32 when the high cell is
      // >= 2^15 (see the pairExclusions comment above).
      result = this._computePairExclusions(pairIndex >>> 16, pairIndex & 0xffff);
      this._pairExclusions.set(pairIndex, result);
    }

    return result;
  }

  getListExclusions(cells) {
    let result = this._listExclusions.get(cells);
    if (result === undefined) {
      this._sealed = true;
      result = this._computeListExclusions(cells);
      this._listExclusions.set(cells, result);
    }
    return result;
  }

  _computeListExclusions(cells) {
    const numCells = cells.length;
    if (numCells === 0) return [];

    // Find the intersection of all exclusions.
    const allCellExclusions = this._exclusions[cells[0]].clone();
    for (let i = 1; i < numCells; i++) {
      allCellExclusions.intersect(this._exclusions[cells[i]]);
    }

    return allCellExclusions.toSortedArray();
  }

  _computePairExclusions(cell0, cell1) {
    // If we've cached the reverse order, then use that.
    const rev = this._pairExclusions.get((cell1 << 16) | cell0);
    if (rev !== undefined) return rev;

    // Otherwise, calculate the intersection.
    const result = this._exclusions[cell0].clone();
    result.intersect(this._exclusions[cell1]);
    return result.toSortedArray();
  }

  // Total number of cells involved in the search (grid cells + var cells).
  numSearchCells() {
    return this._numSearchCells;
  }
}

class GridStateAllocator {
  constructor(geometry, numSearchCells) {
    this._extraState = [];
    // Current word being handed out one bit at a time by allocateBit; 16 forces
    // a fresh word on the first request.
    this._bitWordOffset = 0;
    this._bitCursor = 16;

    this._gridCells = new Uint16Array(numSearchCells);
    const allValues = LookupTables.get(geometry.numValues).allValues;
    this._gridCells.fill(allValues);
  }

  // Reserve state lanes initialized to `state`; returns their offset.
  // `persistUnderOr` declares that the lanes hold refutations that stay
  // valid for the rest of the search subtree (an Or's eliminated branches),
  // so an enclosing Or writes them back after a branch's scratch run. The
  // default is per-call state, which an enclosing Or discards each call
  // (see SOLVER_ENGINE.md, "Composite safety"). The engine itself keys
  // nothing off the flag; Or wraps this allocator to record it.
  allocate(state, persistUnderOr = false) {
    const start = this._gridCells.length + this._extraState.length;
    this._extraState.push(...state);
    return start;
  }

  // Reserve a single branch-state bit. Returns { offset, mask }
  // Read with `grid[offset] & mask`, set with `grid[offset] |= mask`.
  allocateBit() {
    if (this._bitCursor === 16) {
      this._bitWordOffset = this.allocate([0]);
      this._bitCursor = 0;
    }
    return { offset: this._bitWordOffset, mask: 1 << this._bitCursor++ };
  }

  mutableGridCells() {
    return this._gridCells;
  }

  // Invalidate the grid, given the handler which said it was impossible.
  // We invalidate the grid by setting cells to zero. We want to set the
  // most meaningful cells to the user.
  invalidateGrid(handler) {
    // Try to use the handler cells; otherwise fall back to exclusionCells.
    let cells = handler.cells;
    if (!cells.length) cells = handler.exclusionCells();
    if (cells.length) {
      for (const c of cells) this._gridCells[c] = 0;
    } else {
      // Otherwise just set the entire grid to 0.
      this._gridCells.fill(0);
    }
  }

  makeGridState() {
    const gridCells = this._gridCells;
    const gridState = new Uint16Array(
      gridCells.length + this._extraState.length);
    gridState.set(gridCells);
    gridState.set(this._extraState, gridCells.length);
    return gridState;
  }
}

// Per-solver pool of nesting-scoped scratch storage shared across handlers
// during postInitialize(). Composite handlers that invoke children while
// holding scratch pass scratchPool.nested() to their children.
export class ScratchPool {
  constructor(levels = [], depth = 0) {
    this._levels = levels;
    this._depth = depth;
  }

  get(key) {
    return this._levels[this._depth]?.get(key);
  }

  set(key, value) {
    (this._levels[this._depth] ??= new Map()).set(key, value);
  }

  nested() {
    return new ScratchPool(this._levels, this._depth + 1);
  }
}

export class HandlerSet {
  constructor(handlers, numSearchCells) {
    this._numSearchCells = numSearchCells;
    this._allHandlers = [];
    this._seen = new Map();
    this._ordinaryIndexLookup = new Map();

    this._singletonHandlerMap = [];
    this._ordinaryHandlerMap = [];
    this._auxHandlerMap = [];
    for (let i = 0; i < numSearchCells; i++) {
      this._ordinaryHandlerMap.push([]);
      this._auxHandlerMap.push([]);
      this._singletonHandlerMap.push([]);
    }

    this.add(...handlers);
  }

  static _appendIndexToCells(cellToHandlerMap, cells, index) {
    for (let i = 0; i < cells.length; i++) {
      // De-dupe by only checking the last element: if a duplicate index is being
      // added, it will always be appended to the end of that particular cell's
      // list.
      const list = cellToHandlerMap[cells[i]];
      if (list.length === 0 || list[list.length - 1] !== index) {
        list.push(index);
      }
    }
  }

  getAllofType(type) {
    return this._allHandlers.filter(h => h.constructor === type);
  }

  getAll() {
    return this._allHandlers;
  }

  getOrdinaryHandlerMap() {
    return this._ordinaryHandlerMap;
  }

  getAuxHandlerMap() {
    return this._auxHandlerMap;
  }

  // A BitSet of handler indexes, with capacity numHandlers().
  getIntersectingIndexes(handler) {
    const intersectingHandlers = new BitSet(this.numHandlers());
    const cells = handler.cells;
    for (let i = 0; i < cells.length; i++) {
      intersectingHandlers.addAll(this._ordinaryHandlerMap[cells[i]]);
    }
    const selfIndex = this._ordinaryIndexLookup.get(handler);
    if (selfIndex !== undefined) intersectingHandlers.remove(selfIndex);
    return intersectingHandlers;
  }

  numHandlers() {
    return this._allHandlers.length;
  }

  // Grid cells + var cells: the capacity for a BitSet of cells.
  numSearchCells() {
    return this._numSearchCells;
  }

  getIndex(handler) {
    return this._ordinaryIndexLookup.get(handler);
  }

  getHandler(index) {
    return this._allHandlers[index];
  }

  getSingletonHandlerMap() {
    return this._singletonHandlerMap;
  }

  // Replaces oldHandler's slot with newHandler, maintaining the invariant that
  // _seen holds the exact set of live DEDUPES handlers. If newHandler duplicates
  // an existing live handler, that handler's essential flag is upgraded and this
  // slot becomes a no-op True handler.
  replace(oldHandler, newHandler) {
    newHandler.essential = oldHandler.essential;
    this._removeFromSeen(oldHandler);

    if (!this._addToSeen(newHandler, /* isOrdinary = */ true)) {
      newHandler = new HandlerModule.True();
    }

    const index = this._ordinaryIndexLookup.get(oldHandler);
    this._ordinaryIndexLookup.delete(oldHandler);
    this._ordinaryIndexLookup.set(newHandler, index);

    this._allHandlers[index] = newHandler;
    if (!arraysAreEqual(oldHandler.cells, newHandler.cells)) {
      this.updateCells(index, oldHandler.cells, newHandler.cells);
    }
  }

  updateCells(index, oldCells, newCells) {
    for (const c of oldCells) {
      const indexInMap = this._ordinaryHandlerMap[c].indexOf(index);
      if (indexInMap >= 0) this._ordinaryHandlerMap[c].splice(indexInMap, 1);
    }
    HandlerSet._appendIndexToCells(this._ordinaryHandlerMap, newCells, index);
  }

  delete(handler) {
    this.replace(handler, new HandlerModule.True());
  }

  _addOrdinary(handler) {
    const index = this._addToAll(handler);
    HandlerSet._appendIndexToCells(this._ordinaryHandlerMap, handler.cells, index);
    this._ordinaryIndexLookup.set(handler, index);
  }

  add(...handlers) {
    for (const h of handlers) {
      if (h.constructor.SINGLETON_HANDLER) {
        this.addSingletonHandlers(h);
      } else {
        if (!this._addToSeen(h, /* isOrdinary= */ true)) continue;
        this._addOrdinary(h);
      }
    }
  }

  addNonEssential(...handlers) {
    for (const h of handlers) {
      h.essential = false;
      if (!this._addToSeen(h, /* isOrdinary= */ true)) continue;
      this._addOrdinary(h);
    }
  }

  addAux(...handlers) {
    for (const h of handlers) {
      h.essential = false;
      if (!this._addToSeen(h)) continue;
      this._addAux(h);
    }
  }

  addSingletonHandlers(...handlers) {
    for (const h of handlers) {
      if (!this._addToSeen(h)) {
        throw new Error('Singleton handlers must be unique');
      }

      const index = this._addToAll(h);
      this._singletonHandlerMap[h.cells[0]].push(index);
    }
  }

  // Return:
  //   true if we added it to seen.
  //   false if it already existed.
  _addToSeen(h, isOrdinary = false) {
    if (!h.constructor.DEDUPES) return true;

    const hash = HandlerSet._cellsHash(h.cells);
    const bucket = this._seen.get(hash);
    if (bucket === undefined) {
      this._seen.set(hash, [h]);
      return true;
    }

    // Duplicates share their cells, so they always reach here.
    const id = h.dedupId();
    for (let i = 0; i < bucket.length; i++) {
      const other = bucket[i];
      if (other.dedupId() === id) {
        // An aux handler must not suppress an ordinary handler, which also
        // runs on cell updates and final verification.
        if (isOrdinary && !this._ordinaryIndexLookup.has(other)) {
          bucket[i] = h;
          return true;
        }
        // Make sure we mark the handler as essential if either
        // is essential.
        other.essential ||= h.essential;
        return false;
      }
    }
    bucket.push(h);
    return true;
  }

  _removeFromSeen(h) {
    if (!h.constructor.DEDUPES) return;
    const hash = HandlerSet._cellsHash(h.cells);
    const bucket = this._seen.get(hash);
    if (bucket === undefined) return;
    const idx = bucket.indexOf(h);
    if (idx !== -1) bucket.splice(idx, 1);
  }


  static _cellsHash(cells) {
    // Order-independent hash so handlers whose dedupId() is canonicalized
    // regardless of cell order (e.g. Sum) always land in the same bucket.
    let hash = Math.imul(cells.length, 0x9e3779b1);
    for (let i = 0; i < cells.length; i++) {
      let x = Math.imul(cells[i] + 1, 0x85ebca6b);
      x ^= x >>> 13;
      hash = (hash + Math.imul(x, 0xc2b2ae35)) | 0;
    }
    return hash;
  }

  _addAux(handler) {
    const index = this._addToAll(handler);
    HandlerSet._appendIndexToCells(this._auxHandlerMap, handler.cells, index);
  }

  _addToAll(handler) {
    const index = this._allHandlers.length;
    this._allHandlers.push(handler);
    return index;
  }

  [Symbol.iterator]() {
    return this._allHandlers[Symbol.iterator]();
  }
}
