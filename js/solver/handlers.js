"use strict";

const {
  memoize,
  countOnes16bit,
  isIterable,
  RandomIntGenerator,
  shuffleArray,
  MultiMap,
  sortedArrayCopy,
  insertionSortInts,
  BitSet
} = await import('../util.js' + self.VERSION_PARAM);
const { LookupTables } = await import('./lookup_tables.js' + self.VERSION_PARAM);
const { CellGeometry, GEOMETRY_MAX } = await import('../cell_geometry.js' + self.VERSION_PARAM);
const { fnToBinaryKey, InvalidConstraintError } = await import('../sudoku_constraint.js' + self.VERSION_PARAM);
const { CandidateFinders } = await import('./candidate_selector.js' + self.VERSION_PARAM);

export { InvalidConstraintError };

export class SudokuConstraintHandler {
  static SINGLETON_HANDLER = false;

  // Set by handlers which two separate constructions can produce identically.
  // Such handlers must implement dedupId(), which HandlerSet dedupes on.
  static DEDUPES = false;

  constructor(cells) {
    // This constraint is enforced whenever these cells are touched.
    // cells must not be written to. They can be updated during initialization,
    // but it must replace the array, not modify it.
    this.cells = new Uint16Array(cells || []);
    // By default all constraints are essential for correctness.
    // The optimizer may add non-essential constraints to improve performance.
    this.essential = true;
  }

  // A string uniquely describing this handler, for dedup.
  dedupId() {
    throw new Error(this.constructor.name + ' must implement dedupId()');
  }

  // Enforce the constraint on the grid and return:
  // - `false` if the grid is invalid.
  // - `true` if the grid is valid.
  // - `true` if there are still unknown values and the grid
  //          might be valid.
  enforceConsistency(grid, pQueue) {
    return true;
  }

  // List of cells which must not have the same values as each other.
  exclusionCells() {
    return [];
  }

  // Initialize the grid before solving starts.
  // Return `false` if the grid is invalid, `true` otherwise.
  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    return true;
  }

  // Run after all handlers have been initialized and initialGridCells is populated
  // and includes the full state.
  // readonlyGridState must not be written to! This will lead to incorrect
  // results if the handler is used from within an Or constraint.
  // scratchPool provides nesting-scoped scratch storage shared within one solver.
  postInitialize(readonlyGridState, scratchPool) { }

  priority(geometry) {
    // By default, constraints which constrain more cells have higher priority.
    return this.cells.length;
  }

  candidateFinders(geometry) {
    return [];
  }

  linkedSearchCells() {
    return [];
  }

  debugName() {
    return this.constructor.name;
  }
}

// This handler purely exists to pass information about boxes to the optimizer.
export class BoxRegionInfo extends SudokuConstraintHandler {
  constructor(boxRegions) {
    super();
    this._boxRegions = boxRegions;
  }

  boxRegions() {
    return this._boxRegions;
  }
}

// This handler purely exists to manually adjust the priorities of cells to
// adjust initial cell selection.
export class SearchPriority extends SudokuConstraintHandler {
  constructor(cells, priority) {
    // Don't register cells, so that this handler doesn't get added to the cells
    // and is not invoked during solving or any other calculations.
    super();
    this._priorityCells = cells;
    this._priority = +priority;
    if (!Number.isInteger(this._priority) ||
      this._priority < 0 || this._priority > 0x1fffffff) {
      throw new InvalidConstraintError('Invalid SearchPriority: ' + priority);
    }
  }

  priority() {
    return this._priority;
  }

  priorityCells() {
    return this._priorityCells;
  }
}

export class True extends SudokuConstraintHandler {
}

export class False extends SudokuConstraintHandler {
  constructor(cells = []) {
    // The cells with which to associate the failure, when there are meaningful
    // culprit cells. A zero-cell False is still effective during initialization.
    super(cells);
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    return false;
  }
  enforceConsistency(grid, pQueue) { return false; }
}

export class And extends SudokuConstraintHandler {
  constructor(...handlers) {
    // Exclusion cells need special handlings since they can't be handled
    // directly by the engine.
    const numInitial = handlers.length;
    for (let i = 0; i < numInitial; i++) {
      const exclusionCells = handlers[i].exclusionCells();
      if (exclusionCells.length) {
        handlers.push(
          new AllDifferent(
            exclusionCells,
            AllDifferent.PROPAGATE_WITH_ENFORCER));
      }
    }

    const cells = [...new Set(handlers.flatMap(h => [...h.cells]))];
    super(cells);

    this._handlers = handlers;

    this._debugName = `And(${handlers.map(h => h.debugName()).join(',')})`;
  }

  debugName() {
    return this._debugName;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    // Every child can rely on the exclusions declared by its siblings. Keep
    // these local: an enclosing Or must not apply them to other branches.
    // Reuse the incoming graph when it already contains every required pair.
    if (this._handlers.some(h =>
      !cellExclusions.areMutuallyExclusive(h.exclusionCells()))) {
      cellExclusions = cellExclusions.clone(this._handlers);
    }

    for (const h of this._handlers) {
      if (!h.initialize(initialGridCells, cellExclusions, geometry, stateAllocator)) return false;
    }

    // Mirror any cells the children added during their initialize() (e.g. a
    // nested Or over Givens) so enclosing composites and the engine see them.
    const watchedCells = new Set(this.cells);
    for (const h of this._handlers) {
      for (const cell of h.cells) watchedCells.add(cell);
    }
    if (watchedCells.size !== this.cells.length) {
      this.cells = this.cells.constructor.from(watchedCells);
    }

    // Drop init-only/no-op children (e.g. GivenCandidates, True, or
    // exclusion-only AllDifferent whose enforcer twin was added above).
    this._handlers = this._handlers.filter(h =>
      h.enforceConsistency !== SudokuConstraintHandler.prototype.enforceConsistency
      && !(h instanceof AllDifferent && h.cells.length === 0));

    return true;
  }

  postInitialize(readonlyGridState, scratchPool) {
    for (const h of this._handlers) {
      h.postInitialize(readonlyGridState, scratchPool);
    }
  }

  enforceConsistency(grid, pQueue) {
    const handlers = this._handlers;
    for (let i = 0; i < handlers.length; i++) {
      if (!handlers[i].enforceConsistency(grid, pQueue)) return false;
    }
    return true;
  }
}

export class GivenCandidates extends SudokuConstraintHandler {
  constructor(valueMap) {
    super();
    const normalized = new Map();
    for (const [cell, value] of valueMap) {
      const vals = isIterable(value) ? Array.from(value) : [value];
      const existing = normalized.get(cell);
      if (existing) {
        normalized.set(cell, existing.filter(v => vals.includes(v)));
      } else {
        normalized.set(cell, vals);
      }
    }
    this._valueMap = normalized;
  }

  entries() {
    return this._valueMap ? this._valueMap.entries() : [];
  }

  applyValues(grid, valueOffset) {
    for (const [cell, values] of this._valueMap) {
      let mask = 0;
      for (const v of values) {
        const internal = v - valueOffset;
        if (Number.isInteger(internal) && internal >= 1 && internal <= GEOMETRY_MAX.numValues) {
          mask |= LookupTables.fromValue(internal);
        }
      }
      grid[cell] &= mask;
    }
  }

  initialize(initialGridCells, cellExclusions, geometry) {
    this.applyValues(initialGridCells, geometry.valueOffset);
    this._valueMap = null;
    return true;
  }
}

export class AllDifferent extends SudokuConstraintHandler {
  static PROPAGATE_WITH_EXCLUSION_CELLS = 0;
  // Used by Or/And constraint to enforce when it can't be directly accessed by
  // the engine.
  static PROPAGATE_WITH_ENFORCER = 1;

  constructor(exclusionCells, enforcementType) {
    enforcementType ||= AllDifferent.PROPAGATE_WITH_EXCLUSION_CELLS;
    super(enforcementType === AllDifferent.PROPAGATE_WITH_ENFORCER
      ? exclusionCells : []);

    this._enforcementType = enforcementType;

    this._exclusionCells = sortedArrayCopy(
      exclusionCells, /* removeDuplicates= */ true);
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    const allValues = HandlerUtil.cellsAllValues(
      initialGridCells, this._exclusionCells);
    return this._exclusionCells.length <= countOnes16bit(allValues);
  }

  exclusionCells() {
    return this._enforcementType === this.constructor.PROPAGATE_WITH_EXCLUSION_CELLS
      ? this._exclusionCells : [];
  }

  enforceConsistency(grid, pQueue) {
    // NOTE: This is only called when enforcementType is
    // ENFORCE_WITH_PROPAGATION.
    // Currently a very simple, naive implementation.

    const cells = this.cells;
    const numCells = cells.length;
    for (let i = 0; i < numCells; i++) {
      const cell = cells[i];
      const v = grid[cell];
      if (v & (v - 1)) continue;
      for (let j = 0; j < numCells; j++) {
        if (i !== j && (!(grid[cells[j]] &= ~v))) return false;
      }
    }
    return true;
  }
}

// UniqueValueExclusion handles the case when a cell is set to a specific value.
// It removes that value from all cells which share an all-different constraint
// with this cell.
export class UniqueValueExclusion extends SudokuConstraintHandler {
  static SINGLETON_HANDLER = true;

  constructor(cell) {
    super([cell]);
    this._cell = cell;
    this._cellExclusions = null;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    this._cellExclusions = cellExclusions.getArray(this._cell);
    return true;
  }

  enforceConsistency(grid, pQueue) {
    const exclusionCells = this._cellExclusions;
    const numExclusions = exclusionCells.length;
    const value = grid[this._cell];

    for (let i = 0; i < numExclusions; i++) {
      const exclusionCell = exclusionCells[i];
      const current = grid[exclusionCell];
      if (current & value) {
        const restricted = current ^ value;
        if (!restricted) return false;
        grid[exclusionCell] = restricted;
        pQueue.addForCell(exclusionCell);
      }
    }

    return true;
  }

  priority() {
    return 0;
  }
}

export class ValueDependentUniqueValueExclusion extends SudokuConstraintHandler {
  static SINGLETON_HANDLER = true;

  constructor(cell, valueToCellMap) {
    super([cell]);
    this._cell = cell;
    this._valueToCellMap = valueToCellMap;
  }

  getValueCellExclusions(value) {
    return this._valueToCellMap[value - 1];
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    // Remove cellExclusions, as it would be redundant.
    const exclusions = cellExclusions.getBitSet(this._cell);
    for (let i = 0; i < this._valueToCellMap.length; i++) {
      this._valueToCellMap[i] = new Uint16Array(
        this._valueToCellMap[i].filter(c => !exclusions.has(c)));
    }
    return true;
  }

  enforceConsistency(grid, pQueue) {
    const v = grid[this._cell];

    const index = LookupTables.toIndex(v);

    const exclusionCells = this._valueToCellMap[index];
    const numExclusions = exclusionCells.length;
    for (let i = 0; i < numExclusions; i++) {
      const exclusionCell = exclusionCells[i];
      const current = grid[exclusionCell];
      if (current & v) {
        const restricted = current ^ v;
        if (!restricted) return false;
        grid[exclusionCell] = restricted;
        pQueue.addForCell(exclusionCell);
      }
    }

    return true;
  }

  priority() {
    return 0;
  }
}

export class PerfectAllDifferentValueExclusion extends SudokuConstraintHandler {
  constructor(cells, valueCellExclusions) {
    super(cells);
    this._valueCellExclusions = valueCellExclusions;
  }

  _handleExactlyTwo(grid, v, pQueue) {
    const cells = this.cells;
    const numCells = cells.length;

    let pairIndex = 0;
    for (let i = 0; i < numCells; i++) {
      if (grid[cells[i]] & v) {
        pairIndex = (pairIndex << 16) | cells[i];
      }
    }

    const index = LookupTables.toIndex(v);
    const exclusionCells = this._valueCellExclusions[index].getPairExclusions(
      pairIndex);

    if (exclusionCells.length > 0) {
      // Remove the value from the exclusion cells.
      for (let i = 0; i < exclusionCells.length; i++) {
        const cell = exclusionCells[i];
        const current = grid[cell];
        if (current & v) {
          const restricted = current ^ v;
          if (!restricted) return false;
          grid[cell] = restricted;
          pQueue.addForCell(cell);
        }
      }
    }

    return true;
  }

  enforceConsistency(grid, pQueue) {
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
    while (exactlyTwo) {
      const v = exactlyTwo & -exactlyTwo;
      exactlyTwo ^= v;
      if (!this._handleExactlyTwo(grid, v, pQueue)) {
        return false;
      }
    }
    return true;
  }
}

export class HandlerUtil {
  static cellsAllValues(grid, cells) {
    let allValues = 0;
    for (const cell of cells) {
      allValues |= grid[cell];
    }
    return allValues;
  }

  static exposeHiddenSingles(grid, cells, hiddenSingles) {
    hiddenSingles = hiddenSingles | 0;
    const numCells = cells.length;
    for (let i = 0; i < numCells; i++) {
      const cell = cells[i];
      const value = grid[cell] & hiddenSingles;
      if (value) {
        // If there is more than one value, then this cell has multiple
        // hidden singles, which is a conflict.
        if (value & (value - 1)) return false;
        grid[cell] = value;
      }
    }
    return true;
  }

  static enforceRequiredValueExclusions(grid, cells, values, cellExclusions, pQueue) {
    const numCells = cells.length;
    while (values) {
      const value = values & -values;
      values ^= value;

      // Loop through and find the location of the cells that contain `value`.
      // `pairIndex` is updated such that if there are 1 or 2 locations it
      // holds the cell index or pair index into `cellExclusions`.
      let pairIndex = 0;
      let cellCount = 0;
      for (let i = 0; i < numCells; i++) {
        const cell = cells[i];
        if (grid[cell] & value) {
          pairIndex = (pairIndex << 16) | cell;
          cellCount++;
        }
      }

      if (cellCount === 0) return false;

      // Use cached exclusion lists for 1 cell, 2 cells, or a full (>3) list;
      // otherwise intersect exclusion BitSets across the matching cells.
      // (3-cell lists skip getListExclusions because Sum reuses a mutable
      // 3-cell scratch buffer.)
      let exclusionCells;
      if (cellCount === 2) {
        exclusionCells = cellExclusions.getPairExclusions(pairIndex);
      } else if (cellCount === 1) {
        exclusionCells = cellExclusions.getArray(pairIndex);
      } else if (cellCount === numCells && numCells > 3) {
        exclusionCells = cellExclusions.getListExclusions(cells);
      } else {
        const numWords = cellExclusions.getBitSet(cells[0]).words.length;
        for (let w = 0; w < numWords; w++) {
          let excluded = -1;
          for (let i = 0; i < numCells; i++) {
            const cell = cells[i];
            if (grid[cell] & value) {
              excluded &= cellExclusions.getBitSet(cell).words[w];
              if (!excluded) break;
            }
          }
          while (excluded) {
            const bit = excluded & -excluded;
            excluded ^= bit;
            const cell = BitSet.bitIndex(w, bit);
            if (grid[cell] & value) {
              if (!(grid[cell] ^= value)) return false;
              if (pQueue) pQueue.addForCell(cell);
            }
          }
        }
        continue;
      }

      if (exclusionCells.length && !this.removeRequiredValueExclusions(
        grid, exclusionCells, value, pQueue)) {
        return false;
      }
    }

    return true;
  }

  static removeRequiredValueExclusions(grid, exclusionCells, value, pQueue) {
    // Remove the value from the exclusion cells.
    for (let i = 0; i < exclusionCells.length; i++) {
      const cell = exclusionCells[i];
      const current = grid[cell];
      if (current & value) {
        const restricted = current ^ value;
        if (!restricted) return false;
        grid[cell] = restricted;
        if (pQueue) pQueue.addForCell(cell);
      }
    }

    return true;
  }

  static findExclusionGroups(cells, cellExclusions) {
    const bitset = new BitSet(Math.max(...cells) + 1);

    let bestExclusionGroupData = this.findExclusionGroupsGreedy(
      cells, cellExclusions, this.GREEDY_STRATEGY_FIRST, bitset);

    if (cells.length < 4 || bestExclusionGroupData.groups.length === 1) {
      return bestExclusionGroupData;
    }

    {
      const data = this.findExclusionGroupsGreedy(
        cells, cellExclusions, this.GREEDY_STRATEGY_BEST, bitset);
      if (data.sumOfSquares > bestExclusionGroupData.sumOfSquares) {
        bestExclusionGroupData = data;
      }
    }

    let randomGen = new RandomIntGenerator(0);

    const NUM_TRIALS = 4;

    // Choose `NUM_TRIALS` random orderings of the cells and find the one that
    // generates the best exclusion groups.
    // NOTE: The first ordering is the original (sorted) ordering. This ordering
    //       should work well for little killers and other linear regions.
    //       This is computed above, so that why we start from i = 1 here.
    cells = cells.slice();
    for (let i = 2; i < NUM_TRIALS; i++) {
      shuffleArray(cells, randomGen);
      const data = this.findExclusionGroupsGreedy(
        cells, cellExclusions, this.GREEDY_STRATEGY_FIRST, bitset);

      // Score by sum-of-squares of group sizes.
      // Higher is better (it minimizes the implied sum-range).
      if (data.sumOfSquares > bestExclusionGroupData.sumOfSquares) {
        bestExclusionGroupData = data;
      }
    }

    return bestExclusionGroupData;
  }

  // Use sum-of-squares of group sizes as score for exclusion groups.
  // This favors fewer, larger groups over many smaller groups.
  // It also directly optimizes for minimizing the range of possible sums since:
  //    range = (numCells * numValues) - sumOfSquares.
  static _exclusionGroupScore(groups) {
    let sumOfSquares = 0;
    for (const g of groups) {
      const s = g.length;
      sumOfSquares += s * s;
    }

    return sumOfSquares;
  }

  static exclusionGroupSumInfo(groups, numValues, valueOffset = 0) {
    let range = 0;
    let min = 0;
    let totalCells = 0;
    for (const g of groups) {
      const s = g.length;
      range += (numValues - s) * s;
      min += (s * (s + 1)) >> 1;
      totalCells += s;
    }
    min += totalCells * valueOffset;

    return { range, min, max: range + min };
  }

  // When choosing a candidate, pick the first in order.
  static GREEDY_STRATEGY_FIRST = 0;
  // When choosing a candidate, pick the best fitting (most exclusions).
  static GREEDY_STRATEGY_BEST = 1;

  // Greedily find at most cells.length groups of pairwise mutually exclusive
  // cells. Groups may overlap; discovery is not exhaustive.
  // Seeding from uncovered pairs prevents duplicate groups.
  // Requires distinct cell indices.
  static findOverlappingExclusionGroups(cells, cellExclusions) {
    const n = cells.length;
    const exclusions = cells.map(cell => cellExclusions.getBitSet(cell));
    const covered = new BitSet(n * n);
    const groups = [];
    for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) {
      if (covered.has(i * n + j) || !exclusions[i].has(cells[j])) continue;
      const group = [i, j];
      const candidates = exclusions[i].clone();
      candidates.intersect(exclusions[j]);
      for (let candidate = 0; candidate < n; candidate++) {
        if (candidate === i || candidate === j) continue;
        if (candidates.has(cells[candidate])) {
          group.push(candidate);
          candidates.intersect(exclusions[candidate]);
        }
      }
      groups.push(group.map(index => cells[index]));
      if (groups.length === n) return groups;
      // Mark only pairs the outer loop has yet to visit.
      for (const a of group) for (const b of group) {
        if ((a === i && b > j) || (a > i && b > a)) covered.add(a * n + b);
      }
    }
    return groups;
  }

  static findExclusionGroupsGreedy(cells, cellExclusions, strategy = HandlerUtil.GREEDY_STRATEGY_BEST, bitset = null) {
    const unassigned = bitset || new BitSet(Math.max(...cells) + 1);
    unassigned.clear();
    for (const cell of cells) {
      unassigned.add(cell);
    }
    let numUnassigned = cells.length;

    const groups = [];
    while (numUnassigned > 0) {
      const candidates = unassigned.clone();
      let numCandidates = numUnassigned;
      const group = [];
      // `candidates` only shrinks while this group grows, so a cell that has
      // already been passed over can never become available again.
      let scan = 0;

      // Greedily grow the group into a clique
      while (numCandidates > 0) {
        let bestCell = -1;
        let bestScore = -1;
        if (strategy === this.GREEDY_STRATEGY_FIRST) {
          // Choose the first available cell in the order of `cells`.
          for (; scan < cells.length; scan++) {
            if (candidates.has(cells[scan])) {
              bestCell = cells[scan];
              break;
            }
          }
          if (bestCell !== -1) {
            bestScore = candidates.intersectCount(cellExclusions.getBitSet(bestCell));
          }
        } else {
          // Choose the cell which is mutually exclusive with the most candidates.
          candidates.forEachBit((cell) => {
            const score = candidates.intersectCount(cellExclusions.getBitSet(cell));
            if (score > bestScore || (score === bestScore && cell < bestCell)) {
              bestScore = score;
              bestCell = cell;

              // Can't do better than excluding all candidates.
              if (bestScore === numCandidates - 1) return false;
            }
          });
        }

        // This can only happen if there are self-exclusions.
        // In this case, just give up and add all remaining candidates to the group.
        if (bestCell === -1) {
          candidates.forEachBit((cell) => group.push(cell));
          break;
        }

        group.push(bestCell);
        candidates.remove(bestCell);
        if (bestScore !== numCandidates - 1) {
          candidates.intersect(cellExclusions.getBitSet(bestCell));
        }
        numCandidates = bestScore;
      }

      for (const cell of group) unassigned.remove(cell);
      numUnassigned -= group.length;

      groups.push(group);
    }

    return { groups, sumOfSquares: this._exclusionGroupScore(groups) };
  }

  static findMappedExclusionGroups(cells, cellExclusions) {
    const exclusionGroupsData = this.findExclusionGroups(
      cells, cellExclusions);

    const cellToIndex = new Map();
    for (let i = 0; i < cells.length; i++) cellToIndex.set(cells[i], i);

    exclusionGroupsData.groups = exclusionGroupsData.groups.map(group =>
      group.map(c => cellToIndex.get(c)));

    return exclusionGroupsData;
  }
}

// An AllDifferent where the number of distinct possible values equals
// the number of cells.
export class PerfectAllDifferent extends SudokuConstraintHandler {
  constructor(cells, valueMask) {
    if (!valueMask || countOnes16bit(valueMask) !== cells.length) {
      throw new Error(
        `PerfectAllDifferent valueMask must have ${cells.length} bits set.`);
    }
    super(cells);
    this._valueMask = valueMask;
  }

  valueMask() {
    return this._valueMask;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    return HandlerUtil.cellsAllValues(
      initialGridCells, this.cells) === this._valueMask;
  }

  enforceConsistency(grid, pQueue) {
    const cells = this.cells;
    const numCells = cells.length;

    let allValues = 0;
    let atLeastTwo = 0;
    let fixedValues = 0;
    for (let i = 0; i < numCells; i++) {
      const v = grid[cells[i]];
      atLeastTwo |= allValues & v;
      allValues |= v;
      fixedValues |= (!(v & (v - 1))) * v;  // Avoid branching.
    }

    if (allValues !== this._valueMask) return false;
    if (fixedValues === this._valueMask) return true;

    const hiddenSingles = allValues & ~atLeastTwo & ~fixedValues;
    if (hiddenSingles) {
      if (!HandlerUtil.exposeHiddenSingles(grid, cells, hiddenSingles)) {
        return false;
      }
    }

    return true;
  }

  exclusionCells() {
    return this.cells;
  }

  candidateFinders(geometry) {
    return [
      new CandidateFinders.House(this.cells)
    ];
  }
}

// Determine the number of times each value appears in the provided lines,
// (numCells / numLines), and ensure that each value appears exactly that many
// times.
// This is used for non-square grids where there aren't house constraints on
// each line to better constrain the values. Without it, the solver can easily
// get into a trap where the rest of the grid is not possible because we
// don't have the required values.
export class FullGridRequiredValues extends SudokuConstraintHandler {
  static _lineFixedValues = new Uint16Array(GEOMETRY_MAX.numValues);
  static _linePossibleValues = new Uint16Array(GEOMETRY_MAX.numValues);
  static _linePossibleHiddenSingles = new Uint16Array(GEOMETRY_MAX.numValues);

  constructor(allCells, lines) {
    super(allCells);
    this._lines = lines;
    // Each value must appear in exactly _lineLength of the numValues lines.
    this._lineLength = lines[0].length;
    this._numValues = lines.length;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    if (this._numValues !== geometry.numValues) {
      throw new InvalidConstraintError(
        `FullGridRequiredValues requires lines.length (${this._numValues}) === numValues (${geometry.numValues})`);
    }
    return true;
  }

  enforceConsistency(grid, pQueue) {
    const lines = this._lines;
    const numLines = lines.length;
    const lineLength = this._lineLength;
    const numValues = this._numValues;
    const lineFixedValues = FullGridRequiredValues._lineFixedValues;
    const linePossibleValues = FullGridRequiredValues._linePossibleValues;
    const linePossibleHiddenSingles = FullGridRequiredValues._linePossibleHiddenSingles;

    // First pass per line: compute which values are fixed in the line, which
    // values are still possible in the line (excluding already-fixed values),
    // and which values are hidden singles (appear in exactly one cell).
    for (let li = 0; li < numLines; li++) {
      const line = lines[li];

      let allValues = 0;
      let atLeastTwo = 0;
      let fixedValues = 0;
      for (let j = 0; j < line.length; j++) {
        const v = grid[line[j]];
        atLeastTwo |= allValues & v;
        allValues |= v;
        fixedValues |= (!(v & (v - 1))) * v;  // Avoid branching.
      }
      lineFixedValues[li] = fixedValues;

      // For this handler, "possible" means "can still appear in this line"
      // and excludes values already fixed in the line.
      const possibleValues = allValues & ~fixedValues;
      linePossibleValues[li] = possibleValues;

      // Values which appear in exactly one cell in the line.
      linePossibleHiddenSingles[li] = allValues & ~atLeastTwo & ~fixedValues;
    }

    let requiredPossibleValues = 0;
    for (let valueIndex = 0; valueIndex < numValues; valueIndex++) {
      const valueMask = 1 << valueIndex;

      let satisfied = 0;
      let possible = 0;
      for (let li = 0; li < numLines; li++) {
        satisfied += lineFixedValues[li] & valueMask;
        possible += linePossibleValues[li] & valueMask;
      }
      satisfied >>>= valueIndex;
      possible >>>= valueIndex;

      if (satisfied > lineLength) return false;
      if (satisfied + possible < lineLength) return false;

      // If we've already placed the value in enough lines, forbid it elsewhere.
      if (satisfied === lineLength) {
        const invMask = ~valueMask;
        for (let li = 0; li < numLines; li++) {
          if (!(linePossibleValues[li] & valueMask)) continue;
          const line = lines[li];
          for (let i = 0; i < line.length; i++) {
            const cell = line[i];
            const v = grid[cell];
            const next = v & invMask;
            if (next !== v) {
              if (!(grid[cell] = next)) return false;
              pQueue.addForCell(cell);
            }
          }
        }
        continue;
      }

      // If all remaining possible lines must contain the value, we can enforce
      // hidden singles in those lines.
      if (satisfied + possible === lineLength) {
        requiredPossibleValues |= valueMask;
      }
    }

    if (requiredPossibleValues) {
      for (let li = 0; li < numLines; li++) {
        // Remove hidden singles.
        const hiddenSingles = linePossibleHiddenSingles[li] & requiredPossibleValues;
        if (hiddenSingles && !HandlerUtil.exposeHiddenSingles(grid, lines[li], hiddenSingles)) {
          return false;
        }
        // Determine if there all the remaining unfixed cells must take the
        // required values.
        const allRequiredValues =
          ((linePossibleValues[li] & requiredPossibleValues) | lineFixedValues[li]);
        const usedCellCount = countOnes16bit(allRequiredValues);
        if (usedCellCount > lineLength) return false;
        if (usedCellCount === lineLength) {
          // All the cells must take the required values.
          const removeValues = ~allRequiredValues;
          for (let j = 0; j < lines[li].length; j++) {
            const cell = lines[li][j];
            const v = grid[cell];
            if (v & removeValues) {
              if (!(grid[cell] &= allRequiredValues)) return false;
              pQueue.addForCell(cell);
            }
          }
        }
      }
    }

    return true;
  }
}

export class BinaryConstraint extends SudokuConstraintHandler {
  constructor(cell1, cell2, key) {
    super([cell1, cell2]);
    this._key = key;
    this._tables = [];
  }

  static DEDUPES = true;

  dedupId() {
    return [this.constructor.name, this._key, ...this.cells].join('-');
  }

  key() {
    return this._key;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    const lookupTables = LookupTables.get(geometry.numValues);
    this._tables = lookupTables.forBinaryKey(this._key);

    this._exclusionsCellsForRequiredValues = null;

    // If the key is transitive, then there will never be required value.
    // This is a sufficient but not necessary condition. However, it is
    // enough to identify that Thermo can't be optimized this way.
    const isTransitive = lookupTables.binaryKeyIsTransitive(this._key);
    if (!isTransitive) {
      const pairIndex = (this.cells[0] << 16) | this.cells[1];
      const exclusionsCells = cellExclusions.getPairExclusions(pairIndex);
      if (exclusionsCells?.length) {
        this._exclusionsCellsForRequiredValues = exclusionsCells;
      }
    }

    // If no values are legal at the start, then this constraint is invalid.
    return this._tables[0][lookupTables.allValues] !== 0;
  }

  enforceConsistency(grid, pQueue) {
    const cells = this.cells;
    const cell0 = cells[0];
    const cell1 = cells[1];
    const tables = this._tables;
    const v0 = grid[cell0];
    const v1 = grid[cell1];

    const v0New = grid[cell0] = v0 & tables[1][v1];
    const v1New = grid[cell1] = v1 & tables[0][v0];

    if (!(v0New && v1New)) return false;
    if (v0 !== v0New) pQueue.addForCell(cell0);
    if (v1 !== v1New) pQueue.addForCell(cell1);

    // If transitive, then required value exclusion is not possible.
    if (this._exclusionsCellsForRequiredValues === null) return true;

    // Require value exclusion is only needed if neither cell is fixed.
    if ((v0New & (v0New - 1)) === 0 || (v1New & (v1New - 1)) === 0) return true;

    // Check values that appear in both cells.
    let values = v0New & v1New;
    let requiredValues = 0;
    while (values) {
      const value = values & -values;
      values ^= value;

      // Check if this value is required if the other cell doesn't have it.
      // Checking in one direction is sufficient, since this proves that no
      // valid pair exists.
      if ((tables[0][v0New ^ value] & v1New) === value) {
        requiredValues |= value;
      }
    }

    // Remove required value exclusions.
    while (requiredValues) {
      const value = requiredValues & -requiredValues;
      requiredValues ^= value;
      if (!HandlerUtil.removeRequiredValueExclusions(
        grid, this._exclusionsCellsForRequiredValues, value, pQueue)) {
        return false;
      }
    }

    return true;
  }
}

export class BinaryPairwise extends SudokuConstraintHandler {
  static _prefixCache = new Uint16Array(0);
  static _allChangedWords = new Uint32Array(0);

  constructor(key, cells, enableHiddenSingles = false) {
    super(cells);
    this._key = key;
    this._table = null;
    this._allValues = 0;
    this._isAllDifferent = false;
    this._validCombinationInfo = null;
    this._cellExclusions = null;
    this._enableHiddenSingles = !!enableHiddenSingles;
    this._changedWordCount = (this.cells.length + 31) >>> 5;
  }

  static DEDUPES = true;

  dedupId() {
    return [this.constructor.name, this._key, ...this.cells].join('-');
  }

  key() {
    return this._key;
  }

  hiddenSinglesEnabled() {
    return this._enableHiddenSingles;
  }

  static _isKeySymmetric(key, numValues) {
    const [table0, table1] = LookupTables.get(numValues).forBinaryKey(key);
    return table0 === table1;
  }

  static _tableIsAllDifferent(table, numValues) {
    for (let i = 0; i < numValues; i++) {
      const v = 1 << i;
      // Check if both cells having the same value is legal.
      if (table[v] & v) return false;
    }
    return true;
  }

  // _exactCombinationsTable says whether a combination is valid.
  //  - `key` must be an all-different constraint.
  //  - Rows with `n` bits set represent the n-cell constraints.
  //  - The values are only 1 or 0 to indicate validity.
  static _exactCombinationsTable = memoize((key, numValues) => {
    const table = LookupTables.get(numValues).forBinaryKey(key)[0];
    if (!this._tableIsAllDifferent(table, numValues)) throw new Error('Not implemented');

    const combinations = 1 << numValues;
    const exactCombinations = new Uint8Array(combinations);
    // Seed the table with all valid pairs.
    for (let i = 0; i < numValues; i++) {
      const vi = 1 << i;
      const allowed = table[vi];
      for (let j = i + 1; j < numValues; j++) {
        const vj = 1 << j;
        if (allowed & vj) {
          exactCombinations[vi | vj] = 1;
        }
      }
    }

    // Build up the rest of the table.
    for (let i = 0; i < combinations; i++) {
      if (countOnes16bit(i) < 3) continue;
      let iMin = i & -i;
      let iRest = i ^ iMin;
      // If it's not valid with one less value, adding more cells won't help.
      if (!exactCombinations[iRest]) continue;
      // Ensure iBit is consistent with the rest.
      if (!(iRest & ~table[iMin])) {
        exactCombinations[i] = 1;
      }
    }

    return exactCombinations;
  });

  // _validCombinationInfoTable gives information about valid combinations.
  //  - `key` must be an all-different constraint.
  //  - The lower 16 bits of each row are the valid values.
  //  - The higher 16 bits of each row are the required values.
  static _validCombinationInfoTable = memoize((key, numValues, numCells) => {
    const exactCombinations = this._exactCombinationsTable(key, numValues);

    const combinations = 1 << numValues;
    const validCombinationInfo = new Uint32Array(combinations);
    for (let i = 0; i < combinations; i++) {
      const count = countOnes16bit(i);
      // If we don't have enough cells we can't be valid.
      if (count < numCells) continue;
      // If we have the right number of cells then initialize the row.
      if (count === numCells) {
        if (exactCombinations[i]) {
          validCombinationInfo[i] = (i << 16) | i;
        }
        continue;
      }

      // Otherwise combine all the valid subsets.
      validCombinationInfo[i] = 0xffff << 16;
      let iBits = i;
      while (iBits) {
        const iBit = iBits & -iBits;
        iBits ^= iBit;
        if (validCombinationInfo[i ^ iBit]) {
          validCombinationInfo[i] |= validCombinationInfo[i ^ iBit] & 0xffff;
          validCombinationInfo[i] &= validCombinationInfo[i ^ iBit] | 0xffff;
        }
      }
      // Clear if there were no valid values.
      if (!(validCombinationInfo[i] & 0xffff)) validCombinationInfo[i] = 0;
    }

    return validCombinationInfo;
  });

  validate(numValues) {
    if (!this.constructor._isKeySymmetric(this._key, numValues)) {
      throw new Error('Function for BinaryPairwise must be symmetric. Key: ' + this._key);
    }
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    const lookupTables = LookupTables.get(geometry.numValues);
    this.validate(geometry.numValues);

    // The key must be symmetric, so we just need the one table.
    this._table = lookupTables.forBinaryKey(this._key)[0];
    this._allValues = lookupTables.allValues;

    if (BinaryPairwise._prefixCache.length <= this.cells.length) {
      BinaryPairwise._prefixCache = new Uint16Array(this.cells.length + 1);
    }
    if (BinaryPairwise._allChangedWords.length < this._changedWordCount) {
      BinaryPairwise._allChangedWords = new Uint32Array(this._changedWordCount);
    }

    // A pairwise constraint with fewer than two cells has no pairs to enforce,
    // so it is trivially satisfied. Leave it as a non-all-different no-op.
    if (this.cells.length < 2) return true;

    this._isAllDifferent = this.constructor._tableIsAllDifferent(
      this._table, geometry.numValues);
    if (this._isAllDifferent) {
      // Only apply this for all-different constraints for now. Can generalize
      // in the future if required.
      this._validCombinationInfo = this.constructor._validCombinationInfoTable(
        this._key, geometry.numValues, this.cells.length);

      this._cellExclusions = cellExclusions;
    }

    // If no values are legal at the start, then this constraint is invalid.
    return this._table[lookupTables.allValues] !== 0;
  }

  _enforceRequiredValues(grid, cells, requiredValues, pQueue) {
    const numCells = cells.length;

    // Calculate the information required to constraint requiredValues.
    let allValues = 0;
    let nonUniqueValues = 0;
    let fixedValues = 0;
    for (let i = 0; i < numCells; i++) {
      const v = grid[cells[i]];
      nonUniqueValues |= allValues & v;
      allValues |= v;
      fixedValues |= (!(v & (v - 1))) * v;  // Avoid branching.
    }

    if (allValues === fixedValues) return true;

    // Run exposeHiddenSingles if we've been asked.
    // (At the moment this isn't a net win for all constraints).
    if (this._enableHiddenSingles) {
      const hiddenSingles = requiredValues & ~nonUniqueValues & ~fixedValues;
      if (hiddenSingles) {
        if (!HandlerUtil.exposeHiddenSingles(grid, cells, hiddenSingles)) {
          return false;
        }
      }
    }

    // Enforce all the non-unique required values.
    // Exclude fixedValues, they will be handled by the main solver loop,
    // which will also propagate the changes.
    const nonUniqueRequired = requiredValues & nonUniqueValues & ~fixedValues;
    if (!HandlerUtil.enforceRequiredValueExclusions(
      grid, cells, nonUniqueRequired, this._cellExclusions, pQueue)) return false;

    return true;
  }

  // Check if unique values in a cell depend on unique values in the same
  // cell for support.
  _enforceCellUniqueValues(grid, cells, uniqueValues, allValues) {
    const numCells = cells.length;
    const validCombinationInfo = this._validCombinationInfo;

    for (let i = 0; i < numCells; i++) {
      const v = grid[cells[i]];
      // Find the unique values in this cell.
      const cellUniqueValues = v & uniqueValues;
      if (!(cellUniqueValues & (cellUniqueValues - 1))) continue;
      // We have multiple unique values, so we can check if each is valid.
      let values = cellUniqueValues;
      while (values) {
        const value = values & -values;
        values ^= value;
        // Since the unique values are mutually exclusive we can check the valid
        // combinations without the other cellUniqueValues.
        const info = validCombinationInfo[allValues ^ (cellUniqueValues ^ value)];
        // Check if the value is still part of a valid combination.
        if (!(info & value)) {
          if (!(grid[cells[i]] &= ~value)) {
            return false;
          }
        }
      }
    }

    return true;
  }

  enforceConsistency(grid, pQueue) {
    const cells = this.cells;
    const numCells = cells.length;

    const table = this._table;

    // Use prefix cache to enforce all pairwise constraints in O(n) per iteration.
    // Forward pass: build prefix[i] = table[v0] & table[v1] & ... & table[v_{i-1}]
    // Backward pass: accumulate suffix while enforcing constraints.
    // For cell i, the valid values are: v_i & prefix[i] & suffix
    const prefix = BinaryPairwise._prefixCache;
    prefix[0] = this._allValues;

    const allChangedWords = BinaryPairwise._allChangedWords;
    const wordCount = this._changedWordCount;
    // Cheaper than `fill` for the typical single word.
    for (let w = 0; w < wordCount; w++) allChangedWords[w] = 0;
    let firstChanged = 0;

    while (firstChanged < numCells) {
      // Forward pass: build prefix cache from first changed cell.
      for (let i = firstChanged; i < numCells; i++) {
        prefix[i + 1] = prefix[i] & table[grid[cells[i]]];
      }

      // Backward pass: accumulate suffix and enforce constraints.
      firstChanged = numCells;
      let suffix = prefix[0];
      for (let i = numCells - 1; i >= 0; i--) {
        const v = grid[cells[i]];
        const vNew = v & prefix[i] & suffix;
        if (v !== vNew) {
          if (!(grid[cells[i]] = vNew)) {
            return false;
          }
          firstChanged = i;
          const bit = 1 << (i & 31);
          const word = i >>> 5;
          if ((bit & allChangedWords[word]) === 0) {
            allChangedWords[word] |= bit;
            pQueue.addForCell(cells[i]);
          }
        }
        suffix &= table[v];
      }
    }

    // The rest of the different is for when the values must be unique.
    if (!this._isAllDifferent) return true;

    let allValues = 0;
    let nonUniqueValues = 0;
    for (let i = 0; i < numCells; i++) {
      const v = grid[cells[i]];
      nonUniqueValues |= allValues & v;
      allValues |= v;
    }

    // Filter out values which aren't in any valid combination.
    const validCombinationInfo = this._validCombinationInfo[allValues];
    const validValues = validCombinationInfo & 0xffff;
    if (!validValues) return false;
    if (validValues !== allValues) {
      for (let i = 0; i < numCells; i++) {
        if (grid[cells[i]] & ~validValues) {
          if (!(grid[cells[i]] &= validValues)) return false;
          pQueue.addForCell(cells[i]);
        }
      }
    }

    // Enforce any required values that exist (values in every valid
    // combination).
    const requiredValues = (validCombinationInfo >> 16) & 0xffff;
    if (requiredValues) {
      if (!this._enforceRequiredValues(grid, cells, requiredValues, pQueue)) {
        return false;
      }
    }

    // Check if unique values in a cell depend on unique values in the same
    // cell for support.
    const uniqueValues = validValues & ~nonUniqueValues;
    if (uniqueValues & (uniqueValues - 1)) {
      if (!this._enforceCellUniqueValues(grid, cells, uniqueValues, validValues)) {
        return false;
      }
    }

    return true;
  }
}

export class Skyscraper extends SudokuConstraintHandler {
  constructor(cells, numVisible) {
    super(cells);
    this._numVisible = +numVisible;
    this._numValues = 0;
    this._maxValue = 0;
    this._forwardStates = null;
    this._backwardStates = null;
    this._allStates = null;
    this._zeroMask = 0;

    if (!Number.isInteger(this._numVisible) || this._numVisible <= 0) {
      throw new InvalidConstraintError('Skyscraper visibility target must be > 0');
    }
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    const allValues = HandlerUtil.cellsAllValues(initialGridCells, this.cells);
    if (!allValues) return false;
    this._numValues = LookupTables.maxValue(allValues);
    this._maxValue = LookupTables.fromValue(this._numValues);
    this._zeroMask = geometry.valueOffset < 0 ? 1 : 0;
    // Can't see more buildings than exist.
    if (this._numVisible > this.cells.length) return false;

    // Terminal max height must be >= min(numCells, numValues) (for full or
    // longer rows this equals maxValue).
    const numCells = this.cells.length;
    const minMaxHeight = Math.min(numCells, this._numValues);
    this._terminalMask = (1 << this._numValues) - (1 << (minMaxHeight - 1));

    [this._forwardStates, this._backwardStates, this._allStates] = (
      this.constructor._makeStateArrays(numCells, this._numVisible));
    return true;
  }

  static _baseBuffer = new Uint16Array(
    (GEOMETRY_MAX.numValues * 2) * GEOMETRY_MAX.numValues);

  // The state arrays are all backed by a single buffer.
  // - We have two so that separate forward and backward states can be kept to
  //   avoid having to clear arrays in the middle of the algorithm.
  // - We also return a buffer covering all the states so that it can easily
  //   be cleared at the start of the algorithm.
  static _makeStateArrays(numCells, target) {
    const needed = numCells * 2 * target;
    if (this._baseBuffer.length < needed) {
      this._baseBuffer = new Uint16Array(needed);
    }
    const buffer = this._baseBuffer;
    const matrix0 = [];
    const matrix1 = [];
    for (let i = 0; i < numCells; i++) {
      matrix0.push(buffer.subarray(i * target, (i + 1) * target));
      matrix1.push(buffer.subarray(
        (numCells + i) * target, (numCells + i + 1) * target));
    }
    return [matrix0, matrix1, buffer.subarray(0, needed)];
  }

  enforceConsistency(grid, pQueue) {
    const cells = this.cells;
    const target = this._numVisible;
    const numCells = cells.length;
    const maxValue = this._maxValue;
    const zeroMask = this._zeroMask;

    // This resets the states for both the forward and backward pass.
    this._allStates.fill(0);

    // forwardStates records the possible max heights at each visibility.
    // `forwardStates[i][vis] & (1 << (h-1)) === 1` means that:
    //   When vis cells are visible up to the ith cell, then h is a valid
    //   height for the current highest cell.
    // backwardStates is the same, but is used in the backward pass to avoid
    // having to have a temporary buffer and clear it each time.
    const forwardStates = this._forwardStates;

    // All the values in the first cell are valid for visibility === 1.
    // With 0-based values, external 0 (internal 1) doesn't count as visible.
    const v0 = grid[cells[0]];
    forwardStates[0][0] = v0 & ~zeroMask;
    let firstCellZero = v0 & zeroMask;

    // Forward pass to determine the possible heights for each visibility.
    let lastMaxHeightIndex = numCells - 1;
    for (let i = 1; i < numCells; i++) {
      const prevStates = forwardStates[i - 1];
      const currStates = forwardStates[i];

      const v = grid[cells[i]];
      const higherThanMinV = -(v & -v) << 1;

      {
        // Unroll j = 0, since only Case 1 applies.
        currStates[0] = prevStates[0] & higherThanMinV;
        // If the first cell could be zero, cell 1 can start the sequence.
        if (firstCellZero && i === 1) currStates[0] |= v & ~zeroMask;
      }
      for (let j = 1; j <= i && j < target; j++) {
        // Case 1: cells[i] is not visible.
        //  - Visibility stays the same.
        //  - Only keep those states which are higher than our minimum value.
        let newState = prevStates[j] & higherThanMinV;

        // Case 2: cells[i] is visible.
        //  - Visibility increments.
        //  - The only valid values are those that are higher than the previous
        //    state.
        {
          const s = prevStates[j - 1];
          // NOTE: s === 0 => higherThanMinS === 0, so we don't need to special
          // case 0.
          const higherThanMinS = -(s & -s) << 1;
          newState |= v & higherThanMinS;
        }
        currStates[j] = newState;
      }

      // If the maxValue cell is known, then nothing afterwards matters.
      // This is an optimizations.
      if (v === maxValue) {
        lastMaxHeightIndex = i;
        break;
      }
    }

    // Anything after the first maxValue can't also be a maxValue.
    for (let i = lastMaxHeightIndex + 1; i < numCells; i++) {
      if (!(grid[cells[i]] &= ~maxValue)) return false;
    }

    // Set the final state to the valid terminal states.
    // Updated states are collected into backwardStates.
    const backwardStates = this._backwardStates;
    const terminalState = forwardStates[lastMaxHeightIndex][target - 1] & this._terminalMask;
    if (!terminalState) return false;
    backwardStates[lastMaxHeightIndex][target - 1] = terminalState;

    // Backward pass to constraint the states that we found based on our
    // knowledge of what the terminal state must be.
    for (let i = lastMaxHeightIndex; i > 0; i--) {
      // Each iteration determines the possible values for cells[i] while
      // calculating the states for backwardStates[i-1].
      const newStates = backwardStates[i - 1];
      const oldStates = forwardStates[i - 1];
      const cell = cells[i];
      const cellV = grid[cell];

      let valueMask = 0;
      for (let j = 0; j < target; j++) {
        const currentState = backwardStates[i][j];
        // Skip this state if it is not possible.
        if (!currentState) continue;

        // Case 1: cells[i] is not visible.
        //  - Visibility stays the same.
        //  - Keep those states which are the same as the current cell.
        //  - Grid values must below the maximum state.
        {
          const validStates = oldStates[j] & currentState;
          if (validStates) {
            newStates[j] |= validStates;
            // The grid value must be hidden.
            // We can only have grid values lower than the maximum state.
            const maxS = LookupTables.maxValue(validStates);
            valueMask |= (1 << (maxS - 1)) - 1;
          }
        }

        // Case 2: cells[i] is visible.
        //  - Visibility has incremented.
        //  - The current state must be one of the current grid values.
        //  - Previous states are only valid if they are lower than our maximum
        //    value.
        if (j > 0) {
          const visibleCurrentState = currentState & cellV;
          const maxS = LookupTables.maxValue(visibleCurrentState);
          // NOTE: maxS === 0 => validStates === 0
          const validStates = oldStates[j - 1] & (((1 << maxS) - 1) >> 1);
          if (validStates) {
            newStates[j - 1] |= validStates;
            // This grid value must be visible.
            // The valid values are the current state.
            valueMask |= visibleCurrentState;
          }
        }

      }

      // If the first cell could be zero, cell 1's backward-validated
      // values are valid as the first visible building.
      if (firstCellZero && i === 1) {
        const cell1Start = backwardStates[1][0] & cellV;
        if (cell1Start) valueMask |= cell1Start;
        else firstCellZero = 0;
      }

      const newV = cellV & valueMask;
      if (!newV) return false;
      grid[cell] = newV;
    }

    // The first cell is all those values for which visibility === 1 is valid.
    // If the first cell can be zero, preserve that candidate.
    if (!(grid[cells[0]] &= backwardStates[0][0] | firstCellZero)) {
      return false;
    }

    return true;
  }
}

export class HiddenSkyscraper extends SudokuConstraintHandler {
  constructor(cells, firstHiddenValue) {
    super(cells);
    this._firstHiddenValue = +firstHiddenValue;
    if (!Number.isInteger(this._firstHiddenValue)) {
      throw new InvalidConstraintError(
        'Invalid HiddenSkyscraper value: ' + firstHiddenValue);
    }
    this._targetV = -1;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    if (this._firstHiddenValue < geometry.minValue() ||
      this._firstHiddenValue > geometry.maxValue()) {
      this._targetV = 0;
      return false;
    }
    this._targetV = LookupTables.fromOffsetValue(
      this._firstHiddenValue, geometry.valueOffset);
    // If the hidden value is first it will always be visible.
    if (!(initialGridCells[this.cells[0]] &= ~this._targetV)) return false;
    return true;
  }

  enforceConsistency(grid, pQueue) {
    const cells = this.cells;
    const numCells = cells.length;
    const targetV = this._targetV;
    const moreThanTarget = -targetV << 1;

    // The first cell is always visible.
    let allowedSkyscrapers = grid[cells[0]];
    let i = 1;
    let firstTargetIndex = 0;
    for (; i < numCells; i++) {
      const cell = cells[i];
      let v = grid[cell];
      const allowedMask = -(allowedSkyscrapers & -allowedSkyscrapers) << 1;

      if (!firstTargetIndex) {
        // If the this cell has the target, check if it is valid.
        // Otherwise remove it.
        if (v & targetV) {
          if ((allowedSkyscrapers & moreThanTarget)) {
            firstTargetIndex = i;
          } else {
            // We can't populate the target yet.
            v &= ~targetV;
          }
        }

        // The only valid values are those which are higher than the previous state.
        v &= allowedMask | targetV;
      }

      if (grid[cell] !== v) {
        if (!(grid[cell] = v)) return false;
        pQueue.addForCell(cell);
      }

      // Add any values which are higher than the previous state.
      allowedSkyscrapers = v & ~targetV & allowedMask;

      // We've reached the last valid target.
      if (!allowedSkyscrapers) break;
    }

    // If we never saw the target, the grid is invalid.
    if (!firstTargetIndex) return false;

    // Clear the target from all later cells.
    while (++i < numCells) {
      const cell = cells[i];
      if (grid[cell] & targetV) {
        if (!(grid[cell] &= ~targetV)) return false;
        pQueue.addForCell(cell);
      }
    }

    // Backward pass to filter out early values which are too large.
    // That is, skyscrapers which would force the height to increase
    // too fast to reach the target.
    allowedSkyscrapers = -1;
    for (let j = firstTargetIndex - 1; j >= 0; j--) {
      const v = grid[cells[j]];
      const newV = v & allowedSkyscrapers;
      if (newV !== v) {
        if (!(grid[cells[j]] = newV)) return false;
        pQueue.addForCell(cells[j]);
      }
      allowedSkyscrapers = (1 << (LookupTables.maxValue(newV) - 1)) - 1;
    }

    return true;
  }
}

export class Lunchbox extends SudokuConstraintHandler {
  _borderMask = 0;
  _valueMask = 0;
  _distances = null;
  _combinations = null;
  _isHouse = false;

  constructor(cells, sum) {
    super(cells);
    sum = +sum;
    if (!Number.isInteger(sum) || sum < 0) {
      throw new InvalidConstraintError('Invalid sum for sandwich constraint: ' + sum);
    }

    this._sum = sum;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    const sum = this._sum;
    const allValues = HandlerUtil.cellsAllValues(initialGridCells, this.cells);
    if (!allValues) return false;
    const effectiveNumValues = LookupTables.maxValue(allValues);

    if (Lunchbox._validSettings.length < this.cells.length) {
      Lunchbox._validSettings = new Uint16Array(this.cells.length);
      Lunchbox._cellValues = new Uint16Array(this.cells.length);
    }

    this._isHouse = this.cells.length === effectiveNumValues;
    this._valueOffset = geometry.valueOffset;

    if (sum > Lunchbox._maxSum(effectiveNumValues)) return false;

    this._borderMask = Lunchbox._borderMaskFor(effectiveNumValues);
    this._valueMask = ~this._borderMask & LookupTables.allValues(effectiveNumValues);

    const allCombinations = Lunchbox._combinationsFor(effectiveNumValues);
    const distanceRange = Lunchbox._distanceRange(effectiveNumValues);

    this._combinations = allCombinations[sum];
    this._distances = distanceRange[sum];

    if (geometry.valueOffset) {
      // With offset the internal sum varies by distance. Remap per-distance.
      const maxD = effectiveNumValues - 1;
      const combinations = new Array(maxD + 1);
      for (let d = 0; d <= maxD; d++) {
        const s = sum - geometry.valueOffset * (d - 1);
        combinations[d] = allCombinations[s]?.[d] || this._combinations[0];
      }
      this._combinations = combinations;
      this._distances = Lunchbox._distanceRangeForRow(combinations);
    }

    return this._distances[0] <= this._distances[1];
  }

  exclusionCells() {
    return this.cells;
  }

  // Suffixed to keep it distinct from the cached `this._borderMask`.
  static _borderMaskFor(numValues) {
    return 1 | LookupTables.fromValue(numValues);
  }

  // Max sum within the sandwich.
  static _maxSum(numValues) {
    return (numValues * (numValues - 1) / 2) - 1;
  }

  // Possible combinations for values between the sentinels for each possible sum.
  // Grouped by distance.
  static _combinationsFor = memoize((numValues) => {
    const lookupTables = LookupTables.get(numValues);
    const maxSum = this._maxSum(numValues);
    const borderMask = this._borderMaskFor(numValues);

    let table = [];
    const maxD = numValues - 1;
    for (let i = 0; i <= maxSum; i++) {
      const subtable = [];
      table.push(subtable);
      for (let d = 0; d <= maxD; d++) subtable.push([]);
    }

    for (let i = 0; i < lookupTables.combinations; i++) {
      if (i & borderMask) continue;
      let sum = lookupTables.sum[i];
      table[sum][countOnes16bit(i) + 1].push(i);
    }

    for (let i = 0; i <= maxSum; i++) {
      for (let d = 0; d <= maxD; d++) {
        table[i][d] = new Uint16Array(table[i][d]);
      }
    }

    return table;
  });

  static _distanceRangeForRow(row) {
    let dMin = 0;
    while (dMin < row.length && !row[dMin].length) dMin++;
    let dMax = row.length - 1;
    while (dMax >= dMin && !row[dMax].length) dMax--;
    return [dMin, dMax];
  }

  // Distance range between the sentinels for each possible sum.
  // Map combination to [min, max].
  static _distanceRange = memoize((numValues) => {
    return this._combinationsFor(numValues).map(
      row => this._distanceRangeForRow(row));
  });

  // Scratch buffers for reuse so we don't have to create arrays at runtime.
  static _validSettings = new Uint16Array(GEOMETRY_MAX.numValues);
  static _cellValues = new Uint16Array(GEOMETRY_MAX.numValues);

  enforceConsistency(grid, pQueue) {
    const isHouse = this._isHouse;
    const cells = this.cells;
    const numCells = this.cells.length;
    const borderMask = this._borderMask;

    // Cache the grid values for faster lookup.
    const values = Lunchbox._cellValues;
    for (let i = 0; i < numCells; i++) {
      values[i] = grid[cells[i]];
    }

    if (isHouse) {
      // We are using all the digits. This means we know the sentinels are the
      // extreme values, so we can do more aggressive checks.

      // Count the number of border cells.
      let numBorders = 0;
      for (let i = 0; i < numCells; i++) {
        if (values[i] & borderMask) numBorders++;
      }

      // If there are exactly two borders, then we know exactly which cells
      // form the sum. Perform a range check.
      // NOTE: This doesn't save any consistency checks, but does short-circuit
      // all the extra work below, so saves a small bit of time.
      if (numBorders < 2) return false;
      if (numBorders === 2) {
        let i = 0;
        let minMaxSum = 0;
        while (!(values[i++] & borderMask));
        let innerStart = i;
        while (!(values[i] & borderMask)) {
          minMaxSum += LookupTables.minMax16bitValue(values[i]);
          i++;
        }

        const targetSum = this._sum - this._valueOffset * (i - innerStart);
        const minSum = minMaxSum >> 16;
        const maxSum = minMaxSum & 0xffff;
        // It is impossible to make the target sum.
        if (targetSum < minSum || maxSum < targetSum) return false;
        // We've reached the target sum exactly.
        if (minSum === maxSum) return true;
      }
    }

    // Build up a set of valid cell values.
    const validSettings = Lunchbox._validSettings;
    validSettings.fill(0);

    // Iterate over each possible starting index for the first sentinel.
    // Check if the other values are consistent with the required sum.
    // Given that the values must form a house, this is sufficient to ensure
    // that the constraint is fully satisfied.
    let valueMask = this._valueMask;
    const minDist = this._distances[0];
    const maxDist = this._distances[1];
    const maxIndex = numCells - minDist;
    const shift = numCells - 1;
    let prefixValues = 0;
    let pPrefix = 0;
    let vRev = 0;
    for (let i = 0; i < maxIndex; i++) {
      let vi = values[i];
      if (isHouse) {
        // If we don't have a sentinel, move onto the next index.
        if (!(vi &= borderMask)) continue;
        // Determine what the matching sentinel value needs to be.
        vRev = borderMask & ((vi >> shift) | (vi << shift));
      }

      // For each possible gap:
      //  - Determine the currently possible values inside the gap.
      //  - Find every valid combination that can be made from these values.
      //  - Use them to determine the possible inside and outside values.
      let innerValues = 0;
      let pInner = i + 1;
      for (let j = i + minDist; j <= i + maxDist && j < numCells; j++) {
        let vj = values[j];
        if (isHouse) {
          if (!(vj &= vRev)) continue;
        } else {
          // Value mask for values that must be between the sentinels.
          valueMask = LookupTables.valueRangeExclusive(vi | vj);
        }

        while (pInner < j) innerValues |= values[pInner++];
        while (pPrefix < i) prefixValues |= values[pPrefix++];
        let outerValues = prefixValues;
        for (let k = pInner + 1; k < numCells; k++) outerValues |= values[k];
        outerValues &= valueMask;
        const numOuterCells = numCells - (j - i) - 1;

        const combinations = this._combinations[j - i];
        let innerPossibilities = 0;
        let outerPossibilities = 0;
        const disallowedInside = ~(innerValues & valueMask);

        let innerRanges = valueMask;
        let foundValidCombination = false;
        for (let k = 0; k < combinations.length; k++) {
          let c = combinations[k];
          // Check if the inner values can create the combination.
          if (!((disallowedInside & c))) {
            // Check if there are enough outer values for all the outer cells.
            if (countOnes16bit(~c & outerValues) >= numOuterCells) {
              innerPossibilities |= c;
              outerPossibilities |= ~c;
              innerRanges &= LookupTables.valueRangeInclusive(c);
              foundValidCombination = true;
            }
          }
        }

        outerPossibilities &= outerValues;
        // If we found a valid combination, populate validSettings.
        // Note: innerPossibilities or outerPossibilities may be 0 if there
        // are 0 inner or outer cells respectively, but we still need to
        // mark the border cells as valid.
        if (foundValidCombination) {
          let k = 0;
          while (k < i) validSettings[k++] |= outerPossibilities;
          validSettings[k++] |= vi & ~innerRanges;
          while (k < j) validSettings[k++] |= innerPossibilities;
          validSettings[k++] |= vj & ~innerRanges;
          while (k < numCells) validSettings[k++] |= outerPossibilities;
        }
      }
    }

    for (let i = 0; i < numCells; i++) {
      const v = values[i];
      const newV = v & validSettings[i];
      if (!newV) return false;
      if (v !== newV) {
        const cell = cells[i];
        grid[cell] = newV;
        pQueue.addForCell(cell);
      }
    }

    return true;
  }
}

// This only exists to let the solver know this is a jigsaw puzzle, and
// optimize for it.
export class JigsawPiece extends SudokuConstraintHandler {
  constructor(cells) {
    super(cells);
  }
}

export class SameValues extends SudokuConstraintHandler {
  static _buffer1 = new Uint16Array(0);
  static _buffer2 = new Uint16Array(0);

  constructor(...cellSets) {
    // Sort to canonicalize the order, both within and between sets.
    // NOTE: We must copy before sorting (to avoid messing up order for the caller).
    cellSets = cellSets.map(s => sortedArrayCopy(s));
    if (cellSets.length === 2) {
      // Micro-opt for the common case (2 sets).
      if (cellSets[0][0] > cellSets[1][0]) cellSets.reverse();
    } else {
      cellSets.sort((a, b) => a[0] - b[0]);
    }

    const setLen = cellSets[0].length;
    if (!cellSets.every(s => s.length === setLen)) {
      throw new InvalidConstraintError('SameValues must use sets of the same length.');
    }

    super(cellSets.flat());
    this._cellSets = cellSets;
    this._numSets = cellSets.length;
    this._setLen = setLen;
    this._numExclusionSets = setLen;
    this._maxExclusionSize = 1;
    this._settledOffset = 0;
    this._settledMask = 0;
  }

  static DEDUPES = true;

  dedupId() {
    // The sets are canonically ordered and all the same length, so the flat
    // cells plus that length determine them: chunking recovers the sets.
    return `${this.constructor.name}-${this._setLen}-${this.cells.join(',')}`;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    if (SameValues._buffer1.length < this._numSets) {
      SameValues._buffer1 = new Uint16Array(this._numSets);
      SameValues._buffer2 = new Uint16Array(this._numSets);
    }

    // Determine if the cell values must be unique.
    for (const set of this._cellSets) {
      if (cellExclusions.areMutuallyExclusive(set)) {
        this._numExclusionSets = 1;
        this._maxExclusionSize = set.length;
        // It's only worth short-circuiting if we have more than 2 cells per set.
        // Also only on multiple sets, to avoid applying it to the default
        // SameValues constraints added.
        // Every set must remain a permutation of the settled value mask.
        // A set without exclusions could still repeat a value after narrowing.
        if (set.length > 2 && this._numSets > 2 &&
          this._cellSets.every(s => cellExclusions.areMutuallyExclusive(s))) {
          ({ offset: this._settledOffset, mask: this._settledMask } =
            stateAllocator.allocateBit());
        }
        return true;
      }
    }

    // If they are not unique, find the number of exclusion sets.
    for (const set of this._cellSets) {
      const exclusionGroups = HandlerUtil.findExclusionGroups(
        set, cellExclusions).groups;
      // The number of exclusion sets is the minimum for any set, since this
      // constraints all the other sets.
      if (exclusionGroups.length < this._numExclusionSets) {
        this._numExclusionSets = exclusionGroups.length;
      }
      const largestGroup = Math.max(...exclusionGroups.map(g => g.length));
      if (largestGroup > this._maxExclusionSize) {
        this._maxExclusionSize = largestGroup;
      }
    }

    return true;
  }

  static _restrictSet(grid, cells, start, end, valueIntersection, pQueue) {
    for (let j = end - 1; j >= start; j--) {
      const cell = cells[j];
      const value = grid[cell];
      if (value & ~valueIntersection) {
        const restricted = value & valueIntersection;
        if (!restricted) return false;
        grid[cell] = restricted;
        pQueue.addForCell(cell);
      }
    }
    return true;
  }

  enforceConsistency(grid, pQueue) {
    const cells = this.cells;
    const numSets = this._numSets;
    const setLen = this._setLen;

    // Fast path for the common 2-set case (avoids scratch buffer and outer loop).
    if (numSets === 2) {
      let v0 = 0;
      for (let j = 0; j < setLen; j++) v0 |= grid[cells[j]];
      let v1 = 0;
      const end = setLen << 1;
      for (let j = setLen; j < end; j++) v1 |= grid[cells[j]];

      const valueIntersection = v0 & v1;
      if (countOnes16bit(valueIntersection) < this._maxExclusionSize) return false;

      if (v0 !== valueIntersection &&
        !SameValues._restrictSet(grid, cells, 0, setLen, valueIntersection, pQueue)) {
        return false;
      }
      if (v1 !== valueIntersection &&
        !SameValues._restrictSet(grid, cells, setLen, end, valueIntersection, pQueue)) {
        return false;
      }

      return this._numExclusionSets === 1
        || this._enforceCounts(grid, pQueue, valueIntersection);
    }

    if (this._settledMask && (grid[this._settledOffset] & this._settledMask)) return true;

    const valueBuffer = SameValues._buffer1;

    // Determine the possible values for each set.
    let valueIntersection = -1;
    let allValues = 0;
    let idx = 0;
    for (let i = 0; i < numSets; i++) {
      let values = 0;
      const end = idx + setLen;
      for (; idx < end; idx++) {
        values |= grid[cells[idx]];
      }
      valueBuffer[i] = values;
      allValues |= values;
      valueIntersection &= values;
    }

    // We need at least enough values to fill the largest exclusion set.
    const intersectionSize = countOnes16bit(valueIntersection);
    if (intersectionSize < this._maxExclusionSize) return false;

    // Enforce the constrained value set.
    if (allValues !== valueIntersection) {
      for (let i = 0; i < numSets; i++) {
        if (valueBuffer[i] === valueIntersection) continue;
        const base = i * setLen;
        if (!SameValues._restrictSet(grid, cells, base, base + setLen, valueIntersection, pQueue)) {
          return false;
        }
      }
    }

    // If all values are distinct, then we can't do any more filtering.
    if (this._numExclusionSets === 1) {
      if (this._settledMask && intersectionSize === this._maxExclusionSize) {
        grid[this._settledOffset] |= this._settledMask;
      }
      return true;
    }

    return this._enforceCounts(grid, pQueue, valueIntersection);
  }

  _enforceCounts(grid, pQueue, valueIntersection) {
    const cells = this.cells;
    const numSets = this._numSets;
    const setLen = this._setLen;
    const countBuffer = SameValues._buffer1;
    const requiredBuffer = SameValues._buffer2;

    let minTotals = 0;

    // Check each value to see if the counts are consistent.
    while (valueIntersection) {
      const v = valueIntersection & -valueIntersection;
      valueIntersection ^= v;

      // Determine the count and number of required cells for the value.
      // (A value is required if it is fixed).
      let minCount = setLen;
      let maxRequired = 0;
      let idx = 0;
      for (let i = 0; i < numSets; i++) {
        let count = 0;
        let numRequired = 0;
        const end = idx + setLen;
        for (; idx < end; idx++) {
          const gv = grid[cells[idx]];
          count += (gv & v) !== 0;
          numRequired += gv === v;
        }
        if (count < minCount) minCount = count;
        if (numRequired > maxRequired) maxRequired = numRequired;
        countBuffer[i] = count;
        requiredBuffer[i] = numRequired;
      }

      if (maxRequired > this._numExclusionSets) return false;
      if (maxRequired > minCount) return false;

      // TODO: Also check (maxRequired === this._numExclusionSets)?
      //       Currently can't find puzzles where this has any impact, but don't
      //       have a proof that it is unnecessary.
      if (maxRequired === minCount) {
        // If minCount === maxRequired, then we have one set where all the
        // cells with this value are fixed, hence we know the exact count.
        for (let i = 0; i < numSets; i++) {
          if (requiredBuffer[i] === maxRequired && countBuffer[i] > maxRequired) {
            // Remove unfixed values when required is at the max.
            const base = i * setLen;
            const end = base + setLen;
            for (let j = base; j < end; j++) {
              const cell = cells[j];
              const value = grid[cell];
              if (value !== v && (value & v)) {
                grid[cell] = value & ~v;
                pQueue.addForCell(cell);
              }
            }
          } else if (countBuffer[i] === maxRequired && requiredBuffer[i] < maxRequired) {
            // Set fixed values when count is already equal to the maxRequired.
            const base = i * setLen;
            const end = base + setLen;
            for (let j = base; j < end; j++) {
              const cell = cells[j];
              const value = grid[cell];
              if (value !== v && (value & v)) {
                grid[cell] = v;
                pQueue.addForCell(cell);
              }
            }
          }
        }
      }

      minTotals += minCount;
    }

    if (minTotals < setLen) return false;

    return true;
  }

  priority() {
    // Otherwise double the usual priority (seems helpful empirically).
    return super.priority() * 2;
  }
}

export class SameValuesIgnoreCount extends SameValues {
  priority() {
    // This version is only used by the optimizer, so ensure it doesn't inflate
    // the priority unnecessarily.
    return 0;
  }

  _enforceCounts(grid, pQueue, valueIntersection) {
    return true;
  }
}

export class Thermo extends SudokuConstraintHandler {
  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    // A repeated cell would have to be less than itself. Rejecting it here lets
    // enforceConsistency assume the cells are distinct.
    return new Set(this.cells).size === this.cells.length;
  }

  enforceConsistency(grid, pQueue) {
    const cells = this.cells;
    const numCells = cells.length;

    // Forward pass + backward pass for arc-consistency.
    // Remove values which are not above the minimum of the previous cell.
    let vPrev = grid[cells[0]];
    for (let i = 1; i < numCells; i++) {
      const cell = cells[i];
      const v = grid[cell];
      const vNew = v & (-(vPrev & -vPrev) << 1);
      if (!vNew) return false;
      if (v !== vNew) {
        grid[cell] = vNew;
        pQueue.addForCell(cell);
      }
      vPrev = vNew;
    }

    // Remove values which are not below the maximum of the next cell.
    // Since the forward pass leaves the minimums strictly increasing, every
    // cell keeps at least its minimum in the backward pass.
    let vNext = vPrev;
    for (let i = numCells - 2; i >= 0; i--) {
      const cell = cells[i];
      const v = grid[cell];
      const vNew = v & ((1 << (31 - Math.clz32(vNext))) - 1);
      if (v !== vNew) {
        grid[cell] = vNew;
        pQueue.addForCell(cell);
      }
      vNext = vNew;
    }

    return true;
  }
}

export class Between extends SudokuConstraintHandler {
  constructor(cells) {
    super(cells);
    this._ends = [cells[0], cells[cells.length - 1]]
    this._mids = cells.slice(1, cells.length - 1)
    this._binaryConstraint = null;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    const exclusionGroups = HandlerUtil.findOverlappingExclusionGroups(
      sortedArrayCopy(this._mids, true), cellExclusions);
    const maxGroupSize = Math.max(
      this._mids.length ? 1 : 0, ...exclusionGroups.map(g => g.length));
    const minEndsDelta = maxGroupSize ? maxGroupSize + 1 : 0;

    this._binaryConstraint = new BinaryConstraint(
      ...this._ends,
      fnToBinaryKey(
        (a, b) => Math.abs(a - b) >= minEndsDelta,
        geometry.numValues));
    return this._binaryConstraint.initialize(initialGridCells, cellExclusions, geometry, stateAllocator);
  }

  exclusionCells() {
    // The ends must be unique if there are any cells in the middle.
    return this._mids.length ? this._ends : [];
  }

  enforceConsistency(grid, pQueue) {
    // Constrain the ends to be consistent with each other.
    if (!this._binaryConstraint.enforceConsistency(grid, pQueue)) {
      return false;
    }

    const endsCombined = grid[this._ends[0]] | grid[this._ends[1]];
    // Constrain the mids by masking out any values that can never be between
    // the ends.
    let mask = LookupTables.valueRangeExclusive(endsCombined);
    let fixedValues = 0;
    for (let i = 0; i < this._mids.length; i++) {
      const v = (grid[this._mids[i]] &= mask);
      if (!v) return false;
      fixedValues |= (!(v & (v - 1))) * v;
    }

    // Constrain the ends by masking out anything which rules out one of the
    // mids.
    if (fixedValues) {
      mask = ~LookupTables.valueRangeInclusive(fixedValues);
      if (!(grid[this._ends[0]] &= mask)) return false;
      if (!(grid[this._ends[1]] &= mask)) return false;
    }

    return true;
  }
}

export class Lockout extends SudokuConstraintHandler {
  constructor(minDiff, cells) {
    super(cells);
    this._minDiff = +minDiff;
    if (!Number.isInteger(this._minDiff) || this._minDiff < 0) {
      throw new InvalidConstraintError('Invalid Lockout minDiff: ' + minDiff);
    }
    this._ends = [cells[0], cells[cells.length - 1]]
    this._mids = cells.slice(1, cells.length - 1)
    this._binaryConstraint = null;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    this._binaryConstraint = new BinaryConstraint(
      ...this._ends,
      fnToBinaryKey(
        (a, b) => Math.abs(a - b) >= this._minDiff,
        geometry.numValues));
    return this._binaryConstraint.initialize(initialGridCells, cellExclusions, geometry, stateAllocator);
  }

  exclusionCells() {
    return this._ends;
  }

  enforceConsistency(grid, pQueue) {
    // Constrain the ends to be consistent with each other.
    if (!this._binaryConstraint.enforceConsistency(grid, pQueue)) {
      return false;
    }

    const ve0 = grid[this._ends[0]];
    const ve1 = grid[this._ends[1]];
    const min0 = LookupTables.minValue(ve0);
    const max0 = LookupTables.maxValue(ve0);
    const min1 = LookupTables.minValue(ve1);
    const max1 = LookupTables.maxValue(ve1);

    let mask = 0;
    if (min0 > max1) {
      // Case 1: cell 0 is the larger cell.
      mask = ~(-1 << (max1 - 1)) | (-1 << min0);
    } else if (min1 > max0) {
      // Case 2: cell 1 is the larger cell.
      mask = ~(-1 << (max0 - 1)) | (-1 << min1);
    } else {
      // We can't constrain the values.
      return true;
    }

    // Constrain the mids by only allowing values that aren't locked out.
    for (let i = 0; i < this._mids.length; i++) {
      if (!(grid[this._mids[i]] &= mask)) return false;
    }

    return true;
  }
}

class _Squishable2x2 extends SudokuConstraintHandler {
  // Subclasses should override these.
  static SQUISHED_MASK = 0;
  static TRIADS = [];
  static SQUISH_OFFSET = 0;

  constructor(cells) {
    super(cells);
    this._cellExclusions = null;
  }

  static _valuesBuffer = new Uint16Array(GEOMETRY_MAX.numValues);

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    if (geometry.numValues !== 9) {
      throw new InvalidConstraintError(
        `${this.constructor.name} requires numValues=9`);
    }
    this._cellExclusions = cellExclusions;

    return true;
  }

  _enforceRequiredValues(grid, pQueue) {
    const cells = this.cells;
    const numCells = this.cells.length;

    // Determine the unsquished allValues and fixedValues.
    let allValues = 0;
    let fixedValues = 0;
    for (let i = 0; i < numCells; i++) {
      let v = grid[cells[i]];
      allValues |= v;
      fixedValues |= (!(v & (v - 1))) * v;  // Avoid branching.
    }

    if (allValues === fixedValues) return true;

    const triads = this.constructor.TRIADS;
    for (let i = 0; i < triads.length; i++) {
      const triadValue = triads[i] & allValues;
      // Skip triads which have more than one value, or which are already fixed.
      if ((triadValue & (triadValue - 1)) || (triadValue & fixedValues)) {
        continue;
      }
      // Now we know `triadValue` is a required value and is in multiple cells.
      if (!HandlerUtil.enforceRequiredValueExclusions(
        grid, cells, triadValue, this._cellExclusions, pQueue)) return false;
    }

    return true;
  }

  enforceConsistency(grid, pQueue) {
    const cells = this.cells;
    const numCells = this.cells.length;
    const squishedMask = this.constructor.SQUISHED_MASK;
    const valuesBuffer = this.constructor._valuesBuffer;
    const squishOffset = this.constructor.SQUISH_OFFSET;
    const squishOffset2 = squishOffset << 1;

    // This code is very similar to PerfectAllDifferent, but adjusted to
    // collapse the values into 3 sets.
    let allValues = 0;
    let atLeastTwo = 0;
    let atLeastThree = 0;
    let fixedValues = 0;
    for (let i = 0; i < numCells; i++) {
      let v = grid[cells[i]];
      v |= (v >> squishOffset) | (v >> squishOffset2);
      v &= squishedMask;
      valuesBuffer[i] = v;
      atLeastThree |= atLeastTwo & v;
      atLeastTwo |= allValues & v;
      allValues |= v;
      fixedValues |= (!(v & (v - 1))) * v;  // Avoid branching.
    }

    if (allValues !== squishedMask) return false;
    if (fixedValues === squishedMask) return true;

    let hiddenSquishedSingles = allValues & ~atLeastTwo & ~fixedValues;
    if (hiddenSquishedSingles) {
      // We have "hidden singles" equivalent. Find and constrain them.
      for (let i = 0; i < numCells; i++) {
        const value = valuesBuffer[i] & hiddenSquishedSingles;
        if (value) {
          // If there is more than one value, then this cell has multiple
          // hidden singles, which is a conflict.
          if (value & (value - 1)) return false;
          // Unsquish the value.
          const unsquishedValue = value | (value << squishOffset) | (value << squishOffset2);
          const cell = cells[i];
          grid[cell] &= unsquishedValue;
          pQueue.addForCell(cell);
        }
      }
      fixedValues |= hiddenSquishedSingles;
    }

    // Look for hidden pairs if there are at least 2 values set in exactly
    // two places.
    const exactlyTwo = atLeastTwo & ~atLeastThree & ~fixedValues;
    if (exactlyTwo & (exactlyTwo - 1)) {
      for (let i = 0; i < numCells - 1; i++) {
        const v = valuesBuffer[i] & exactlyTwo;
        if (!(v & (v - 1))) continue;

        for (let j = i + 1; j < numCells; j++) {
          if (!(v & ~valuesBuffer[j])) {
            // The jth cell includes all the values in v. Thus we have a
            // pair.
            // Eliminate all other values from the pair in case it is a
            // hidden pair.
            const unsquishedValue = v | (v << squishOffset) | (v << squishOffset2);
            grid[cells[i]] &= unsquishedValue;
            grid[cells[j]] &= unsquishedValue;
          }
        }
      }
    }

    return this._enforceRequiredValues(grid, pQueue);
  }
}


// Enforce the "Global entropy" constraint for a single 2x2 region.
export class LocalEntropy extends _Squishable2x2 {
  static SQUISHED_MASK = LookupTables.fromValuesArray([1, 4, 7]);
  static TRIADS = [
    LookupTables.fromValuesArray([1, 2, 3]),
    LookupTables.fromValuesArray([4, 5, 6]),
    LookupTables.fromValuesArray([7, 8, 9])];
  static SQUISH_OFFSET = 1;
}

// Enforce the "Global mod 3" constraint for a single 2x2 region.
export class LocalMod3 extends _Squishable2x2 {
  static SQUISHED_MASK = LookupTables.fromValuesArray([1, 2, 3]);
  static TRIADS = [
    LookupTables.fromValuesArray([1, 4, 7]),
    LookupTables.fromValuesArray([2, 5, 8]),
    LookupTables.fromValuesArray([3, 6, 9])];
  static SQUISH_OFFSET = 3;
}

export class DutchFlatmateLine extends SudokuConstraintHandler {
  constructor(cells) {
    super(cells);
    this._mid = 0;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    this._mid = LookupTables.fromValue(Math.ceil(geometry.numValues / 2));
    this._below = LookupTables.fromValue(geometry.numValues);
    return true;
  }

  enforceConsistency(grid, pQueue) {
    const cells = this.cells;
    const numCells = cells.length;
    const target = this._mid;
    const above = 1;
    const below = this._below;

    for (let i = 0; i < numCells; i++) {
      let v = grid[cells[i]];
      if (!(v & target)) continue;

      // Check above and below.
      let ok = 0;
      if (i > 0 && grid[cells[i - 1]] & above) ok |= 1;
      if (i < numCells - 1 && grid[cells[i + 1]] & below) ok |= 2;

      if (!ok) {
        // Not a valid cell for the target.
        if (!(grid[cells[i]] &= ~target)) return false;
      } else if (v === target) {
        // Only one valid flatmate (either above or below).
        if (ok === 1) {
          grid[cells[i - 1]] = above;
        } else if (ok === 2) {
          grid[cells[i + 1]] = below;
        }
      }
    }

    return true;
  }
}

export class RequiredValues extends SudokuConstraintHandler {
  constructor(cells, values, strict) {
    super(cells);
    this._values = values;
    this._strict = strict;
    this._valueMask = 0;
    this._singleValues = 0;
    this._repeatedValues = [];
    this._cellExclusions = null;

    this._valueCounts = new Map(values.map(v => [v, 0]));
    for (const v of values) {
      this._valueCounts.set(v, this._valueCounts.get(v) + 1);
    }
  }

  valueCounts() {
    return this._valueCounts;
  }

  values() {
    return this._values;
  }

  isStrict() {
    return this._strict;
  }

  exclusionCells() {
    // If there are as many values as cells, then each cell must be different.
    if (this._valueCounts.size === this.cells.length) {
      return this.cells;
    }
    return [];
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    const offset = geometry.valueOffset;
    const minValue = geometry.minValue();
    const maxValue = geometry.maxValue();
    for (const value of this._values) {
      if (!Number.isInteger(value) || value < minValue || value > maxValue) {
        return false;
      }
    }
    const cells = this.cells;

    this._valueMask = LookupTables.fromOffsetValuesArray(this._values, offset);
    this._singleValues = LookupTables.fromOffsetValuesArray(
      this._values.filter(v => this._valueCounts.get(v) === 1), offset);
    // Repeated values is an array of [v_n, count_n, ...].
    this._repeatedValues = [];
    for (const [value, count] of this._valueCounts) {
      if (count > 1) {
        const v = LookupTables.fromOffsetValue(value, offset);
        this._repeatedValues.push(v, count);
      }
    }

    // If the size is exact, then there can be no other values in the cells.
    if (this._values.length === this.cells.length) {
      for (const cell of this.cells) {
        if (!(initialGridCells[cell] &= this._valueMask)) return false;
      }
    }

    // Find any cells which are mutually exclusive with the entire
    // constraint and remove the values from them.
    for (const cell of cellExclusions.getListExclusions(cells)) {
      if (!(initialGridCells[cell] &= ~this._valueMask)) return false;
    }

    // Find the maximum valid count for any repeated value, based on the
    // exclusions.
    const exclusionGroups = HandlerUtil.findExclusionGroups(
      this.cells, cellExclusions).groups;
    const maxCount = exclusionGroups.length;
    for (const count of this._valueCounts.values()) {
      if (count > maxCount) {
        return false;
      }
    }

    this._cellExclusions = cells.some(
      c => !cellExclusions.getBitSet(c).isEmpty()) ? cellExclusions : null;

    return true;
  }

  _enforceRepeatedValues(grid) {
    const repeatedValues = this._repeatedValues;
    const repeatedMask = this._valueMask & ~this._singleValues;
    const cells = this.cells;
    const numCells = cells.length;
    const strict = this._strict;

    let recheck = true;
    while (recheck) {
      recheck = false;
      for (let i = 0; i < repeatedValues.length; i += 2) {
        const target = repeatedValues[i];
        const targetCount = repeatedValues[i + 1];

        let count = 0;
        let fixedCount = 0;
        for (let j = 0; j < numCells; j++) {
          const v = grid[cells[j]];
          count += !!(v & target);
          fixedCount += v === target;
        }

        if (count < targetCount) return false;
        if (strict) {
          if (fixedCount > targetCount) return false;
          if (fixedCount === targetCount && count > targetCount) {
            for (let j = 0; j < numCells; j++) {
              const cell = cells[j];
              const v = grid[cell];
              if (v !== target && (v & target)) {
                const next = grid[cell] = v ^ target;
                if (!(next & (next - 1)) && (next & repeatedMask)) {
                  recheck = true;
                }
              }
            }
            continue;
          }
        }
        if (count === targetCount && fixedCount !== targetCount) {
          for (let j = 0; j < numCells; j++) {
            if (grid[cells[j]] & target) {
              grid[cells[j]] = target;
            }
          }
        }
      }
    }

    return true;
  }

  enforceConsistency(grid, pQueue) {
    const cells = this.cells;
    const numCells = cells.length;
    const hasRepeatedValues = this._repeatedValues.length > 0;

    if (hasRepeatedValues) {
      // NOTE: This must happen before the valueMask & ~fixedValues
      // check as that can return true even if all repeated values aren't
      // satisfied.
      if (!this._enforceRepeatedValues(grid)) return false;
    }

    const valuesMask = this._valueMask;
    const singleValues = this._singleValues;
    const strict = this._strict;

    let nonUniqueValues;
    let fixedValues;
    let numFixed;
    while (true) {
      let allValues = 0;
      let fixedNonUniqueValues = 0;
      nonUniqueValues = 0;
      fixedValues = 0;
      numFixed = 0;
      for (let i = 0; i < numCells; i++) {
        const v = grid[cells[i]];
        if (!(v & (v - 1))) {
          fixedNonUniqueValues |= fixedValues & v;
          fixedValues |= v;
          numFixed++;
        }
        nonUniqueValues |= allValues & v;
        allValues |= v;
      }

      if (valuesMask & ~allValues) return false;
      if (strict) {
        if (fixedNonUniqueValues & singleValues) return false;
        const saturatedSingles = singleValues & fixedValues & nonUniqueValues;
        if (saturatedSingles) {
          const invSat = ~saturatedSingles;
          let createdTrackedFixed = false;
          for (let i = 0; i < numCells; i++) {
            const cell = cells[i];
            const v = grid[cell];
            if ((v & saturatedSingles) && (v & (v - 1))) {
              const next = v & invSat;
              if (!next) return false;
              grid[cell] = next;
              if (!(next & (next - 1)) && (next & valuesMask)) {
                createdTrackedFixed = true;
              }
            }
          }
          if (createdTrackedFixed) {
            if (hasRepeatedValues && !this._enforceRepeatedValues(grid)) {
              return false;
            }
            continue;
          }
        }
      }
      break;
    }

    if (!(valuesMask & ~fixedValues)) return true;

    // Only check for hidden singles when we don't have a repeated value.
    const hiddenSingles = singleValues & ~nonUniqueValues & ~fixedValues;
    if (hiddenSingles) {
      if (!HandlerUtil.exposeHiddenSingles(grid, cells, hiddenSingles)) {
        return false;
      }
      fixedValues |= hiddenSingles;
      numFixed += countOnes16bit(hiddenSingles);
    }

    const remainingValues = valuesMask & ~fixedValues;
    if (!remainingValues) return true;

    const numRemainingCells = numCells - numFixed;
    if (countOnes16bit(remainingValues) === numRemainingCells) {
      // The number of remaining cell is exactly the number of remaining values.
      // We can constrain the remaining cells to the remaining values.
      for (let i = 0; i < numCells; i++) {
        const v = grid[cells[i]];
        // If this cell is fixed, skip it.
        if (!(v & ~fixedValues)) continue;
        // Otherwise if there are unwanted values, remove them.
        if (v & ~remainingValues) {
          if (!(grid[cells[i]] = v & remainingValues)) return false;
        }
      }
    }

    if (this._cellExclusions) {
      return HandlerUtil.enforceRequiredValueExclusions(
        grid, cells, remainingValues, this._cellExclusions, pQueue);
    }

    return true;
  }
}

export class SumLine extends SudokuConstraintHandler {
  // Each state is a mask that represents the possible partial sums of a
  // segment at a particular point. The i-th state corresponds to the
  // cell boundary before the i-th cell.
  static _states = new Uint32Array(0);

  constructor(cells, loop, sum) {
    super(cells);
    this._sum = +sum;

    if (!Number.isInteger(this._sum) || this._sum <= 0 || this._sum > 30) {
      // A sum of 1..30 fits within a 32-bit state.
      throw new InvalidConstraintError('SumLine sum must be an integer in 1..30');
    }

    // In a loop, all partial sums are valid initial states.
    // In a line, the partial sum must start at 0.
    this._initialState = loop ? (1 << this._sum) - 1 : 1;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    this._valueOffset = geometry.valueOffset;
    if (SumLine._states.length <= this.cells.length) {
      SumLine._states = new Uint32Array(this.cells.length + 1);
    }
    return true;
  }

  _singlePass(grid) {
    const cells = this.cells;
    const numCells = cells.length;
    const sum = this._sum;
    const stateMask = (1 << sum) - 1;
    const states = SumLine._states;

    // Forward pass to determine the possible partial sums at each cell
    // boundary, based on what came before on the line.
    const valueOffset = this._valueOffset;
    for (let i = 0; i < numCells; i++) {
      const state = states[i];
      let nextState = 0;

      let values = grid[cells[i]];
      while (values) {
        const v = values & -values;
        values ^= v;
        nextState |= state << LookupTables.toOffsetValue(v, valueOffset);
      }

      nextState |= (nextState >> sum) & 1;
      states[i + 1] = nextState & stateMask;
    }

    states[0] = (states[numCells] &= states[0]);

    // Backward pass to determine the possible partial sums at each cell
    // boundary, based on what came after on the line. Simultaneously,
    // eliminate cell values that are inconsistent with the possible partial
    // sums at either boundary.
    for (let i = numCells - 1; i >= 0; i--) {
      const beforeState = states[i];
      const afterState = states[i + 1];
      const shiftedAfter = afterState | ((afterState & 1) << sum);
      let newBefore = 0;

      let values = grid[cells[i]];
      let possibleValues = 0;
      while (values) {
        const v = values & -values;
        values ^= v;

        const possibleBefore = shiftedAfter >> LookupTables.toOffsetValue(v, valueOffset);
        newBefore |= possibleBefore;
        if (possibleBefore & beforeState) {
          possibleValues |= v;
        }
      }
      if (!possibleValues) return false;
      grid[cells[i]] = possibleValues;

      states[i] = beforeState & newBefore;
    }

    return true;
  }

  _checkTotalSum(grid) {
    const cells = this.cells;
    const numCells = cells.length;
    const sum = this._sum;

    // Check that the totalSum === 0 (mod sum), which is equivalent
    // to checking that the partialSum is the same at the start and the end
    // (because partialSums are all distinct modulo sum).

    let minMax = 0;
    for (let i = 0; i < numCells; i++) {
      minMax += LookupTables.minMax16bitValue(grid[cells[i]]);
    }

    const offsetAdj = this._valueOffset * numCells;
    const maxTotal = (minMax & 0xffff) + offsetAdj;
    const minTotal = (minMax >> 16) + offsetAdj;

    // Check if it possible to reach the sum.
    if (maxTotal < sum) return false;
    // If the maximum sum is a multiple of the sum, then we know this is valid.
    const maxRemainder = maxTotal % sum;
    if (maxRemainder === 0) return true;

    // Otherwise the total must reach the largest multiple of sum at or below
    // maxTotal. Inclusive: when minTotal is exactly that multiple, taking every
    // cell's minimum is a valid total, not a rejection.
    return minTotal <= maxTotal - maxRemainder;
  }

  enforceConsistency(grid, pQueue) {
    const states = SumLine._states;
    const numCells = this.cells.length;

    states[0] = this._initialState;
    // Initialize final state to be different from initial state.
    states[numCells] = 0;

    // Keep iterating while the final state is not consistent with the initial
    // state. This means that the backward pass eliminated some possibilities
    // thus another iteration is needed.
    while (states[0] !== states[numCells]) {
      if (!this._singlePass(grid)) return false;
    }

    const partialSums = states[0];
    // If partialSum is unique, this must have a valid solution.
    if (!(partialSums & (partialSums - 1))) {
      return true;
    }

    // If there are multiple possible partial sums, then initial and final
    // states may be inconsistent. In this case, check that the total is
    // a multiple of sum.
    return this._checkTotalSum(grid);
  }
}

export class ValueIndexing extends SudokuConstraintHandler {
  constructor(valueCell, controlCell, ...indexedCells) {
    super([valueCell, controlCell, ...indexedCells]);
    this._controlCell = controlCell;
    this._valueCell = valueCell;
    this._indexedCells = indexedCells;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    // Positions past geometry.maxValue() can never be selected by controlCell.
    const maxReachable = Math.min(this._indexedCells.length, geometry.maxValue());
    if (this._indexedCells.length > maxReachable) {
      this._indexedCells = this._indexedCells.slice(0, maxReachable);
    }
    const shift = -geometry.valueOffset;
    const mask = ((1 << maxReachable) - 1) << shift;
    if (!(initialGridCells[this._controlCell] &= mask)) return false;

    this._controlShift = shift;
    return !!initialGridCells[this._valueCell];
  }

  enforceConsistency(grid, pQueue) {
    const cells = this._indexedCells;
    const controlCell = this._controlCell;
    const numCells = cells.length;
    const valueCell = this._valueCell;

    const originalControl = grid[controlCell];
    const originalValues = grid[valueCell];

    let possibleValues = 0;
    let possibleControl = 0;
    for (let i = 0, v = 1 << this._controlShift; i < numCells; i++, v <<= 1) {
      if ((originalControl & v) && (grid[cells[i]] & originalValues)) {
        possibleValues |= grid[cells[i]] & originalValues;
        possibleControl |= v;
      }
    }

    if (!possibleControl) return false;

    // If there is a single control value then we can constrain the indexed
    // cell.
    if (!(possibleControl & (possibleControl - 1))) {
      const index = LookupTables.toIndex(possibleControl) - this._controlShift;
      const cell = cells[index];
      grid[cell] = (possibleValues &= grid[cell]);
      if (grid[cell] === 0) return false;
    }

    if (originalValues !== possibleValues) {
      if (!(grid[valueCell] = possibleValues)) return false;
      pQueue.addForCell(valueCell);
    }

    if (possibleControl !== originalControl) {
      if (!(grid[controlCell] = possibleControl)) return false;
      pQueue.addForCell(controlCell);
    }

    return true;
  }
}

export class Indexing extends SudokuConstraintHandler {
  constructor(controlCell, indexedCells, indexedValue) {
    super([controlCell, ...indexedCells]);
    this._controlCell = controlCell;
    this._indexedCells = indexedCells;
    this._indexedValue = +indexedValue;
    this._indexedMask = 0;
    if (!Number.isInteger(this._indexedValue)) {
      throw new InvalidConstraintError('Invalid Indexing value: ' + indexedValue);
    }
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    if (this._indexedValue < geometry.minValue() ||
      this._indexedValue > geometry.maxValue()) {
      return false;
    }
    this._indexedMask = LookupTables.fromOffsetValue(
      this._indexedValue, geometry.valueOffset);
    // Clamp control cell to the reachable line length so that N is always a
    // valid index. Cells beyond geometry.maxValue() can never be selected, so
    // they cannot hold the indexed value.
    const lineLength = this._indexedCells.length;
    const maxReachable = Math.min(lineLength, geometry.maxValue());
    for (let i = maxReachable; i < lineLength; i++) {
      if (!(initialGridCells[this._indexedCells[i]] &= ~this._indexedMask)) {
        return false;
      }
    }
    if (lineLength > maxReachable) {
      this._indexedCells = this._indexedCells.slice(0, maxReachable);
    }
    const shift = -geometry.valueOffset;
    const allowedMask = ((1 << maxReachable) - 1) << shift;
    if (!(initialGridCells[this._controlCell] &= allowedMask)) return false;

    this._controlShift = shift;
    return true;
  }

  enforceConsistency(grid, pQueue) {
    const cells = this._indexedCells;
    const controlCell = this._controlCell;
    const numCells = cells.length;
    const indexedMask = this._indexedMask;

    const originalControl = grid[controlCell];
    let controlValue = originalControl;

    for (let i = 0, bit = 1 << this._controlShift; i < numCells; i++, bit <<= 1) {
      const cell = cells[i];
      const v = grid[cell];

      if (v & indexedMask) {
        if (!(controlValue & bit)) {
          // This cell can't have the indexed value because the control cell
          // does not allow selecting it.
          if (!(grid[cell] &= ~indexedMask)) return false;
          pQueue.addForCell(cell);
        }
      } else {
        // The control value can't select this index because the corresponding
        // cell doesn't allow the indexed value.
        controlValue &= ~bit;
        if (!controlValue) return false;
      }
    }

    if (controlValue !== originalControl) {
      if (!(grid[controlCell] = controlValue)) return false;
      pQueue.addForCell(controlCell);
    }

    return true;
  }
}

export class CountingCircles extends SudokuConstraintHandler {
  static _emptyCombinations = new Uint16Array(0);
  static _groupMasks = new Uint16Array(0);
  static _fixedCounts = new Uint8Array(GEOMETRY_MAX.numValues);
  static _scanResult = new Uint16Array(3);

  constructor(cells) {
    // Ensure that cells are sorted:
    // - Makes sure that the constraint performance is independent of the sort
    //   order of the cells.
    // - Required for exclusion grouping to work optimally.
    super(sortedArrayCopy(cells));
  }

  static _sumCombinations = memoize((numValues) => {
    const maxSum = numValues * (numValues + 1) / 2;
    const lookupTables = LookupTables.get(numValues);

    const combinations = [];
    for (let i = 0; i < maxSum + 1; i++) combinations.push([]);

    for (let i = 0; i < lookupTables.combinations; i++) {
      combinations[lookupTables.sum[i]].push(i);
    }

    return combinations;
  });

  static _buildPartitions(cells, cellExclusions, geometry) {
    const partitions = [];
    const seen = new Set();
    const addPartition = (groups) => {
      if (!groups.length) return;
      for (const g of groups) {
        if (g.length > 1 && !cellExclusions.areMutuallyExclusive(g)) return;
      }
      const key = groups.map(g => sortedArrayCopy(g).join(',')).sort().join('|');
      if (seen.has(key)) return;
      seen.add(key);
      partitions.push(groups);
    };

    addPartition(HandlerUtil.findExclusionGroups(cells, cellExclusions).groups);

    const numGridCells = geometry.numGridCells;
    if (cells.every(c => c < numGridCells)) {
      const cellSet = new Set(cells);
      const regionSets = [
        CellGeometry.rowRegions(geometry),
        CellGeometry.colRegions(geometry),
        CellGeometry.boxRegions(geometry),
      ];
      for (const regions of regionSets) {
        if (!regions?.length) continue;
        const groups = [];
        let covered = 0;
        for (const region of regions) {
          const g = region.filter(c => cellSet.has(c));
          if (g.length) {
            groups.push(g);
            covered += g.length;
          }
        }
        if (covered === cells.length) addPartition(groups);
      }
    }

    partitions.sort((a, b) => a.length - b.length);
    return partitions;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    const numCells = this.cells.length;
    const valueOffset = geometry.valueOffset;
    this._valueOffset = valueOffset;

    // A failed init leaves the handler in the set, so enforceConsistency still runs.
    // No combinations means no allowed values, which it already rejects.
    this._combinations = CountingCircles._emptyCombinations;
    this._partitions = [];

    const allValues = HandlerUtil.cellsAllValues(initialGridCells, this.cells);
    if (!allValues) return false;
    const rawPartitions = CountingCircles._buildPartitions(
      this.cells, cellExclusions, geometry);

    // With offset, external 0 can't appear (0 occurrences = conflict),
    // and no value can exceed the smallest exclusion partition.
    const maxExternalValue = Math.min(
      LookupTables.maxValue(allValues) + valueOffset,
      rawPartitions[0].length);
    let combinations =
      CountingCircles._sumCombinations(maxExternalValue)[numCells];
    if (!combinations) return false;
    if (valueOffset) {
      combinations = combinations.map(c => c << (-valueOffset));
    }

    combinations = combinations.filter(c => !(c & ~allValues));
    if (!combinations.length) return false;

    // Restrict values to the remaining possible combinations.
    const allowedValues = combinations.reduce((a, b) => a | b, 0);
    for (let i = 0; i < numCells; i++) {
      if (!(initialGridCells[this.cells[i]] &= allowedValues)) return false;
    }
    this._combinations = new Uint16Array(combinations);

    let totalGroups = 0;
    this._partitions = rawPartitions.map(groups => {
      const maskOffset = totalGroups;
      totalGroups += groups.length;
      return {
        groups,
        maskOffset,
        // Complements to the exclusion groups; only needed for non-singletons.
        complements: groups.map(
          g => g.length > 1 ? cellExclusions.getListExclusions(g) : null),
      };
    });
    if (CountingCircles._groupMasks.length < totalGroups) {
      CountingCircles._groupMasks = new Uint16Array(totalGroups);
    }

    return true;
  }

  static _scanGroups(grid, partitions) {
    const groupMasks = this._groupMasks;
    const fixedCounts = this._fixedCounts;
    let allValues = 0;
    let fixedValues = 0;
    let unfixedValues = 0;
    fixedCounts.fill(0);

    const groups0 = partitions[0].groups;
    for (let i = 0; i < groups0.length; i++) {
      const group = groups0[i];
      let gMask = 0;
      for (let k = 0; k < group.length; k++) {
        const v = grid[group[k]];
        gMask |= v;
        if (!(v & (v - 1))) {
          fixedValues |= v;
          fixedCounts[31 - Math.clz32(v)]++;
        } else {
          unfixedValues |= v;
        }
      }
      groupMasks[i] = gMask;
      allValues |= gMask;
    }

    for (let p = 1; p < partitions.length; p++) {
      const { groups, maskOffset } = partitions[p];
      for (let i = 0; i < groups.length; i++) {
        const group = groups[i];
        let gMask = 0;
        for (let k = 0; k < group.length; k++) {
          gMask |= grid[group[k]];
        }
        groupMasks[maskOffset + i] = gMask;
      }
    }

    const scanResult = this._scanResult;
    scanResult[0] = allValues;
    scanResult[1] = fixedValues;
    scanResult[2] = unfixedValues;
    return scanResult;
  }

  static _enforceExactGroups(grid, partition, v) {
    const { groups, maskOffset, complements } = partition;
    const groupMasks = this._groupMasks;
    for (let i = 0; i < groups.length; i++) {
      if (!(groupMasks[maskOffset + i] & v)) continue;
      const group = groups[i];
      let uniqueCell = -1;
      let count = 0;
      for (let k = 0; k < group.length; k++) {
        const cell = group[k];
        if (grid[cell] & v) {
          if (++count > 1) break;
          uniqueCell = cell;
        }
      }

      if (count === 0) return false;
      if (count === 1) {
        // If it's unique, then we can fix the value.
        grid[uniqueCell] = v;
      } else {
        // Otherwise remove it from complement groups.
        const complement = complements[i];
        for (let k = 0; k < complement.length; k++) {
          if (!(grid[complement[k]] &= ~v)) return false;
        }
      }
    }
    return true;
  }

  enforceConsistency(grid, pQueue) {
    const combinations = this._combinations;
    if (!combinations.length) return false;

    const cells = this.cells;
    const numCells = cells.length;
    const partitions = this._partitions;
    const numPartitions = partitions.length;
    const groupMasks = CountingCircles._groupMasks;
    const fixedCounts = CountingCircles._fixedCounts;

    // Find all current values, per-group masks, and per-value fixed counts.
    const scanResult = CountingCircles._scanGroups(grid, partitions);
    const allValues = scanResult[0];
    const fixedValues = scanResult[1];
    let unfixedValues = scanResult[2];

    // Find which combinations are valid.
    let requiredValues = allValues;
    let allowedValues = 0;
    for (let i = 0; i < combinations.length; i++) {
      const c = combinations[i];
      // If c doesn't contain all fixed values or contains any values not
      // in allValues, then it can't be a valid combination.
      if (fixedValues & ~c) continue;
      if (c & ~allValues) continue;
      allowedValues |= c;
      requiredValues &= c;
    }
    if (!allowedValues) return false;

    // Restrict values to be valid if required.
    let dirty = false;
    if (allowedValues !== allValues) {
      for (let i = 0; i < numCells; i++) {
        if (!(grid[cells[i]] &= allowedValues)) return false;
      }
      dirty = true;
    }

    // Count each possible value and restrict cells.
    const valueOffset = this._valueOffset;
    // Iterate in reverse order as larger numbers are more constrained.
    while (allowedValues) {
      const bitIndex = 31 - Math.clz32(allowedValues);
      const v = 1 << bitIndex;
      const value = bitIndex + 1 + valueOffset;
      allowedValues ^= v;

      for (let p = 0; p < numPartitions; p++) {
        if (dirty) {
          unfixedValues = CountingCircles._scanGroups(grid, partitions)[2];
          dirty = false;
        }
        const fixedCount = fixedCounts[bitIndex];
        if (fixedCount > value) return false;
        if (fixedCount === value) {
          // All occurrences of this value are already fixed; strip it from
          // remaining unfixed cells.
          if (v & unfixedValues) {
            for (let i = 0; i < numCells; i++) {
              const cell = cells[i];
              const gv = grid[cell];
              if (gv !== v && (gv & v)) {
                grid[cell] = gv ^ v;
              }
            }
            dirty = true;
          }
          break;
        }

        const partition = partitions[p];
        const groupsLen = partition.groups.length;
        const maskOffset = partition.maskOffset;

        let numExclusionGroups = 0;
        for (let i = 0; i < groupsLen; i++) {
          numExclusionGroups += (groupMasks[maskOffset + i] & v) !== 0;
        }

        if (numExclusionGroups < value) {
          // If there are too few exclusion groups, then we can't have this value.
          // If the value is required, then this is a conflict.
          if (v & requiredValues) return false;
          for (let i = 0; i < numCells; i++) {
            if (!(grid[cells[i]] &= ~v)) return false;
          }
          dirty = true;
          break;
        }
        if (numExclusionGroups === value && (v & requiredValues)) {
          // If there is an exact number of exclusion groups, each active group
          // must contain v (also covers totalCount === value).
          if (!CountingCircles._enforceExactGroups(grid, partition, v)) return false;
          dirty = true;
        }
        // For value === 1, all partitions agree on whether any cell contains v.
        if (value === 1) break;
      }
    }

    return true;
  }
}

// The control cell's value equals the number of distinct values among the
// counted cells.
export class CountDistinct extends SudokuConstraintHandler {
  // Per-call scratch, shared across all instances: the solver enforces one
  // handler at a time, so there is never concurrent use. Grown on demand in
  // `initialize` to the largest constraint seen. Cell indices and value masks
  // both fit in 16 bits (grids are at most 16x16).
  static _unfixedDoms = new Uint16Array(0);   // unfixed domain masks
  static _unfixedCells = new Uint16Array(0);  // their grid indices
  static _cellMatch = new Int16Array(0);      // cell -> matched value bit, or -1
  static _stackCell = new Uint16Array(0);     // augmenting-path stack: cell
  static _stackVal = new Uint16Array(0);      // augmenting-path stack: value bit
  static _valueOwner = new Int16Array(GEOMETRY_MAX.numValues); // value bit -> cell, or -1
  static _packOwnerDom = new Uint16Array(GEOMETRY_MAX.numValues); // value index -> its picked cell's domain, or 0
  static _reach = new Uint16Array(GEOMETRY_MAX.numValues);     // value -> reachable values (Régin)

  constructor(controlCell, countedCells) {
    super([controlCell, ...countedCells]);
    this._controlCell = controlCell;
    this._countedCells = Uint16Array.from(countedCells);
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    this._valueOffset = geometry.valueOffset;
    this._numValues = geometry.numValues;
    const offset = geometry.valueOffset;
    const numCells = this._countedCells.length;

    // Larger exclusion groups forces a higher count (§5).
    const cells = sortedArrayCopy(this._countedCells, true);
    const exclusionGroups = HandlerUtil.findOverlappingExclusionGroups(cells, cellExclusions);
    const minDistinct = Math.max(1, ...exclusionGroups.map(g => g.length));
    this._exclusionGroups = exclusionGroups.filter(g => g.length === minDistinct);

    if (CountDistinct._unfixedDoms.length < numCells) {
      CountDistinct._unfixedDoms = new Uint16Array(numCells);
      CountDistinct._unfixedCells = new Uint16Array(numCells);
      CountDistinct._cellMatch = new Int16Array(numCells);
      CountDistinct._stackCell = new Uint16Array(numCells + 1);
      CountDistinct._stackVal = new Uint16Array(numCells + 1);
    }
    this._numUnfixed = 0;

    const maxPossible = Math.min(numCells, geometry.numValues);
    const rangeMask =
      (1 << (maxPossible - offset)) - (1 << (minDistinct - offset - 1));
    return !!(initialGridCells[this._controlCell] &= rangeMask);
  }

  // NValue propagator (`control = #distinct(counted)`). See count_distinct.md for
  // the full derivation; the section references below point into it.
  enforceConsistency(grid, pQueue) {
    if (this._exclusionGroups.length &&
      !this._restrictToExclusionGroups(grid, pQueue)) return false;

    const countedCells = this._countedCells;
    const numCells = countedCells.length;
    const offset = this._valueOffset;
    const unfixedDoms = CountDistinct._unfixedDoms;
    const unfixedCells = CountDistinct._unfixedCells;

    // Split into forced (fixed) values and unfixed domains (§2.2).
    let fixedMask = 0;
    let nu = 0;
    for (let i = 0; i < numCells; i++) {
      const mask = grid[countedCells[i]];
      if (!mask) return false;
      if (mask & (mask - 1)) {
        unfixedDoms[nu] = mask;
        unfixedCells[nu] = countedCells[i];
        nu++;
      } else {
        fixedMask |= mask;
      }
    }
    this._numUnfixed = nu;
    const fixedCount = countOnes16bit(fixedMask);

    // Unfixed cells add at most `matchBase` (§3.1), at least `packBase` (§4.1).
    const matchBase = this._maxMatching(fixedMask);
    // Base packing (§4.1). Also records, for §4.2, `packUsed` (the values it
    // covers) and `ownerDom` (each value -> its covering picked domain, else 0).
    const ownerDom = CountDistinct._packOwnerDom;
    ownerDom.fill(0);
    let packUsed = fixedMask;
    let packBase = 0;
    for (let i = 0; i < nu; i++) {
      const d = unfixedDoms[i];
      if (d & packUsed) continue;
      let m = d;
      while (m) { const v = m & -m; m ^= v; ownerDom[LookupTables.toIndex(v)] = d; }
      packBase++;
      packUsed |= d;
    }
    const maxD = fixedCount + matchBase;
    const minD = fixedCount + packBase;

    // Prune the control cell to the achievable range [minD, maxD] (§2.1).
    const controlCell = this._controlCell;
    const controlMask = grid[controlCell];
    const rangeMask = (1 << (maxD - offset)) - (1 << (minD - offset - 1));
    const newControlMask = controlMask & rangeMask;
    if (!newControlMask) return false;
    if (newControlMask !== controlMask) {
      grid[controlCell] = newControlMask;
      pQueue.addForCell(controlCell);
    }

    // Counted cells are only prunable once the control is pinned to an extreme
    // (§2.3): an allowed count strictly inside (minD, maxD) supports everything.
    if (maxD - minD >= 2) {
      const interiorMask =
        (1 << (maxD - offset - 1)) - (1 << (minD - offset));
      if (newControlMask & interiorMask) return true;
    }
    const minAllowed = (newControlMask >> (minD - offset - 1)) & 1;
    const maxAllowed = (newControlMask >> (maxD - offset - 1)) & 1;

    // Régin value-graph reachability off the base matching in `_valueOwner` (§3.2),
    // only needed when the control can still take its maximum.
    let reachA = 0;
    let freeCellDom = 0;
    if (maxAllowed) ({ reachA, freeCellDom } = this._reginPrep(fixedMask));
    const cellMatch = CountDistinct._cellMatch;
    const reach = CountDistinct._reach;

    // Min-support set (§4.2): one branchless pass over the packing. `supported`
    // starts as every covered value; each cell that can stand in for a picked
    // owner narrows that owner's bits to its footprint. See count_distinct.md §4.2.
    let supportedMask = 0;
    if (minAllowed) {
      supportedMask = packUsed;
      for (let q = 0; q < nu; q++) {
        const b = unfixedDoms[q] & packUsed;
        const nod = ~ownerDom[LookupTables.toIndex(b)];
        // Narrow the owner to b when b lies within it.
        supportedMask &= (b | nod) | -((b & nod) !== 0);
      }
    }

    for (let j = 0; j < nu; j++) {
      const dom = unfixedDoms[j];
      // Max-supported values for this cell (§3.2).
      let maxSup = 0;
      if (maxAllowed) {
        const w = cellMatch[j];
        maxSup = (w === -1 || (reach[w] & freeCellDom))
          ? dom
          : (dom & ~fixedMask) & (reach[w] | reachA);
      }
      if (maxSup === dom) continue;  // everything max-supported; nothing to prune

      // Keep max-supported and min-supported values (supportedMask already
      // includes the fixed values, §4.2).
      const keep = minAllowed
        ? dom & (maxSup | supportedMask)
        : maxSup;

      if (keep !== dom) {
        if (!keep) return false;
        grid[unfixedCells[j]] = keep;
        pQueue.addForCell(unfixedCells[j]);
      }
    }

    return true;
  }

  _restrictToExclusionGroups(grid, pQueue) {
    const size = this._exclusionGroups[0].length;
    const maxCount = LookupTables.maxValue(grid[this._controlCell]) + this._valueOffset;
    if (maxCount > size) return true;
    if (maxCount < size) return false;

    // A group of k mutually-different cells uses every counted value when
    // the count is at most k. Intersect the candidate unions of such groups.
    const groups = this._exclusionGroups;
    let allowed = (1 << this._numValues) - 1;
    for (let g = 0; g < groups.length; g++) {
      const group = groups[g];
      let values = 0;
      for (let i = 0; i < group.length; i++) values |= grid[group[i]];
      allowed &= values;
    }
    if (countOnes16bit(allowed) < size) return false;

    const countedCells = this._countedCells;
    for (let i = 0; i < countedCells.length; i++) {
      const cell = countedCells[i];
      const value = grid[cell];
      const restricted = value & allowed;
      if (!restricted) return false;
      if (restricted !== value) {
        grid[cell] = restricted;
        pQueue.addForCell(cell);
      }
    }
    return true;
  }

  // Maximum bipartite matching of unfixed cells to values not in `excludeVal`
  // (§3.1) = the distinct values the unfixed cells add. Leaves the matching in
  // `_valueOwner` for Régin to reuse; `freeMask` is the set of unmatched values.
  _maxMatching(excludeVal) {
    const nu = this._numUnfixed;
    const doms = CountDistinct._unfixedDoms;
    const owner = CountDistinct._valueOwner;
    owner.fill(-1);
    // Invariant: freeMask = values that are allowed (not excluded) and unmatched.
    let freeMask = ((1 << this._numValues) - 1) & ~excludeVal;
    let size = 0;
    for (let i = 0; i < nu; i++) {
      // Common case: a free value is directly available, so match it without the
      // augmenting-path search and its stack setup.
      const free = doms[i] & freeMask;
      let matched = -1;
      if (free) {
        matched = LookupTables.toIndex(free);  // any free value
        owner[matched] = i;
      } else {
        matched = this._augment(i, excludeVal, freeMask);
        if (matched < 0) continue;
      }
      freeMask &= ~(1 << matched);
      size++;
    }
    return size;
  }

  // Iterative augmenting-path DFS (Kuhn, §3.1). Returns the value bit newly matched
  // (for the caller to clear from `freeMask`), or -1 if none; flips the matching
  // along the path in one sweep.
  _augment(startCell, excludeVal, freeMask) {
    const doms = CountDistinct._unfixedDoms;
    const owner = CountDistinct._valueOwner;
    const sCell = CountDistinct._stackCell;
    const sVal = CountDistinct._stackVal;

    let seen = 0;
    let sp = 0;
    sCell[0] = startCell;

    while (sp >= 0) {
      const avail = doms[sCell[sp]] & ~excludeVal & ~seen;
      const freeHit = avail & freeMask;
      if (freeHit) {
        // Free value reached: apply the whole augmenting path and report it.
        const b = LookupTables.toIndex(freeHit);  // any free value
        sVal[sp] = b;
        for (let i = 0; i <= sp; i++) owner[sVal[i]] = sCell[i];
        return b;
      }
      if (avail) {
        const b = LookupTables.toIndex(avail);  // Any free value
        seen |= 1 << b;
        sVal[sp] = b;
        sCell[++sp] = owner[b];
      } else {
        sp--;  // no options left at this level: backtrack
      }
    }
    return -1;
  }

  // Reused return object for _reginPrep() (avoids allocating a fresh result on
  // every call). Read it immediately and do not retain it.
  static _reginResult = { reachA: 0, freeCellDom: 0 };

  // Régin filtering on the value graph (§3.2): from the matching in `_valueOwner`,
  // fill `_reach` (per-value transitive closure, edges built in place then closed)
  // and return { reachA, freeCellDom } (the reused `_reginResult`), from which the
  // caller derives each cell's max-supported values.
  _reginPrep(fixedMask) {
    const nu = this._numUnfixed;
    const numValues = this._numValues;
    const doms = CountDistinct._unfixedDoms;
    const owner = CountDistinct._valueOwner;   // value bit -> cell (base matching), or -1
    const cellMatch = CountDistinct._cellMatch;
    const reach = CountDistinct._reach;

    // Invert the matching to cell->value and clear the value-graph edges.
    for (let c = 0; c < nu; c++) cellMatch[c] = -1;
    let matchedMask = 0;
    for (let b = 0; b < numValues; b++) {
      reach[b] = 0;
      const c = owner[b];
      if (c !== -1) { cellMatch[c] = b; matchedMask |= 1 << b; }
    }

    // One pass over cells: live values, free-cell domains, and the edges u -> w.
    let unionEd = 0;
    let freeCellDom = 0;
    for (let c = 0; c < nu; c++) {
      const e = doms[c] & ~fixedMask;
      unionEd |= e;
      const w = cellMatch[c];
      if (w === -1) { freeCellDom |= e; continue; }
      const wbit = 1 << w;
      let m = e ^ wbit;  // drop the self value (w is always in e)
      while (m) {
        const low = m & -m;
        m ^= low;
        reach[LookupTables.toIndex(low)] |= wbit;
      }
    }

    // Transitive closure (Warshall over <=16 nodes), then add the self bit.
    for (let k = 0; k < numValues; k++) {
      const rk = reach[k];
      if (!rk) continue;  // no successors: nothing to propagate
      const kbit = 1 << k;
      for (let u = 0; u < numValues; u++) if (reach[u] & kbit) reach[u] |= rk;
    }
    for (let b = 0; b < numValues; b++) reach[b] |= 1 << b;

    // Values reachable from a free value.
    let reachA = unionEd & ~matchedMask;
    let f = reachA;
    while (f) {
      const low = f & -f;
      f ^= low;
      reachA |= reach[LookupTables.toIndex(low)];
    }

    const result = CountDistinct._reginResult;
    result.reachA = reachA;
    result.freeCellDom = freeCellDom;
    return result;
  }
}

export class FullRank extends SudokuConstraintHandler {
  static TIE_MODE = Object.freeze({
    NONE: 0,
    ONLY_UNCLUED: 1,
    ANY: 2,
  });

  static _buildEntries = memoize((numRows, numCols) => {
    const entries = [];
    // Uint16Array: these entries hold cell indices (see the base `cells` store).
    for (let i = 0; i < numRows; i++) {
      const row = Uint16Array.from(
        { length: numCols }, (_, j) => i * numCols + j);
      entries.push(row);
      entries.push(row.slice().reverse());
    }
    for (let i = 0; i < numCols; i++) {
      const col = Uint16Array.from(
        { length: numRows }, (_, j) => j * numCols + i);
      entries.push(col);
      entries.push(col.slice().reverse());
    }
    return entries;
  });

  static buildEntries(geometry) {
    return FullRank._buildEntries(geometry.numRows, geometry.numCols);
  }

  static entryFromClue(entries, clue) {
    return entries.find(
      e => e[0] === clue.line[0] && e[1] === clue.line[1]);
  }

  static _viableEntriesBuffer = new Int16Array(GEOMETRY_MAX.numValues * 4);
  static _flagsBuffer = new Uint8Array(GEOMETRY_MAX.numValues * 4);
  static _pairBitSetsBuffer = new Uint16Array(GEOMETRY_MAX.numValues);
  static _seenPairsBuffer = new Uint32Array(GEOMETRY_MAX.numValues * 2);

  constructor(numGridCells, clues, tieMode = FullRank.TIE_MODE.ONLY_UNCLUED) {
    const allCells = Uint16Array.from({ length: numGridCells }, (_, i) => i);
    super(allCells);

    // FullRank clues must have unique ranks (The builder/optimizer should
    // insert same-values checks if the cells need to be the same).
    const seenRanks = new Set();
    for (const clue of clues) {
      if (seenRanks.has(clue.rank)) {
        throw new InvalidConstraintError(`FullRank clue rank ${clue.rank} is not unique`);
      }
      seenRanks.add(clue.rank);
    }

    this._tieMode = tieMode;
    this._uncluedEntries = [];
    this._uncluedFirstCells = null;
    this._allEntries = [];
    this._rankSets = [];
    this._clues = clues;
  }

  clues() {
    return this._clues;
  }

  tieMode() {
    return this._tieMode;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    // FullRank requires square grids.
    if (geometry.numRows !== geometry.numValues || geometry.numCols !== geometry.numValues) {
      throw new InvalidConstraintError('FullRank requires a square grid with all values used.');
    }
    // Initialize entries.
    const entries = FullRank.buildEntries(geometry);

    this._allEntries = entries;

    // Group entries with the same initial values.
    // i.e. the same int((rank+3)/4)
    const isClued = new Set();
    const rankMap = new MultiMap();
    for (const clue of this._clues) {
      if (!(clue.rank >= 1 && clue.rank <= entries.length)) return false;
      const entry = FullRank.entryFromClue(entries, clue);
      if (!entry || isClued.has(entry)) return false;
      isClued.add(entry);
      const value = LookupTables.fromValue((clue.rank + 3) >> 2);
      rankMap.add(value, {
        rankIndex: (clue.rank + 3) & 3,
        entry,
        numRanksBelow: 0,
        numRanksAbove: 0,
      });
      if (!(initialGridCells[clue.line[0]] &= value)) {
        return false;
      }
    }

    // Unclued entries are all entries not referenced by any clue.
    this._uncluedEntries = entries.filter(entry => !isClued.has(entry));
    this._uncluedFirstCells = Uint16Array.from(this._uncluedEntries, e => e[0]);

    for (const [value, givens] of rankMap) {
      // Sort givens by rank.
      givens.sort((a, b) => a.rankIndex - b.rankIndex);
      // Determine the number of unclued entries required to be less and greater
      // than this given.
      const numGivens = givens.length;
      for (let i = 0; i < givens.length; i++) {
        const given = givens[i];
        const rankIndex = given.rankIndex;
        given.numRanksBelow = rankIndex - i;
        given.numRanksAbove = (3 - rankIndex) - (numGivens - i - 1);
      }
      // Make the rankSet.
      this._rankSets.push({
        value: value,
        givens: givens,
      });
    }
    return true;
  }

  _enforceUniqueRanks(grid) {
    // Whole-grid tie-check (fixed values only).
    // Group entries whose first, middle, and last cells are fixed by their
    // endpoint pair, then reject if any two matching entries have identical
    // fixed digits throughout.

    const allEntries = this._allEntries;
    const numEntries = allEntries.length;
    const lastIndex = allEntries[0].length - 1;
    const midIndex = lastIndex >> 1;

    const pairBitSets = FullRank._pairBitSetsBuffer;
    pairBitSets.fill(0);
    const seenPairs = FullRank._seenPairsBuffer;
    let numSeen = 0;

    let hasDuplicatePair = false;

    // Go two-by-two since we can process the forward and reverse entries
    // together.
    for (let i = 0; i < numEntries; i += 2) {
      const entry = allEntries[i];

      // Ensure the first and last values are fixed.
      let firstV = grid[entry[0]];
      if ((firstV & (firstV - 1)) !== 0) continue;
      let lastV = grid[entry[lastIndex]];
      if ((lastV & (lastV - 1)) !== 0) continue;

      // We check midIndex as a quick way to skip non-fully-fixed entries.
      // The endpoints are more likely to be filled in first so they will lead
      // to many false positives.
      let midV = grid[entry[midIndex]];
      if ((midV & (midV - 1)) !== 0) continue;

      let index = i;
      if (firstV > lastV) {
        const tmpV = firstV;
        firstV = lastV;
        lastV = tmpV;
        index = i + 1;
      }
      if (!firstV) continue;
      const valueIndex = LookupTables.toIndex(firstV);

      if (pairBitSets[valueIndex] & lastV) {
        hasDuplicatePair = true;
      } else {
        pairBitSets[valueIndex] |= lastV;
      }

      seenPairs[numSeen++] = ((firstV | lastV) << 16) | index;
    }

    if (!hasDuplicatePair) return true;

    insertionSortInts(seenPairs, null, numSeen);

    // For each duplicated endpoint-pair, compare fully fixed entries.
    for (let end = numSeen; end > 0;) {
      const key = seenPairs[end - 1] >>> 16;
      let start = end - 1;
      while (start > 0 && (seenPairs[start - 1] >>> 16) === key) start--;

      if (end - start > 1) {
        for (let a = start + 1; a < end; a++) {
          const entryA = allEntries[seenPairs[a] & 0xffff];
          for (let b = start; b < a; b++) {
            const entryB = allEntries[seenPairs[b] & 0xffff];

            let isTie = true;
            // Endpoints are already fixed (or this pair wouldn't be in seenPairs).
            // Reject only if every interior digit is fixed and equal.
            for (let j = 1; j < lastIndex; j++) {
              const vA = grid[entryA[j]];
              const vB = grid[entryB[j]];
              // Fixed-only: only reject when every digit is fixed and equal.
              if (vA !== vB || (vA & (vA - 1)) !== 0) {
                isTie = false;
                break;
              }
            }

            if (isTie) return false;
          }
        }
      }

      end = start;
    }

    return true;
  }

  _enforceUncluedEntriesForGiven(
    grid, pQueue, viableEntries, numViableEntries, given) {
    const { entry, numRanksBelow, numRanksAbove } = given;
    const permissiveClues = this._tieMode === FullRank.TIE_MODE.ANY;
    const entries = this._uncluedEntries;
    const initialV = grid[entry[0]];
    const entryLength = entry.length;

    const flagsBuffer = FullRank._flagsBuffer;
    // The entry's first digit is fixed to this rank-set value.
    const IS_IN_RANK_SET = 1;
    const IS_LESS_FLAG = 2;
    const IS_GREATER_FLAG = 4;
    // Equality is ruled out by the domains or, after normalization, the tie mode.
    const CANNOT_TIE = 8;
    const IS_EITHER_SIDE = IS_LESS_FLAG | IS_GREATER_FLAG;

    let maybeLessCount = 0;
    let maybeGreaterCount = 0;
    let fixedLessCount = 0;
    let fixedGreaterCount = 0;

    for (let i = 0; i < numViableEntries; i++) {
      const e = entries[viableEntries[i]];

      let flags = grid[e[0]] === initialV ? IS_IN_RANK_SET : 0;

      // Mask out values which are assumed to be fixed (equal) in the preceding
      // cells. At each iteration, we are assuming that all previous values
      // are equal between the two entries, and the current cell is a
      // tie-breaker.
      let equalValuesMask = ~initialV;
      for (let j = 1; j < entryLength; j++) {
        const eV = grid[e[j]] & equalValuesMask;
        const entryV = grid[entry[j]] & equalValuesMask;
        if (!eV || !entryV) {
          flags |= CANNOT_TIE;
          break;
        }

        const minE = LookupTables.minValue(eV);
        const maxE = LookupTables.maxValue(eV);
        const minEntry = LookupTables.minValue(entryV);
        const maxEntry = LookupTables.maxValue(entryV);

        const common = entryV & eV;
        if (maxE > minEntry) flags |= IS_GREATER_FLAG;
        if (minE < maxEntry) flags |= IS_LESS_FLAG;
        if (common === 0) {
          flags |= CANNOT_TIE;
          break;
        }
        if ((flags & IS_EITHER_SIDE) === IS_EITHER_SIDE) break;

        // If we are continuing then we are attempting to break a tie assuming
        // that the entries are equal.
        // There must be exactly one value in the intersection (otherwise
        // both the IS_LESS_FLAG and IS_GREATER_FLAG would be set).
        // Thus if we take the intersection, we know that value can't appear in
        // future cells.
        equalValuesMask &= ~common;
      }

      // In non-permissive modes (i.e. not TIE_MODE.ANY), entries must not tie a
      // clued entry. If an entry is set into this rank set but is neither
      // provably <, >, nor provably != the clued entry, then it is a forced
      // whole-entry tie candidate, which would imply the clued rank is tied.
      if (!permissiveClues) {
        if (flags === IS_IN_RANK_SET) {
          // (IS_LESS_FLAG | IS_GREATER_FLAG | CANNOT_TIE) === 0
          return false;
        }

        // These modes forbid ties with clued entries even when the domains
        // alone do not rule out equality.
        flags |= CANNOT_TIE;
      }

      flagsBuffer[i] = flags;

      if (flags & IS_GREATER_FLAG) {
        maybeGreaterCount++;
        if (flags === (IS_IN_RANK_SET | IS_GREATER_FLAG | CANNOT_TIE)) fixedGreaterCount++;
      }
      if (flags & IS_LESS_FLAG) {
        maybeLessCount++;
        if (flags === (IS_IN_RANK_SET | IS_LESS_FLAG | CANNOT_TIE)) fixedLessCount++;
      }
    }

    // Check we have enough entries.
    if (maybeLessCount < numRanksBelow) return false;
    // Check if we have too many entries.
    if (fixedLessCount > numRanksBelow) return false;
    if (maybeLessCount === numRanksBelow && fixedLessCount < numRanksBelow) {
      // If all viable entries are required, then they are forced to be included.
      for (let i = 0; i < numViableEntries; i++) {
        if (flagsBuffer[i] & IS_LESS_FLAG) {
          const cell = entries[viableEntries[i]][0];
          const v = grid[cell];
          if (v !== initialV) {
            if (!(grid[cell] = v & initialV)) return false;
            pQueue.addForCell(cell);
          }
        }
      }
    } else if (fixedLessCount === numRanksBelow && maybeLessCount > numRanksBelow) {
      // If all viable set entries fill up the required slots, then any other
      // viable entries must be excluded.
      for (let i = 0; i < numViableEntries; i++) {
        if (flagsBuffer[i] === (IS_LESS_FLAG | CANNOT_TIE)) {
          // This entry only had the invalid direction, so we can exclude it.
          const cell = entries[viableEntries[i]][0];
          const v = grid[cell];
          if (v & initialV) {
            if (!(grid[cell] = v & ~initialV)) return false;
            pQueue.addForCell(cell);
          }
        } else if (flagsBuffer[i] === (IS_LESS_FLAG | IS_GREATER_FLAG | IS_IN_RANK_SET | CANNOT_TIE)) {
          // This entry must be included, but currently allows both directions.
          // Try to constraint it to just the valid direction.
          if (!this._enforceOrderedEntryPair(grid, pQueue,
            entry, entries[viableEntries[i]])) {
            return false;
          }
        }
      }
    }

    // Repeat for the greater direction.
    if (fixedGreaterCount > numRanksAbove) return false;
    if (!permissiveClues && maybeGreaterCount < numRanksAbove) return false;
    if (!permissiveClues && maybeGreaterCount === numRanksAbove && fixedGreaterCount < numRanksAbove) {
      for (let i = 0; i < numViableEntries; i++) {
        if (flagsBuffer[i] & IS_GREATER_FLAG) {
          const cell = entries[viableEntries[i]][0];
          const v = grid[cell];
          if (v !== initialV) {
            if (!(grid[cell] = v & initialV)) return false;
            pQueue.addForCell(cell);
          }
        }
      }
    } else if (fixedGreaterCount === numRanksAbove && maybeGreaterCount > numRanksAbove) {
      for (let i = 0; i < numViableEntries; i++) {
        if (flagsBuffer[i] === (IS_GREATER_FLAG | CANNOT_TIE)) {
          const cell = entries[viableEntries[i]][0];
          const v = grid[cell];
          if (v & initialV) {
            if (!(grid[cell] = v & ~initialV)) return false;
            pQueue.addForCell(cell);
          }
        } else if (flagsBuffer[i] === (IS_LESS_FLAG | IS_GREATER_FLAG | IS_IN_RANK_SET | CANNOT_TIE)) {
          if (!this._enforceOrderedEntryPair(grid, pQueue,
            entries[viableEntries[i]], entry)) {
            return false;
          }
        }
      }
    }

    return true;
  }

  _enforceOrderedEntryPair(grid, pQueue, lowEntry, highEntry) {
    // We know that lowEntry must be lower then highEntry, and are in the same
    // rank set.
    // Algorithm:
    //  - Keep iterating until we find the first cell where the entries could
    //    possibly differ, i.e. when are not equal fixed values.
    //  - For that cell only, filter out any values which would cause lowEntry
    //    to be higher than highEntry.
    //  - Stop if the cells are still not equal fixed values.
    //
    // NOTE: This ordering is strict. If the entries are forced to be equal in
    // every compared cell, then the ordering constraint is violated.

    // Keep track of which fixed values we've seen. These can be removed from
    // future cells.
    let equalValuesMask = ~(grid[lowEntry[0]] & grid[highEntry[0]]);
    const entryLength = lowEntry.length;
    for (let i = 1; i < entryLength; i++) {
      let lowV = grid[lowEntry[i]] & equalValuesMask;
      let highV = grid[highEntry[i]] & equalValuesMask;
      if (!lowV || !highV) return false;
      // If both are set, and equal, then keep looking.
      if (lowV === highV && !(lowV & (lowV - 1))) {
        equalValuesMask &= ~lowV;
        continue;
      }
      const maxHighV = LookupTables.maxValue(highV);
      if (LookupTables.maxValue(lowV) > maxHighV) {
        const mask = (1 << maxHighV) - 1;
        if (!(grid[lowEntry[i]] = (lowV &= mask))) return false;
        pQueue.addForCell(lowEntry[i]);
      }
      const minLowV = LookupTables.minValue(lowV);
      if (LookupTables.minValue(highV) < minLowV) {
        const mask = -1 << (minLowV - 1);
        if (!(grid[highEntry[i]] = (highV &= mask))) return false;
        pQueue.addForCell(highEntry[i]);
      }
      // If the cells are now equal and fixed, then we can keep constraining.
      if (!(lowV === highV && !(lowV & (lowV - 1)))) {
        return true;
      }
      equalValuesMask &= ~lowV;
    }

    // If we got through the entire entry without finding a non-equal fixed
    // position, then the two entries are equal and hence violate the ordering.
    return false;
  }

  _enforceSingleRankSet(grid, pQueue, rankSet) {
    const { value, givens } = rankSet;
    const numGivens = givens.length;

    // First constraint the clued ranks against each other.
    for (let i = 1; i < numGivens; i++) {
      if (!this._enforceOrderedEntryPair(grid, pQueue,
        givens[i - 1].entry, givens[i].entry)) {
        return false;
      }
    }

    // If all ranks are clued, then we are done.
    if (numGivens === 4) return true;

    // Find all unclued entries that are viable.
    const uncluedFirstCells = this._uncluedFirstCells;
    let numViableEntries = 0;
    const viableEntries = FullRank._viableEntriesBuffer;
    for (let i = 0; i < uncluedFirstCells.length; i++) {
      if (grid[uncluedFirstCells[i]] & value) {
        viableEntries[numViableEntries++] = i;
      }
    }

    // Return false if we don't have enough viable entries.
    if (numViableEntries < 4 - numGivens) return false;

    // Enforce the unclued entries.
    for (let i = 0; i < numGivens; i++) {
      if (!this._enforceUncluedEntriesForGiven(
        grid, pQueue, viableEntries, numViableEntries, givens[i])) {
        return false;
      }
    }

    return true;
  }

  enforceConsistency(grid, pQueue) {
    for (let i = 0; i < this._rankSets.length; i++) {
      if (!this._enforceSingleRankSet(
        grid, pQueue, this._rankSets[i])) {
        return false;
      }
    }

    return this._tieMode === FullRank.TIE_MODE.NONE ? this._enforceUniqueRanks(grid) : true;
  }

  candidateFinders(geometry) {
    if (!this._rankSets.length) return [];

    const finders = [];
    const numRows = geometry.numRows;
    const numCols = geometry.numCols;
    const rowRegions = CellGeometry.rowRegions(geometry);
    const colRegions = CellGeometry.colRegions(geometry);
    const edgeRegions = [
      rowRegions[0],
      colRegions[0],
      rowRegions[numRows - 1],
      colRegions[numCols - 1],
    ];

    for (const rankSet of this._rankSets) {
      const value = rankSet.value;

      // Determine which edges don't have clues.
      const flags = [1, 1, 1, 1];
      for (const given of rankSet.givens) {
        const [row, col] = geometry.splitCellIndex(given.entry[0]);
        if (row === 0) flags[0] = 0;
        if (col === 0) flags[1] = 0;
        if (row === numRows - 1) flags[2] = 0;
        if (col === numCols - 1) flags[3] = 0;
      }

      // Create a multiplier that prioritizes rankSets which have more clues.
      const multiplier = 4 - (flags[0] + flags[1] + flags[2] + flags[3]);

      // Add a candidate finder for each remaining edge.
      for (let i = 0; i < 4; i++) {
        if (flags[i]) {
          finders.push(new CandidateFinders.RequiredValue(
            edgeRegions[i], value, multiplier));
        }
      }
    }

    return finders;
  }
}

export class Rellik extends SudokuConstraintHandler {
  static _remainderWords = new Uint32Array(0);

  constructor(cells, sum) {
    super(cells);
    this._sum = +sum;
    if (!Number.isInteger(this._sum) || this._sum < 0) {
      throw new InvalidConstraintError('Invalid sum for Rellik constraint: ' + sum);
    }
    this._wordCount = 0;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    this._valueOffset = geometry.valueOffset;
    if (!cellExclusions.areMutuallyExclusive(this.cells)) {
      throw new InvalidConstraintError(
        'Rellik cage cells must be mutually exclusive');
    }
    // Mutually exclusive cells can sum to at most the largest k distinct values.
    // A larger target sum can never be achieved, so skip bitset allocation.
    const k = Math.min(this.cells.length, geometry.numValues);
    const maxVal = geometry.numValues + geometry.valueOffset;
    const maxPossibleSum = k * (2 * maxVal - k + 1) / 2;
    this._wordCount = this._sum > maxPossibleSum ? 0 : (this._sum >>> 5) + 1;

    if (this._wordCount > 0 && Rellik._remainderWords.length < this._wordCount) {
      Rellik._remainderWords = new Uint32Array(this._wordCount);
    }
    // Values that are forced to be in this cage.
    this._forcedState = stateAllocator.allocate([0]);
    return true;
  }

  enforceConsistency(grid, pQueue) {
    if (this._wordCount === 0) return true;
    return this._enforce(grid, grid[this._forcedState], pQueue);
  }

  // Record `values` as known to be present in the cage.
  addForcedValues(grid, values, pQueue) {
    if (this._wordCount === 0) return true;
    const combined = grid[this._forcedState] | values;
    if (combined === grid[this._forcedState]) return true;
    return this._enforce(grid, combined, pQueue);
  }

  _enforce(grid, forcedValues, pQueue) {
    const cells = this.cells;
    const sum = this._sum;
    const valueOffset = this._valueOffset;
    const numCells = cells.length;

    // Find the values that must be present in the cage.
    let candidateValues = 0;
    for (let i = 0; i < numCells; i++) {
      const mask = grid[cells[i]];
      candidateValues |= mask;
      if (!(mask & ~forcedValues)) continue;
      const target = countOnes16bit(mask);
      if (target === 1) { forcedValues |= mask; continue; }
      if (target > numCells) continue;
      let count = 0;
      for (let j = 0; j < numCells; j++) {
        if (!(grid[cells[j]] & ~mask) && ++count > target) break;
      }
      if (count === target) forcedValues |= mask;
    }

    // A value required in the cage that no cell can hold is a conflict.
    if (forcedValues & ~candidateValues) return false;
    grid[this._forcedState] = forcedValues;

    // Combine the results of optionally subtracting each forced value from the
    // sum. The forced values are distinct, so each is subtracted at most once.
    const remainderWords = Rellik._remainderWords;
    const wordCount = this._wordCount;
    // Cheaper than `fill` for the small word count.
    for (let w = 0; w < wordCount; w++) remainderWords[w] = 0;
    remainderWords[sum >>> 5] = 1 << (sum & 31);

    for (let v = forcedValues; v;) {
      const value = v & -v;
      v ^= value;
      // Subtract value from all remainders.
      // Inline unionShiftRight: since shift <= 16, wordShift is always 0
      // and each word only receives carry from the word above it.
      const shift = LookupTables.toOffsetValue(value, valueOffset);
      if (shift) {
        const antiShift = 32 - shift;
        let carry = 0;
        for (let j = wordCount - 1; j >= 0; j--) {
          const w = remainderWords[j];
          remainderWords[j] = w | (w >>> shift) | carry;
          carry = w << antiShift;
        }
      }
    }

    // Fail if a non-empty subset of forced values achieves remainder 0.
    // For sum === 0, bit 0 is the empty subset, so only a forced 0 conflicts.
    if (sum ? (remainderWords[0] & 1) :
      (valueOffset < 0 && (forcedValues & LookupTables.fromOffsetValue(0, valueOffset)))) {
      return false;
    }

    // Remove any non-forced candidate that completes a forbidden sum with a
    // subset of the forced values.
    const smallRemainders = remainderWords[0] >>> (1 + valueOffset);
    const valuesToRemove = candidateValues & smallRemainders & ~forcedValues;
    if (valuesToRemove === 0) return true;

    for (let i = 0; i < numCells; i++) {
      const cell = cells[i];
      const value = grid[cell];
      if (value & valuesToRemove) {
        const restricted = value & ~valuesToRemove;
        if (!restricted) return false;
        grid[cell] = restricted;
        pQueue.addForCell(cell);
      }
    }

    return true;
  }
}

// One per (Rellik cage, overlapping house): any value the house holds that is
// absent from all its cells outside the cage must lie in the cage.
export class HouseRequiredRellik extends SudokuConstraintHandler {
  constructor(rellik, outsideCells, mask) {
    super(outsideCells);
    this._rellik = rellik;
    this._mask = mask;
  }

  enforceConsistency(grid, pQueue) {
    const outside = this.cells;
    const mask = this._mask;
    let outsideValues = 0;
    for (let i = 0; i < outside.length; i++) {
      outsideValues |= grid[outside[i]];
      // Once the outside cells cover every value the house holds, nothing is
      // forced into the cage.
      if ((outsideValues & mask) === mask) return true;
    }

    return this._rellik.addForcedValues(
      grid, mask & ~outsideValues, pQueue);
  }
}

export class EqualSizePartitions extends SudokuConstraintHandler {
  constructor(cells, partition1, partition2) {
    if (cells.length % 2 !== 0) {
      throw new InvalidConstraintError("EqualSizePartitions: 'cells' must have an even number of elements.");
    }
    super(cells);

    this._partition1 = partition1;
    this._partition2 = partition2;
    this._mask1 = 0;
    this._mask2 = 0;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    const offset = geometry.valueOffset;
    this._mask1 = LookupTables.fromOffsetValuesArray(this._partition1, offset);
    this._mask2 = LookupTables.fromOffsetValuesArray(this._partition2, offset);

    const allowedValues = this._mask1 | this._mask2;
    for (const cell of this.cells) {
      if (!(initialGridCells[cell] &= allowedValues)) return false;
    }

    return true;
  }

  enforceConsistency(grid, pQueue) {
    const cells = this.cells;
    const numCells = cells.length;
    const mask1 = this._mask1;
    const mask2 = this._mask2;

    let partition1Count = 0;
    let partition2Count = 0;
    let bothCount = 0;
    for (let i = 0; i < numCells; i += 1) {
      const cell = cells[i];
      const v = grid[cell];
      const in1 = v & mask1;
      const in2 = v & mask2;
      if (in1 && in2) {
        bothCount += 1;
      } else if (in1) {
        partition1Count += 1;
      } else if (in2) {
        partition2Count += 1;
      }
    }

    // The only way we know this constraint is violated is if one partition
    // has more cells than the target count.
    const targetCount = numCells >> 1;
    if (partition1Count > targetCount || partition2Count > targetCount) {
      return false;
    }

    // If there is no ambiguity, then we are done.
    if (bothCount === 0) return true;

    // If one partition has the target count, then all the other cells must
    // be in the other partition.
    if (partition1Count === targetCount || partition2Count === targetCount) {
      const isP1Full = partition1Count === targetCount;
      const maskToKeep = isP1Full ? mask2 : mask1;
      const maskToRemove = isP1Full ? mask1 : mask2;
      for (let i = 0; i < numCells; i += 1) {
        const cell = cells[i];
        const v = grid[cell];
        if ((v & maskToKeep) && (v & maskToRemove)) {
          grid[cell] = v & ~maskToRemove;
          pQueue.addForCell(cell);
        }
      }
    }

    return true;
  }
}

// For each grid cell in a Doppelganger puzzle, if the cell is 0 then the
// missing digits for its row, column, and box must all be different.
// varCells are the var cells tracking the missing digit for each region
// type that contains gridCell (typically [rowVar, colVar, boxVar]).
export class DoppelgangerZero extends SudokuConstraintHandler {
  constructor(gridCell, varCells) {
    if (varCells.length > 3 || varCells.length < 2) {
      throw new Error('DoppelgangerZero supports 2 or 3 var cells');
    }
    super([gridCell, ...varCells]);
    this._gridCell = gridCell;
    this._varCells = new Uint16Array(varCells);
  }

  initialize(initialGridCells, cellExclusions, geometry) {
    if (geometry.valueOffset !== -1) {
      throw new InvalidConstraintError(
        'DoppelgangerZero requires valueOffset === -1');
    }
    return true;
  }

  enforceConsistency(grid, pQueue) {
    const v = grid[this._gridCell];

    // If the grid cell can't be 0, constraint is trivially satisfied.
    if (!(v & 1)) return true;

    const s = this._varCells;
    const n = s.length;

    if (v === 1) {
      for (let i = 0; i < n; i++) {
        const si = grid[s[i]];
        if (si & (si - 1)) continue;
        for (let j = 0; j < n; j++) {
          if (j === i) continue;
          const cell = s[j];
          const value = grid[cell];
          if (si & value) {
            const restricted = value & ~si;
            if (!restricted) return false;
            grid[cell] = restricted;
            pQueue.addForCell(cell);
          }
        }
      }
    } else {
      // Grid cell might be 0. Remove 0 if var cells can't all differ.
      const s0 = grid[s[0]];
      const s1 = grid[s[1]];
      const s2 = n === 3 ? grid[s[2]] : 0;
      const varCellConflict = (
        ((s0 === s1 || s0 === s2) && !(s0 & (s0 - 1)))
        || (s1 === s2 && !(s1 & (s1 - 1)))
      );
      if (varCellConflict) {
        if (!(grid[this._gridCell] &= ~1)) return false;
        pQueue.addForCell(this._gridCell);
      }
    }

    return true;
  }
}

class NullPropagationQueue {
  addForCell(cell) { }
}

// A state allocator that delegates to another and records the lanes
// allocated with `persistUnderOr`.
// Bits (allocateBit) share words and are never persisted.
class RecordingStateAllocator {
  constructor(inner) {
    this._inner = inner;
    this._persistedLanes = [];
  }

  allocate(state, persistUnderOr = false) {
    const offset = this._inner.allocate(state, persistUnderOr);
    if (persistUnderOr) {
      for (let i = 0; i < state.length; i++) this._persistedLanes.push(offset + i);
    }
    return offset;
  }

  allocateBit() {
    return this._inner.allocateBit();
  }

  persistedLanes() {
    return Uint16Array.from(this._persistedLanes);
  }
}

export class Or extends SudokuConstraintHandler {
  static _FLAG_FINAL = 1 << 15;
  static _nullPropagationQueue = new NullPropagationQueue();

  constructor(...handlers) {
    // Exclusion cells need special handlings since they can't be handled
    // directly by the engine.
    for (let i = 0; i < handlers.length; i++) {
      const handler = handlers[i];
      const exclusionCells = handler.exclusionCells();
      if (exclusionCells.length) {
        // The 'And' handler takes care of exclusion cells.
        handlers[i] = new And(handler);
      }
    }

    const cells = [...new Set(handlers.flatMap(h => [...h.cells]))];
    super(cells);

    this._scratchGrid = null;
    this._scratchCells = null;
    this._resultGrid = null;
    this._handlers = handlers;
    this._initializations = [];
    this._branchPersistedLanes = null;
    this._numSearchCells = 0;
    this._stateOffset = 0;
    this._numHandlerStates = 0;
  }

  _markAsInvalid(grid, handlerIndex) {
    const offset = this._stateOffset;
    grid[offset + 1 + (handlerIndex >> 4)] &= ~(1 << (handlerIndex & 15));
    if ((--grid[offset]) === 1) {
      this._setFinalHandler(grid, offset);
    }
  }

  _setFinalHandler(state, offset) {
    // We've reached the final handler.
    // Mark the state as final.
    state[offset] = Or._FLAG_FINAL;
    // Find the final handler.
    const numHandlerStates = this._numHandlerStates;
    for (let i = 0; i < numHandlerStates; i++) {
      const flags = state[offset + 1 + i];
      if (flags) {
        const handlerIndex = i * 16 + LookupTables.toIndex(flags);
        state[offset] |= handlerIndex;
        return;
      }
    }

    throw new Error('Fatal error in Or constraint handler.');
  }

  _isInvalid(grid, handlerIndex) {
    return 0 === (grid[this._stateOffset + 1 + (handlerIndex >> 4)] & (1 << (handlerIndex & 15)));
  }

  _assignInitializations(grid, handlerIndex) {
    const initialization = this._initializations[handlerIndex];
    for (let i = 0; i < initialization.length; i += 2) {
      if (!(grid[initialization[i]] &= initialization[i + 1])) {
        return false;
      }
    }
    return true;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    const scratchGrid = initialGridCells.slice();
    const numSearchCells = geometry.totalCells();

    // Initialize each handler and store any initialization changes that it
    // makes.
    const initializationCells = new Set();
    const validHandlers = [];
    const branchPersistedLanes = [];
    for (let h = 0; h < this._handlers.length; h++) {
      const handler = this._handlers[h];

      // Per branch: the state lanes to write back after its scratch run.
      const branchAllocator = new RecordingStateAllocator(stateAllocator);
      scratchGrid.set(initialGridCells);
      if (!handler.initialize(scratchGrid, cellExclusions, geometry, branchAllocator)) {
        continue;
      }
      branchPersistedLanes.push(branchAllocator.persistedLanes());

      const initialization = [];
      for (let i = 0; i < numSearchCells; i++) {
        if (scratchGrid[i] !== initialGridCells[i]) {
          initialization.push(i, scratchGrid[i]);
          initializationCells.add(i);
        }
      }

      validHandlers.push(
        handler instanceof And && handler._handlers.length === 1
          ? handler._handlers[0] : handler);
      this._initializations.push(initialization);
    }

    this._handlers = validHandlers;
    this._branchPersistedLanes = branchPersistedLanes;
    if (validHandlers.length === 0) return false;

    this._numSearchCells = numSearchCells;

    // state = [finalHandlerIndex|numRemainingHandlers, ...handlerStates]
    // For state[0] the 16th bit is a flag which determines if we are counting
    // handlers or if we've reached the final handler.
    // The handlerStates show which handlers are still valid.
    this._numHandlerStates = (validHandlers.length + 15) >> 4;
    const state = new Uint16Array(1 + this._numHandlerStates);
    for (let i = 0; i < validHandlers.length; i++) {
      state[1 + (i >> 4)] |= 1 << (i & 15);
    }
    if (validHandlers.length === 1) {
      this._setFinalHandler(state, 0);
    } else {
      state[0] = validHandlers.length;
    }
    // Branch eliminations are refutations, valid for the rest of the
    // subtree, so this state persists when nested inside another Or.
    this._stateOffset = stateAllocator.allocate(state, /* persistUnderOr= */ true);

    // Watch the surviving branches' initialization cells and watched cells
    // (dropping cells that belonged only to branches pruned above; e.g. a
    // nested Or over Givens discovers its cells during initialize).
    const liveCells = initializationCells;
    for (const h of validHandlers) {
      for (const cell of h.cells) liveCells.add(cell);
    }
    if (liveCells.size !== this.cells.length
      || this.cells.some(c => !liveCells.has(c))) {
      this.cells = new Uint16Array(liveCells);
    }

    return true;
  }

  postInitialize(readonlyGridState, scratchPool) {
    let childPool = scratchPool;
    // 0- and 1-branch Or handlers never enter the speculative scratch path.
    if (this._handlers.length > 1) {
      let buffers = scratchPool.get(Or);
      if (!buffers) {
        const ArrayType = readonlyGridState.constructor;
        const grid = new ArrayType(readonlyGridState.length);
        buffers = {
          grid,
          cells: grid.subarray(0, this._numSearchCells),
          result: new ArrayType(this._numSearchCells),
        };
        scratchPool.set(Or, buffers);
      }
      this._scratchGrid = buffers.grid;
      this._scratchCells = buffers.cells;
      this._resultGrid = buffers.result;
      childPool = scratchPool.nested();
    }
    for (const h of this._handlers) {
      h.postInitialize(readonlyGridState, childPool);
    }
  }

  enforceConsistency(grid, pQueue) {
    const handlers = this._handlers;
    // No live branches (all were eliminated during initialize). The state
    // word was never allocated, so bail before reading it.
    if (handlers.length === 0) return false;

    // Check if we only have one handler left, and if so, enforce it directly.
    const stateWord = grid[this._stateOffset];
    if (stateWord & Or._FLAG_FINAL) {
      const handlerIndex = stateWord & ~Or._FLAG_FINAL;

      // Initialization is needed because we might be in an Or handler which
      // means that it is not persistent.
      if (!this._assignInitializations(grid, handlerIndex)) return false;

      return handlers[handlerIndex].enforceConsistency(grid, pQueue);
    }

    const numSearchCells = this._numSearchCells;
    const resultGrid = this._resultGrid;
    const scratchGrid = this._scratchGrid;
    const nullPropagationQueue = Or._nullPropagationQueue;
    const branchPersistedLanes = this._branchPersistedLanes;
    let hasResult = false;
    let unionStart = 0;

    for (let i = 0; i < handlers.length; i++) {
      if (this._isInvalid(grid, i)) continue;

      // Initialize the scratch grid.
      scratchGrid.set(grid);
      if (!this._assignInitializations(scratchGrid, i)) {
        this._markAsInvalid(grid, i);
        continue;
      }
      // Enforce consistency on the scratch grid.
      if (!handlers[i].enforceConsistency(scratchGrid, nullPropagationQueue)) {
        this._markAsInvalid(grid, i);
        continue;
      }

      // Write back only lanes the branch allocated with `persistUnderOr`
      // (nested Or live-branch words). Other handler state stays in the
      // scratch: it holds conclusions drawn from pruning that the union
      // below discards, so persisting it let a branch short-circuit to
      // "satisfied" on a grid that violated it. See SOLVER_ENGINE.md,
      // "Composite safety".
      const lanes = branchPersistedLanes[i];
      for (let k = 0; k < lanes.length; k++) {
        grid[lanes[k]] = scratchGrid[lanes[k]];
      }

      if (!hasResult) {
        resultGrid.set(this._scratchCells);
        hasResult = true;
      } else {
        // A prefix already equal to the input cannot gain more candidates.
        while (unionStart < numSearchCells
          && resultGrid[unionStart] === grid[unionStart]) unionStart++;
        for (let j = unionStart; j < numSearchCells; j++) {
          resultGrid[j] |= scratchGrid[j];
        }
        // Once >=2 surviving branches already cover every input candidate, no
        // later branch can narrow cells or trigger _FLAG_FINAL on this call.
        if (i + 1 < handlers.length) {
          while (unionStart < numSearchCells
            && resultGrid[unionStart] === grid[unionStart]) unionStart++;
          if (unionStart === numSearchCells) return true;
        }
      }
    }

    if (!hasResult) return false;

    // Only copy the cells. The state has already been directly copied.
    if (unionStart < numSearchCells) grid.set(resultGrid);
    return true;
  }
}
