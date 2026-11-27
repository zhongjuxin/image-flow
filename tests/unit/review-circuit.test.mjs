import test from 'node:test';
import assert from 'node:assert/strict';
import { createReviewCircuitBreaker } from '../../src/review-circuit.mjs';

const technical = { verdict: 'technical_failure' };
const pass = { verdict: 'pass' };
const fail = { verdict: 'fail' };
const uncertain = { verdict: 'uncertain' };

test('three consecutive technical failures trip once', () => {
  let trips = 0;
  const circuit = createReviewCircuitBreaker(3, () => { trips++; });
  circuit.record([technical]);
  circuit.record([technical]);
  circuit.record([technical]);
  circuit.record([technical]);
  assert.equal(trips, 1);
});

test('valid pass, fail and uncertain reset the technical failure streak', () => {
  let trips = 0;
  const circuit = createReviewCircuitBreaker(3, () => { trips++; });
  circuit.record([technical]);
  circuit.record([pass]);
  circuit.record([technical]);
  circuit.record([fail]);
  circuit.record([technical]);
  circuit.record([uncertain]);
  circuit.record([technical]);
  circuit.record([technical]);
  assert.equal(trips, 0);
  circuit.record([technical]);
  assert.equal(trips, 1);
});

test('zero disables the circuit and groups without new outcomes do not reset the streak', () => {
  let trips = 0;
  const disabled = createReviewCircuitBreaker(0, () => { trips++; });
  disabled.record([technical, technical, technical]);
  assert.equal(trips, 0);
  const circuit = createReviewCircuitBreaker(2, () => { trips++; });
  circuit.record([technical]);
  circuit.record([]);
  circuit.record([technical]);
  assert.equal(trips, 1);
});
