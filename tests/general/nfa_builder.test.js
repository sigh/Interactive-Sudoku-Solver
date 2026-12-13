import assert from 'node:assert/strict';

import { ensureGlobalEnvironment } from '../helpers/test_env.js';
import { runTest, logSuiteComplete } from '../helpers/test_runner.js';

ensureGlobalEnvironment();

const { regexToNFA, javascriptSpecToNFA, nfaToJavascriptSpec, optimizeNFA, NFASerializer, JavascriptNFABuilder, NFA, Symbol, SEGMENT_BREAK } = await import('../../js/nfa_builder.js');
const { BitReader, RandomIntGenerator } = await import('../../js/util.js');

const evaluateNfa = (nfa, values) => {
  const epsilonClosure = (stateIds) => {
    const visited = new Set(stateIds);
    const stack = [...stateIds];
    while (stack.length) {
      const stateId = stack.pop();
      if (stateId >= nfa.numStates()) continue;
      for (const epsilonTarget of nfa.getEpsilons(stateId)) {
        if (!visited.has(epsilonTarget)) {
          visited.add(epsilonTarget);
          stack.push(epsilonTarget);
        }
      }
    }
    return visited;
  };

  let activeStates = epsilonClosure([...nfa.getStartIds()]);
  for (const value of values) {
    const nextStates = new Set();
    const symbol = Symbol(value);
    for (const stateId of activeStates) {
      if (stateId >= nfa.numStates()) continue;
      for (const target of nfa.getTransitionTargets(stateId, symbol)) {
        nextStates.add(target);
      }
    }
    activeStates = epsilonClosure(nextStates);
    if (activeStates.size === 0) {
      break;
    }
  }

  for (const stateId of activeStates) {
    if (nfa.isAccepting(stateId)) {
      return true;
    }
  }
  return false;
};

const expectAccepts = (nfa, values, message) => {
  assert.equal(evaluateNfa(nfa, values), true, message);
};

const expectRejects = (nfa, values, message) => {
  assert.equal(evaluateNfa(nfa, values), false, message);
};

const serializationFormat = (serialized) => {
  const bytes = NFASerializer._decodeBytes(serialized);
  const reader = new BitReader(bytes);
  const { format } = NFASerializer._readHeader(reader);
  return format;
};

const expectFormat = (serialized, expectedFormat, message) => {
  assert.equal(serializationFormat(serialized), expectedFormat, message);
};

await runTest('regex literals should concatenate values', () => {
  const nfa = regexToNFA('12', 9);
  expectAccepts(nfa, [1, 2], '12 should match literal');
  expectRejects(nfa, [1], 'missing final symbol should reject');
  expectRejects(nfa, [1, 3], 'mismatched second symbol should reject');
});

await runTest('regex charsets should honor quantifiers', () => {
  const nfa = regexToNFA('[1-3]*4?', 9);
  expectAccepts(nfa, [2, 3, 1], 'star should consume arbitrarily long sequences');
  expectAccepts(nfa, [1, 1, 4], 'optional suffix should match when present');
  expectRejects(nfa, [4, 4], 'second optional symbol should not match');
});

await runTest('regex count quantifier {n} exact count', () => {
  const nfa = regexToNFA('1{3}', 9);
  expectRejects(nfa, [1, 1], 'fewer than n should reject');
  expectAccepts(nfa, [1, 1, 1], 'exactly n should accept');
  expectRejects(nfa, [1, 1, 1, 1], 'more than n should reject');
});

await runTest('regex count quantifier {n,} unbounded', () => {
  const nfa = regexToNFA('1{2,}', 9);
  expectRejects(nfa, [1], 'fewer than min should reject');
  expectAccepts(nfa, [1, 1], 'exactly min should accept');
  expectAccepts(nfa, [1, 1, 1], 'more than min should accept');
  expectAccepts(nfa, [1, 1, 1, 1, 1], 'many more than min should accept');
});

await runTest('regex count quantifier {n,m} bounded range', () => {
  const nfa = regexToNFA('1{2,4}', 9);
  expectRejects(nfa, [1], 'fewer than min should reject');
  expectAccepts(nfa, [1, 1], 'exactly min should accept');
  expectAccepts(nfa, [1, 1, 1], 'between min and max should accept');
  expectAccepts(nfa, [1, 1, 1, 1], 'exactly max should accept');
  expectRejects(nfa, [1, 1, 1, 1, 1], 'more than max should reject');
});

await runTest('regex count quantifier {0} matches empty', () => {
  const nfa = regexToNFA('1{0}2', 9);
  expectAccepts(nfa, [2], 'should match just the suffix');
  expectRejects(nfa, [1, 2], 'should reject if prefix present');
});

await runTest('regex count quantifier {0,n} allows zero', () => {
  const nfa = regexToNFA('1{0,2}2', 9);
  expectAccepts(nfa, [2], 'zero occurrences should accept');
  expectAccepts(nfa, [1, 2], 'one occurrence should accept');
  expectAccepts(nfa, [1, 1, 2], 'two occurrences should accept');
  expectRejects(nfa, [1, 1, 1, 2], 'three occurrences should reject');
});

await runTest('regex count quantifier with groups', () => {
  const nfa = regexToNFA('(12){2}', 9);
  expectRejects(nfa, [1, 2], 'single group should reject');
  expectAccepts(nfa, [1, 2, 1, 2], 'two groups should accept');
  expectRejects(nfa, [1, 2, 1, 2, 1, 2], 'three groups should reject');
});

await runTest('regex count quantifier with charset', () => {
  const nfa = regexToNFA('[12]{3}', 9);
  expectAccepts(nfa, [1, 2, 1], 'mixed values should accept');
  expectAccepts(nfa, [2, 2, 2], 'all same values should accept');
  expectRejects(nfa, [1, 2], 'too short should reject');
  expectRejects(nfa, [1, 2, 3], 'out of charset should reject');
});

await runTest('regex count quantifier chained with other quantifiers', () => {
  const nfa = regexToNFA('1{2}2*3?', 9);
  expectAccepts(nfa, [1, 1], 'just required count');
  expectAccepts(nfa, [1, 1, 2, 2, 2], 'count plus star');
  expectAccepts(nfa, [1, 1, 3], 'count plus optional');
  expectAccepts(nfa, [1, 1, 2, 3], 'count plus star plus optional');
  expectRejects(nfa, [1], 'insufficient count should reject');
});

await runTest('regex count quantifier {1} is identity', () => {
  const nfa = regexToNFA('1{1}', 9);
  expectAccepts(nfa, [1], 'single should accept');
  expectRejects(nfa, [1, 1], 'double should reject');
  expectRejects(nfa, [], 'empty should reject');
});

await runTest('regex count quantifier error on invalid syntax', () => {
  assert.throws(() => regexToNFA('1{,2}', 9), /Expected number/, 'missing min should throw');
  assert.throws(() => regexToNFA('1{3,2}', 9), /max.*<.*min/i, 'max < min should throw');
  assert.throws(() => regexToNFA('1{', 9), /Expected number/, 'unclosed brace should throw');
  assert.throws(() => regexToNFA('1{}', 9), /Expected number/, 'empty braces should throw');
  assert.throws(() => regexToNFA('1{2,x}', 9), /Expected number or '}'/, 'non-numeric max should throw');
});

await runTest('regex character range error on invalid syntax', () => {
  assert.throws(() => regexToNFA('[1-', 16), /Unterminated character range/);
  assert.throws(() => regexToNFA('[1-]', 16), /Unterminated character range/);
});

await runTest('NFA serialization should round-trip plain format', () => {
  // Create an NFA where plain format is more efficient than packed.
  // Multiple targets per symbol forces plain format.
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(1);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 2, Symbol(1));  // Same symbol, different target
  nfa.seal();
  const serialized = NFASerializer.serialize(nfa);
  expectFormat(serialized, NFASerializer.FORMAT.PLAIN, 'multiple targets per symbol should force plain format');
  const restored = NFASerializer.deserialize(serialized);
  expectAccepts(restored, [1], 'restored NFA should accept value 1');
});

await runTest('NFA serialization should round-trip packed format', () => {
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(1);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 1, Symbol(2));
  nfa.seal();
  const serialized = NFASerializer.serialize(nfa);
  expectFormat(serialized, NFASerializer.FORMAT.PACKED, 'disjoint symbol transitions should use packed format');
  const restored = NFASerializer.deserialize(serialized);
  expectAccepts(restored, [1], 'value 1 should reach accept state');
  expectAccepts(restored, [2], 'value 2 should reach accept state');
  expectRejects(restored, [3], 'values outside alphabet should reject');
});

await runTest('NFA serialization should handle empty NFA', () => {
  const nfa = new NFA();
  nfa.seal();

  const serialized = NFASerializer.serialize(nfa);
  assert.equal(serialized, '', 'empty NFA should serialize to empty string');

  const restored = NFASerializer.deserialize(serialized);
  assert.equal(restored.numStates(), 0, 'restored NFA should have 0 states');
  expectRejects(restored, [], 'empty NFA should reject empty input');
  expectRejects(restored, [1], 'empty NFA should reject any input');
});

await runTest('NFA serialization should handle NFA with no transitions', () => {
  // NFA with states but no transitions - transitionCountBits will be 0.
  // This tests that deserialization doesn't infinite loop.
  const nfa = new NFA();
  nfa.addState();  // 0: start and accept
  nfa.addStartId(0);
  nfa.addAcceptId(0);
  nfa.seal();

  const serialized = NFASerializer.serialize(nfa);
  const restored = NFASerializer.deserialize(serialized);

  assert.equal(restored.numStates(), 1, 'restored NFA should have 1 state');
  assert.equal(restored.getStartIds().size, 1, 'should have 1 start state');
  assert.ok(restored.isAccepting(0), 'state 0 should be accepting');
  expectAccepts(restored, [], 'should accept empty input');
  expectRejects(restored, [1], 'should reject any symbol (no transitions)');
});

await runTest('NFA serialization should handle multiple start states', () => {
  // NFA with two start states: one accepts 1, the other accepts 2.
  const nfa = new NFA();
  nfa.addState();  // 0: start, accepts on 1
  nfa.addState();  // 1: start, accepts on 2
  nfa.addState();  // 2: accept
  nfa.addStartId(0);
  nfa.addStartId(1);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 2, Symbol(1));
  nfa.addTransition(1, 2, Symbol(2));
  nfa.seal();

  const serialized = NFASerializer.serialize(nfa);
  const restored = NFASerializer.deserialize(serialized);

  assert.equal(restored.getStartIds().size, 2, 'should have 2 start states');
  expectAccepts(restored, [1], 'path from first start should accept');
  expectAccepts(restored, [2], 'path from second start should accept');
  expectRejects(restored, [3], 'no path for value 3');
});

await runTest('NFA serialization should handle accepting start states', () => {
  // NFA with two start states, one of which is accepting.
  const nfa = new NFA();
  nfa.addState();  // 0: start and accept
  nfa.addState();  // 1: start, not accept
  nfa.addState();  // 2: accept
  nfa.addStartId(0);
  nfa.addStartId(1);
  nfa.addAcceptId(0);
  nfa.addAcceptId(2);
  nfa.addTransition(1, 2, Symbol(1));
  nfa.seal();

  const serialized = NFASerializer.serialize(nfa);
  const restored = NFASerializer.deserialize(serialized);

  assert.equal(restored.getStartIds().size, 2, 'should have 2 start states');
  expectAccepts(restored, [], 'empty input accepted by accepting start state');
  expectAccepts(restored, [1], 'path from second start should accept');
});

await runTest('JavascriptNFABuilder should handle parity checks', () => {
  const builder = new JavascriptNFABuilder({
    startState: { sum: 0 },
    transition: (state, value) => ({ sum: (state.sum + value) % 2 }),
    accept: (state) => state.sum === 0,
  }, 4);
  const nfa = builder.build();
  expectAccepts(nfa, [1, 2, 1], 'even parity sequences should accept');
  expectAccepts(nfa, [4], 'single even value keeps parity even');
  expectRejects(nfa, [1], 'odd parity sequences should reject');
});

await runTest('JavascriptNFABuilder should support multiple start states', () => {
  const builder = new JavascriptNFABuilder({
    startState: [{ required: 1, seen: false }, { required: 2, seen: false }],
    transition: (state, value) => {
      if (!state.seen && value === state.required) {
        return { ...state, seen: true };
      }
    },
    accept: (state) => state.seen === true,
  }, 4);
  const nfa = builder.build();
  expectAccepts(nfa, [1], 'start branch for value 1 should accept');
  expectAccepts(nfa, [2], 'start branch for value 2 should accept');
  expectRejects(nfa, [3], 'unlisted start values should reject');
  expectRejects(nfa, [1, 2], 'additional unmatched input should reject');
});

await runTest('JavascriptNFABuilder should allow transition fan-out', () => {
  const builder = new JavascriptNFABuilder({
    startState: { stage: 'START' },
    transition: (state, value) => {
      if (state.stage === 'START' && value === 1) {
        return [{ stage: 'LEFT' }, { stage: 'RIGHT' }];
      }
      if (state.stage === 'LEFT' && value === 2) {
        return { stage: 'ACCEPT' };
      }
      if (state.stage === 'RIGHT' && value === 3) {
        return { stage: 'ACCEPT' };
      }
    },
    accept: (state) => state.stage === 'ACCEPT',
  }, 4);
  const nfa = builder.build();
  expectAccepts(nfa, [1, 2], 'left branch should reach accept');
  expectAccepts(nfa, [1, 3], 'right branch should reach accept');
  expectRejects(nfa, [1, 1], 'branch fan-out must consume matching suffix');
  expectRejects(nfa, [2, 3], 'values without initial branch should reject');
});

await runTest('JavascriptNFABuilder with transition always returning undefined', () => {
  // Transition returns undefined for all inputs - no transitions, single state.
  const nfa = javascriptSpecToNFA({
    startState: 0,
    transition: () => undefined,
    accept: (state) => state === 0,
  }, 4);

  assert.equal(nfa.numStates(), 1, 'should have only 1 state');
  expectAccepts(nfa, [], 'empty input should accept (start is accepting)');
  expectRejects(nfa, [1], 'any input should reject (no transitions)');
  expectRejects(nfa, [1, 2, 3], 'any input should reject (no transitions)');

  // Round-trip through serializer.
  const serialized = NFASerializer.serialize(nfa);
  const restored = NFASerializer.deserialize(serialized);
  assert.equal(restored.numStates(), 1, 'restored should have 1 state');
  expectAccepts(restored, [], 'restored should accept empty input');
  expectRejects(restored, [1], 'restored should reject any input');
});

await runTest('JavascriptNFABuilder with accept always returning false', () => {
  // Accept always returns false - no accepting states.
  // Use a bounded state space to avoid infinite states.
  const nfa = javascriptSpecToNFA({
    startState: 0,
    transition: (state) => (state + 1) % 3,  // Cycles through 0, 1, 2
    accept: () => false,
  }, 2);

  // All states are dead (can't reach accept), so NFA should be empty after optimization.
  assert.equal(nfa.numStates(), 0, 'should have 0 states after optimization');
  expectRejects(nfa, [], 'empty input should reject');
  expectRejects(nfa, [1], 'any input should reject');

  // Round-trip through serializer (empty NFA).
  const serialized = NFASerializer.serialize(nfa);
  assert.equal(serialized, '', 'empty NFA should serialize to empty string');
  const restored = NFASerializer.deserialize(serialized);
  assert.equal(restored.numStates(), 0, 'restored should have 0 states');
  expectRejects(restored, [], 'restored should reject empty input');
});

await runTest('JavascriptNFABuilder with non-accepting start and no transitions', () => {
  // Start state is not accepting, and no transitions exist.
  const nfa = javascriptSpecToNFA({
    startState: 0,
    transition: () => undefined,
    accept: () => false,
  }, 4);

  assert.equal(nfa.numStates(), 0, 'should have 0 states after optimization');
  expectRejects(nfa, [], 'empty input should reject');
  expectRejects(nfa, [1], 'any input should reject');

  // Round-trip through serializer (empty NFA).
  const serialized = NFASerializer.serialize(nfa);
  assert.equal(serialized, '', 'empty NFA should serialize to empty string');
  const restored = NFASerializer.deserialize(serialized);
  assert.equal(restored.numStates(), 0, 'restored should have 0 states');
});

await runTest('javascriptSpecToNFA should optimize and return ready NFA', () => {
  // Parity check - bounded state space (only 2 states: even/odd).
  const nfa = javascriptSpecToNFA({
    startState: 0,
    transition: (state, value) => (state + value) % 2,
    accept: (state) => state === 0,
  }, 3);

  // Parity check has single start state.
  assert.equal(nfa.getStartIds().size, 1, 'should have single start state');;

  expectAccepts(nfa, [2], 'should accept even sum');
  expectAccepts(nfa, [1, 1], 'should accept even sum');
  expectAccepts(nfa, [1, 2, 3], 'should accept even sum (1+2+3=6)');
  expectRejects(nfa, [1], 'should reject odd sum');
  expectRejects(nfa, [1, 2], 'should reject odd sum (1+2=3)');
});

await runTest('javascriptSpecToNFA should merge equivalent states', () => {
  // Two branches that end up equivalent should be merged.
  const nfa = javascriptSpecToNFA({
    startState: [{ path: "A", done: false }, { path: "B", done: false }],
    transition: (state, value) => {
      if (!state.done && value === 1) {
        return { path: state.path, done: true };
      }
    },
    accept: (state) => state.done,
  }, 2);

  // Both paths lead to equivalent accepting states after seeing 1.
  // reduceBySimulation should merge them.
  expectAccepts(nfa, [1], 'should accept value 1');
  expectRejects(nfa, [2], 'should reject value 2');

  // After optimization, equivalent terminal states should be merged.
  // We can't easily check exact state count, but we can verify correctness.
});

await runTest('JavascriptNFABuilder maxDepth should limit state exploration depth', () => {
  // Without maxDepth, this would create infinite states (unbounded counter).
  // With maxDepth=3, we only explore up to depth 3.
  const nfa = javascriptSpecToNFA({
    startState: 0,
    transition: (state, value) => state + 1,
    accept: (state) => state >= 3,
    maxDepth: 3,
  }, 2);

  // Should have limited states due to maxDepth.
  assert.ok(nfa.numStates() <= 5, 'maxDepth should limit state count');
  expectAccepts(nfa, [1, 1, 1], 'should accept path to depth 3');
  // Beyond maxDepth, no new states are created, so longer paths may not work
  // unless they loop back to existing states.
});

await runTest('JavascriptNFABuilder maxDepth should still add transitions to existing states', () => {
  // Modular arithmetic creates cycles. At maxDepth, transitions to
  // existing states should still be added to enable state merging.
  const nfa = javascriptSpecToNFA({
    startState: 0,
    transition: (state, value) => (state + 1) % 4,
    accept: (state) => state === 0,
    maxDepth: 5,
  }, 2);

  // The cycle is 0 -> 1 -> 2 -> 3 -> 0, so state 3 should have
  // transition back to state 0 even though depth >= maxDepth at state 3.
  expectAccepts(nfa, [], 'start state is accepting');
  expectAccepts(nfa, [1, 1, 1, 1], 'should accept full cycle back to 0');
  expectRejects(nfa, [1], 'should reject at state 1');
  expectRejects(nfa, [1, 1], 'should reject at state 2');
});

await runTest('JavascriptNFABuilder maxDepth Infinity should behave like no limit', () => {
  // With maxDepth=Infinity, bounded state space should still work normally.
  const nfa = javascriptSpecToNFA({
    startState: 0,
    transition: (state, value) => (state + 1) % 3,
    accept: (state) => state === 2,
    maxDepth: Infinity,
  }, 2);

  assert.equal(nfa.numStates(), 3, 'should create all 3 states');
  expectAccepts(nfa, [1, 1], 'should accept at state 2');
  expectRejects(nfa, [1], 'should reject at state 1');
});

await runTest('JavascriptNFABuilder maxDepth 0 should only have start states', () => {
  // maxDepth=0 means no transitions from start states create new states.
  const nfa = javascriptSpecToNFA({
    startState: 0,
    transition: (state, value) => state + 1,
    accept: (state) => state === 0,
    maxDepth: 0,
  }, 2);

  assert.equal(nfa.numStates(), 1, 'should only have start state');
  expectAccepts(nfa, [], 'start state is accepting');
  expectRejects(nfa, [1], 'no transitions to new states');
});

await runTest('closeOverEpsilonTransitions should inline reachable transitions', () => {
  // Build: state0 --epsilon--> state1 --[1]--> state2
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(2);
  nfa.addEpsilon(0, 1);
  nfa.addTransition(1, 2, Symbol(1));

  nfa.seal();
  nfa.closeOverEpsilonTransitions();

  assert.equal(nfa.getEpsilons(0).length, 0, 'epsilon transitions should be removed');
  assert.equal(nfa.getTransitions(0).length, 1, 'should have inlined transition');
  assert.equal(nfa.getTransitions(0)[0].state, 2, 'inlined transition should point to state 2');
  assert.equal(nfa.getTransitions(0)[0].symbol.value, 1, 'should preserve symbol value');
});

await runTest('closeOverEpsilonTransitions should propagate accepting status', () => {
  // Build: state0 --epsilon--> state1 (accepting)
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(1);
  nfa.addEpsilon(0, 1);

  assert.equal(nfa.isAccepting(0), false, 'state 0 should not be accepting before closure');

  nfa.seal();
  nfa.closeOverEpsilonTransitions();

  assert.equal(nfa.isAccepting(0), true, 'state 0 should become accepting via epsilon');
  assert.equal(nfa.isAccepting(1), true, 'state 1 should remain accepting');
});

await runTest('closeOverEpsilonTransitions should handle transitive epsilon chains', () => {
  // Build: state0 --epsilon--> state1 --epsilon--> state2 --[1]--> state3
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(3);
  nfa.addEpsilon(0, 1);
  nfa.addEpsilon(1, 2);
  nfa.addTransition(2, 3, Symbol(1));

  nfa.seal();
  nfa.closeOverEpsilonTransitions();

  assert.equal(nfa.getEpsilons(0).length, 0, 'state 0 epsilon should be cleared');
  assert.equal(nfa.getTransitions(0).length, 1, 'state 0 should have inlined transition');
  assert.equal(nfa.getTransitions(0)[0].state, 3, 'state 0 should reach state 3');
});

await runTest('closeOverEpsilonTransitions should inherit transitions from epsilon-reachable states', () => {
  // Build: state0 --epsilon--> state1, state0 --epsilon--> state2
  // state1 --[1]--> state3, state2 --[2]--> state3
  // With 3D structure, transitions are stored per-symbol, so state0 should
  // have two entries (one for symbol 1, one for symbol 2) both pointing to state3
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(3);
  nfa.addEpsilon(0, 1);
  nfa.addEpsilon(0, 2);
  nfa.addTransition(1, 3, Symbol(1));
  nfa.addTransition(2, 3, Symbol(2));

  nfa.seal();
  nfa.closeOverEpsilonTransitions();

  const trans = nfa.getTransitions(0);
  assert.equal(trans.length, 2, 'should have transitions for both symbols');
  // Check that both symbols lead to state 3
  const symbolsToTarget = new Map();
  for (const t of trans) {
    symbolsToTarget.set(t.symbol.value, t.state);
  }
  assert.equal(symbolsToTarget.get(1), 3, 'symbol 1 should go to state 3');
  assert.equal(symbolsToTarget.get(2), 3, 'symbol 2 should go to state 3');
});

await runTest('regex star with alternation should accept correctly', () => {
  // Minimal reproduction: (1|2)* - should accept empty, single, and alternating sequences
  const nfa = regexToNFA('(1|2)*', 4);

  expectAccepts(nfa, [], 'star should accept empty string');
  expectAccepts(nfa, [1], 'should accept single 1');
  expectAccepts(nfa, [2], 'should accept single 2');
  expectAccepts(nfa, [1, 2, 1], 'should accept alternating sequence');
});

await runTest('closeOverEpsilonTransitions should not mutate shared transitions', () => {
  // Regression test: when copying transitions during epsilon closure,
  // the original transitions should not be affected.
  const nfa = new NFA();
  for (let i = 0; i < 5; i++) nfa.addState();

  nfa.addStartId(0);
  nfa.addAcceptId(3);

  nfa.addTransition(2, 3, Symbol(1));
  nfa.addTransition(4, 3, Symbol(2));

  nfa.addEpsilon(0, 4);
  nfa.addEpsilon(0, 2);

  nfa.addEpsilon(1, 2);

  nfa.seal();
  nfa.closeOverEpsilonTransitions();

  // State 2's original transition should be preserved (symbol 1 only)
  const state2Trans = nfa.getTransitions(2);
  assert.equal(state2Trans.length, 1, 'state 2 should still have exactly one transition');
  assert.equal(state2Trans[0].symbol.value, 1, 'state 2 transition should still be symbol 1 only');

  // State 1 should have inherited only symbol 1 from state 2
  const state1Trans = nfa.getTransitions(1);
  assert.equal(state1Trans.length, 1, 'state 1 should have one transition');
  assert.equal(state1Trans[0].symbol.value, 1, 'state 1 should have symbol 1 only from state 2');
});

await runTest('closeOverEpsilonTransitions with high-index epsilon source', () => {
  // Test case where epsilon is added from a high-index state
  // This tests the sparse _epsilon array handling
  const nfa = new NFA();
  // Create states 0-5
  for (let i = 0; i < 6; i++) nfa.addState();

  nfa.addStartId(0);
  nfa.addAcceptId(5);

  // Epsilon from state 4 to state 5 (high index first)
  nfa.addEpsilon(4, 5);
  // Epsilon from state 0 to state 1 (low index second)
  nfa.addEpsilon(0, 1);
  // Regular transitions
  nfa.addTransition(1, 4, Symbol(1));

  nfa.seal();
  nfa.closeOverEpsilonTransitions();

  // State 0 should have inherited state 1's transition
  assert.equal(nfa.getTransitions(0).length, 1, 'state 0 should have transition from epsilon closure');
  // State 4 should be accepting (inherited from state 5)
  assert.ok(nfa.isAccepting(4), 'state 4 should be accepting via epsilon to state 5');
});

await runTest('removeDeadStates should remove transitions to non-accepting states', () => {
  // Build: state0 --[1]--> state1, state0 --[2]--> state2 (accepting)
  // state1 has no outgoing transitions and is not accepting (dead state)
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 2, Symbol(2));

  assert.equal(nfa.numStates(), 3, 'should have 3 states before');

  nfa.seal();
  nfa.removeDeadStates();

  assert.equal(nfa.numStates(), 2, 'should have 2 states after removing dead state');
  // Start state should have exactly one transition (to accept)
  const startTrans = nfa.getTransitions(nfa.startId);
  assert.equal(startTrans.length, 1, 'start should only have one transition');
  assert.equal(startTrans[0].symbol.value, 2, 'remaining transition should be symbol 2');
  expectAccepts(nfa, [2], 'should still accept valid input');
  expectRejects(nfa, [1], 'should reject dead path');
});

await runTest('removeDeadStates should keep states that can reach accept', () => {
  // Build: state0 --[1]--> state1 --[2]--> state2 (accepting)
  // state1 is not accepting but can reach state2, so it should be kept
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(1, 2, Symbol(2));

  nfa.seal();
  nfa.removeDeadStates();

  assert.equal(nfa.numStates(), 3, 'all states should be kept (all can reach accept)');
  expectAccepts(nfa, [1, 2], 'should still accept valid input');
});

await runTest('removeDeadStates should handle multiple targets per symbol', () => {
  // Build: state0 --[1]--> state1 (dead), state0 --[1]--> state2 (can reach accept)
  // state2 --[2]--> state3 (accepting)
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(3);
  nfa.addTransition(0, 1, Symbol(1));  // dead path
  nfa.addTransition(0, 2, Symbol(1));  // live path
  nfa.addTransition(2, 3, Symbol(2));

  assert.equal(nfa.numStates(), 4, 'should have 4 states before');

  nfa.seal();
  nfa.removeDeadStates();

  assert.equal(nfa.numStates(), 3, 'should have 3 states after (dead state 1 removed)');
  // The NFA should still work correctly
  expectAccepts(nfa, [1, 2], 'should accept via the live path');
  expectRejects(nfa, [1], 'single symbol should not reach accept');
});

await runTest('removeDeadStates should keep accepting terminal states', () => {
  // Build: state0 --[1]--> state1 (accepting, no outgoing transitions)
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(1);
  nfa.addTransition(0, 1, Symbol(1));

  nfa.seal();
  nfa.removeDeadStates();

  assert.equal(nfa.numStates(), 2, 'should keep both states');
  assert.equal(nfa.getTransitions(nfa.startId).length, 1, 'start should keep transition to accepting state');
  expectAccepts(nfa, [1], 'should still accept valid input');
});

await runTest('removeDeadStates should handle chain of dead states', () => {
  // Build: state0 --[1]--> state1 --[2]--> state2 (all dead, no accept)
  //        state0 --[3]--> state3 (accepting)
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(3);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(1, 2, Symbol(2));
  nfa.addTransition(0, 3, Symbol(3));

  assert.equal(nfa.numStates(), 4, 'should have 4 states before');

  nfa.seal();
  nfa.removeDeadStates();

  assert.equal(nfa.numStates(), 2, 'should have 2 states after removing dead chain');
  expectAccepts(nfa, [3], 'should still accept valid input');
  expectRejects(nfa, [1], 'dead path should reject');
  expectRejects(nfa, [1, 2], 'dead chain should reject');
});

await runTest('removeDeadStates should throw if epsilon transitions exist', () => {
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(1);
  nfa.addEpsilon(0, 1);
  nfa.seal();

  assert.throws(
    () => nfa.removeDeadStates(),
    /epsilon/i,
    'should throw if epsilon transitions exist'
  );
});

await runTest('removeDeadStates should handle NFA with no accept states', () => {
  // All states are dead since nothing can reach an accept state
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  // No accept states!
  nfa.addTransition(0, 1, Symbol(1));

  nfa.seal();
  nfa.removeDeadStates();

  // All states removed - NFA is empty
  assert.equal(nfa.numStates(), 0, 'all states should be removed');
});

await runTest('removeDeadStates should handle start state that is also accepting', () => {
  // state0 is both start and accept, with transition to dead state
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(0);  // Start is also accept
  nfa.addTransition(0, 1, Symbol(1));  // Dead transition

  nfa.seal();
  nfa.removeDeadStates();

  assert.equal(nfa.numStates(), 1, 'should only have the start/accept state');
  expectAccepts(nfa, [], 'empty input should still accept');
  expectRejects(nfa, [1], 'dead transition should be removed');
});

await runTest('removeDeadStates with cycle that cannot reach accept', () => {
  // state0 --[1]--> state1 --[2]--> state0 (cycle but no accept)
  // state0 --[3]--> state2 (accepting)
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(1, 0, Symbol(2));  // Creates cycle
  nfa.addTransition(0, 2, Symbol(3));

  nfa.seal();
  nfa.removeDeadStates();

  // The cycle is not dead because state0 can reach state2
  // But state1 can only go back to state0, which can reach accept
  // So state1 is NOT dead - it can reach accept through state0
  assert.equal(nfa.numStates(), 3, 'all states in cycle should be kept');
  expectAccepts(nfa, [3], 'direct path to accept should work');
  expectAccepts(nfa, [1, 2, 3], 'cycle then accept should work');
});

await runTest('removeDeadStates with self-loop on dead state', () => {
  // state0 --[1]--> state1 --[1]--> state1 (self-loop, but dead)
  // state0 --[2]--> state2 (accepting)
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(1, 1, Symbol(1));  // Self-loop
  nfa.addTransition(0, 2, Symbol(2));

  assert.equal(nfa.numStates(), 3, 'should have 3 states before');

  nfa.seal();
  nfa.removeDeadStates();

  assert.equal(nfa.numStates(), 2, 'should have 2 states after removing dead state');
  expectAccepts(nfa, [2], 'should still accept valid input');
  expectRejects(nfa, [1], 'dead state path should reject');
  expectRejects(nfa, [1, 1, 1], 'self-loop on dead state should reject');
});

await runTest('removeDeadStates with maxDepth should prune states too far from accept', () => {
  // state0 --[1]--> state1 --[1]--> state2 --[1]--> state3 (accepting)
  // With maxDepth=2, state0 needs 3 steps to reach accept, so path is dead.
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(3);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(1, 2, Symbol(1));
  nfa.addTransition(2, 3, Symbol(1));

  nfa.seal();
  nfa.removeDeadStates({ maxDepth: 2 });

  // depth[0]=0, depth[1]=1, depth[2]=2, depth[3]=3
  // distToAccept[0]=3, distToAccept[1]=2, distToAccept[2]=1, distToAccept[3]=0
  // State 0: 0+3=3 > 2 → dead
  // State 1: 1+2=3 > 2 → dead
  // State 2: 2+1=3 > 2 → dead
  // State 3: 3+0=3 > 2 → dead (can't even reach it in time)
  assert.equal(nfa.numStates(), 0, 'all states should be pruned');
});

await runTest('removeDeadStates with maxDepth should keep states within depth budget', () => {
  // state0 --[1]--> state1 --[1]--> state2 (accepting)
  // With maxDepth=2, state0 can reach accept in 2 steps.
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(1, 2, Symbol(1));

  nfa.seal();
  nfa.removeDeadStates({ maxDepth: 2 });

  // depth[0]=0, depth[1]=1, depth[2]=2
  // distToAccept[0]=2, distToAccept[1]=1, distToAccept[2]=0
  // State 0: 0+2=2 ≤ 2 → live
  // State 1: 1+1=2 ≤ 2 → live
  // State 2: 2+0=2 ≤ 2 → live
  assert.equal(nfa.numStates(), 3, 'all states should be kept');
  expectAccepts(nfa, [1, 1], 'should accept path within depth');
});

await runTest('removeDeadStates with maxDepth should prune branch too far from accept', () => {
  // state0 --[1]--> state1 --[1]--> state2 (accepting)
  // state0 --[2]--> state3 --[2]--> state4 --[2]--> state5 (accepting)
  // With maxDepth=2, the [2] branch is too long.
  const nfa = new NFA();
  for (let i = 0; i < 6; i++) nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(2);
  nfa.addAcceptId(5);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(1, 2, Symbol(1));
  nfa.addTransition(0, 3, Symbol(2));
  nfa.addTransition(3, 4, Symbol(2));
  nfa.addTransition(4, 5, Symbol(2));

  nfa.seal();
  nfa.removeDeadStates({ maxDepth: 2 });

  // Short branch: 0→1→2, all within depth 2
  // Long branch: 0→3→4→5, states 3,4,5 are too far
  // State 3: 1+2=3 > 2 → dead
  // State 4: 2+1=3 > 2 → dead
  // State 5: 3+0=3 > 2 → dead
  assert.equal(nfa.numStates(), 3, 'only short branch should remain');
  expectAccepts(nfa, [1, 1], 'short path should accept');
  expectRejects(nfa, [2], 'long path start should reject');
});

await runTest('removeDeadStates with maxDepth and allStatesAreReachable', () => {
  // When allStatesAreReachable=true, forward reachability isn't computed
  // but depth still matters for the sum check.
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(1, 2, Symbol(1));

  nfa.seal();
  nfa.removeDeadStates({ maxDepth: 2, allStatesAreReachable: true });

  assert.equal(nfa.numStates(), 3, 'all reachable states within depth should remain');
});

await runTest('removeDeadStates with large maxDepth behaves like unbounded', () => {
  // state0 --[1]--> state1 --[1]--> state2 (accepting)
  // state1 --[2]--> state3 (dead end)
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(1, 2, Symbol(1));
  nfa.addTransition(1, 3, Symbol(2));  // Dead end

  nfa.seal();
  nfa.removeDeadStates({ maxDepth: 1000 });

  // maxDepth=1000 >> maxValidPath=6, so it's effectively unbounded.
  // State 3 is dead because it can't reach accept, not because of depth.
  assert.equal(nfa.numStates(), 3, 'dead end should be removed');
  expectAccepts(nfa, [1, 1], 'valid path should work');
});

await runTest('remapStates should reorder states', () => {
  // Build: state0 --[1]--> state1 --[2]--> state2 (accepting)
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(1, 2, Symbol(2));
  nfa.seal();

  // Remap: 0->2, 1->0, 2->1 (rotate states)
  nfa.remapStates([2, 0, 1]);

  assert.equal(nfa.numStates(), 3, 'should still have 3 states');
  assert.equal(nfa.startId, 2, 'start should be remapped to 2');
  assert.ok(nfa.isAccepting(1), 'accept should be remapped to 1');
  expectAccepts(nfa, [1, 2], 'should still accept valid input after remap');
});

await runTest('remapStates should remove states with REMOVE_STATE mapping', () => {
  // Build: state0 --[1]--> state1, state0 --[2]--> state2 (accepting)
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 2, Symbol(2));
  nfa.seal();

  // Remove state1 by mapping it to NFA.REMOVE_STATE
  nfa.remapStates([0, NFA.REMOVE_STATE, 1]);

  assert.equal(nfa.numStates(), 2, 'should have 2 states after removal');
  assert.deepEqual(
    nfa.getTransitions(0).map(t => ({ symbol: t.symbol.value, state: t.state })),
    [{ symbol: 2, state: 1 }],
    'removed transition should be dropped cleanly');
  expectAccepts(nfa, [2], 'should still accept valid input');
  expectRejects(nfa, [1], 'transition to removed state should be gone');
});

await runTest('remapStates should clear empty transition slots and shrink numSymbols', () => {
  const nfa = new NFA();
  nfa.addState();  // 0: start & accept
  nfa.addState();  // 1: dead
  nfa.addStartId(0);
  nfa.addAcceptId(0);
  nfa.addTransition(0, 1, Symbol(9));
  nfa.seal();

  nfa.removeDeadStates();

  assert.equal(nfa.numStates(), 1);
  assert.equal(nfa.hasTransitions(0), false, 'state with all transitions dropped should report hasTransitions=false');
  assert.equal(nfa.numSymbols(), 0, 'numSymbols should shrink when high-symbol transitions are removed');
});

await runTest('remapStates should merge states', () => {
  // Build: state0 --[1]--> state1 (accepting), state0 --[2]--> state2 (accepting)
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(1);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 2, Symbol(2));
  nfa.seal();

  // Merge state1 and state2 into new state 1
  nfa.remapStates([0, 1, 1]);

  assert.equal(nfa.numStates(), 2, 'should have 2 states after merge');
  assert.ok(nfa.isAccepting(1), 'merged state should be accepting');
  expectAccepts(nfa, [1], 'should accept via first path');
  expectAccepts(nfa, [2], 'should accept via second path');
});

await runTest('remapStates should deduplicate targets when merging', () => {
  // Build: state0 --[1]--> state1, state0 --[1]--> state2 (same symbol, different targets)
  // state1 --[2]--> state3 (accepting)
  // state2 --[2]--> state3 (accepting)
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(3);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 2, Symbol(1));  // Fan-out
  nfa.addTransition(1, 3, Symbol(2));
  nfa.addTransition(2, 3, Symbol(2));
  nfa.seal();

  // Merge state1 and state2 into same state
  nfa.remapStates([0, 1, 1, 2]);

  assert.equal(nfa.numStates(), 3, 'should have 3 states after merge');
  // The transition from state0 on symbol 1 should go to state 1 only once
  const targets = nfa.getTransitionTargets(0, Symbol(1));
  assert.equal(targets.length, 1, 'targets should be deduplicated after merge');
  expectAccepts(nfa, [1, 2], 'should still accept');
});

await runTest('remapStates dedup should preserve targets after duplicate', () => {
  // This test catches bugs where the dedup loop uses `break` instead of `continue`.
  // Build: state0 --[1]--> state1, state0 --[1]--> state2, state0 --[1]--> state3
  // All three targets on the same symbol from state0.
  // We'll remap state1 and state3 to the same state, but state2 to a different one.
  // If dedup incorrectly breaks after finding the duplicate, state2 would be lost.
  const nfa = new NFA();
  nfa.addState();  // 0
  nfa.addState();  // 1
  nfa.addState();  // 2
  nfa.addState();  // 3
  nfa.addState();  // 4 (accepting via state2)
  nfa.addStartId(0);
  nfa.addAcceptId(4);
  nfa.addTransition(0, 1, Symbol(1));  // First target
  nfa.addTransition(0, 2, Symbol(1));  // Second target (middle)
  nfa.addTransition(0, 3, Symbol(1));  // Third target
  nfa.addTransition(2, 4, Symbol(2));  // Only state2 leads to accepting
  nfa.seal();

  // Remap: state1 and state3 both go to new state 1, state2 goes to new state 2
  // Old states: 0, 1, 2, 3, 4
  // New states: 0, 1, 2, 1, 3  (state1 and state3 merge to 1, state2 stays distinct as 2)
  nfa.remapStates([0, 1, 2, 1, 3]);

  // After remap, state0 should have targets [1, 2] on symbol 1
  // If there's a break-instead-of-continue bug:
  // - First we see state1 -> maps to 1, write it
  // - Then state2 -> maps to 2, but if dedup breaks on any duplicate check, we'd lose it
  // - Then state3 -> maps to 1, duplicate found... if we break here, we already have 2
  // The bug would manifest if we broke AFTER finding duplicate of 1 (from state1),
  // preventing us from processing state3.
  // Actually the ordering matters - let's verify targets are [1, 2].
  const targets = nfa.getTransitionTargets(0, Symbol(1));
  assert.equal(targets.length, 2, 'should have 2 distinct targets after dedup');
  assert.ok(targets.includes(1), 'should include merged state 1');
  assert.ok(targets.includes(2), 'should include state 2 (path to accepting)');

  // Critical: the NFA should still accept [1, 2] because state2 path is preserved
  expectAccepts(nfa, [1, 2], 'must still accept via state2 path');
});

await runTest('remapStates dedup processes all targets when duplicate found early', () => {
  // Specifically test: targets = [A, B, C] where A=C (map to same), B is unique.
  // The dedup loop should process: A (write), B (write), C (skip as dup of A).
  // A break bug on finding C as dup would be fine here since C is last.
  // But if targets = [A, C, B] and we break on C, we lose B.
  // Build with that order: state0 --[1]--> state1, state0 --[1]--> state3, state0 --[1]--> state2
  const nfa = new NFA();
  nfa.addState();  // 0
  nfa.addState();  // 1
  nfa.addState();  // 2
  nfa.addState();  // 3
  nfa.addState();  // 4 (accepting)
  nfa.addStartId(0);
  nfa.addAcceptId(4);
  // Add in order so targets array is [1, 3, 2]
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 3, Symbol(1));  // This will be dup with state1 after remap
  nfa.addTransition(0, 2, Symbol(1));  // This comes AFTER the duplicate
  nfa.addTransition(2, 4, Symbol(2));  // Only state2 leads to accepting
  nfa.seal();

  // Remap: state1 and state3 both go to new state 1
  // state2 goes to new state 2
  nfa.remapStates([0, 1, 2, 1, 3]);

  // Processing should be:
  // - targets[0]=1 maps to 1, write it (writeIndex=1)
  // - targets[1]=3 maps to 1, duplicate of targets[0]=1, CONTINUE (not break!)
  // - targets[2]=2 maps to 2, no dup, write it (writeIndex=2)
  // Final: [1, 2]
  // If we used break instead of continue on the duplicate:
  // - targets[0]=1 maps to 1, write it
  // - targets[1]=3 maps to 1, duplicate found, BREAK -> stop processing
  // Final: [1] only, lost state2!

  const targets = nfa.getTransitionTargets(0, Symbol(1));
  assert.equal(targets.length, 2, 'should have 2 targets (continue, not break on dedup)');
  assert.ok(targets.includes(1), 'should have merged state');
  assert.ok(targets.includes(2), 'should have state2 - must not be lost after dup');

  // This is the critical check: if state2 was lost, this would fail
  expectAccepts(nfa, [1, 2], 'MUST accept - state2 path must be preserved');
});

await runTest('remapStates should throw if epsilon transitions exist', () => {
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(1);
  nfa.addEpsilon(0, 1);
  nfa.seal();

  assert.throws(
    () => nfa.remapStates([0, 1]),
    /epsilon/i,
    'should throw if epsilon transitions exist'
  );
});

await runTest('reduceBySimulation should merge equivalent states', () => {
  // Two states with identical transitions to same accepting state.
  // state0 --[1]--> state1, state0 --[2]--> state2
  // state1 --[3]--> state3 (accepting)
  // state2 --[3]--> state3 (accepting)
  // state1 and state2 are simulation-equivalent.
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(3);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 2, Symbol(2));
  nfa.addTransition(1, 3, Symbol(3));
  nfa.addTransition(2, 3, Symbol(3));
  nfa.seal();

  assert.equal(nfa.numStates(), 4, 'should have 4 states before');
  nfa.reduceBySimulation();
  assert.equal(nfa.numStates(), 3, 'should have 3 states after merging equivalent states');

  expectAccepts(nfa, [1, 3], 'should accept via first path');
  expectAccepts(nfa, [2, 3], 'should accept via second path');
  expectRejects(nfa, [1, 2], 'wrong sequence should reject');
});

await runTest('reduceBySimulation should not merge non-equivalent states', () => {
  // state1 is accepting, state2 is not - they cannot be equivalent.
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(1);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 2, Symbol(2));
  nfa.seal();

  assert.equal(nfa.numStates(), 3, 'should have 3 states before');
  nfa.reduceBySimulation();
  assert.equal(nfa.numStates(), 3, 'should still have 3 states (no equivalent states)');

  expectAccepts(nfa, [1], 'should accept via accepting state');
  expectRejects(nfa, [2], 'should reject via non-accepting state');
});

await runTest('reduceBySimulation should handle states with different transitions', () => {
  // state1 --[2]--> state3, state2 --[3]--> state3
  // Different transition symbols, so not equivalent.
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(3);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 2, Symbol(1));
  nfa.addTransition(1, 3, Symbol(2));
  nfa.addTransition(2, 3, Symbol(3));  // Different symbol
  nfa.seal();

  nfa.reduceBySimulation();
  assert.equal(nfa.numStates(), 4, 'should keep all states (different transitions)');
});

await runTest('reduceBySimulation should merge multiple equivalent terminal states', () => {
  // Multiple accepting terminal states with no transitions.
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(1);
  nfa.addAcceptId(2);
  nfa.addAcceptId(3);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 2, Symbol(2));
  nfa.addTransition(0, 3, Symbol(3));
  nfa.seal();

  assert.equal(nfa.numStates(), 4, 'should have 4 states before');
  nfa.reduceBySimulation();
  assert.equal(nfa.numStates(), 2, 'should have 2 states after (all accepts merged)');

  expectAccepts(nfa, [1], 'should accept symbol 1');
  expectAccepts(nfa, [2], 'should accept symbol 2');
  expectAccepts(nfa, [3], 'should accept symbol 3');
});

await runTest('reduceBySimulation should preserve language with simulation chains', () => {
  // state0 --[1]--> state1 --[2]--> state2 --[3]--> state3 (accepting)
  // state0 --[4]--> state4 --[2]--> state2
  // state1 and state4 both lead to state2 on symbol 2, so they're equivalent.
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(3);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 4, Symbol(4));
  nfa.addTransition(1, 2, Symbol(2));
  nfa.addTransition(4, 2, Symbol(2));
  nfa.addTransition(2, 3, Symbol(3));
  nfa.seal();

  assert.equal(nfa.numStates(), 5, 'should have 5 states before');
  nfa.reduceBySimulation();
  assert.equal(nfa.numStates(), 4, 'should have 4 states after');

  expectAccepts(nfa, [1, 2, 3], 'should accept [1,2,3]');
  expectAccepts(nfa, [4, 2, 3], 'should accept [4,2,3]');
  expectRejects(nfa, [1, 2], 'should reject incomplete path');
});

await runTest('reduceBySimulation should prune dominated transitions', () => {
  // state0 --[1]--> state1 --[2]--> state2 (accepting)
  //                 state1 --[3]--> state3 (accepting)
  // state0 --[1]--> state4 --[2]--> state2 (accepting)
  // state1 simulates state4: both have [2]->state2, but state1 also has [3]->state3.
  // state4 does NOT simulate state1 (missing [3] transition).
  // So transition to state4 should be pruned.
  const nfa = new NFA();
  nfa.addState();  // 0: start
  nfa.addState();  // 1: has both [2] and [3]
  nfa.addState();  // 2: accepting
  nfa.addState();  // 3: accepting
  nfa.addState();  // 4: only has [2]
  nfa.addStartId(0);
  nfa.addAcceptId(2);
  nfa.addAcceptId(3);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 4, Symbol(1));
  nfa.addTransition(1, 2, Symbol(2));
  nfa.addTransition(1, 3, Symbol(3));
  nfa.addTransition(4, 2, Symbol(2));
  nfa.seal();

  // Before: state0 has 2 targets on symbol 1.
  assert.equal(nfa.getTransitionTargets(0, Symbol(1)).length, 2, 'should have 2 targets before');

  nfa.reduceBySimulation();

  // After: state1 simulates state4 (but not vice versa), so edge to state4 is pruned.
  assert.equal(nfa.getTransitionTargets(0, Symbol(1)).length, 1, 'should have 1 target after pruning');
  expectAccepts(nfa, [1, 2], 'should accept [1,2]');
  expectAccepts(nfa, [1, 3], 'should accept [1,3]');
});

await runTest('reduceBySimulation should keep both targets for mutual simulation', () => {
  // state0 --[1]--> state1 (accepting)
  // state0 --[1]--> state2 (accepting)
  // state1 and state2 mutually simulate each other, one is kept.
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(1);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 2, Symbol(1));
  nfa.seal();

  nfa.reduceBySimulation();

  // Mutual simulation: states merge, transitions dedupe.
  assert.equal(nfa.numStates(), 2, 'should have 2 states after merging');
  expectAccepts(nfa, [1], 'should accept [1]');
});

await runTest('reduceBySimulation should not prune when neither dominates', () => {
  // state0 --[1]--> state1 --[2]--> state3 (accepting)
  // state0 --[1]--> state2 --[3]--> state4 (accepting)
  // Neither state1 nor state2 simulates the other (different outgoing symbols).
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(3);
  nfa.addAcceptId(4);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 2, Symbol(1));
  nfa.addTransition(1, 3, Symbol(2));
  nfa.addTransition(2, 4, Symbol(3));
  nfa.seal();

  nfa.reduceBySimulation();

  // Both paths should remain since neither dominates.
  expectAccepts(nfa, [1, 2], 'should accept [1,2]');
  expectAccepts(nfa, [1, 3], 'should accept [1,3]');
});

await runTest('reduceBySimulation should merge a state whose multiple targets are all equivalent', () => {
  // state0 --[1]--> state1 --[3]--> state3 (accepting)
  //                 state1 --[3]--> state4 (accepting)
  // state0 --[2]--> state2 --[3]--> state3
  // state3 and state4 are equivalent, so state1 (two targets) and state2
  // (one target) are equivalent too, even though their target lists differ.
  const nfa = new NFA();
  for (let i = 0; i < 5; i++) nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(3);
  nfa.addAcceptId(4);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 2, Symbol(2));
  nfa.addTransition(1, 3, Symbol(3));
  nfa.addTransition(1, 4, Symbol(3));
  nfa.addTransition(2, 3, Symbol(3));
  nfa.seal();

  nfa.reduceBySimulation();

  assert.equal(nfa.numStates(), 3, 'should merge {1,2} and {3,4}');
  assert.equal(nfa.getTransitionTargets(1, Symbol(3)).length, 1, 'merged targets should dedupe');
  expectAccepts(nfa, [1, 3], 'should accept [1,3]');
  expectAccepts(nfa, [2, 3], 'should accept [2,3]');
  expectRejects(nfa, [1, 2], 'should reject [1,2]');
});

await runTest('reduceBySimulation should prune dominated transitions after merging equivalent states', () => {
  // As in the pruning test, plus state5 equivalent to state1:
  // state0 --[1]--> state1, state4, state5
  // state1, state5 --[2]--> state2 (accepting), --[3]--> state3 (accepting)
  // state4 --[2]--> state2
  // state1 and state5 merge (as do state2 and state3); the merged state
  // dominates state4, which is pruned.
  const nfa = new NFA();
  for (let i = 0; i < 6; i++) nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(2);
  nfa.addAcceptId(3);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 4, Symbol(1));
  nfa.addTransition(0, 5, Symbol(1));
  nfa.addTransition(1, 2, Symbol(2));
  nfa.addTransition(1, 3, Symbol(3));
  nfa.addTransition(5, 2, Symbol(2));
  nfa.addTransition(5, 3, Symbol(3));
  nfa.addTransition(4, 2, Symbol(2));
  nfa.seal();

  nfa.reduceBySimulation();

  assert.equal(nfa.numStates(), 4, 'equivalent states should merge');
  assert.deepEqual(nfa.getTransitionTargets(0, Symbol(1)), [1], 'only the dominating target should remain');
  expectAccepts(nfa, [1, 2], 'should accept [1,2]');
  expectAccepts(nfa, [1, 3], 'should accept [1,3]');
});

await runTest('reduceBySimulation matches a reference simulation on random automata', () => {
  // The number of states after reduction must equal the number of
  // simulation-equivalence classes (from a direct fixpoint computation), and
  // the language must be unchanged.
  const referenceEquivalenceClasses = (nfa) => {
    const n = nfa.numStates();
    if (nfa.numSymbols() === 0) return n;  // reduceBySimulation is a no-op.
    const symbols = NFA.Symbol.all(nfa.numSymbols());
    const sim = Array.from({ length: n }, (_, a) => Array.from(
      { length: n }, (_, b) => !nfa.isAccepting(b) || nfa.isAccepting(a)));
    for (let changed = true; changed;) {
      changed = false;
      for (let a = 0; a < n; a++) {
        for (let b = 0; b < n; b++) {
          if (!sim[a][b]) continue;
          const violated = symbols.some(s => {
            const aTargets = nfa.getTransitionTargets(a, s);
            return !nfa.getTransitionTargets(b, s).every(
              bp => aTargets.some(ap => sim[ap][bp]));
          });
          if (violated) {
            sim[a][b] = false;
            changed = true;
          }
        }
      }
    }
    let classes = 0;
    for (let b = 0; b < n; b++) {
      let canonical = true;
      for (let a = 0; a < b; a++) canonical &&= !(sim[a][b] && sim[b][a]);
      classes += canonical;
    }
    return classes;
  };

  const rng = new RandomIntGenerator(42);
  const randomBelow = (n) => rng.randomInt(n - 1);  // randomInt is inclusive.
  // Two symbols with dense transitions make the deep simulation chains that
  // exercise the refinement worklist, and keep the strings to check few.
  const NUM_SYMBOLS = 2;
  const MAX_LENGTH = 6;
  const allStrings = [[]];
  for (let i = 0; i < allStrings.length; i++) {
    if (allStrings[i].length === MAX_LENGTH) continue;
    for (let v = 1; v <= NUM_SYMBOLS; v++) allStrings.push([...allStrings[i], v]);
  }

  for (let iter = 0; iter < 60; iter++) {
    const numStates = 2 + randomBelow(9);
    const nondeterministic = randomBelow(2) === 0;
    // targets[a][s - 1] is the target list of state a on symbol s.
    const targets = Array.from({ length: numStates }, () => Array.from(
      { length: NUM_SYMBOLS }, () => {
        const count = randomBelow(10) < 3 ? 0 : 1 + (nondeterministic && randomBelow(2));
        return Array.from({ length: count }, () => randomBelow(numStates));
      }));
    const accepting = Array.from({ length: numStates }, () => randomBelow(3) === 0);
    // Clone some states, and sometimes list a clone beside its original, so
    // equivalent states (and equivalent targets within one list) are common.
    for (let i = 0; i < numStates / 2; i++) {
      const src = randomBelow(numStates);
      const clone = randomBelow(numStates);
      if (src === clone) continue;
      targets[clone] = targets[src].map(list => [...list]);
      accepting[clone] = accepting[src];
      for (const lists of targets) {
        for (const list of lists) {
          if (list.includes(src) && randomBelow(2)) list.push(clone);
        }
      }
    }
    const makeNfa = () => {
      const nfa = new NFA();
      for (let a = 0; a < numStates; a++) nfa.addState();
      nfa.addStartId(0);
      for (let a = 0; a < numStates; a++) {
        if (accepting[a]) nfa.addAcceptId(a);
        for (let s = 1; s <= NUM_SYMBOLS; s++) {
          for (const to of targets[a][s - 1]) nfa.addTransition(a, to, Symbol(s));
        }
      }
      nfa.seal();
      return nfa;
    };

    const original = makeNfa();
    const reduced = makeNfa();
    reduced.reduceBySimulation();

    const context = `case ${iter}: ${JSON.stringify({ targets, accepting })}`;
    assert.equal(reduced.numStates(), referenceEquivalenceClasses(original),
      `state count should match reference (${context})`);
    for (const values of allStrings) {
      assert.equal(evaluateNfa(reduced, values), evaluateNfa(original, values),
        `language should be preserved for [${values}] (${context})`);
    }
  }
});

await runTest('optimizeNFA should close epsilon transitions', () => {
  const nfa = new NFA();
  nfa.addState();
  nfa.addState();
  nfa.addState();
  nfa.addStartId(0);
  nfa.addAcceptId(2);
  nfa.addEpsilon(0, 1);
  nfa.addTransition(1, 2, Symbol(1));
  nfa.seal();

  optimizeNFA(nfa);

  // After optimization, epsilon is closed and NFA works correctly.
  expectAccepts(nfa, [1], 'should accept [1] after epsilon closure');
  expectRejects(nfa, [2], 'should reject [2]');
});

await runTest('optimizeNFA should remove unreachable states', () => {
  const nfa = new NFA();
  nfa.addState();  // 0: start
  nfa.addState();  // 1: reachable, accepting
  nfa.addState();  // 2: unreachable
  nfa.addStartId(0);
  nfa.addAcceptId(1);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(2, 2, Symbol(1));  // Self-loop on unreachable state
  nfa.seal();

  optimizeNFA(nfa);

  assert.equal(nfa.numStates(), 2, 'unreachable state should be removed');
  expectAccepts(nfa, [1], 'should still accept [1]');
});

await runTest('optimizeNFA should remove dead-end states', () => {
  const nfa = new NFA();
  nfa.addState();  // 0: start
  nfa.addState();  // 1: dead-end (no path to accept)
  nfa.addState();  // 2: accepting
  nfa.addStartId(0);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 1, Symbol(1));  // Dead-end path
  nfa.addTransition(0, 2, Symbol(2));  // Path to accept
  nfa.seal();

  optimizeNFA(nfa);

  assert.equal(nfa.numStates(), 2, 'dead-end state should be removed');
  expectAccepts(nfa, [2], 'should still accept [2]');
  expectRejects(nfa, [1], 'should reject [1] (dead-end removed)');
});

await runTest('optimizeNFA should merge equivalent states', () => {
  const nfa = new NFA();
  nfa.addState();  // 0: start
  nfa.addState();  // 1: accepting terminal
  nfa.addState();  // 2: accepting terminal (equivalent to 1)
  nfa.addStartId(0);
  nfa.addAcceptId(1);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 2, Symbol(2));
  nfa.seal();

  optimizeNFA(nfa);

  // States 1 and 2 are equivalent (both accepting terminals), should merge.
  assert.equal(nfa.numStates(), 2, 'equivalent states should be merged');
  expectAccepts(nfa, [1], 'should accept [1]');
  expectAccepts(nfa, [2], 'should accept [2]');
});

await runTest('optimizeNFA with allStatesAreReachable should skip forward reachability', () => {
  // When allStatesAreReachable is true, forward reachability is skipped,
  // while backward dead-end removal still runs.
  const nfa = new NFA();
  nfa.addState();  // 0: start
  nfa.addState();  // 1: dead-end
  nfa.addState();  // 2: accepting
  nfa.addStartId(0);
  nfa.addAcceptId(2);
  nfa.addTransition(0, 1, Symbol(1));
  nfa.addTransition(0, 2, Symbol(2));
  nfa.seal();

  optimizeNFA(nfa, { allStatesAreReachable: true });

  // Dead-end state 1 should still be removed (backward reachability still runs).
  assert.equal(nfa.numStates(), 2, 'dead-end should still be removed via backward pass');
});

await runTest('nfaToJavascriptSpec should generate valid code for thermo-like NFA', () => {
  const spec = {
    startState: 0,
    transition: (state, value) => value > state ? value : undefined,
    accept: () => true,
  };
  const nfa = javascriptSpecToNFA(spec, 9);
  assert.equal(nfa.numStates(), 10, 'thermo NFA should have 10 states (0..9)');
  const jsCode = nfaToJavascriptSpec(nfa);

  // Should contain the expected structure.
  assert.ok(jsCode.includes('startState ='), 'should have startState');
  assert.ok(jsCode.includes('function transition'), 'should have transition function');
  assert.ok(jsCode.includes('function accept'), 'should have accept function');

  // Round-trip: recompile the way the worker does and check equivalence.
  const parsed = new Function(
    `let maxDepth; ${jsCode}\nreturn { startState, transition, accept, maxDepth };`
  )();
  const nfa2 = javascriptSpecToNFA(parsed, 9);
  assert.equal(nfa.numStates(), nfa2.numStates(), 'round-trip should preserve state count');
  expectAccepts(nfa2, [1, 4, 9], 'strictly increasing sequence should accept');
  expectRejects(nfa2, [4, 2], 'decreasing sequence should reject');
});

await runTest('nfaToJavascriptSpec should handle empty NFA', () => {
  const nfa = new NFA();
  nfa.seal();
  const jsCode = nfaToJavascriptSpec(nfa);

  assert.ok(jsCode.includes('startState = []'), 'empty NFA should have empty start array');
  assert.ok(jsCode.includes('return false'), 'empty NFA should reject all');
});

await runTest('nfaToJavascriptSpec should handle multiple start states', () => {
  const nfa = new NFA();
  nfa.addState();  // 0
  nfa.addState();  // 1
  nfa.addStartId(0);
  nfa.addStartId(1);
  nfa.addAcceptId(1);
  nfa.seal();

  const jsCode = nfaToJavascriptSpec(nfa);
  assert.ok(jsCode.includes('[0, 1]') || jsCode.includes('[1, 0]'), 'should have array of start states');
});

// Offset (0-indexed) tests
// =============================================================================

await runTest('regex with offset=-1 should accept 0 as a valid character', () => {
  // With offset=-1, external chars are 0-3, internal values are 1-4.
  // Regex '03' means external 0 then 3 → internal 1 then 4.
  const nfa = regexToNFA('03', 4, -1);
  expectAccepts(nfa, [1, 4], 'external 0,3 maps to internal 1,4');
  expectRejects(nfa, [0, 3], 'raw external values should not work as internal');
  expectRejects(nfa, [1, 3], 'mismatch should reject');
});

await runTest('regex charset with offset=-1 includes 0', () => {
  // [0-2] with offset=-1: external 0,1,2 → internal 1,2,3.
  const nfa = regexToNFA('[0-2]', 4, -1);
  expectAccepts(nfa, [1], 'external 0 → internal 1');
  expectAccepts(nfa, [2], 'external 1 → internal 2');
  expectAccepts(nfa, [3], 'external 2 → internal 3');
  expectRejects(nfa, [4], 'external 3 → internal 4 is not in [0-2]');
});

await runTest('regex with offset=0 is unchanged', () => {
  const nfa = regexToNFA('12', 9, 0);
  expectAccepts(nfa, [1, 2]);
  expectRejects(nfa, [1, 3]);
});

await runTest('javascriptSpecToNFA with offset=-1 passes external values', () => {
  // Transition fn expects external values (0-3 with offset=-1).
  // Track if value 0 (external) is seen by the transition function.
  const config = {
    startState: false,
    transition: (state, value) => value === 0 ? true : state,
    accept: (state) => state === true,
  };
  const nfa = javascriptSpecToNFA(config, 4, { valueOffset: -1 });
  // Internal value 1 = external 0, should trigger the transition.
  expectAccepts(nfa, [1], 'internal 1 (external 0) should trigger transition');
  // Internal value 2 = external 1, should not trigger.
  expectRejects(nfa, [2], 'internal 2 (external 1) should not trigger');
});

await runTest('nfaToJavascriptSpec with offset=-1 shows external values', () => {
  // Build an NFA with internal symbol 1 (would be external 0 with offset=-1).
  const nfa = new NFA();
  const s0 = nfa.addState();
  const s1 = nfa.addState();
  nfa.addStartId(s0);
  nfa.addAcceptId(s1);
  nfa.addTransition(s0, s1, new NFA.Symbol(1));
  nfa.seal();

  const jsCode = nfaToJavascriptSpec(nfa, -1);
  // The transition table should show value 0 (external), not 1 (internal).
  assert.ok(jsCode.includes('0:'), 'should show external value 0 in transition table');
  assert.ok(!jsCode.includes('1:'), 'should not show internal value 1');
});

await runTest('nfaToJavascriptSpec emits [SEGMENT_BREAK] and round-trips', () => {
  const numValues = 4;
  // A multi-segment spec where SEGMENT_BREAK meaningfully changes state.
  const spec = {
    startState: { count: 0, seg: 0 },
    transition: (state, value) =>
      value === SEGMENT_BREAK
        ? { count: state.count, seg: state.seg + 1 }
        : { count: state.count + 1, seg: state.seg },
    accept: (state) => state.count % 2 === 0 && state.seg >= 1,
    maxDepth: 6,
  };

  const nfa = javascriptSpecToNFA(spec, numValues, { multiSegment: true });
  const jsCode = nfaToJavascriptSpec(nfa, 0, numValues);

  // The segment-break slot (symbol index === numValues) must be a computed
  // [SEGMENT_BREAK] key, not a numeric value that never matches at runtime.
  assert.ok(jsCode.includes('[SEGMENT_BREAK]:'),
    'should emit a computed [SEGMENT_BREAK] key');

  // Recompile the way the worker does, then check the generated spec accepts
  // exactly what the original does over sequences that include SEGMENT_BREAK.
  const parsed = new Function('NUM_CELLS', 'SEGMENT_BREAK',
    `let maxDepth; ${jsCode}\nreturn { startState, transition, accept, maxDepth };`
  )(9, SEGMENT_BREAK);

  const evalSpec = (s, seq) => {
    let states = (Array.isArray(s.startState) ? s.startState : [s.startState])
      .map(x => JSON.stringify(x));
    for (const sym of seq) {
      const next = new Set();
      for (const st of states) {
        const r = s.transition(JSON.parse(st), sym);
        const arr = Array.isArray(r) ? r : (r !== undefined ? [r] : []);
        for (const n of arr) next.add(JSON.stringify(n));
      }
      states = [...next];
    }
    return states.some(st => s.accept(JSON.parse(st)));
  };

  const alphabet = [1, 2, 3, 4, SEGMENT_BREAK];
  // Enumerate every sequence of length 0..4 exactly once. Extend only the
  // previous generation (`frontier`) — extending the whole accumulated list
  // would re-grow shorter sequences and roughly double the work with dupes.
  const seqs = [[]];
  let frontier = [[]];
  for (let len = 1; len <= 4; len++) {
    const grown = [];
    for (const s of frontier) for (const a of alphabet) grown.push([...s, a]);
    seqs.push(...grown);
    frontier = grown;
  }
  for (const seq of seqs) {
    assert.equal(evalSpec(parsed, seq), evalSpec(spec, seq),
      'recompiled spec should match original on ' +
      seq.map(x => x === SEGMENT_BREAK ? 'BREAK' : x).join(','));
  }
});

await runTest('regex optional/bounded quantifier wrapping trailing star/plus should not skip prefix', () => {
  const optStar = regexToNFA('(12*)?', 9);
  expectAccepts(optStar, [], 'empty should accept');
  expectAccepts(optStar, [1], 'prefix alone should accept');
  expectAccepts(optStar, [1, 2, 2], 'prefix plus trailing star should accept');
  expectRejects(optStar, [2], 'must not enter trailing star without prefix');
  expectRejects(optStar, [2, 2], 'must not loop trailing star without prefix');

  const boundedPlus = regexToNFA('(12+){0,2}', 9);
  expectAccepts(boundedPlus, [], 'zero copies should accept');
  expectAccepts(boundedPlus, [1, 2], 'one copy should accept');
  expectAccepts(boundedPlus, [1, 2, 2, 1, 2], 'two copies should accept');
  expectRejects(boundedPlus, [2], 'must not enter trailing plus without prefix');
  expectRejects(boundedPlus, [1, 2, 2, 2, 1], 'second copy needs trailing 2');

  const withSuffix = regexToNFA('(12*)?3', 9);
  expectAccepts(withSuffix, [3], 'skipped group followed by suffix should accept');
  expectAccepts(withSuffix, [1, 2, 3], 'matched group followed by suffix should accept');
  expectRejects(withSuffix, [2, 3], 'must not match trailing star without 1 before suffix');
});

await runTest('NFASerializer should round-trip when all states are start states (power-of-2 count)', () => {
  for (const numStates of [2, 4]) {
    const nfa = new NFA();
    for (let i = 0; i < numStates; i++) {
      nfa.addState();
      nfa.addStartId(i);
    }
    nfa.addAcceptId(numStates - 1);
    for (let i = 0; i < numStates - 1; i++) {
      nfa.addTransition(i, i + 1, Symbol(1));
    }
    nfa.seal();

    const restored = NFASerializer.deserialize(NFASerializer.serialize(nfa));
    assert.equal(restored.getStartIds().size, numStates);
    expectAccepts(restored, [], 'accepting start state should accept empty');
    expectAccepts(restored, Array(numStates - 1).fill(1), 'full path should accept');
    expectRejects(restored, Array(numStates).fill(1), 'path past end should reject');
  }
});

await runTest('NFASerializer should round-trip more than 32 start states', () => {
  const startCount = 35;
  const nfa = new NFA();
  for (let i = 0; i < startCount; i++) {
    nfa.addState();
    nfa.addStartId(i);
  }
  // Only start states 1 and 33 are accepting (index 33 wraps mod 32 to 1 in 32-bit shifts).
  nfa.addAcceptId(1);
  nfa.addAcceptId(33);
  nfa.seal();

  const restored = NFASerializer.deserialize(NFASerializer.serialize(nfa));
  assert.equal(restored.getStartIds().size, startCount);
  assert.equal(restored.isAccepting(0), false, 'start state 0 should not be accepting');
  assert.equal(restored.isAccepting(1), true, 'start state 1 should be accepting');
  assert.equal(restored.isAccepting(32), false, 'start state 32 should not be accepting');
  assert.equal(restored.isAccepting(33), true, 'start state 33 should be accepting');
  assert.equal(restored.isAccepting(34), false, 'start state 34 should not be accepting');
});

await runTest('NFASerializer._writeHeader should reject transitionCountBits overflow', () => {
  assert.throws(
    () => NFASerializer._writeHeader({ writeBits() {} }, {
      format: NFASerializer.FORMAT.PLAIN,
      symbolCount: 2,
      stateBits: 4,
      startCount: 1,
      startIsAccept: new Uint8Array(1),
      acceptCount: 0,
      transitionCountBits: 16,
    }),
    /Transition count bit width/i);
});

await runTest('JavascriptNFABuilder should deduplicate start states and validate spec functions', () => {
  const builder = new JavascriptNFABuilder({
    startState: [{ a: 1, b: 2 }, { b: 2, a: 1 }],
    transition: () => undefined,
    accept: () => true,
  }, 4);
  const nfa = builder.build();
  assert.equal(nfa.numStates(), 1, 'equivalent start states should be deduplicated');
  assert.equal(nfa.getStartIds().size, 1);

  assert.throws(
    () => javascriptSpecToNFA({ startState: 0, accept: () => true }, 4),
    /transition function/i);
  assert.throws(
    () => javascriptSpecToNFA({ startState: 0, transition: () => undefined }, 4),
    /accept function/i);
});

logSuiteComplete('NFA builder');
