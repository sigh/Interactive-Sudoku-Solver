const {
  deferUntilAnimationFrame,
  dynamicJSFileLoader,
  formatNumberMetric,
  formatTimeMs,
  camelCaseToWords,
  clearDOMNode,
  autoSaveField,
} = await import('../util.js' + self.VERSION_PARAM);

export class SolverStateDisplay {
  constructor(bottomDrawer) {
    this._elements = {
      progressContainer: document.getElementById('progress-container'),
      stateOutput: document.getElementById('state-output'),
      progressBar: document.getElementById('solve-progress'),
      progressPercentage: document.getElementById('solve-percentage'),
      solveStatus: document.getElementById('solve-status'),
    };

    this._setUpStateOutput();
    this._stateHistory = new StateHistoryDisplay(bottomDrawer);
    this._isEstimateMode = false;

    this._lazyUpdateState = deferUntilAnimationFrame(
      this._lazyUpdateState.bind(this));
  }

  _lazyUpdateState(state) {
    this._displayStateVariables(state);

    this._updateProgressBar(state);
  }

  _METHOD_TO_STATUS = {
    'solveAllPossibilities': 'Solving',
    'nthSolution': 'Solving',
    'nthStep': '',
    'countSolutions': 'Counting',
    'validateLayout': 'Validating',
    'terminate': 'Aborted',
    'estimatedCountSolutions': 'Estimating',
  };

  setSolveStatus(isSolving, method) {
    if (!isSolving && method === 'terminate') {
      this._elements.solveStatus.textContent = this._METHOD_TO_STATUS[method];
      this._elements.progressContainer.classList.add('solver-status-error');
      return;
    }

    // Show the running method's label while solving, and clear it once the
    // solve stops.
    this._elements.solveStatus.textContent =
      isSolving ? (this._METHOD_TO_STATUS[method] ?? '') : '';
    if (isSolving) {
      this._elements.progressPercentage.style.display =
        this._isEstimateMode ? 'none' : 'inline';
    }
    this._elements.progressContainer.classList.remove('solver-status-error');
  }

  setState(state) {
    this._lazyUpdateState(state);
    // Don't update state history lazily, as that will cause gaps when
    // the window is not active.
    this._stateHistory.add(state);
  }

  setEstimateMode(isEstimateMode) {
    this._isEstimateMode = isEstimateMode;
    this._stateHistory.setEstimateMode(isEstimateMode);
    this._stateVars['estimatedSolutions'].parentNode.style.display =
      isEstimateMode ? 'block' : 'none';
    this._stateVars['estimateSamples'].parentNode.style.display =
      isEstimateMode ? 'block' : 'none';
    this._stateVars['searchSpaceExplored'].parentNode.style.display =
      isEstimateMode ? 'none' : 'block';
    this._stateVars['solutions'].parentNode.style.display =
      isEstimateMode ? 'none' : 'block';
    this._elements.progressPercentage.style.display =
      isEstimateMode ? 'none' : 'inline';
  }

  clear() {
    this._lazyUpdateState.cancel();
    for (const v in this._stateVars) {
      this._stateVars[v].textContent = '';
    }
    this._elements.progressBar.setAttribute('value', 0);
    this._elements.progressPercentage.textContent = '';
    this.setSolveStatus(false, '');
    this._stateHistory.clear();
  }

  _displayStateVariables(state) {
    const counters = state.counters;
    const searchComplete = state.done && !counters.branchesIgnored;

    for (const v in this._stateVars) {
      let text;
      switch (v) {
        case 'solutions':
          this._renderNumberWithGaps(this._stateVars[v], counters[v]);
          if (!searchComplete) {
            this._stateVars[v].appendChild(
              document.createTextNode('+'));
          }
          break;
        case 'estimatedSolutions':
          if (state.estimate) {
            this._renderSolutionEstimate(
              this._stateVars[v], state.estimate, counters.solutions > 0);
          }
          break;
        case 'estimateSamples':
          if (state.estimate) {
            this._renderNumberWithGaps(
              this._stateVars[v], state.estimate.samples);
          }
          break;
        case 'puzzleSetupTime':
          text = state.puzzleSetupTime ? formatTimeMs(state.puzzleSetupTime) : '?';
          this._stateVars[v].textContent = text;
          break;
        case 'runtime':
          text = formatTimeMs(state.timeMs);
          this._stateVars[v].textContent = text;
          break;
        case 'searchSpaceExplored':
          if (!state.estimate) {
            text = (counters.progressRatio * 100).toPrecision(3) + '%';
            if (searchComplete) text = '100%';
            this._stateVars[v].textContent = text;
          }
          break;
        default:
          this._renderNumberWithGaps(this._stateVars[v], counters[v]);
      }
    }
  }

  _renderSolutionEstimate(container, estimate, hasSolution = false) {
    // Never show ~0 after finding a solution, even if its search was discarded.
    const minimum = !estimate.exact && (hasSolution || estimate.solutions > 0) ? 1 : 0;
    this._renderLargeNumber(container, Math.max(minimum, Math.round(estimate.solutions)));

    if (!estimate.exact) {
      container.insertBefore(
        document.createTextNode('~'), container.firstChild);
    }
  }

  _renderLargeNumber(container, n) {
    if (n < 1e6) {
      this._renderNumberWithGaps(container, n);
      return;
    }
    const [mantissa, exponent] = n.toExponential(3).split('e+');
    clearDOMNode(container);
    container.appendChild(
      document.createTextNode(mantissa + '×10'));
    const sup = document.createElement('sup');
    sup.textContent = exponent;
    container.appendChild(sup);
  }

  _TEMPLATE_GAP_SPAN = (() => {
    const span = document.createElement('span');
    span.classList.add('number-gap');
    return span;
  })();

  _renderNumberWithGaps(container, number) {
    clearDOMNode(container);
    const numberStr = number.toString();

    let index = (numberStr.length % 3) || 3;
    container.appendChild(document.createTextNode(
      numberStr.substring(0, index)));
    while (index < numberStr.length) {
      container.appendChild(this._TEMPLATE_GAP_SPAN.cloneNode());
      container.appendChild(document.createTextNode(
        numberStr.substring(index, index + 3)));
      index += 3;
    }
  }

  _updateProgressBar(state) {
    const progress = state.done
      ? 1
      : state.counters.progressRatio + state.counters.branchesIgnored;
    const percent = Math.round(progress * 100);
    if (!this._isEstimateMode) {
      this._elements.progressBar.setAttribute('value', progress);
      this._elements.progressPercentage.textContent = percent + '%';
    }
  }

  _setUpStateOutput() {
    let container = this._elements.stateOutput;
    let vars = [
      'solutions',
      'estimatedSolutions',
      'estimateSamples',
      'guesses',
      'valuesTried',
      'constraintsProcessed',
      'searchSpaceExplored',
      'puzzleSetupTime',
      'runtime',
    ];
    this._stateVars = {};
    for (const v of vars) {
      let elem = document.createElement('div');
      let value = document.createElement('span');
      let title = document.createElement('span');
      title.textContent = camelCaseToWords(v);
      title.className = 'description';
      if (v === 'solutions' || v === 'estimatedSolutions') {
        title.style.fontSize = '16px';
      }
      elem.appendChild(value);
      elem.appendChild(title);
      container.appendChild(elem);

      this._stateVars[v] = value;
    }
  }
}

export class StateHistoryDisplay {
  CHART_HEIGHT = 120;
  AXIS_WIDTH = 50;
  MAX_NUM_STATES = 1000;
  TAB_ID = 'stats';

  constructor(bottomDrawer) {
    this._bottomDrawer = bottomDrawer;
    this._states = [];
    this._statsContainer = null;
    this._statsInitPromise = null;
    this._visible = false;
    this._isEstimateMode = false;

    this._charts = [];
    this._updateCharts = deferUntilAnimationFrame(
      this._updateCharts.bind(this));
    this._setUpChartToggle();

    this.clear();
  }

  add(state) {
    const estimate = state.estimate;
    const newState = {
      timeMs: state.timeMs / 1000,
      guesses: state.counters.guesses,
      searchedPercentage: state.counters.progressRatio * 100,
      skippedPercentage: state.counters.branchesIgnored * 100,
      solutions: state.counters.solutions,
      estimatedSolutions: estimate ? estimate.solutions : 0,
      estimationSamples: estimate ? estimate.samples : 0,
    };

    if (this._states.length && newState.timeMs < this._nextT) {
      // If the new state is too soon then just update last point.
      this._states[this._states.length - 1] = newState;
    } else {
      // The new state is sufficiently new, so add a new data point.
      this._states.push(newState);
      this._nextT = newState.timeMs + this._deltaT;
    }

    // NOTE: Both of these defer work until it needs to be done.
    this._compressStates(this._states);
    this._updateCharts();
  }

  setEstimateMode(isEstimateMode) {
    this._isEstimateMode = isEstimateMode;
    for (const chart of this._charts) {
      const chartContainer = chart.canvas.parentNode.parentNode;
      const yAxis = chart.data.datasets[0].label;
      switch (yAxis) {
        case 'estimatedSolutions':
          chartContainer.style.display = isEstimateMode ? 'block' : 'none';
          break;
        case 'solutions':
        case 'searchedPercentage':
          chartContainer.style.display = isEstimateMode ? 'none' : 'block';
          break;
      }
    }
    this._updateCharts();
  }

  _compressStates(states) {
    if (states.length <= this.MAX_NUM_STATES) return;

    // Figure out the minimum time delta between states.
    const targetCount = this.MAX_NUM_STATES / 2;
    const deltaT = states[states.length - 1].timeMs / targetCount;

    // Remove states which are too close together.
    let j = 0;
    let nextT = 0;
    for (let i = 0; i < states.length - 1; i++) {
      const state = states[i];
      if (state.timeMs >= nextT) {
        nextT = state.timeMs + deltaT;
        states[j++] = state;
      }
    }

    // Always include the last state.
    states[j++] = states[states.length - 1];

    // Truncate the states.
    states.length = j;

    // Update the global deltaT and nextT.
    this._deltaT = deltaT;
    this._nextT = states[states.length - 1].timeMs + deltaT;
  }

  _updateCharts() {
    if (!this._visible || !this._charts.length) {
      return;
    }

    this._eventReplayFn();
    for (const chart of this._charts) {
      if (chart.canvas.offsetParent !== null) chart.update('none');
    }
  }

  clear() {
    this._deltaT = 0;
    this._nextT = 0;
    // NOTE: _states must be updated in place since we have passed it into the
    //       chart.
    this._states.length = 0;
    this._updateCharts();
  }

  _setUpChartToggle() {
    const toggle = document.getElementById('show-stats-charts-input');
    autoSaveField(toggle);

    const setVisible = async (visible) => {
      if (!visible) {
        this._updateCharts.cancel();
        this._bottomDrawer.closeTab(this.TAB_ID);
        this._visible = false;
        return;
      }

      this._visible = true;
      this._bottomDrawer.openTab(this.TAB_ID);
      await this._initStatsContainer();
      this._updateCharts();
    };

    // Sync toggle when tab is closed via drawer.
    this._bottomDrawer.onTabClose(this.TAB_ID, () => {
      toggle.checked = false;
      toggle.dispatchEvent(new Event('change'));
    });

    toggle.onchange = () => setVisible(toggle.checked);
    setVisible(toggle.checked);
  }

  async _initStatsContainer() {
    if (this._statsInitPromise) return this._statsInitPromise;

    this._statsContainer ||= document.getElementById('stats-container');
    const container = this._statsContainer;

    this._statsInitPromise = (async () => {
      try {
        await dynamicJSFileLoader('lib/chart.umd.min.js')();

        const statsBody = container.querySelector('.lazy-body');
        clearDOMNode(statsBody);

        this._addChartDisplay(statsBody,
          'Solutions', 'solutions');
        this._addChartDisplay(statsBody,
          'Estimated solutions', 'estimatedSolutions');
        this._addChartDisplay(statsBody,
          'Progress percentage (searched + skipped)',
          'searchedPercentage', 'skippedPercentage');
        this._addChartDisplay(statsBody,
          'Guesses', 'guesses');

        this._eventReplayFn = this._syncToolTips(this._charts);

        this.setEstimateMode(this._isEstimateMode);
        container.querySelector('.loading-notice').hidden = true;
        container.querySelector('.lazy-body').hidden = false;
      } catch (e) {
        this._statsInitPromise = null;
        this._charts = [];
        const loadingElement = container.querySelector('.loading-notice');
        loadingElement.textContent = `Failed to load charts: ${e.message}`;
        loadingElement.classList.remove('notice-info');
        loadingElement.classList.add('notice-error');
      }
    })();

    return this._statsInitPromise;
  }

  _addChartDisplay(container, title, ...yAxis) {
    const chartContainer = document.createElement('div');
    container.appendChild(chartContainer);

    const titleElem = document.createElement('div');
    titleElem.classList.add('description');
    titleElem.textContent = title;
    chartContainer.appendChild(titleElem);

    const canvasContainer = document.createElement('div');
    canvasContainer.style.height = `${this.CHART_HEIGHT}px`;
    chartContainer.appendChild(canvasContainer);

    const ctx = document.createElement('canvas');
    canvasContainer.appendChild(ctx);
    this._makeChart(ctx, ...yAxis);
    return canvasContainer;
  }

  _makeChart(ctx, ...yAxis) {
    const options = {
      events: [], // We will manually implement hover.
      normalized: true,
      responsive: true,
      maintainAspectRatio: false,
      pointRadius: 0,
      animation: false,
      parsing: {
        xAxisKey: 'timeMs',
      },
      elements: {
        line: { borderWidth: 1 },
      },
      scales: {
        x: {
          type: 'linear',
          grace: 0,
          beginAtZero: true,
          ticks: {
            font: { size: 10 },
            callback: function (...args) {
              // Use function so that `this` is bound.
              return Chart.Ticks.formatters.numeric.apply(this, args) + 's';
            }
          },
        },
        y: {
          stacked: true,
          afterFit: (axis) => { axis.width = this.AXIS_WIDTH; },
          beginAtZero: true,
          ticks: {
            font: { size: 10 },
            callback: formatNumberMetric,
          }
        }
      },
      plugins: {
        legend: {
          display: false,
        },
        tooltip: {
          callbacks: {
            label: StateHistoryDisplay._formatTooltipLabel,
          }
        },
      }
    };
    const data = {
      datasets: yAxis.map((key) => ({
        label: key,
        data: this._states,
        stepped: true,
        parsing: {
          yAxisKey: key,
        },
      }))
    };
    const config = {
      type: 'line',
      data: data,
      options: options,
    };

    const chart = new Chart(ctx, config);
    this._charts.push(chart);
    return chart;
  }

  static _formatTooltipLabel(context) {
    const label = context.dataset.label || '';
    const value = context.parsed.y;
    const formattedValue = (value > 0 && (value < 0.001 || value > 1e6))
      ? value.toExponential(3)
      : value.toLocaleString();
    return `${label}: ${formattedValue}`;
  }

  _syncToolTips(charts) {
    let currentIndex = -1;
    let lastCall = null;

    const onMouseMove = (e, currentChart) => {
      lastCall = [e, currentChart];

      // Find the nearest points.
      const points = currentChart.getElementsAtEventForMode(
        e, 'index', { intersect: false }, true);

      // If it is the currently active index, then nothing needs to change.
      const index = points.length ? points[0].index : -1;
      if (index === currentIndex) return;

      // Update the active elements for all the charts.
      currentIndex = index;
      for (const chart of charts) {
        if (chart.canvas.offsetParent === null) continue;
        const activeElements = [];
        if (points.length) {
          const numDatasets = chart.data.datasets.length;
          for (let i = 0; i < numDatasets; i++) {
            activeElements.push({
              index: index,
              datasetIndex: i,
            });
          }
        }
        chart.tooltip.setActiveElements(activeElements);
        chart.setActiveElements(activeElements);
        chart.render();
      }
    };

    const clearActive = () => {
      lastCall = null;
      currentIndex = -1;
      for (const chart of charts) {
        if (chart.canvas.offsetParent === null) continue;
        chart.tooltip.setActiveElements([]);
        chart.setActiveElements([]);
        chart.render();
      }
    };

    // Setup all charts.
    for (const chart of charts) {
      chart.canvas.onmousemove = e => onMouseMove(e, chart);
      chart.canvas.onmouseleave = clearActive;
    }

    // Pass back a function that will allow us to replay the last call.
    // This is used when the chart is updated to ensure the tooltip is updated
    // if the point under the mouse changes.
    return () => {
      if (!this._states.length) {
        if (currentIndex !== -1) clearActive();
        else lastCall = null;
        return;
      }
      lastCall && onMouseMove(...lastCall);
    };
  }
}
