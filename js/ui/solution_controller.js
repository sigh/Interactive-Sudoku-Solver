const {
  sessionAndLocalStorage,
  deferUntilAnimationFrame,
  clearDOMNode,
  localTimestamp,
  copyToClipboard,
  isKeyEventFromEditableElement,
} = await import('../util.js' + self.VERSION_PARAM);
const { LazyDrawerManager } = await import('./bottom_drawer.js' + self.VERSION_PARAM);
const {
  HighlightDisplay,
  SolutionDisplay,
  ChaosRegionBorderDisplay,
  YinYangShadingDisplay,
  CellValueDisplay,
} = await import('./display.js' + self.VERSION_PARAM);
const { toShortSolution } = await import('../sudoku_parser.js' + self.VERSION_PARAM);
const { SolverStateDisplay, StateHistoryDisplay } = await import('./solver_state_display.js' + self.VERSION_PARAM);
const {
  SolverRunner,
  Modes,
  DEFAULT_MODE,
  getModeDescription,
} = await import('./solver_runner.js' + self.VERSION_PARAM);

export class HistoryState {
  constructor({ maxHistory = 50, adjustment = 10 } = {}) {
    this._entries = [];
    this._cursor = -1;
    this._maxHistory = maxHistory;
    this._adjustment = adjustment;
  }

  // Push a new entry, discarding any redo history ahead of the cursor.
  // Returns true if the entry was added, false if it matched the current one.
  add(entry) {
    if (entry === this._entries[this._cursor]) return false;

    this._entries.length = this._cursor + 1;
    this._entries.push(entry || '');
    this._cursor++;

    if (this._entries.length > this._maxHistory) {
      this._entries = this._entries.slice(this._adjustment);
      this._cursor -= this._adjustment;
    }
    return true;
  }

  canUndo() { return this._cursor > 0; }
  canRedo() { return this._cursor < this._entries.length - 1; }

  undo() { return this.canUndo() ? this._entries[--this._cursor] : null; }
  redo() { return this.canRedo() ? this._entries[++this._cursor] : null; }
}

export class HistoryHandler {
  constructor(onUpdate) {
    this._blockHistoryUpdates = false;
    this._onUpdate = params => {
      // Block history updates until we have reloaded.
      this._blockHistoryUpdates = true;
      onUpdate(params);
    }

    this._state = new HistoryState();

    this._undoButton = document.getElementById('undo-button');
    this._undoButton.onclick = () => this._navigateTo(this._state.undo());
    this._redoButton = document.getElementById('redo-button');
    this._redoButton.onclick = () => this._navigateTo(this._state.redo());
    // ctrl-z/shift-ctrl-z are shortcuts for undo/redo,
    window.addEventListener('keydown', event => {
      if (isKeyEventFromEditableElement(event)) return;
      if (event.key.toLowerCase() === 'z' && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        this._navigateTo(event.shiftKey ? this._state.redo() : this._state.undo());
      }
      return false;
    });

    window.onpopstate = this._reloadFromUrl.bind(this);
    this._reloadFromUrl();
  }

  update(params) {
    if (this._blockHistoryUpdates) {
      this._blockHistoryUpdates = false;
      return;
    }
    let q = '' + (params.q || '');

    if (this._state.add(q)) this._updateButtons();
    this.setUrlParams(params);
  }

  // Apply the result of an undo/redo. A null entry means the move was a no-op.
  _navigateTo(q) {
    if (q === null) return;
    this._updateButtons();

    // Only the puzzle changes; the rest of the page state is kept in the URL.
    this.setUrlParams({ q: q });
    this._onUpdate(new URL(window.location.href).searchParams);
  }

  _updateButtons() {
    this._undoButton.disabled = !this._state.canUndo();
    this._redoButton.disabled = !this._state.canRedo();
  }

  // Set URL parameters (undefined removes one) without adding an undo entry.
  setUrlParams(params) {
    let url = new URL(window.location.href);

    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) {
        url.searchParams.set(key, value);
      } else {
        url.searchParams.delete(key);
      }
    }

    let newUrl = url.toString();
    if (newUrl !== window.location.href.toString()) {
      history.pushState(null, null, url.toString());
    }
  }

  _reloadFromUrl() {
    let url = new URL(window.location.href);
    if (this._state.add(url.searchParams.get('q'))) this._updateButtons();
    this._onUpdate(url.searchParams);
  }
}

export class SolutionController {
  constructor(constraintManager, displayContainer, bottomDrawer) {
    this._geometry = null;
    this._searchComplete = false;

    this._displayContainer = displayContainer;

    // Created first so the shading renders below the solution values.
    this._yinYangShadingDisplay = new YinYangShadingDisplay(
      displayContainer.getNewGroup('yin-yang-shading-group'),
      displayContainer.getCellPositioner());

    this._diffDisplay = new CellValueDisplay(
      displayContainer.getNewGroup('diff-group'),
      null, displayContainer.getCellPositioner());
    constraintManager.addReshapeListener(this._diffDisplay);

    this._solutionDisplay = new SolutionDisplay(
      displayContainer.getNewGroup('solution-group'),
      document.getElementById('copy-solution-button'),
      displayContainer.getCellPositioner());
    this._chaosRegionBorderDisplay = new ChaosRegionBorderDisplay(
      displayContainer.getNewGroup('chaos-region-border-group'),
      displayContainer.getCellPositioner());

    this._constraintManager = constraintManager;
    this._stepHighlighter = displayContainer.createCellHighlighter('step-cell');
    displayContainer.addElement(
      HighlightDisplay.makeRadialGradient('highlighted-step-gradient'));

    this._debugManager = new LazyDrawerManager({
      tabId: 'debug',
      modulePath: '../debug/debug_display.js',
      factory: (module, _container) => new module.DebugManager(
        displayContainer, bottomDrawer),
    }, bottomDrawer);
    this._setUpDebugExtras();
    constraintManager.addReshapeListener(this._debugManager);

    this._flameGraphManager = new LazyDrawerManager({
      tabId: 'flame-graph',
      modulePath: '../debug/flame_graph.js',
      factory: (module, container) => new module.FlameGraphManager(
        container, displayContainer),
    }, bottomDrawer);
    constraintManager.addReshapeListener(this._flameGraphManager);

    this._stateDisplay = new SolverStateDisplay({
      progressContainer: document.getElementById('progress-container'),
      stateOutput: document.getElementById('state-output'),
      progressBar: document.getElementById('solve-progress'),
      progressPercentage: document.getElementById('solve-percentage'),
      solveStatus: document.getElementById('solve-status'),
    });
    this._stateHistory = new StateHistoryDisplay(bottomDrawer, {
      toggle: document.getElementById('show-stats-charts-input'),
      container: document.getElementById('stats-container'),
    });
    constraintManager.addReshapeListener(this._solutionDisplay);
    constraintManager.addReshapeListener(this._chaosRegionBorderDisplay);
    constraintManager.addReshapeListener(this._yinYangShadingDisplay);

    this._elements = {
      start: document.getElementById('solution-start'),
      end: document.getElementById('solution-end'),
      forward: document.getElementById('solution-forward'),
      back: document.getElementById('solution-back'),
      buttonPanel: document.getElementById('solution-control-buttons'),
      iterationState: document.getElementById('solution-iteration-state'),
      mode: document.getElementById('solve-mode-input'),
      modeDescription: document.getElementById('solve-mode-description'),
      candidateSupportThreshold: document.getElementById('candidate-support-threshold'),
      error: document.querySelector('#right-panel .notice-error'),
      stop: document.getElementById('stop-solver'),
      solve: document.getElementById('solve-button'),
      autoSolve: document.getElementById('auto-solve-input'),
      download: document.getElementById('download-solutions-button'),
      copyUrl: document.getElementById('copy-url-button'),
    }

    this._setUpPlayback();

    // Add reshape listener after the SolverRunner has been created, so that we
    // don't try to abort a non-existent solver.
    constraintManager.addReshapeListener(this);

    this._setUpInputs();
    this._setUpKeyBindings(displayContainer);

    this._historyHandler = new HistoryHandler(
      (params) => this._loadUrlParams(params));

    this._update = deferUntilAnimationFrame(this._update.bind(this));
    constraintManager.addUpdateListener((_, options) => this._update(options));

    // This can trigger an update, so do it last.
    this._elements.candidateSupportThreshold.oninput();

    this._update();
  }

  reshape(geometry) {
    // Terminate any running solvers ASAP, so they are less
    // likely to cause problems sending stale data.
    this._geometry = geometry;
    this._solverRunner.abort();
  }

  _shareUrlToString() {
    const current = new URL(window.location.href);
    const share = new URL(current.origin + current.pathname);

    const q = current.searchParams.get('q');
    if (q) share.searchParams.set('q', q);

    const mode = current.searchParams.get('mode');
    if (mode) share.searchParams.set('mode', mode);

    const valueCountLimit = current.searchParams.get('valueCountLimit');
    if (valueCountLimit) share.searchParams.set('valueCountLimit', valueCountLimit);

    // Unescape specific characters for readability.
    // (Only '~' for now.)
    return share.toString().replaceAll('%7E', '~').replaceAll('%7e', '~');
  }

  _setUpDebugExtras() {
    // Keep loadDebug for backwards compatibility.
    window.loadDebug = () => this._debugManager.enable();

    // Ctrl+D to toggle debug.
    document.addEventListener('keydown', (event) => {
      if (event.ctrlKey && event.key === 'd') {
        event.preventDefault();
        this._debugManager.toggle();
      }
    });
  }

  // The inputs that choose what to solve, and how.
  _setUpInputs() {
    this._elements.copyUrl.onclick = () => {
      copyToClipboard(this._shareUrlToString(), this._elements.copyUrl);
    };

    this._elements.mode.onchange = () => {
      this._updateValueCountLimitUrl();
      this._update();
    };
    this._elements.candidateSupportThreshold.oninput = () => {
      this._showValueCountLimit();
      this._handleThresholdChange();
    };
    this._elements.solve.onclick = () => this._solve();

    this._setUpAutoSolve();
  }

  _setUpAutoSolve() {
    this._elements.autoSolve.checked = (
      sessionAndLocalStorage.getItem('autoSolve') !== 'false');

    this._elements.autoSolve.onchange = () => {
      let isChecked = this._elements.autoSolve.checked ? true : false;
      sessionAndLocalStorage.setItem('autoSolve', isChecked);
      // If we have enabled auto-solve, then start solving! Unless
      // we are already solving.
      if (isChecked && !this._solverRunner.isSolving()) this._update();
    }
  }

  _setUpKeyBindings(displayContainer) {
    const keyHandlers = {
      n: () => this._elements.forward.click(),
      p: () => this._elements.back.click(),
      s: () => this._elements.start.click(),
    };
    let firingKeys = new Map();

    // Keep running handler every frame as long as the key is still held down.
    const runHandler = (key, handler) => {
      if (!firingKeys.has(key)) return;
      handler();
      window.requestAnimationFrame(() => runHandler(key, handler));
    };

    const FIRE_WAIT = 1;
    const FIRE_FAST = 2;

    document.addEventListener('keydown', event => {
      // Ctrl/Cmd+Shift+Enter to solve.
      if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key === 'Enter') {
        // If in freeform-input, submit the form (which triggers solve).
        const freeformInput = document.querySelector('[name="freeform-input"]');
        if (document.activeElement === freeformInput) {
          event.preventDefault();
          freeformInput.form.requestSubmit();
        } else if (!isKeyEventFromEditableElement(event)) {
          event.preventDefault();
          this._solve();
        }
        return;
      }

      if (isKeyEventFromEditableElement(event)) return;
      let key = event.key;
      let handler = keyHandlers[key];
      if (!handler) return;

      // Prevent the keypress from affecting the fake-input field.
      event.preventDefault();

      // If the key is not currently pressed, then just fire the handler and
      // record that they key has been pressed.
      // We don't want to start firing continuously as that makes it way too
      // sensitive.
      if (!firingKeys.has(key)) {
        firingKeys.set(key, FIRE_WAIT);
        handler();
        return;
      }

      // If we haven't started fast fire mode, do so now!
      if (firingKeys.get(key) !== FIRE_FAST) {
        firingKeys.set(key, FIRE_FAST);
        runHandler(key, handler);
      }

    });
    document.addEventListener('keyup', event => {
      firingKeys.delete(event.key);
    });

    // Listen for clicks in the solution grid.
    const clickInterceptor = displayContainer.getClickInterceptor();
    const clickContainer = clickInterceptor.getSvg();
    clickContainer.addEventListener('click', e => {
      // Only do something if it was an alt-click on a valid cell,
      // and there is a solver runner that can handle it.
      if (!e.altKey) return;
      const target = clickInterceptor.cellAt(e.offsetX, e.offsetY);
      if (target === null) return;

      const cellIndex = this._geometry.parseCellId(target).cellIndex;
      this._solverRunner.handleAltClick(cellIndex);
      e.preventDefault();
    });
  }

  // Create the solver runner, and connect it to the display and the playback
  // controls.
  _setUpPlayback() {
    this._pauseIcon = document.createElement('span');
    this._pauseIcon.className = 'pause-icon';

    this._solverRunner = new SolverRunner({
      stateHandler: (state) => {
        this._searchComplete = state.done;
        this._stateDisplay.setState(state);
        // Don't update state history lazily, as that will cause gaps when
        // the window is not active.
        this._stateHistory.add(state);
      },
      statusHandler: (isSolving, method) => this._solveStatusChanged(isSolving, method),
      onError: (error) => {
        this._elements.error.textContent = error;
        this._stateDisplay.setSolveStatus(false, 'terminate');
      },
      onUpdate: (result) => this._handleResultUpdate(result),
      onFetchStart: (following) => this._lockIterationControls(following),
      onIterationChange: (state) => this._handleIterationChange(state),
    });

    this._elements.forward.onclick = () => this._solverRunner.next();
    this._elements.back.onclick = () => this._solverRunner.previous();
    this._elements.start.onclick = () => this._solverRunner.toStart();
    this._elements.end.onclick = () => this._solverRunner.toggleFollowing();
    this._elements.stop.onclick = () => {
      this._solverRunner.abort();
      this._lockIterationControls();
    };
  }

  _showIterationControls(show) {
    this._elements.buttonPanel.style.visibility = show ? 'visible' : 'hidden';
  }

  async _update(options) {
    const forceSolve = options?.forceSolve;
    this._searchComplete = false;
    this._solutionDisplay.setSolution();
    this._chaosRegionBorderDisplay.setSolution();
    this._yinYangShadingDisplay.setSolution();
    let mode = this._elements.mode.value;
    if (!mode) {
      mode = DEFAULT_MODE;
      this._elements.mode.value = mode;
    }
    let auto = this._elements.autoSolve.checked;

    const constraints = this._constraintManager.getConstraints();

    let params = { mode: mode, q: constraints.toString() };
    // Remove mode if it is the default.
    if (mode === DEFAULT_MODE) params.mode = undefined;
    if (params.q === '.') params.q = undefined;
    this._historyHandler.update(params);

    const isLayoutMode = mode === Modes.VALIDATE_LAYOUT.NAME;
    this._displayContainer.toggleLayoutView(isLayoutMode);
    const isEstimateMode = mode === Modes.ESTIMATE_SOLUTIONS.NAME;
    this._stateDisplay.setEstimateMode(isEstimateMode);
    this._stateHistory.setEstimateMode(isEstimateMode);

    // Show candidate support threshold input only for all-possibilities mode.
    const isAllPossibilitiesMode = mode === Modes.ALL_POSSIBILITIES.NAME;
    this._elements.candidateSupportThreshold.parentElement.parentElement.style.display = isAllPossibilitiesMode ? '' : 'none';

    this._elements.modeDescription.textContent = getModeDescription(mode);

    if (forceSolve || auto || mode === Modes.STEP_BY_STEP.NAME) {
      const solverConstraints = isLayoutMode
        ? this._constraintManager.getLayoutConstraints()
        : constraints;
      this._solve(solverConstraints);
    } else {
      this._resetSolver();
    }
  }

  _resetSolver() {
    this._solverRunner.abort();
    this._searchComplete = false;
    this._stepHighlighter.setCells([]);
    this._solutionDisplay.setSolution();
    this._chaosRegionBorderDisplay.setSolution();
    this._yinYangShadingDisplay.setSolution();
    this._diffDisplay.clear();
    this._stateDisplay.clear();
    this._stateHistory.clear();
    this._debugManager.clear();
    this._flameGraphManager.clear();
    this._showIterationControls(false);
    this._elements.download.disabled = true;
    clearDOMNode(this._elements.error);
    clearDOMNode(this._elements.iterationState);
  }

  // Set every input from the URL, which holds the full page state; a missing
  // param means its default. This only sets the inputs; the solve that loading
  // the puzzle triggers reads them.
  _loadUrlParams(params) {
    this._elements.mode.value = params.get('mode') || DEFAULT_MODE;
    this._elements.candidateSupportThreshold.value =
      params.get('valueCountLimit') || '0';
    this._showValueCountLimit();
    this._constraintManager.loadUnsafeFromText(params.get('q') || '.');
  }

  // Show the value count limit in the label next to its input.
  _showValueCountLimit() {
    const input = this._elements.candidateSupportThreshold;
    input.nextElementSibling.textContent = input.value;
  }

  // The candidate support threshold for the value count limit input.
  // It is 1 more than the limit so that we can distinguish values at the limit
  // from those above it.
  _candidateSupportThreshold() {
    return 1 + (parseInt(
      this._elements.candidateSupportThreshold.value, 10) || 0);
  }

  _handleThresholdChange() {
    this._updateValueCountLimitUrl();

    // If the solver can't accommodate the new threshold, then resolve.
    if (!this._solverRunner.setCandidateSupportThreshold(
      this._candidateSupportThreshold())) {
      this._update();
    }
  }

  _updateValueCountLimitUrl() {
    const isAllPossibilitiesMode = this._elements.mode.value === Modes.ALL_POSSIBILITIES.NAME;
    let valueCountLimit;
    if (isAllPossibilitiesMode) {
      const parsedLimit = parseInt(
        this._elements.candidateSupportThreshold.value, 10) || 0;
      if (parsedLimit > 0) valueCountLimit = parsedLimit;
    }
    this._historyHandler.setUrlParams({ valueCountLimit });
  }

  async _solve(constraints) {
    const mode = this._elements.mode.value;

    constraints ||= mode === Modes.VALIDATE_LAYOUT.NAME
      ? this._constraintManager.getLayoutConstraints()
      : this._constraintManager.getConstraints();

    this._resetSolver();

    const debugHandler = await this._makeDebugHandler();

    // Node: modeHandler can be null if initialization failed.
    const modeHandler = await this._solverRunner.solve(constraints, {
      mode, debugHandler,
      candidateSupportThreshold: this._candidateSupportThreshold(),
    });

    // Update download button based on handler capabilities
    if (modeHandler?.ALLOW_DOWNLOAD) {
      this._elements.download.disabled = false;
      this._elements.download.onclick = () => {
        const solutions = modeHandler.solutions();
        this._downloadSolutionFile(solutions);
      };
    }

    // Show iteration controls if supported
    if (modeHandler?.ITERATION_CONTROLS) {
      this._showIterationControls(true);
    }
  }

  async _makeDebugHandler() {
    const debugManager = await this._debugManager.get();
    const flameGraphManager = await this._flameGraphManager.get();

    const debugOpts = debugManager?.getOptions();
    const flameOpts = flameGraphManager?.getOptions();
    const debugCb = debugManager?.getCallback();
    const flameCb = flameGraphManager?.getCallback();

    if (!debugOpts && !flameOpts && !debugCb && !flameCb) return null;

    return {
      getOptions: () => {
        if (!debugOpts && !flameOpts) return null;
        return { ...debugOpts, ...flameOpts };
      },
      getCallback: () => {
        if (!debugCb) return flameCb;
        if (!flameCb) return debugCb;
        return (data) => {
          debugCb(data);
          flameCb(data);
        };
      },
    };
  }

  _solveStatusChanged(isSolving, method) {
    this._stateDisplay.setSolveStatus(isSolving, method);
    this._elements.stop.disabled = !isSolving;
  }

  _handleResultUpdate(result) {
    if (!result) {
      this._solutionDisplay.setSolution();
      this._chaosRegionBorderDisplay.setSolution();
      this._yinYangShadingDisplay.setSolution();
      return;
    }

    const colorFn = this._makeCandidateColorFn(result);
    this._solutionDisplay.setSolution(result.solution, colorFn);
    this._chaosRegionBorderDisplay.setSolution(result.solution, this._searchComplete);
    this._yinYangShadingDisplay.setSolution(result.solution);

    if (result.highlightCells) {
      this._stepHighlighter.setCells(result.highlightCells);
    }

    if (result.diff) {
      this._diffDisplay.renderGridValues(result.diff);
    }
  }

  _makeCandidateColorFn(result) {
    const fns = [];

    if (result.branchCells?.size) {
      fns.push((cellIndex) => {
        // Branch cells take priority for coloring.
        return result.branchCells.has(cellIndex)
          ? 'var(--color-branch-cell)' : null;
      });
    }

    const counts = result.counts;
    const threshold = result.candidateSupportThreshold;
    if (counts && threshold > 1) {
      fns.push((cellIndex, value) => {
        const count = counts[cellIndex]?.[value];
        if (!count || count >= threshold) return null;
        if (count === 1) return 'var(--color-candidate-unique)';
        // Note that the threshold is one more than the limit to detect when
        // we are over the limit.
        if (count === threshold - 1) return 'var(--color-candidate-at-limit)';
        return 'var(--color-candidate-below-limit)';
      });
    }

    if (fns.length === 0) return null;
    if (fns.length === 1) return fns[0];
    return (cellIndex, value) => {
      for (const fn of fns) {
        const color = fn(cellIndex, value);
        if (color) return color;
      }
      return null;
    }
  }

  // Navigation and step guides are disabled while a fetch is in flight, as
  // the runner ignores them then. They are re-enabled by the
  // _handleIterationChange that follows.
  _lockIterationControls(following = false) {
    this._elements.iterationState.classList.add('disabled');
    this._elements.back.disabled = true;
    this._elements.start.disabled = true;
    this._elements.forward.disabled = true;
    this._renderEndButton(following, !following);
  }

  _handleIterationChange(state) {
    this._elements.iterationState.textContent = state.description || '';
    this._elements.iterationState.classList.toggle('disabled', state.fetching);

    this._elements.back.disabled = state.fetching || state.isAtStart;
    this._elements.start.disabled = state.fetching || state.isAtStart;
    this._elements.forward.disabled = state.fetching || state.isAtEnd;
    this._renderEndButton(
      state.following, !state.following && (state.fetching || state.isAtEnd));

    // Build status element from statusData (for step-by-step mode)
    if (state.statusData) {
      this._elements.iterationState.appendChild(
        document.createTextNode(' '));
      this._elements.iterationState.appendChild(
        this._buildStatusElement(state.statusData));
    }
  }

  _renderEndButton(following, disabled) {
    const end = this._elements.end;
    end.disabled = disabled;
    end.replaceChildren(following ? this._pauseIcon : '\u00BB');
    end.title = following ? 'stop following' : 'end';
  }

  _downloadSolutionFile(solutions) {
    // Create the object URL.
    const text = solutions.map(s => toShortSolution(s, this._geometry)).join('\n');
    const blob = new Blob([text], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);

    // Create a dummy element and click it.
    const elem = window.document.createElement('a');
    elem.href = url;
    elem.download = `sudoku-iss-solutions-${localTimestamp()}.txt`;
    document.body.appendChild(elem);
    elem.click();
    document.body.removeChild(elem);
    // Release the file once the download has started.
    window.setTimeout(() => URL.revokeObjectURL(url), 0);
  }

  // Build a DOM element for step-by-step status display.
  _buildStatusElement(statusData) {
    const statusElem = document.createElement('span');

    if (statusData.values && statusData.values.length) {
      statusElem.appendChild(document.createTextNode('{'));
      let first = true;
      for (const value of statusData.values) {
        if (!first) statusElem.appendChild(document.createTextNode(','));
        first = false;

        const valueLink = document.createElement('a');
        valueLink.href = 'javascript:void(0)';
        valueLink.textContent = value;
        valueLink.onclick = () => this._solverRunner.selectValue(value);
        statusElem.appendChild(valueLink);
      }
      statusElem.appendChild(document.createTextNode('}'));
    }

    const statusParts = [];
    if (statusData.isSolution) statusParts.push('[Solution]');
    if (statusData.hasConflict) statusParts.push('[Conflict]');
    statusElem.appendChild(document.createTextNode(' ' + statusParts.join(' ')));

    return statusElem;
  }
}
