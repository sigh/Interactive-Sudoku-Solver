const { SudokuConstraintHandler, InvalidConstraintError } = await import('./handlers.js' + self.VERSION_PARAM);
const { BitSet } = await import('../util.js' + self.VERSION_PARAM);

class CompressedNFA {
  constructor(
    numStates, acceptingStates, startingStates,
    transitionEntries, transitionOffsets, numSymbols) {
    this.numStates = numStates;
    this.acceptingStates = acceptingStates;
    this.startingStates = startingStates;
    this.transitionEntries = transitionEntries;
    this.transitionOffsets = transitionOffsets;
    this.numSymbols = numSymbols;
  }

  static makeTransitionEntry(mask, state) {
    // Transition entry layout: [state: 16 bits, mask: 16 bits]
    // This allows us to store the transitions compactly in a single Uint32Array.
    // The entry can be checked directly against a value since values are
    // also at most 16 bits.
    return (state << 16) | mask;
  }
}

export const compressNFA = (nfa) => {
  nfa.seal();
  nfa.closeOverEpsilonTransitions();

  const numStates = nfa.numStates();
  if (numStates > (1 << 16)) {
    throw new Error('NFA has too many states to represent');
  }
  if (nfa.numSymbols() > 16) {
    throw new Error('NFA has too many symbols to represent');
  }

  const acceptingStates = new BitSet(numStates);
  const startingStates = new BitSet(numStates);

  for (const id of nfa.getStartIds()) {
    startingStates.add(id);
  }

  // Build a flat CSR table of compressed transitions: for each state, group
  // targets and combine symbol masks.
  const transitionOffsets = new Uint32Array(numStates + 1);
  const rawEntries = [];

  for (let stateId = 0; stateId < numStates; stateId++) {
    if (nfa.isAccepting(stateId)) {
      acceptingStates.add(stateId);
    }
    transitionOffsets[stateId] = rawEntries.length;

    const stateTransitions = nfa.getStateTransitions(stateId);
    const targetMasks = new Map();

    for (let symbolIndex = 0; symbolIndex < stateTransitions.length; symbolIndex++) {
      const targets = stateTransitions[symbolIndex];
      if (!targets) continue;
      const mask = 1 << symbolIndex;
      for (const target of targets) {
        targetMasks.set(target, (targetMasks.get(target) || 0) | mask);
      }
    }

    for (const [target, mask] of targetMasks) {
      rawEntries.push(CompressedNFA.makeTransitionEntry(mask, target));
    }
  }
  transitionOffsets[numStates] = rawEntries.length;

  return new CompressedNFA(
    numStates,
    acceptingStates,
    startingStates,
    Uint32Array.from(rawEntries),
    transitionOffsets,
    nfa.numSymbols(),
  );
};

// Enforces a sequential constraint (regex / line constraints) by propagating a
// compiled NFA across the cells' candidate sets to prune unsupported values.
// See handler_docs/nfa.md for the full algorithm.
export class NFAConstraint extends SudokuConstraintHandler {
  static _scratchWords = new Uint32Array(0);

  constructor(segments, cnfa) {
    super(segments.flat());
    this._cnfa = cnfa;
    this._segmentBreakMask = 0;

    // `steps` is the sequence the automaton actually consumes:
    // the real cells with a -1 boundary marker inserted between segments.
    // `this.cells` (from super) holds only the real cells.
    const steps = [];
    segments.forEach((segment, i) => {
      if (i > 0) steps.push(-1);
      for (const cell of segment) steps.push(cell);
    });
    this._steps = Int16Array.from(steps);

    // Flat word array holding the layers: layer i (the set of states after i
    // steps) is words [i * layerSize, (i + 1) * layerSize).
    const layerSize = cnfa.startingStates.words.length;
    this._layerSize = layerSize;
    this._layerWords = new Uint32Array((steps.length + 1) * layerSize);
    if (layerSize > 1 && NFAConstraint._scratchWords.length < layerSize) {
      NFAConstraint._scratchWords = new Uint32Array(layerSize);
    }

    // Memo of the last successful call (handler_docs/nfa.md §8): each step's
    // values on return, for which `_layerWords` holds the filtered layers.
    // Segment-break entries are never read, so 16 bits suffice. Lines that
    // visit a cell twice have no memo, as a pass there isn't idempotent.
    this._memoValues = new Set(this.cells).size === this.cells.length
      ? new Uint16Array(steps.length) : null;
    this._memoValid = false;
  }

  initialize(initialGridCells, cellExclusions, geometry, stateAllocator) {
    const isMultiSegment = this._steps.includes(-1);
    if (isMultiSegment && this._cnfa.numSymbols < geometry.numValues + 1) {
      throw new InvalidConstraintError(
        `NFA has ${this._cnfa.numSymbols} symbols but requires ` +
        `${geometry.numValues + 1} symbols. Ensure the NFA is compiled as multiSegment.`);
    }
    // The segment break is the symbol just past the real values (see nfa_builder's
    // segmentBreakSymbol), so its mask bit is numValues.
    this._segmentBreakMask = 1 << geometry.numValues;
    return true;
  }

  getNFA() {
    return this._cnfa;
  }

  enforceConsistency(grid, pQueue) {
    const steps = this._steps;
    const memoValues = this._memoValues;

    // The memo is reusable if no cell gained a value since (e.g. by a
    // backtrack). Otherwise, do a full pass.
    let reuse = this._memoValid;
    if (reuse) {
      for (let i = 0; i < steps.length; i++) {
        if (steps[i] >= 0 && (grid[steps[i]] & ~memoValues[i])) {
          reuse = false;
          break;
        }
      }
    }
    this._memoValid = false;

    const ok = this._layerSize === 1
      ? this._enforceSingleWord(grid, pQueue, reuse)
      : this._enforceMultiWord(grid, pQueue, reuse);
    if (ok) this._memoValid = memoValues !== null;
    return ok;
  }

  _enforceMultiWord(grid, pQueue, reuse) {
    const steps = this._steps;
    const numSteps = steps.length;
    const segmentBreakMask = this._segmentBreakMask;
    const cnfa = this._cnfa;
    const transitionEntries = cnfa.transitionEntries;
    const transitionOffsets = cnfa.transitionOffsets;
    const layerWords = this._layerWords;
    const layerSize = this._layerSize;
    const memoValues = this._memoValues;
    const scratchWords = NFAConstraint._scratchWords;

    if (!reuse) {
      const startWords = cnfa.startingStates.words;
      for (let w = 0; w < layerSize; w++) layerWords[w] = startWords[w];
    }

    // Forward pass: Find all states reachable from the start state.
    // A step whose values and incoming layer are unchanged since the memo
    // leaves its outgoing layer unchanged, so it's skipped. Recomputed layers
    // are intersected with the stored ones, which can't lose a state on an
    // accepted path while the line only narrows.
    let start = -1;  // The first and one past the last recomputed step.
    let end = 0;
    let layerChanged = false;
    for (let i = 0; i < numSteps; i++) {
      const step = steps[i];
      const values = step < 0 ? segmentBreakMask : grid[step];
      if (reuse && !layerChanged && (step < 0 || values === memoValues[i])) continue;
      if (start < 0) start = i;
      end = i + 1;

      // Cheaper than `fill` for the typical one or two words.
      for (let w = 0; w < layerSize; w++) scratchWords[w] = 0;
      const base = i * layerSize;
      const nextBase = base + layerSize;

      // Note: We operate directly on the bitset words for performance.
      // Encapsulating this in methods caused significant overhead, so the bit
      // iteration and the `add`/`bitIndex` calls are all inlined here.
      for (let wordIndex = 0; wordIndex < layerSize; wordIndex++) {
        let word = layerWords[base + wordIndex];
        const stateIndexBase = (wordIndex << 5) + 31;
        while (word) {
          const lowestBit = word & -word;
          word ^= lowestBit;
          const stateIndex = stateIndexBase - Math.clz32(lowestBit);
          const endJ = transitionOffsets[stateIndex + 1];
          for (let j = transitionOffsets[stateIndex]; j < endJ; j++) {
            const entry = transitionEntries[j];
            if (values & entry) {
              scratchWords[entry >>> 21] |= 1 << (entry >>> 16);
            }
          }
        }
      }

      // Store the new layer, intersected with the stored one if reusing it.
      let anyState = 0;
      layerChanged = false;
      for (let w = 0; w < layerSize; w++) {
        const stored = layerWords[nextBase + w];
        const word = reuse ? stored & scratchWords[w] : scratchWords[w];
        // Bitwise XOR avoids signed/unsigned mismatch when bit 31 is set
        // (`stored` is Uint32; `&` produces signed Int32).
        if (word ^ stored) {
          layerWords[nextBase + w] = word;
          layerChanged = true;
        }
        anyState |= word;
      }
      if (!anyState) return false;
    }

    if (reuse && start < 0) return true;  // Unchanged: already at a fixpoint.

    // Backward pass: Filter down to only the states that can reach an accepting
    // state. Prune any unsupported values from the grid.
    const finalBase = numSteps * layerSize;
    const acceptingWords = cnfa.acceptingStates.words;
    let anyFinal = 0;
    for (let w = 0; w < layerSize; w++) {
      anyFinal |= (layerWords[finalBase + w] &= acceptingWords[w]);
    }
    if (!anyFinal) return false;

    // Steps from `end` on are unchanged, so they filter to themselves.
    for (let i = end - 1; i >= 0; i--) {
      const base = i * layerSize;
      const nextBase = base + layerSize;
      const step = steps[i];
      const values = step < 0 ? segmentBreakMask : grid[step];
      let supportedValues = 0;
      layerChanged = false;

      // Note: We operate directly on the bitset words for performance.
      // Encapsulating this in methods caused significant overhead, so the bit
      // iteration and the `has`/`bitIndex` calls are all inlined here.
      for (let wordIndex = 0; wordIndex < layerSize; wordIndex++) {
        const origWord = layerWords[base + wordIndex];
        if (!origWord) continue;
        let word = origWord;
        let keptWord = 0;
        const stateIndexBase = (wordIndex << 5) + 31;
        while (word) {
          const lowestBit = word & -word;
          word ^= lowestBit;
          const stateIndex = stateIndexBase - Math.clz32(lowestBit);
          const endJ = transitionOffsets[stateIndex + 1];
          for (let j = transitionOffsets[stateIndex]; j < endJ; j++) {
            const entry = transitionEntries[j];
            const maskedValues = values & entry;
            if (maskedValues &&
                (layerWords[nextBase + (entry >>> 21)] & (1 << (entry >>> 16)))) {
              supportedValues |= maskedValues;
              keptWord |= lowestBit;
              // Once all values have support, this state's remaining edges
              // cannot change the value union or whether we keep the state.
              if (supportedValues === values) break;
            }
          }
        }
        if (keptWord ^ origWord) {
          layerWords[base + wordIndex] = keptWord;
          layerChanged = true;
        }
      }

      if (!supportedValues) return false;

      if (step >= 0 && values !== supportedValues) {
        grid[step] = supportedValues;
        pQueue.addForCell(step);
      }
      if (memoValues) memoValues[i] = supportedValues;

      // Left of `start`, the steps are unchanged: once `layer[start]` (or any
      // layer left of it) is unchanged, every layer further left is too.
      if (i <= start && !layerChanged) break;
    }

    return true;
  }

  // Scalar fast path for <= 32 states: keeps each layer in a single Uint32
  // register, avoiding inner word loops, `_scratchWords`, `entry >>> 21` shifts,
  // and `i * layerSize` multiplies.
  _enforceSingleWord(grid, pQueue, reuse) {
    const steps = this._steps;
    const numSteps = steps.length;
    const segmentBreakMask = this._segmentBreakMask;
    const cnfa = this._cnfa;
    const transitionEntries = cnfa.transitionEntries;
    const transitionOffsets = cnfa.transitionOffsets;
    const layerWords = this._layerWords;
    const memoValues = this._memoValues;

    if (!reuse) layerWords[0] = cnfa.startingStates.words[0];

    let start = -1;
    let end = 0;
    let layerChanged = false;
    for (let i = 0; i < numSteps; i++) {
      const step = steps[i];
      const values = step < 0 ? segmentBreakMask : grid[step];
      if (reuse && !layerChanged && (step < 0 || values === memoValues[i])) continue;
      if (start < 0) start = i;
      end = i + 1;

      let nextWord = 0;
      let word = layerWords[i];
      while (word) {
        const lowestBit = word & -word;
        word ^= lowestBit;
        const stateIndex = 31 - Math.clz32(lowestBit);
        const endJ = transitionOffsets[stateIndex + 1];
        for (let j = transitionOffsets[stateIndex]; j < endJ; j++) {
          const entry = transitionEntries[j];
          if (values & entry) nextWord |= 1 << (entry >>> 16);
        }
      }

      const stored = layerWords[i + 1];
      const outWord = reuse ? (stored & nextWord) : nextWord;
      // Bitwise XOR avoids signed/unsigned mismatch when bit 31 is set.
      layerChanged = (outWord ^ stored) !== 0;
      if (layerChanged) layerWords[i + 1] = outWord;
      if (!outWord) return false;
    }

    if (reuse && start < 0) return true;
    if (!(layerWords[numSteps] &= cnfa.acceptingStates.words[0])) return false;

    for (let i = end - 1; i >= 0; i--) {
      const step = steps[i];
      const values = step < 0 ? segmentBreakMask : grid[step];
      const origWord = layerWords[i];
      const nextLayer = layerWords[i + 1];
      let word = origWord;
      let keptWord = 0;
      let supportedValues = 0;

      while (word) {
        const lowestBit = word & -word;
        word ^= lowestBit;
        const stateIndex = 31 - Math.clz32(lowestBit);
        const endJ = transitionOffsets[stateIndex + 1];
        for (let j = transitionOffsets[stateIndex]; j < endJ; j++) {
          const entry = transitionEntries[j];
          const maskedValues = values & entry;
          if (maskedValues && (nextLayer & (1 << (entry >>> 16)))) {
            supportedValues |= maskedValues;
            keptWord |= lowestBit;
            if (supportedValues === values) break;
          }
        }
      }

      if (!supportedValues) return false;
      layerChanged = (keptWord ^ origWord) !== 0;
      if (layerChanged) layerWords[i] = keptWord;
      if (step >= 0 && values !== supportedValues) {
        grid[step] = supportedValues;
        pQueue.addForCell(step);
      }
      if (memoValues) memoValues[i] = supportedValues;
      if (i <= start && !layerChanged) break;
    }

    return true;
  }
}
