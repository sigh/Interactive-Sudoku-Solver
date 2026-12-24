const { memoize, MultiMap, countOnes16bit, sortedArrayCopy, insertionSortInts, arrayDifference } = await import('../util.js' + self.VERSION_PARAM);
const { LookupTables } = await import('./lookup_tables.js' + self.VERSION_PARAM);
const { SudokuConstraintHandler, HandlerUtil, InvalidConstraintError } = await import('./handlers.js' + self.VERSION_PARAM);
const { GEOMETRY_MAX, GEOMETRY_9x9 } = await import('../cell_geometry.js' + self.VERSION_PARAM);

// Handler flags.
const FLAG_ONLY_ABS_UNIT_COEFF = 0b1;
const FLAG_CAGE = 0b10;

// Packed exclusionGroupId layout (Int16):
// - bits 0..7:  coeffGroupIndex (max 256)
// - bits 8..11: exclusionGroupIndex (max 15 cells per coeff group)
// - bits 13..15: coefficient shape flags (bit 15 makes negative coeffs < 0)
const GROUP_HAS_UNIT_COEFF = 1 << 13;
const GROUP_HAS_ABS_UNIT_COEFF = 1 << 14;
const GROUP_HAS_NEGATIVE_COEFF = -1 << 15;
const COEFF_GROUP_MASK = (1 << 8) - 1;

const gcd = (a, b) => {
  while (b) {
    const rem = a % b;
    a = b;
    b = rem;
  }
  return a;
};

const makeExclusionGroupId = (coeffGroupIndex, exclusionGroupIndex, coeff) => {
  let exclusionGroupId = coeffGroupIndex | (exclusionGroupIndex << 8);
  if (coeff === 1) exclusionGroupId |= GROUP_HAS_UNIT_COEFF;
  if (Math.abs(coeff) === 1) exclusionGroupId |= GROUP_HAS_ABS_UNIT_COEFF;
  if (coeff < 0) exclusionGroupId |= GROUP_HAS_NEGATIVE_COEFF;
  return exclusionGroupId;
};

// Shared scratch buffers so enforcement doesn't allocate at runtime.
let cellIndexScratch = new Uint16Array(0);
let seenMinMaxsBuffer = new Uint32Array(0);
const exclusionIdsBuffer = new Int16Array(3);
const reversedCellsBuffer = new Uint16Array(3);
// Buffers sized to 2 and 3 for _enforceFewRemainingCells() so downstream
// helpers (e.g. enforceRequiredValueExclusions) can rely on array length.
const cellBuffers = [null, null, new Uint16Array(2), new Uint16Array(3)];
// Buffers for _restrictCellsSingleExclusionGroup (cages are <= 15 cells).
const sortedCellsBuffer = new Uint32Array(16);
const uniqueCellsBuffer = new Uint32Array(16);
const uniqueCellPossibilitiesBuffer = new Uint16Array(16);

const restrictCells = (grid, cells, keepMask, pQueue) => {
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    const value = grid[cell];
    const restricted = value & keepMask;
    if (restricted !== value) {
      if (!restricted) return false;
      grid[cell] = restricted;
      if (pQueue) pQueue.addForCell(cell);
    }
  }
  return true;
};

const EMPTY_CELLS = new Uint16Array(0);
const INLINE_CAGE_MIN_CELLS = 3;
const INLINE_CAGE_MAX_CELLS = 5;
const INLINE_CAGE_MAX_VALUES = GEOMETRY_9x9.numValues;
const inlineSubsetUnions = new Uint16Array(1 << INLINE_CAGE_MAX_CELLS);
const INLINE_SUBSET_LEVEL = new Uint8Array(1 << INLINE_CAGE_MAX_CELLS);
for (let m = 1; m < INLINE_SUBSET_LEVEL.length; m++) {
  INLINE_SUBSET_LEVEL[m] = countOnes16bit(m) - 1;
}

// Enforces a weighted linear equation `Σ coeff·value = sum` over the cells
// (killer cages, arithmetic sums, equalities). See sum.md for the full
// algorithm.
export class Sum extends SudokuConstraintHandler {
  _rawSum = -1;
  _sum = -1;
  _coeffGroups = [];
  _exclusionGroupIds = null;
  _cellExclusions = null;
  _houseLinks = null;
  _inlineTable = null;
  _sumData = null;
  _flags = 0;

  // Exposed for unit tests.
  static _FLAG_CAGE = FLAG_CAGE;
  static _COEFF_GROUP_MASK = COEFF_GROUP_MASK;

  static supportsInlineCage(numCells, numValues) {
    return numValues <= INLINE_CAGE_MAX_VALUES
      && numCells >= INLINE_CAGE_MIN_CELLS
      && numCells <= INLINE_CAGE_MAX_CELLS;
  }

  static makeEqual(cells0, cells1) {
    // Make cell0 the longer array, as it will be the positive cells.
    if (cells0.length < cells1.length) [cells0, cells1] = [cells1, cells0];
    const cells = [...cells0, ...cells1];
    const coeffs = cells.map((_, i) => i < cells0.length ? 1 : -1);
    return new this(cells, 0, coeffs);
  }

  constructor(cells, sum, coeffs) {
    let rawSum = +sum;
    let coeffGroups;

    if (!coeffs && cells.length) {
      // Sorting is needed anyway for a consistent dedupId, and deduping it at the
      // same time doubles as the duplicate check.
      const sortedCells = sortedArrayCopy(cells, /* removeDuplicates= */ true);
      if (sortedCells.length === cells.length) {
        // Shortcut the common case.
        coeffGroups = [{ coeff: 1, cells: sortedCells, exclusionGroups: [] }];
      }
    }

    if (coeffGroups === undefined) {
      coeffs = coeffs || Array(cells.length).fill(1);

      if (coeffs.length !== cells.length) {
        throw new InvalidConstraintError('Invalid number of Sum coefficients: ' + coeffs.length);
      }

      // Validate coefficients and combine any duplicate cells.
      const cellMap = new Map();
      for (let i = 0; i < cells.length; i++) {
        const coeff = coeffs[i];
        if (!Number.isInteger(coeff)) {
          throw new InvalidConstraintError('Sum coefficients must be integers');
        }
        if (Math.abs(coeff) > 100) {
          throw new InvalidConstraintError(
            'Sum coefficients must be between -100 and 100');
        }
        const cell = cells[i];
        cellMap.set(cell, (cellMap.get(cell) || 0) + coeff);
      }

      // Remove zero-coefficient cells (e.g. from cancellation or explicit
      // zeros) and group the rest by coefficient.
      cells = [];
      const coeffMap = new MultiMap();
      for (const [cell, coeff] of cellMap) {
        if (coeff === 0) continue;
        cells.push(cell);
        coeffMap.add(coeff, cell);
      }

      coeffGroups = [];
      for (const [coeff, coeffCells] of coeffMap) {
        insertionSortInts(coeffCells);
        coeffGroups.push({ coeff, cells: coeffCells, exclusionGroups: [] });
      }
      // Sort groups (largest |coeff| first) for consistent dedupId and pruning.
      coeffGroups.sort(
        (a, b) => Math.abs(b.coeff) - Math.abs(a.coeff) || b.coeff - a.coeff);

      // Divide out any common factor > 1 across coefficients. This puts scaled
      // equations in canonical form (unlocking unit-coefficient paths) and
      // makes indivisible targets non-integer so initialize() rejects them.
      if (coeffGroups.length) {
        let divisor = Math.abs(coeffGroups.at(-1).coeff);
        for (let i = coeffGroups.length - 2; i >= 0 && divisor > 1; i--) {
          divisor = gcd(divisor, Math.abs(coeffGroups[i].coeff));
        }
        if (divisor > 1) {
          rawSum /= divisor;
          for (const g of coeffGroups) g.coeff /= divisor;
        }
      }
    }

    super(cells);
    this._rawSum = rawSum;
    this._coeffGroups = coeffGroups;
  }

  static DEDUPES = true;

  dedupId() {
    return [
      this.constructor.name,
      this._rawSum,
      ...this._coeffGroups.map(g => g.coeff + ':' + g.cells.join(','))
    ].join('|');
  }

  onlyUnitCoeffs() {
    return this._coeffGroups.every(g => g.coeff === 1);
  }

  onlyAbsUnitCoeffs() {
    return this._coeffGroups.every(g => Math.abs(g.coeff) === 1);
  }

  // Link this Sum to a PerfectAllDifferent house (its cells and valueMask).
  addHouseLink(houseCells, valueMask) {
    if (!this.onlyUnitCoeffs()) {
      throw Error("Can't add house link with non-unit coefficients.");
    }
    const hmc = arrayDifference(houseCells, this.cells);
    if (!hmc.length) return;
    const cmh = arrayDifference(this.cells, houseCells);
    const link = {
      houseMinusCage: Uint16Array.from(hmc),
      cageMinusHouse: cmh.length ? Uint16Array.from(cmh) : EMPTY_CELLS,
      valueMask,
    };
    if (this._houseLinks === null) this._houseLinks = [link];
    else this._houseLinks.push(link);
  }

  coefficients() {
    const cells = this.cells;
    const coeffs = new Array(this.cells.length);
    this._coeffGroups.forEach(
      g => g.cells.forEach(
        c => { coeffs[cells.indexOf(c)] = g.coeff; }));
    return coeffs;
  }

  sum() {
    return this._rawSum;
  }

  priority(geometry) {
    // We want smaller cages to have higher priority, but we still want all sums
    // to have a high priority.
    const numValues = geometry.numValues;
    return Math.max(numValues * 2 - this.cells.length, numValues);
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    this._sumData = SumData.get(geometry.numValues);
    this._inlineTable = null;

    this._sum = this._rawSum;
    if (geometry.valueOffset) {
      const coeffSum = this._coeffGroups.reduce(
        (s, g) => s + g.coeff * g.cells.length, 0);
      this._sum -= geometry.valueOffset * coeffSum;
    }

    if (!Number.isInteger(this._sum)) return false;

    // 0-cell handlers are trivially satisfiable iff sum is 0.
    if (this.cells.length === 0) return this._sum === 0;

    for (const g of this._coeffGroups) {
      g.exclusionGroups = HandlerUtil.findExclusionGroups(
        g.cells, cellExclusions).groups;
    }

    // Maximum of 15 cells per coefficient group to ensure we don't overflow the
    // rangeInfo values.
    {
      const originalNumGroup = this._coeffGroups.length;
      const MAX_GROUP_SIZE = 15;
      for (let i = 0; i < originalNumGroup; i++) {
        const g = this._coeffGroups[i];
        if (g.cells.length <= MAX_GROUP_SIZE) continue;

        const egs = g.exclusionGroups;
        let remaining = g.cells.length;

        while (remaining > MAX_GROUP_SIZE) {
          // We want to keep exclusion groups together.
          let newCells = [];
          let newEgs = [];
          while (egs[egs.length - 1].length <= MAX_GROUP_SIZE - newCells.length) {
            const eg = egs.pop();
            newCells.push(...eg);
            newEgs.push(eg);
          }
          if (newCells.length === 0) {
            // The last exclusion group itself exceeds MAX_GROUP_SIZE.
            const eg = egs[egs.length - 1];
            newCells = eg.splice(0, MAX_GROUP_SIZE);
            newEgs = [newCells];
          }
          this._coeffGroups.push({ coeff: g.coeff, cells: newCells, exclusionGroups: newEgs });
          remaining -= newCells.length;
        }

        g.cells = egs.flat();
      }

      // Coefficients must stay sorted from largest to smallest (absolute value).
      // Calculations look at the largest values first since they are the most
      // restrictive.
      if (this._coeffGroups.length > originalNumGroup) {
        this._coeffGroups.sort((a, b) => Math.abs(b.coeff) - Math.abs(a.coeff));
      }
    }

    {
      this._exclusionGroupIds = new Int16Array(this.cells.length);
      const numSearchCells = cellExclusions.numSearchCells();
      if (cellIndexScratch.length < numSearchCells) {
        cellIndexScratch = new Uint16Array(numSearchCells);
      }
      const cellLookup = cellIndexScratch;
      const cells = this.cells;
      for (let i = 0; i < cells.length; i++) cellLookup[cells[i]] = i;

      for (let i = 0; i < this._coeffGroups.length; i++) {
        const { exclusionGroups, coeff } = this._coeffGroups[i];
        for (let j = 0; j < exclusionGroups.length; j++) {
          const exclusionGroupId = makeExclusionGroupId(i, j, coeff);
          for (const cell of exclusionGroups[j]) {
            const index = cellLookup[cell];
            this._exclusionGroupIds[index] = exclusionGroupId;
          }
        }
      }
    }

    if (this.onlyAbsUnitCoeffs()) {
      this._flags |= FLAG_ONLY_ABS_UNIT_COEFF;
    }
    if (
      this.onlyUnitCoeffs()
      && this._coeffGroups.length === 1
      && this._coeffGroups[0].exclusionGroups.length === 1) {
      this._flags |= FLAG_CAGE;
    }

    this._cellExclusions = cellExclusions;

    // Ensure the shared scratch buffer is large enough.
    if (seenMinMaxsBuffer.length < this.cells.length) {
      seenMinMaxsBuffer = new Uint32Array(this.cells.length);
    }

    if (this._flags & FLAG_CAGE) {
      if (!this._sumData.killerCageSums[this.cells.length]?.[this._sum]?.length) {
        return false;
      }
      if (this._houseLinks !== null) {
        this._inlineTable = this._sumData.getInlineCageTable(
          this.cells.length, this._sum);
        if (this._inlineTable === null) {
          // Without inline tables, retain only the smallest containing-house link.
          let smallest = null;
          for (const link of this._houseLinks) {
            if (link.cageMinusHouse.length === 0 &&
              (!smallest || link.houseMinusCage.length < smallest.houseMinusCage.length)) {
              smallest = link;
            }
          }
          this._houseLinks = smallest ? [smallest] : null;
        }
      }
    } else {
      this._houseLinks = null;
    }

    return true;
  }

  // Determines if _enforceFewRemainingCells() can be run.
  _hasFewRemainingCells(numUnfixed) {
    if (this._flags & FLAG_ONLY_ABS_UNIT_COEFF) {
      return numUnfixed <= (this._sumData.pairwiseSums ? 3 : 2);
    } else {
      // Treat this as a special case as we can handle any coefficients.
      return numUnfixed === 1;
    }
  }

  _enforceOneRemainingCell(grid, targetSum) {
    const cells = this.cells;

    for (let i = 0; i < cells.length; i++) {
      const cell = cells[i];
      const v = grid[cell];
      if (!(v & (v - 1))) continue;

      // We have found the single unfixed value.
      // Enforce it to the required value and return.
      const exclusionGroupId = this._exclusionGroupIds[i];
      // Fast path for c=1 and c=-1, otherwise the general case.
      if (exclusionGroupId & GROUP_HAS_UNIT_COEFF) {
        return targetSum > 0 && !!(grid[cell] = v & (1 << (targetSum - 1)));
      } else if (exclusionGroupId & GROUP_HAS_ABS_UNIT_COEFF) {
        return targetSum < 0 && !!(grid[cell] = v & (1 << (-targetSum - 1)));
      } else {
        const coeff = this._coeffGroups[
          exclusionGroupId & COEFF_GROUP_MASK].coeff;
        if (targetSum % coeff) return false;
        const targetValue = targetSum / coeff | 0;
        return targetValue > 0 && !!(grid[cell] = v & LookupTables.fromValue(targetValue));
      }
    }
  }

  _enforceTwoRemainingCells(grid, cells, targetSum, exclusionIds, pQueue) {
    let v0 = grid[cells[0]];
    let v1 = grid[cells[1]];

    // Remove any values which don't have their counterpart value to add to
    // targetSum.
    const reverse = this._sumData.lookupTables.reverse;
    const numValues = this._sumData.numValues;
    v1 &= (reverse[v0] << (targetSum - 1)) >>> numValues;
    v0 &= (reverse[v1] << (targetSum - 1)) >>> numValues;

    // If the cells are in the same exclusion group, also ensure the sum
    // uses distinct values.
    if ((targetSum & 1) === 0 &&
      exclusionIds[0] === exclusionIds[1]) {
      // targetSum/2 can't be valid value.
      const mask = ~(1 << ((targetSum >> 1) - 1));
      v0 &= mask;
      v1 &= mask;
    }

    if (!(v1 && v0)) return false;

    grid[cells[0]] = v0;
    grid[cells[1]] = v1;

    // Both values are required in the pair. Reflected values cannot exclude peers.
    if (v0 === v1 && exclusionIds[0] >= 0 && exclusionIds[1] >= 0 &&
      countOnes16bit(v0) === 2) {
      return HandlerUtil.enforceRequiredValueExclusions(
        grid, cells, v0, this._cellExclusions, pQueue);
    }

    return true;
  }

  _enforceThreeRemainingCells(grid, cells, sum, exclusionIds, pQueue) {
    let v0 = grid[cells[0]];
    let v1 = grid[cells[1]];
    let v2 = grid[cells[2]];

    const allDistinct =
      exclusionIds[0] === exclusionIds[1] && exclusionIds[0] === exclusionIds[2];
    if (allDistinct) {
      // All values must be distinct. Check each value against the other two
      // cells with that value removed.
      if (!(v2 = this._removeUnsupportedValues(v0, v1, v2, sum))) return false;
      if (!(v1 = this._removeUnsupportedValues(v0, v2, v1, sum))) return false;
      if (!(v0 = this._removeUnsupportedValues(v1, v2, v0, sum))) return false;
    } else {
      // Find each set of pairwise sums.
      const numValues = this._sumData.numValues;
      const pairwiseSums = this._sumData.pairwiseSums;
      let sums2 = pairwiseSums[(v0 << numValues) | v1] << 2;
      let sums1 = pairwiseSums[(v0 << numValues) | v2] << 2;
      let sums0 = pairwiseSums[(v1 << numValues) | v2] << 2;

      // If the cell values are possibly repeated, then handle that.
      if (exclusionIds[0] !== exclusionIds[1]) {
        sums2 |= this._sumData.doubles[v0 & v1];
      }
      if (exclusionIds[0] !== exclusionIds[2]) {
        sums1 |= this._sumData.doubles[v0 & v2];
      }
      if (exclusionIds[1] !== exclusionIds[2]) {
        sums0 |= this._sumData.doubles[v1 & v2];
      }

      // Constrain each value based on the possible sums of the other two.
      // NOTE: This allows a pair to reuse the value of the third cell, even
      //       when one of the pair is in the same exclusion group as it.
      const shift = sum - 1;
      const allValues = this._sumData.allValues;
      const reverse = this._sumData.lookupTables.reverse;
      v2 &= reverse[((sums2 << numValues) >> shift) & allValues];
      v1 &= reverse[((sums1 << numValues) >> shift) & allValues];
      v0 &= reverse[((sums0 << numValues) >> shift) & allValues];
      if (!(v0 && v1 && v2)) return false;
    }

    grid[cells[0]] = v0;
    grid[cells[1]] = v1;
    grid[cells[2]] = v2;

    // Values required by the total can be removed from common peers.
    // All three cells must be distinct and have unreflected domains.
    if (allDistinct && exclusionIds[0] >= 0) {
      const required = this._sumData.requiredTripleValues[sum];
      if (required) {
        return HandlerUtil.enforceRequiredValueExclusions(
          grid, cells, required, this._cellExclusions, pQueue);
      }
    }

    return true;
  }

  // Remove values from vc which can't be completed to the sum by a pair of
  // distinct values from va and vb, both different from the value itself.
  // All three cells must be in the same exclusion group.
  _removeUnsupportedValues(va, vb, vc, sum) {
    const pairwiseSums = this._sumData.pairwiseSums;
    const numValues = this._sumData.numValues;
    const base = (va << numValues) | vb;
    // pairwiseSums has bit (s-3) set if the pair can sum to s, and x is
    // 1 << (value-1). Hence bit (sum-4) of pairwiseSums[...] * x is set if
    // the pair can sum to (sum - value).
    // (Values too large to leave a valid pair sum never reach the target bit.)
    const target = 1 << (sum - 4);
    let values = vc;
    while (values) {
      const x = values & -values;
      values ^= x;
      const sums = pairwiseSums[base & ~(x | (x << numValues))];
      if (!((sums * x) & target)) vc ^= x;
    }
    return vc;
  }

  // Solve small cases exactly and efficiently.
  // Call hasFewRemainingCells() to determine if it can be run.
  // REQUIRES that:
  //  - The number of unfixed cells is accurate.
  //  - None of the values are zero.
  //  - The targetSum is bounds-consistent with the current values.
  //    This is mostly to ensure that the targetSum is not negative after
  //    adjusting for negative coefficients.
  _enforceFewRemainingCells(grid, targetSum, numUnfixed, pQueue) {
    if (numUnfixed === 1) {
      return this._enforceOneRemainingCell(grid, targetSum);
    }

    const cellBuffer = cellBuffers[numUnfixed];

    // Track how many cells are reversed, for handing negative cells.
    //
    // If a cell has a negative coefficient, we reverse the bitset `b` to get
    // the values:
    //   B = N+1 - b where `N` is the number of values.
    // If we then adjust the targetSum by (N+1), then the rest of the code
    // can work the same as for positive coefficients since the set of valid
    // values is the same.
    //
    // The cells are reversed back at the end.
    // (We do this even if enforcement fails to ensure the step-by-step view
    //  looks sensible).
    let numReversed = 0;

    const reverse = this._sumData.lookupTables.reverse;
    const reverseOffset = this._sumData.numValues + 1;
    let j = 0;
    const cells = this.cells;
    for (let i = 0; i < cells.length; i++) {
      const c = cells[i];
      const v = grid[c];
      if (v & (v - 1)) {
        const exclusionGroupId = this._exclusionGroupIds[i];
        exclusionIdsBuffer[j] = exclusionGroupId;
        cellBuffer[j] = c;
        // A negative exclusionGroupId means that the coefficient is negative.
        if (exclusionGroupId < 0) {
          grid[c] = reverse[v];
          targetSum += reverseOffset;
          reversedCellsBuffer[numReversed++] = c;
        }
        if (++j === numUnfixed) break;
      }
    }

    // numUnfixed must be 2 or 3. Call the appropriate enforcement function.
    const result = numUnfixed === 2
      ? this._enforceTwoRemainingCells(
        grid, cellBuffer, targetSum, exclusionIdsBuffer, pQueue)
      : this._enforceThreeRemainingCells(
        grid, cellBuffer, targetSum, exclusionIdsBuffer, pQueue);

    // Un-reverse the reversed cells.
    for (let i = 0; i < numReversed; i++) {
      const c = reversedCellsBuffer[i];
      grid[c] = reverse[grid[c]];
    }

    return result;
  }

  _enforceCombinationsWithComplement(grid, pQueue) {
    const set0 = this.cells;
    const link = this._houseLinks[0];
    const set1 = link.houseMinusCage;
    const sum = this._sum;

    let values0 = 0;
    for (let i = set0.length - 1; i >= 0; i--) {
      values0 |= grid[set0[i]];
    }
    let values1 = 0;
    for (let i = set1.length - 1; i >= 0; i--) {
      values1 |= grid[set1[i]];
    }

    // NOTE: The following have been left out as I couldn't get them to show
    // a measurable improvement.
    //   - Calculating the fixedSum and reduce the target some.
    //   - Short-circuiting this by checking if the sum has already been
    //     reached.

    const cageSums = this._sumData.killerCageSums[set0.length][sum];
    let possibilities0 = 0;
    let possibilities1 = 0;

    // Use the value mask of the containing region so that the complement is
    // computed within the correct value space.
    const notValues0 = ~values0;
    const notValues1 = ~values1 & link.valueMask;
    for (let j = 0; j < cageSums.length; j++) {
      const option = cageSums[j];
      // Branchlessly check that the option is consistent with both set0 and
      // set1.
      const includeOption = -!((option & notValues0) | (~option & notValues1));
      possibilities0 |= option & includeOption;
      // NOTE: ~option may have bits outside allValues, but this is harmless:
      // values1 only contains bits within allValues (set1 cells are restricted
      // to the containing region's values), so the extra bits don't affect
      // values1 & ~possibilities1 or grid[cell] & possibilities1.
      possibilities1 |= ~option & includeOption;
    }
    if (!possibilities0) return false;

    // Remove any values that aren't part of any solution.
    if ((values0 & ~possibilities0) &&
      !restrictCells(grid, set0, possibilities0, pQueue)) {
      return false;
    }
    if ((values1 & ~possibilities1) &&
      !restrictCells(grid, set1, possibilities1, pQueue)) {
      return false;
    }

    // NOTE: Seems like require uniques doesn't help much here.

    return true;
  }

  _enforceInlineCage(grid, pQueue) {
    const links = this._houseLinks;
    const table = this._inlineTable;
    const k = table.k;
    const shift = table.shift;
    const atLeast = table.atLeast;
    const union = table.union;

    // 1. House -> cage: digits absent outside the cage must appear in H ∩ C.
    let need = 0;
    for (let l = 0; l < links.length; l++) {
      const link = links[l];
      const hmc = link.houseMinusCage;
      let outside = 0;
      for (let i = 0; i < hmc.length; i++) outside |= grid[hmc[i]];
      const forced = link.valueMask & ~outside;
      if (!forced) continue;
      need |= forced;
      if (!restrictCells(grid, link.cageMinusHouse, ~forced, null)) {
        return false;
      }
    }
    let live = table.allOptions;
    if (need) {
      const needCount = countOnes16bit(need);
      if (needCount > k) return false;
      live = atLeast[((needCount - 1) << shift) | need];
      if (!live) return false;
    }

    // 2. Hall check over all 2^k - 1 nonempty subsets of the cage.
    const cells = this.cells;
    inlineSubsetUnions[0] = 0;
    for (let i = 0; i < k; i++) {
      const v = grid[cells[i]];
      const bit = 1 << i;
      for (let m = 0; m < bit; m++) {
        const idx = bit | m;
        const u = inlineSubsetUnions[m] | v;
        inlineSubsetUnions[idx] = u;
        live &= atLeast[(INLINE_SUBSET_LEVEL[idx] << shift) | u];
      }
      if (!live) return false;
    }

    // 3. Conservative per-cell projection using the (k - 1)-cell unions.
    const uAll = union[live];
    const fullMask = (1 << k) - 1;
    const fullOffset = (k - 1) << shift;
    let fixed = 0;
    for (let i = 0; i < k; i++) {
      const others = inlineSubsetUnions[fullMask ^ (1 << i)];
      const nv = grid[cells[i]] & ((uAll & ~others) | union[live & atLeast[fullOffset | others]]);
      if (!nv) return false;
      grid[cells[i]] = nv;
      fixed |= (!(nv & (nv - 1))) * nv;
    }

    // 4. Cage -> house: mandatory unfixed digits confined to H ∩ C leave H \ C.
    const mustUnfixed = table.common[live] & ~fixed;
    if (!mustUnfixed) return true;
    for (let l = 0; l < links.length; l++) {
      const link = links[l];
      const cmh = link.cageMinusHouse;
      let cageOutside = 0;
      for (let i = 0; i < cmh.length; i++) cageOutside |= grid[cmh[i]];
      const pushOut = mustUnfixed & ~cageOutside;
      if (pushOut && !restrictCells(grid, link.houseMinusCage, ~pushOut, pQueue)) {
        return false;
      }
    }
    return true;
  }

  _restrictValueRange(grid, cells, coeff, sumMinusMin, maxMinusSum) {
    if (coeff !== 1) {
      if (coeff < 0) {
        // Negative coefficient flips the roles of the two bounds.
        const tmp = sumMinusMin;
        sumMinusMin = maxMinusSum;
        maxMinusSum = tmp;
        coeff = -coeff;
      }
      if (coeff > 1) {
        // Floor division keeps us within range; | 0 is exact since non-negative.
        sumMinusMin = (sumMinusMin / coeff) | 0;
        maxMinusSum = (maxMinusSum / coeff) | 0;
      }
    }

    // Remove any values which aren't possible because they would cause the sum
    // to be too high.
    for (let i = 0; i < cells.length; i++) {
      let v = grid[cells[i]];
      // If there is a single value, then the range is always fine.
      if (!(v & (v - 1))) continue;

      // range = LookupTables.maxValue(v) - LookupTables.minValue(v);
      const clz32v = Math.clz32(v);
      const range = Math.clz32(v & -v) - clz32v;

      if (sumMinusMin < range) {
        // minValue(x) = sumMinusMin + LookupTables.minValue(v);
        const x = v << sumMinusMin;
        // Remove any values GREATER than x. Even if all other squares
        // take their minimum values, these are too big.
        if (!(v &= x ^ (x - 1))) return false;
        grid[cells[i]] = v;
      }

      if (maxMinusSum < range) {
        // Remove any values LESS than x. Even if all other squares
        // take their maximum values, these are too small.
        //  where x = maxValue(v) - maxMinusSum;
        // NOTE: Inline calls since this is a heavily used function.
        // NOTE: -0x80000000 = -1 << 31
        if (!(v &= -0x80000000 >> (clz32v + maxMinusSum))) return false;
        grid[cells[i]] = v;
      }
    }

    return true;
  }

  // Restricts cell values to only the ranges that are possible taking into
  // account uniqueness constraints between values.
  _restrictCellsWithCoefficients(grid, sum, coeffGroups) {
    const seenMinMaxs = seenMinMaxsBuffer;
    let strictMin = 0;
    let strictMax = 0;

    const numValues = this._sumData.numValues;
    const allValues = this._sumData.allValues;
    const sumTable = this._sumData.lookupTables.sum;
    const reverseTable = this._sumData.lookupTables.reverse;

    let index = 0;
    for (let i = 0; i < coeffGroups.length; i++) {
      let { coeff, exclusionGroups } = coeffGroups[i];
      for (let s = 0; s < exclusionGroups.length; s++) {
        const set = exclusionGroups[s];

        const v0 = grid[set[0]];
        let seenMin = v0 & -v0;
        // NOTE: seenMax is reversed.
        let seenMax = (allValues + 1) >> (32 - Math.clz32(v0));

        for (let j = 1; j < set.length; j++) {
          const v = grid[set[j]];

          // Set the smallest unset value >= min.
          // i.e. Try to add min to seenMin, but it if already exists then find
          // the next smallest value.
          let x = ~(seenMin | ((v & -v) - 1));
          seenMin |= x & -x;
          // Set the largest unset value <= max.
          // NOTE: seenMax will be reversed.
          x = ~seenMax & (-1 << (numValues - (32 - Math.clz32(v))));
          seenMax |= x & -x;
        }

        // Check if seenMin or seenMax have exceeded the bounds. This means
        // that they require values that are not possible.
        if ((seenMin | seenMax) > allValues) return false;

        seenMax = reverseTable[seenMax];
        const minSum = sumTable[seenMin];
        const maxSum = sumTable[seenMax];

        if (coeff === 1) {
          strictMax += maxSum;
          strictMin += minSum;
        } else if (coeff > 0) {
          strictMax += coeff * maxSum;
          strictMin += coeff * minSum;
        } else {
          strictMin += coeff * maxSum;
          strictMax += coeff * minSum;
        }

        // Save for later to determine which values can be removed.
        // If seenMin === seenMax, then this is already constrained, so set it to
        // 0  so we can easily skip it.
        seenMinMaxs[index] = (
          (seenMin !== seenMax) ? seenMin | (seenMax << 16) : 0);
        index++;
      }
    }

    // Calculate degrees of freedom in the cell values.
    // i.e. How much leeway is there from the min and max value of each cell.
    let minDof = sum - strictMin;
    let maxDof = strictMax - sum;
    if (minDof < 0 || maxDof < 0) return false;

    index = 0;
    for (let i = 0; i < coeffGroups.length; i++) {
      let { coeff, exclusionGroups } = coeffGroups[i];
      const dofLim = (numValues - 1) * Math.abs(coeff);
      // If dofLim is too small, then we can stop, because the coeffs are
      // ordered from largest to smallest.
      if (minDof >= dofLim && maxDof >= dofLim) break;

      let minDofSet = minDof;
      let maxDofSet = maxDof;
      if (coeff !== 1) {
        if (coeff < 0) {
          // Negative coefficient flips the roles of the two bounds.
          const tmp = minDofSet;
          minDofSet = maxDofSet;
          maxDofSet = tmp;
          coeff = -coeff;
        }
        if (coeff > 1) {
          // Floor division keeps us within range; | 0 is exact since non-negative.
          minDofSet = (minDofSet / coeff) | 0;
          maxDofSet = (maxDofSet / coeff) | 0;
        }
      }

      for (let s = 0; s < exclusionGroups.length; s++) {
        const seenMinMax = seenMinMaxs[index];
        index++;

        // This entry has already been marked as not interesting.
        if (seenMinMax === 0) continue;

        let seenMin = seenMinMax;  // Upper bits are not valid.
        let seenMax = seenMinMax >>> 16;

        let valueMask = -1;

        if (minDofSet < numValues - 1) {
          for (let j = minDofSet; j--;) seenMin |= seenMin << 1;
          valueMask = seenMin;
        }

        if (maxDofSet < numValues - 1) {
          for (let j = maxDofSet; j--;) seenMax |= seenMax >> 1;
          valueMask &= seenMax;
        }

        // If the value mask could potentially remove some values, then apply
        // the mask to the values in the set.
        if (~valueMask & allValues) {
          const set = exclusionGroups[s];
          for (let j = 0; j < set.length; j++) {
            if (!(grid[set[j]] &= valueMask)) {
              return false;
            }
          }
        }
      }
    }

    return true;
  }

  _restrictCellsSingleExclusionGroup(grid, sum, cells, pQueue) {
    const numCells = cells.length;

    // Check that we can make the current sum with the unfixed values remaining.
    let fixedValues = 0;
    let allValues = 0;
    let nonUniqueValues = 0;
    for (let i = 0; i < numCells; i++) {
      const v = grid[cells[i]];
      nonUniqueValues |= allValues & v;
      allValues |= v;
      fixedValues |= (!(v & (v - 1))) * v; // Avoid branching.
    }
    const fixedSum = this._sumData.lookupTables.sum[fixedValues];
    // Note: We have already check that this is fine earlier, but be defensive
    //       here because we use it to index into killerCageSums.
    if (fixedSum > sum) {
      return false;
    }

    // Check if we have enough unique values.
    if (countOnes16bit(allValues) < numCells) return false;
    // Check if we have fixed all the values.
    if (allValues === fixedValues) {
      return fixedSum === sum;
    }

    const unfixedValues = allValues & ~fixedValues;
    let requiredUnfixed = unfixedValues;
    const numUnfixed = numCells - countOnes16bit(fixedValues);
    // Values which only one cell holds.
    const uniqueValues = unfixedValues & ~nonUniqueValues;

    // Collect two sets of cells which can rule out an option:
    // - sortedCells: unfixed cells which don't have all the unfixed values,
    //   sorted by number of candidates (packed into the high bits). A subset
    //   of these may have fewer values between them than cells.
    // - uniqueCells: cells holding a unique value (packed with the cell). In
    //   any option containing such a value, the cell must take it.
    const sortedCells = sortedCellsBuffer;
    const uniqueCells = uniqueCellsBuffer;
    const uniqueCellPossibilities = uniqueCellPossibilitiesBuffer;
    let numSortedCells = 0;
    let numUniqueCells = 0;
    for (let i = 0; i < numCells; i++) {
      const cell = cells[i];
      const v = grid[cell];
      const u = v & ~fixedValues;
      if (!u) {
        if (v & (v - 1)) return false;
        continue;
      }
      if (u !== unfixedValues) {
        sortedCells[numSortedCells++] = (countOnes16bit(u) << 16) | u;
      }
      if (u & uniqueValues) {
        uniqueCells[numUniqueCells] = (cell << 16) | (u & uniqueValues);
        uniqueCellPossibilities[numUniqueCells++] = 0;
      }
    }
    insertionSortInts(sortedCells, null, numSortedCells);

    let possibilities = 0;
    const options = this._sumData.killerCageSums[numUnfixed][sum - fixedSum];
    for (let i = 0; i < options.length; i++) {
      const o = options[i];
      if (o & ~unfixedValues) continue;

      // Reject the option if it requires two values which only one cell can
      // hold. (The high bits of uniqueCells are masked off by `o`.)
      let m = 0;
      for (; m < numUniqueCells; m++) {
        const forced = o & uniqueCells[m];
        if (forced & (forced - 1)) break;
      }
      if (m < numUniqueCells) continue;

      // Reject the option if a prefix of the sorted cells has fewer values
      // available between them than cells. This is sound but not complete
      // (it doesn't find every subset of cells which violates this).
      let union = 0;
      let j = 0;
      for (; j < numSortedCells; j++) {
        union |= sortedCells[j] & o;
        if (countOnes16bit(union) <= j) break;
      }
      if (j < numSortedCells) continue;

      // Each unique cell is forced to its unique value in the option (if any).
      for (m = 0; m < numUniqueCells; m++) {
        uniqueCellPossibilities[m] |= (o & uniqueCells[m]) || o;
      }
      possibilities |= o;
      requiredUnfixed &= o;
    }
    if (!possibilities) return false;

    // Remove any values that aren't part of any solution.
    const valuesToRemove = unfixedValues & ~possibilities;
    if (valuesToRemove) {
      for (let i = 0; i < numCells; i++) {
        // Safe to apply to every cell, since we know that none of the
        // fixedValues are in unfixedValues.
        if (!(grid[cells[i]] &= ~valuesToRemove)) return false;
      }
    }

    // Restrict cells with unique values to what the options allow for them.
    // This includes hidden singles (unique values required by every option).
    for (let m = 0; m < numUniqueCells; m++) {
      if (!(grid[uniqueCells[m] >>> 16] &= uniqueCellPossibilities[m])) {
        return false;
      }
    }

    const nonUniqueRequired = requiredUnfixed & nonUniqueValues;
    if (nonUniqueRequired) {
      return HandlerUtil.enforceRequiredValueExclusions(
        grid, cells, nonUniqueRequired, this._cellExclusions, pQueue);
    }

    return true;
  }

  enforceConsistency(grid, pQueue) {
    if (this._inlineTable !== null) return this._enforceInlineCage(grid, pQueue);

    const sum = this._sum;
    const coeffGroups = this._coeffGroups;
    const rangeInfo = this._sumData.lookupTables.rangeInfo;

    // Calculate stats. Each set is limited to 15 cells to avoid overflowing
    // rangeInfoSum.
    let maxSum = 0;
    let minSum = 0;
    let numUnfixed = this.cells.length;
    let fixedSum = 0;
    for (let g = 0; g < coeffGroups.length; g++) {
      const { coeff, cells } = coeffGroups[g];

      let rangeInfoSum = 0;
      for (let i = 0; i < cells.length; i++) {
        rangeInfoSum += rangeInfo[grid[cells[i]]];
      }

      numUnfixed -= rangeInfoSum >>> 24;

      const gMax = rangeInfoSum & 0xff;
      const gMin = (rangeInfoSum >> 8) & 0xff;
      const gFixed = (rangeInfoSum >> 16) & 0xff;
      if (coeff === 1) {
        maxSum += gMax;
        minSum += gMin;
        fixedSum += gFixed;
      } else if (coeff < 0) {
        maxSum += coeff * gMin;
        minSum += coeff * gMax;
        fixedSum += coeff * gFixed;
      } else {
        maxSum += coeff * gMax;
        minSum += coeff * gMin;
        fixedSum += coeff * gFixed;
      }
    }

    // It is impossible to make the target sum.
    if (sum < minSum || maxSum < sum) return false;
    // We've reached the target sum exactly. Check numUnfixed === 0 so empty
    // cells (which also have min === max === 0) are rejected.
    // NOTE: Uniqueness constraint is already enforced by the solver via
    //       exclusionCells.
    if (minSum === maxSum) return numUnfixed === 0;

    // A large fixed value indicates a cell has a 0, hence is already
    // unsatisfiable.
    // If all cells were fixed, then we would have returned already - so this
    // can also only occur when there is a 0.
    if (numUnfixed <= 0) return false;

    const hasFewUnfixed = this._hasFewRemainingCells(numUnfixed);

    if (hasFewUnfixed) {
      // If there are few remaining cells then handle them explicitly.
      const targetSum = sum - fixedSum;
      if (!this._enforceFewRemainingCells(grid, targetSum, numUnfixed, pQueue)) {
        return false;
      }
    } else {
      const maxRange = this._sumData.numValues - 1;
      // Restrict the possible range of values in each cell based on whether they
      // will cause the sum to be too large or too small.
      const sumMinusMin = sum - minSum;
      const maxMinusSum = maxSum - sum;

      for (let g = 0; g < coeffGroups.length; g++) {
        const { coeff, cells } = coeffGroups[g];
        const dofLim = maxRange * Math.abs(coeff);
        // If dofLim is too small, then we can stop, because the coeffs are
        // ordered from largest to smallest.
        if (sumMinusMin >= dofLim && maxMinusSum >= dofLim) break;

        if (!this._restrictValueRange(grid, cells, coeff,
          sumMinusMin, maxMinusSum)) {
          return false;
        }
      }
    }

    if (this._houseLinks !== null) {
      return this._enforceCombinationsWithComplement(grid, pQueue);
    }

    // If _enforceFewRemainingCells has run, then we've already done all we can.
    if (hasFewUnfixed) return true;

    return (this._flags & FLAG_CAGE)
      ? this._restrictCellsSingleExclusionGroup(grid, sum, this.cells, pQueue)
      : this._restrictCellsWithCoefficients(grid, sum, coeffGroups);
  }
}

// Common data shared between instances of the Sum handler.
class SumData {

  static _VERIFIED_CALL_TOKEN = {};

  static get = memoize((numValues) => {
    return new SumData(this._VERIFIED_CALL_TOKEN, numValues);
  });

  constructor(verifiedCallToken, numValues) {
    if (verifiedCallToken !== this.constructor._VERIFIED_CALL_TOKEN) {
      throw new Error('Use SumData.get(geometry.numValues)');
    }

    this.numValues = numValues;
    this.lookupTables = LookupTables.get(numValues);
    this.allValues = this.lookupTables.allValues;

    const combinations = this.lookupTables.combinations;
    const maxCageSum = numValues * (numValues + 1) / 2;

    this.killerCageSums = (() => {
      let table = [];
      for (let n = 0; n < numValues + 1; n++) {
        let totals = [];
        table.push(totals);
        for (let i = 0; i < maxCageSum + 1; i++) {
          totals.push([]);
        }
      }

      const sums = this.lookupTables.sum;
      for (let i = 0; i < combinations; i++) {
        table[countOnes16bit(i)][sums[i]].push(i);
      }

      return table;
    })();

    // Maps each sum to the digits required in every distinct triple making it.
    // E.g. sum 8: {1,2,5} & {1,3,4} => bitmask {1}.
    this.requiredTripleValues = new Uint16Array(3 * numValues + 1);
    if (numValues >= 3) {
      for (let sum = 0; sum < this.requiredTripleValues.length; sum++) {
        const options = this.killerCageSums[3][sum];
        if (!options?.length) continue;
        let required = options[0];
        for (let i = 1; i < options.length && required; i++) required &= options[i];
        this.requiredTripleValues[sum] = required;
      }
    }

    // Precompute the sums for all pairs of cells. Assumes cells must be unique.
    //
    // For cell values a and b:
    // pairwiseSums[(a<<numValues)|b] = sum>>2;
    // (The shift is so the result fits in 16 bits).
    this.pairwiseSums = (() => {
      if (numValues > GEOMETRY_9x9.numValues) return;
      const table = new Uint16Array(combinations * combinations);

      for (let i = 1; i < combinations; i++) {
        const row = i << numValues;
        // Seed single-value columns: add k to all values in i except k itself,
        // then shift right by 2 so sums fit in 16 bits.
        for (let k = 1; k <= numValues; k++) {
          const bit = 1 << (k - 1);
          table[row | bit] = ((i & ~bit) << k) >> 2;
        }
        // Build multi-value columns by ORing subsets.
        for (let j = 3; j < combinations; j++) {
          const rest = j & (j - 1);
          if (rest) table[row | j] = table[row | rest] | table[row | (j ^ rest)];
        }
      }

      return table;
    })();

    // Store the sum of a+a for all combinations of a (only used with pairwiseSums).
    this.doubles = (() => {
      if (numValues > GEOMETRY_9x9.numValues) return;
      const table = new Uint32Array(combinations);

      for (let k = 1; k <= numValues; k++) {
        table[1 << (k - 1)] = 1 << (2 * k - 1);
      }
      for (let j = 1; j < combinations; j++) {
        table[j] = table[j & (j - 1)] | table[j & -j];
      }
      return table;
    })();

    // Lazily populated bit-parallel tables for 3..5-cell cages (numValues <= 9).
    this._inlineCageTables = numValues <= INLINE_CAGE_MAX_VALUES
      ? Array.from({ length: INLINE_CAGE_MAX_CELLS + 1 }, () => [])
      : null;
  }

  // Returns the bit-parallel table for (k, sum), or null if unsupported.
  // For numValues <= 9 and 3 <= k <= 5, every bucket has at most 12 options,
  // so option masks always fit in Uint16Array (<= 16 bits).
  getInlineCageTable(k, sum) {
    if (!Sum.supportsInlineCage(k, this.numValues)) return null;
    const options = this.killerCageSums[k]?.[sum];
    if (!options?.length || options.length > 16) return null;

    const bySum = this._inlineCageTables[k];
    if (bySum[sum] !== undefined) return bySum[sum];

    const m = this.numValues;
    const S = 1 << m;
    const numMasks = 1 << options.length;

    const atLeast = new Uint16Array(k * S);
    for (let j = 0; j < options.length; j++) {
      const o = options[j];
      const bit = 1 << j;
      for (let mask = 0; mask < S; mask++) {
        const hits = countOnes16bit(o & mask);
        for (let s = 0; s < hits; s++) atLeast[s * S + mask] |= bit;
      }
    }

    const union = new Uint16Array(numMasks);
    const common = new Uint16Array(numMasks);
    common[0] = this.allValues;
    for (let live = 1; live < numMasks; live++) {
      const lsb = live & -live;
      const opt = options[31 - Math.clz32(lsb)];
      const prev = live ^ lsb;
      union[live] = union[prev] | opt;
      common[live] = common[prev] & opt;
    }

    return (bySum[sum] = { k, shift: m, allOptions: numMasks - 1, atLeast, union, common });
  }
}
