const { countOnes16bit, RandomIntGenerator, insertionSortInts } = await import('../util.js' + self.VERSION_PARAM);
const { LookupTables } = await import('./lookup_tables.js' + self.VERSION_PARAM);

export const NO_LINKED_CELL = 0xffff;

// A guess branching at least this many ways that eliminates nothing is demoted
// (see selectNextCandidate).
const MIN_BRANCH_COUNT_FOR_DEMOTE = 5;

export const buildLinkedSearchCells = (handlerSet, numSearchCells) => {
  let linkedCells = null;
  for (const handler of handlerSet) {
    const links = handler.linkedSearchCells();
    if (links.length === 0) continue;

    if (linkedCells === null) {
      linkedCells = new Uint16Array(numSearchCells);
      linkedCells.fill(NO_LINKED_CELL);
    }

    for (let i = 0; i < links.length; i += 2) {
      const cellA = links[i];
      const cellB = links[i + 1];
      linkedCells[cellA] = cellB;
      linkedCells[cellB] = cellA;
    }
  }
  return linkedCells;
};

export class SeenCandidateSet {
  constructor(numSearchCells, numValues) {
    this.enabledInSolver = false;
    this.candidates = new Uint16Array(numSearchCells);
    this._lastInterestingCell = 0;
    this._dirty = false;

    this._numSearchCells = numSearchCells;
    this._numValues = numValues;
    this._candidateSupportThreshold = 1;
    this._totalCandidateCounts = new Uint8Array(numSearchCells * numValues);
  }

  getCandidateCounts() {
    return this._totalCandidateCounts;
  }

  reset() {
    this.enabledInSolver = false;
    if (!this._dirty) return;

    this._dirty = false;
    this.candidates.fill(0);
    this._totalCandidateCounts.fill(0);
    this._lastInterestingCell = 0;
  }

  resetWithThreshold(candidateSupportThreshold) {
    if (candidateSupportThreshold < 1 || candidateSupportThreshold > 255) {
      throw new Error(
        `candidateSupportThreshold must be between 1 and 255, got ${candidateSupportThreshold}`);
    }
    this._candidateSupportThreshold = candidateSupportThreshold;
    this.reset();
  }

  addSolutionGrid(grid) {
    const candidates = this.candidates;
    const counts = this._totalCandidateCounts;
    const numSearchCells = this._numSearchCells;
    const numValues = this._numValues;
    const threshold = this._candidateSupportThreshold;

    for (let i = 0; i < numSearchCells; i++) {
      const value = grid[i];
      const countIndex = i * numValues + LookupTables.toIndex(value);
      const incrementedCount = counts[countIndex] + 1;
      // Saturate at threshold to avoid overflow.
      if (incrementedCount <= threshold) {
        counts[countIndex] = incrementedCount;
        // Set bitmask when threshold reached (for hasInterestingSolutions).
        if (incrementedCount === threshold) {
          candidates[i] |= value;
        }
      }
    }

    this._dirty = true;
  }

  hasInterestingSolutions(grid) {
    const candidates = this.candidates;

    // Check the last cell which was interesting, in case it is still
    // interesting.
    {
      const cell = this._lastInterestingCell;
      if (grid[cell] & ~candidates[cell]) return true;
    }

    // We need to check all cells because we may be validating a cell above
    // us, or finding a value for a cell below us.
    const numCells = candidates.length;
    for (let cell = 0; cell < numCells; cell++) {
      if (grid[cell] & ~candidates[cell]) {
        this._lastInterestingCell = cell;
        return true;
      }
    }
    return false;
  }
}

export class CandidateSelector {
  constructor(geometry, numSearchCells, handlerSet, debugLogger) {
    this._geometry = geometry;
    this._cellOrder = new Uint16Array(numSearchCells);

    this._conflictScores = null;
    this._debugLogger = debugLogger;
    this._numSearchCells = numSearchCells;
    this._optionSelector = null;

    this._decisionHook = null;

    // The candidate count the previously-watched guess left behind.
    this._prevCandidateCount = -1;
    this._linkedCells = buildLinkedSearchCells(handlerSet, numSearchCells);

    const maxBranchCells = Math.max(
      2, geometry.numValues, geometry.numRows, geometry.numCols);
    this._candidateSelectionStates = this._initCandidateSelectionStates(
      numSearchCells, maxBranchCells);
    // _candidateSelectionFlags is used to track whether the
    // _candidateSelectionStates entry is valid.
    this._candidateSelectionFlags = new Uint8Array(numSearchCells);

    this._candidateFinderSet = new CandidateFinderSet(handlerSet, geometry, numSearchCells);
  }

  reset(conflictScores) {
    // Re-initialize the cell indexes in the cellOrder.
    // This is not required, but keeps things deterministic.
    const numSearchCells = this._cellOrder.length;
    for (let i = 0; i < numSearchCells; i++) {
      this._cellOrder[i] = i;
    }

    this._conflictScores = conflictScores;
    this._prevCandidateCount = -1;

    this._candidateSelectionFlags.fill(0);
  }

  // A supported observe/override seam for analysis tools (decision_trace,
  // step_analysis), so they don't wrap the private selection methods. null
  // clears it. Called once per branch node.
  setDecisionHook(hook) {
    this._decisionHook = hook;
  }

  getCellOrder(upto) {
    if (upto === undefined) return this._cellOrder;
    return this._cellOrder.subarray(0, upto);
  }

  getCellAtDepth(cellDepth) {
    return this._cellOrder[cellDepth];
  }

  // selectNextCandidate finds the next candidate to try.
  // cellOrder will be updated such that cellOrder[cellDepth] is the next cell
  // to explore.
  // gridState is the full solver state (cells first, then handler state).
  // Returns a { nextDepth, value, count } object (reused across calls — read it
  // immediately, do not retain):
  //   nextDepth: Index into cellOrder passing all singletons.
  //   value: The candidate value in the nextCells[0].
  //   count: The number of options we selected from:
  //      - If `count` == 1, then this is a known value and the solver will
  //        not return to this node.
  //      - Most of the time, `count` will equal the number of values in
  //        nextCells[0], but it may be less if we are branching on something
  //        other than the cell (e.g. a digit within a house).
  static _selectNextCandidateResult = { nextDepth: 0, value: 0, count: 0 };
  selectNextCandidate(cellDepth, gridState, stepState, isNewNode) {
    const cellOrder = this._cellOrder;
    const best = this._selectBestCandidate(
      gridState, cellOrder, cellDepth, isNewNode);
    let { cellOffset, value, count } = best;
    const totalCandidateCount = best.totalCandidateCount;

    // A fresh node is the direct child of the previous guess. If this node's
    // candidate count equals what that guess left behind, the guess eliminated
    // nothing — demote the cell it fixed (at cellDepth - 1) so we stop picking it.
    if (isNewNode && this._prevCandidateCount >= 0 &&
      totalCandidateCount === this._prevCandidateCount) {
      this._conflictScores.demote(cellOrder[cellDepth - 1]);
    }
    if (cellDepth === 0 && this._debugLogger.logLevel >= 2) {
      this._debugLogger.log({
        loc: 'selectNextCandidate',
        msg: 'Root node',
        args: {
          cell: cellOrder[cellOffset],
          value: LookupTables.toValue(value),
          count
        },
        cells: [cellOrder[cellOffset]],
      }, 2);
    }

    // Consult the decision hook (observes in every mode; may override outside
    // step mode). Before any step-guide adjustment, so it sees the heuristic's
    // own choice.
    if (this._decisionHook !== null && isNewNode && count > 1) {
      [cellOffset, value, count] = this._consultDecisionHook(
        cellDepth, cellOrder, gridState, cellOffset, value, count,
        best.heuristicCell, !stepState);
    }

    // Watch the chosen guess for a child with no propagation eliminations.
    this._prevCandidateCount = isNewNode && count >= MIN_BRANCH_COUNT_FOR_DEMOTE
      ? totalCandidateCount - (countOnes16bit(gridState[cellOrder[cellOffset]]) - 1)
      : -1;

    // Adjust the value for step-by-step.
    if (stepState) {
      if (this._debugLogger.enableStepLogs) {
        this._logSelectNextCandidate(
          'Best candidate:', cellOrder[cellOffset], value, count, cellDepth, isNewNode);
      }

      let adjusted = false;
      [cellOffset, value, adjusted] = this._adjustForStepState(
        stepState, gridState, cellOrder, cellDepth, cellOffset, value);

      if (adjusted) {
        count = countOnes16bit(gridState[cellOrder[cellOffset]]);
        this._candidateSelectionFlags[cellDepth] = 0;
        if (this._debugLogger.enableStepLogs) {
          this._logSelectNextCandidate(
            'Adjusted by user:', cellOrder[cellOffset], value, count, cellDepth, isNewNode);
        }
      }
    }

    const nextCellDepth = this._updateCellOrder(
      cellDepth, cellOffset, count, gridState);

    const result = CandidateSelector._selectNextCandidateResult;
    if (nextCellDepth === 0) {
      result.nextDepth = result.value = result.count = 0;
      return result;
    }

    if (this._debugLogger.enableStepLogs) {
      if (nextCellDepth !== cellDepth + 1) {
        this._debugLogger.log({
          loc: 'selectNextCandidate',
          msg: 'Found extra singles',
          args: {
            count: nextCellDepth - cellDepth - 1,
          },
          cells: cellOrder.subarray(cellDepth + 1, nextCellDepth),
        });
      }
    }

    result.nextDepth = nextCellDepth;
    result.value = value;
    result.count = count;
    return result;
  }

  // Build this branch's decision descriptor, pass it to the hook, and apply any
  // returned override. Returns the (possibly overridden) [cellOffset, value,
  // count]. A custom candidate (flag 1) is a multi-cell house/digit branch
  // (placementCells share placementValue); a plain branch is one cell's values.
  // An override selects a plain cell branch, replacing any pending placement
  // branch. Overrides are disabled in step mode so they cannot fight the guide.
  _consultDecisionHook(cellDepth, cellOrder, gridState, cellOffset, value, count, heuristicCell, allowOverride) {
    const cell = cellOrder[cellOffset];
    const isCustom = this._candidateSelectionFlags[cellDepth] === 1;
    const descriptor = {
      cellDepth, cell, value, count, isCustom, gridState, heuristicCell,
      placementValue: 0, placementCells: null,
      // Lazy: a tool calls snapshot() only for the decisions it ranks; most
      // don't, so the copies (grid, cell order, conflict scores) aren't taken.
      snapshot: () => ({
        grid: gridState.slice(0, this._numSearchCells),
        cellOrder: cellOrder.slice(),
        conflictScores: this._conflictScores.scores.slice(),
        maxValueInfo: { ...this._conflictScores.getMaxValueScore() },
        linkedCells: this._linkedCells,
      }),
    };
    if (isCustom) {
      const state = this._candidateSelectionStates[cellDepth];
      descriptor.placementValue = state.value;
      // state.cells[0..numCells) holds the remaining cells (chosen cell popped);
      // restore chosen-first order.
      descriptor.placementCells = [
        cell, ...state.cells.slice(0, state.numCells).reverse()];
    }
    const override = this._decisionHook(descriptor);
    if (override != null && allowOverride) {
      const newOffset = cellOrder.indexOf(override.cell, cellDepth);
      const mask = gridState[override.cell];
      if (newOffset === -1 || !mask || !(mask & (mask - 1)) ||
        !Number.isInteger(override.value) || override.value <= 0 ||
        (override.value & (override.value - 1)) || !(mask & override.value)) {
        throw new Error('Decision override must select an unfixed cell and one of its values');
      }
      cellOffset = newOffset;
      value = override.value;
      count = countOnes16bit(mask);
      this._candidateSelectionFlags[cellDepth] = 0;
    }
    return [cellOffset, value, count];
  }

  _updateCellOrder(cellDepth, cellOffset, count, grid) {
    const cellOrder = this._cellOrder;
    let frontOffset = cellDepth;

    // Swap cellOffset into the next position, so that it will be processed
    // next.
    const tmp = cellOrder[cellOffset];
    cellOrder[cellOffset] = cellOrder[frontOffset];
    cellOrder[frontOffset] = tmp;
    frontOffset++;
    cellOffset++;

    // If count was greater than 1, there were no singletons.
    if (count > 1) return frontOffset;

    // Move all singletons to the front of the cellOrder.
    const numSearchCells = this._numSearchCells;

    // First skip past any values which are already at the front.
    while (cellOffset === frontOffset && cellOffset < numSearchCells) {
      const v = grid[cellOrder[cellOffset++]];
      if ((v & (v - 1)) === 0) {
        frontOffset++;
        if (v === 0) return 0;
      }
    }

    // Find the rest of the values which are singletons.
    while (cellOffset < numSearchCells) {
      const v = grid[cellOrder[cellOffset]];
      if ((v & (v - 1)) === 0) {
        if (v === 0) return 0;
        const swap = cellOrder[cellOffset];
        cellOrder[cellOffset] = cellOrder[frontOffset];
        cellOrder[frontOffset] = swap;
        frontOffset++;
      }
      cellOffset++;
    }

    return frontOffset;
  }

  _logSelectNextCandidate(msg, cell, value, count, cellDepth, isNewNode) {
    const args = {
      cell: this._geometry.makeCellIdFromIndex(cell),
      value: LookupTables.toValue(value),
      numOptions: count,
      cellDepth: cellDepth,
      isNewNode: isNewNode,
    };
    if (this._candidateSelectionFlags[cellDepth]) {
      args.state = this._candidateSelectionStates[cellDepth];
    }
    this._debugLogger.log(
      { loc: 'selectNextCandidate', msg, args, cells: [cell] });
  }

  // Selects the best candidate, returning a { cellOffset, value, count } object
  // (reused across calls — read it immediately, do not retain).
  static _selectBestCandidateResult = {
    cellOffset: 0, value: 0, count: 0, totalCandidateCount: -1, heuristicCell: -1
  };
  _selectBestCandidate(gridState, cellOrder, cellDepth, isNewNode) {
    const result = CandidateSelector._selectBestCandidateResult;
    result.totalCandidateCount = -1;  // default for the non-branching early returns below
    result.heuristicCell = -1;
    if (isNewNode) {
      // Clear any previous candidate selection state.
      this._candidateSelectionFlags[cellDepth] = 0;
    } else {
      // If we have a special candidate state, then use that.
      // TODO: Try relax the condition that we *must* use this when it is not a singleton.
      if (this._candidateSelectionFlags[cellDepth]) {
        const state = this._candidateSelectionStates[cellDepth];
        const count = state.numCells;
        if (count) {
          result.cellOffset = cellOrder.indexOf(
            state.cells[--state.numCells], cellDepth);
          result.value = state.value;
          result.count = count;
          return result;
        }
        this._candidateSelectionFlags[cellDepth] = 0;
      }
    }

    // Quick check - if the first value is a singleton, then just return without
    // the extra bookkeeping.
    {
      const firstValue = gridState[cellOrder[cellDepth]];
      if ((firstValue & (firstValue - 1)) === 0) {
        result.cellOffset = cellDepth;
        result.value = firstValue;
        result.count = firstValue !== 0 ? 1 : 0;
        return result;
      }
    }

    // Find the best cell to explore next.
    let { cellOffset, totalCandidateCount } = this._selectBestCell(
      gridState, cellOrder, cellDepth);
    result.totalCandidateCount = totalCandidateCount;
    const cell = cellOrder[cellOffset];
    // The plain heuristic cell, before the custom-candidate block below may
    // override cellOffset (reported in the decision descriptor).
    result.heuristicCell = cell;

    // Find the next smallest value to try.
    // NOTE: We will always have a value because:
    //        - we would have returned earlier on domain wipeout.
    //        - we don't add to the stack on the final value in a cell.
    let values = gridState[cell];
    let count = countOnes16bit(values);

    let value = values;
    if (count > 1) {
      // We only need to make choices if there are multiple values.
      if (this._optionSelector !== null) {
        // If we have an option selector, then use it to select a value.
        value = this._optionSelector.selectValue(values, count);
      } else {
        value = values & -values;
      }

      // Wait until our first guess to initialize the candidate finder set.
      if (!this._candidateFinderSet.initialized) {
        this._candidateFinderSet.initialize(gridState);
      }
    }

    const conflictScores = this._conflictScores.scores;

    // Optionally explore custom candidates nominated by constraints.
    //  - Exploring this node for the first time. If we have backtracked here
    //    it is less likely that this will yield a better candidate.
    //  - Currently exploring a cell with more than 2 values.
    //  - Have non-zero conflict scores (and thus score). If the score is 0,
    //    that means that no other cells have a non-zero score.
    if (isNewNode && count > 2 && conflictScores[cell] > 0 && !this._optionSelector) {
      let score = conflictScores[cell] / count;

      const state = this._candidateSelectionStates[cellDepth];
      state.score = score;
      if (this._findCustomCandidates(gridState, cellOrder, cellDepth, state)) {
        count = state.numCells;
        value = state.value;

        cellOffset = cellOrder.indexOf(state.cells[--state.numCells], cellDepth);
        this._candidateSelectionFlags[cellDepth] = 1;
      }
    }

    result.cellOffset = cellOffset;
    result.value = value;
    result.count = count;
    return result;
  }

  static _selectBestCellResult = { cellOffset: 0, totalCandidateCount: -1 };
  _selectBestCell(gridState, cellOrder, cellDepth) {
    // Choose cells based on value count and number of backtracks it caused.
    // NOTE: The constraint handlers are written such that they detect domain
    // wipeouts (0 values), so we should never find them here. Even if they
    // exist, it just means we do a few more useless forced cell resolutions.
    // NOTE: If the scoring is more complicated, it can be useful
    // to do an initial pass to detect 1 or 0 value cells (!(v&(v-1))).

    const result = CandidateSelector._selectBestCellResult;
    const numSearchCells = this._numSearchCells;
    const conflictScores = this._conflictScores.scores;
    const linkedCells = this._linkedCells;

    const { value: maxValue, score: maxValueScore } =
      this._conflictScores.getMaxValueScore();
    const maxValueScoreScaled = maxValueScore * 0.2;

    // Find the cell with the maximum score.
    let maxScore = -1;
    let bestOffset = 0;
    let totalCandidateCount = cellDepth;

    for (let i = cellDepth; i < numSearchCells; i++) {
      const cell = cellOrder[i];
      const values = gridState[cell];
      const count = countOnes16bit(values);
      // If we have a single value then just use it - as it will involve no
      // guessing.
      // NOTE: We could use more efficient check for count() < 1, but it's not
      // worth it as this only happens at most once per loop. The full count()
      // will have to occur anyway for every other iteration.
      if (count <= 1) {
        // Forced single: take it next; -1 marks this as a non-branching node.
        result.cellOffset = i;
        result.totalCandidateCount = -1;
        return result;
      }
      totalCandidateCount += count;

      let scoreUnnormalized = conflictScores[cell];

      if (linkedCells !== null) {
        const linkedCell = linkedCells[cell];
        if (linkedCell !== NO_LINKED_CELL) {
          const linkedValues = gridState[linkedCell];
          if ((linkedValues & (linkedValues - 1)) === 0) {
            scoreUnnormalized <<= 2;
          }
        }
      }

      // If a value has been particularly conflict-prone recently, prefer
      // searching cells that contain that value.
      if (values & maxValue) {
        scoreUnnormalized += maxValueScoreScaled;
      }

      if (scoreUnnormalized > maxScore * count) {
        bestOffset = i;
        // Don't divide until we have to.
        maxScore = scoreUnnormalized / count;
      }
    }

    if (maxScore === 0) {
      // It's rare that maxScore is 0 since all backtrack triggers must be 0.
      // However, in this case we can run a special loop to find the cell with
      // the min count.
      //
      // Looping over the cells again is not a concern since this is rare. It is
      // better to take it out of the main loop.
      bestOffset = this._minCountCellIndex(gridState, cellOrder, cellDepth);
    }

    result.cellOffset = bestOffset;
    result.totalCandidateCount = totalCandidateCount;
    return result;
  }

  // Find the cell index with the minimum candidate count. Return the index into cellOrder.
  _minCountCellIndex(gridState, cellOrder, cellDepth) {
    let minCount = 1 << 16;
    let bestOffset = 0;
    const numSearchCells = this._numSearchCells;
    for (let i = cellDepth; i < numSearchCells; i++) {
      const count = countOnes16bit(gridState[cellOrder[i]]);
      if (count < minCount) {
        bestOffset = i;
        minCount = count;
      }
    }
    return bestOffset;
  }

  _adjustForStepState(stepState, gridState, cellOrder, cellDepth, cellOffset, value) {
    const guide = stepState.stepGuides.get(stepState.step);
    let adjusted = false;

    if (!guide || guide.depth !== cellDepth) {
      return [cellOffset, value, adjusted];
    }

    // If there is a cell guide, then use that.
    if (Number.isInteger(guide.cell)) {
      const newCellOffset = cellOrder.indexOf(guide.cell, cellDepth);
      if (newCellOffset !== -1) {
        cellOffset = newCellOffset;
        adjusted = true;
      }
    }

    if (Number.isInteger(guide.value)) {
      // Use the value from the guide.
      value = LookupTables.fromValue(guide.value);
      adjusted = true;
    } else if (adjusted) {
      // Or if we switched to a guide cell then choose a value which is valid
      // for that cell.
      const cellValues = gridState[cellOrder[cellOffset]];
      value = cellValues & -cellValues;
    }

    return [cellOffset, value, adjusted];
  }

  _findCustomCandidates(gridState, cellOrder, cellDepth, result) {
    const conflictScores = this._conflictScores.scores;
    const finderSet = this._candidateFinderSet;
    finderSet.clearMarks();

    // Determine the minimum value that the conflictScore can take to beat the
    // current score.
    let minCS = Math.ceil(result.score * 2) | 0;

    const numSearchCells = cellOrder.length;
    let foundCandidate = false;
    for (let i = cellDepth; i < numSearchCells; i++) {
      const cell = cellOrder[i];
      // Ignore cells which are too low in priority.
      if (conflictScores[cell] < minCS) continue;

      // Score finders for this cell.
      const indexes = finderSet.getIndexesForCell(cell);
      for (let j = 0; j < indexes.length; j++) {
        if (!finderSet.isMarked(indexes[j])) {
          const finder = finderSet.getAndMark(indexes[j]);
          if (finder.maybeFindCandidate(gridState, conflictScores, result)) {
            minCS = Math.ceil(result.score * 2) | 0;
            foundCandidate = true;
          }
        }
      }
    }

    if (!foundCandidate) return false;

    // Sort cells so that the highest scoring cells are last, and hence
    // searched first.
    insertionSortInts(result.cells, conflictScores, result.numCells);
    return true;
  }

  // This needs to match the fields populated by the CandidateFinders.
  _initCandidateSelectionStates(numSearchCells, maxBranchCells) {
    const backing = new Uint16Array(numSearchCells * maxBranchCells);
    const states = new Array(numSearchCells);
    for (let i = 0; i < numSearchCells; i++) {
      states[i] = {
        score: 0.0,
        value: 0,
        cells: backing.subarray(i * maxBranchCells, (i + 1) * maxBranchCells),
        numCells: 0,
      };
    }
    return states;
  }
}

class CandidateFinderSet {
  constructor(handlerSet, geometry, numSearchCells) {
    this._handlerSet = handlerSet;
    this._geometry = geometry;
    this.initialized = false;
    this._finders = [];

    const indexesByCell = [];
    for (let i = 0; i < numSearchCells; i++) indexesByCell.push([]);
    this._indexesByCell = indexesByCell;
    this._marked = null;
    this._markId = 1;
  }

  initialize(gridState) {
    const geometry = this._geometry;
    const finders = [];
    for (const h of this._handlerSet) {
      finders.push(...h.candidateFinders(gridState, geometry));
    }
    this._finders = finders;

    const indexesByCell = this._indexesByCell;
    for (let i = 0; i < finders.length; i++) {
      const finder = finders[i];
      for (const cell of finder.cells) {
        indexesByCell[cell].push(i);
      }
    }
    this._marked = new Uint16Array(finders.length);
    this._markId = 1;
    this.initialized = true;
  }

  getIndexesForCell(cell) {
    return this._indexesByCell[cell];
  }

  getAndMark(index) {
    this._marked[index] = this._markId;
    return this._finders[index];
  }

  isMarked(index) {
    return this._marked[index] === this._markId;
  }

  clearMarks() {
    if (++this._markId === 0xffff) {
      this._marked.fill(0);
      this._markId = 1;
    }
  }
}

class CandidateFinderBase {
  constructor(cells) {
    this.cells = cells;
  }

  maybeFindCandidate(grid, conflictScores, result) {
    return false;
  }
}

export class CandidateFinders {
  static filterCellsByValue(cells, grid, valueMask) {
    let numCells = cells.length;
    let result = [];
    for (let i = 0; i < numCells; i++) {
      const v = grid[cells[i]];
      // Include the cell if it is contained in the mask and is not fixed.
      if ((v & valueMask) && (v & (v - 1))) {
        result.push(cells[i]);
      }
    }
    if (result.length === 1) result.pop();
    return result;
  }
}

CandidateFinders.RequiredValue = class RequiredValue extends CandidateFinderBase {
  constructor(cells, value, multiplier) {
    super(cells);
    this._multiplier = multiplier || 1;
    this._value = value;
  }

  maybeFindCandidate(grid, conflictScores, result) {
    const cells = this.cells;
    const numCells = cells.length;
    const value = this._value;

    // Count the valid cells (ones which contain the value).
    // Track the maximum conflictScore for determining the score.
    let count = 0;
    let maxCS = 0;
    for (let i = 0; i < numCells; i++) {
      const cell = cells[i];
      if (grid[cell] & value) {
        count++;
        const conflictScore = conflictScores[cell];
        if (conflictScore > maxCS) maxCS = conflictScore;
      }
    }
    // If count is 1, this value is already resolved.
    // Don't bother limiting the maximum count, as the score will
    // naturally be lower in that case.
    if (count < 2) return false;

    const score = maxCS * this._multiplier / count;
    // NOTE: We replace the result if the score is equal.
    // It is better on the benchmarks.
    if (score < result.score) return false;

    result.score = score;
    result.value = value;
    const resultCells = result.cells;
    let k = 0;
    for (let i = 0; i < numCells; i++) {
      const cell = cells[i];
      if (grid[cell] & value) {
        resultCells[k++] = cell;
      }
    }
    result.numCells = k;
    return true;
  }
};

CandidateFinders.House = class House extends CandidateFinderBase {
  _scoreValue(grid, v, conflictScores, result) {
    const cells = this.cells;
    const numCells = cells.length;
    let cell0 = -1;
    let cell1 = 0;
    for (let i = 0; i < numCells; i++) {
      const cell = cells[i];
      if (grid[cell] & v) {
        if (cell0 < 0) {
          cell0 = cell;
        } else {
          cell1 = cell;
          break;
        }
      }
    }

    const score = Math.max(conflictScores[cell0], conflictScores[cell1]) * 0.5;
    // NOTE: We replace the result if the score is equal.
    // It is better on the benchmarks.
    if (score < result.score) return false;

    result.score = score;
    result.value = v;
    const resultCells = result.cells;
    resultCells[0] = cell1;
    resultCells[1] = cell0;
    result.numCells = 2;
    return true;
  }

  maybeFindCandidate(grid, conflictScores, result) {
    const cells = this.cells;
    const numCells = cells.length;

    let allValues = 0;
    let moreThanOne = 0;
    let moreThanTwo = 0;
    for (let i = 0; i < numCells; i++) {
      const v = grid[cells[i]];
      moreThanTwo |= moreThanOne & v;
      moreThanOne |= allValues & v;
      allValues |= v;
    }

    let exactlyTwo = moreThanOne & ~moreThanTwo;
    let foundCandidate = false;
    while (exactlyTwo) {
      let v = exactlyTwo & -exactlyTwo;
      exactlyTwo ^= v;
      foundCandidate = this._scoreValue(grid, v, conflictScores, result) || foundCandidate;
    }
    return foundCandidate;
  }
};

// Uses the base selector to choose cells, then picks a random candidate value.
export class SamplingCandidateSelector extends CandidateSelector {
  constructor(geometry, numSearchCells, handlerSet, debugLogger, seed = 0) {
    super(geometry, numSearchCells, handlerSet, debugLogger);
    this._optionSelector = new RandomOptionSelector(seed);
    // weights[g] multiplies the candidate counts at the first g random guesses.
    this.weights = new Float64Array(numSearchCells + 1);
    this.weights[0] = 1.0;
    this.guesses = 0;
    this._tailDepth = Infinity;

    this.hasTail = false;  // A saved grid is waiting for exact counting.
    this.tailState = null;
  }

  startSample(tailDepth) {
    this.guesses = 0;
    this.resumeSample(tailDepth);
  }

  // Stop when the sample reaches tailDepth guesses; Infinity disables the stop.
  resumeSample(tailDepth) {
    this._tailDepth = tailDepth;
    this.hasTail = false;
  }

  selectNextCandidate(cellDepth, gridState, stepState, isNewNode) {
    const result = CandidateSelector._selectNextCandidateResult;
    if (!isNewNode) {
      result.nextDepth = result.value = result.count = 0;
      return result;
    }

    // Save this node for exact counting instead of making another random guess.
    if (this.guesses >= this._tailDepth) {
      this.hasTail = true;
      this.tailState ??= new Uint16Array(gridState.length);
      this.tailState.set(gridState);
      result.nextDepth = result.value = result.count = 0;
      return result;
    }

    super.selectNextCandidate(cellDepth, gridState, stepState, isNewNode);
    if (result.count > 1) {
      this.weights[this.guesses + 1] = this.weights[this.guesses] * result.count;
      this.guesses++;
    }
    return result;
  }

  getPathWeight() {
    return this.weights[this.guesses];
  }
}

class RandomOptionSelector {
  constructor(randomSeed) {
    this._rnd = new RandomIntGenerator(randomSeed);
  }

  selectValue(values, count) {
    // Pick a random nth bit.
    const n = this._rnd.randomInt(count - 1);
    for (let i = 0; i < n; i++) {
      values = values & (values - 1);
    }
    return values & -values;
  }
}

// ConflictScores counts the number of times a cell is responsible
// for finding a conflict and causing a backtrack. It is exponentially
// decayed so that the information reflects the most recent search areas.
// Cells with a high count are the best candidates for searching as we
// may find the conflict faster. Ideally, this allows the search to
// learn the critical areas of the grid where it is more valuable to search
// first.
export class ConflictScores {
  static DECAY_FREQUENCY = 1 << 14;

  constructor(initialScores, numValues) {
    this.scores = initialScores.slice();
    this._valueScores = new Uint32Array(numValues);

    this._decayCountdown = ConflictScores.DECAY_FREQUENCY;

    // Reused result for getMaxValueScore() to avoid a per-node allocation.
    // Its value only changes when _valueScores changes (i.e. in increment() and
    // decay()), so between those it can be returned directly without rescanning.
    // A score of -1 is the dirty sentinel: a real score is always >= 0, so this
    // signals "must recompute" without needing a separate flag.
    this._maxValueScore = { value: 0, score: -1 };
  }

  increment(cell, valueMask) {
    this.scores[cell]++;

    this._valueScores[LookupTables.toIndex(valueMask)]++;
    this._maxValueScore.score = -1;

    if (--this._decayCountdown === 0) {
      this.decay();
    }
  }

  // Lower a cell's selection priority by halving its conflict score.
  demote(cell) {
    this.scores[cell] >>= 1;
  }

  decay() {
    this._maxValueScore.score = -1;
    const scores = this.scores;
    for (let i = 0; i < scores.length; i++) {
      scores[i] >>= 1;
    }

    // Decay value score faster as they should be more volatile.
    const valueScores = this._valueScores;
    for (let i = 0; i < valueScores.length; i++) {
      valueScores[i] >>= 2;
    }

    this._decayCountdown = ConflictScores.DECAY_FREQUENCY;
  }

  // Returns a reused { value, score } object (do not retain across calls):
  // value = value bit mask (0 if none / insufficient spread)
  // score = score (0 if none / insufficient spread)
  getMaxValueScore() {
    if (this._maxValueScore.score !== -1) return this._maxValueScore;

    const valueScores = this._valueScores;
    let max = 0;
    let value = 0;
    let min = 0x7fffffff;
    for (let i = 0; i < valueScores.length; i++) {
      const s = valueScores[i];
      if (s > max) {
        max = s;
        value = 1 << i;
      }
      if (s && s < min) {
        min = s;
      }
    }

    const result = this._maxValueScore;
    // Only return a value if there is a sufficient spread (max > 1.5 * min),
    // and the max is significant compared to the number of values.
    if (max < valueScores.length || (max << 1) <= min * 3) {
      result.value = 0;
      result.score = 0;
    } else {
      result.value = value;
      result.score = max;
    }
    return result;
  }
}
