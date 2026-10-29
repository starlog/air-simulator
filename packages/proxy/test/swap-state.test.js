// Swapping state (§X7): swap.begin / swap.end control handlers, heartbeat field and deps.swapping.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createControlHandlers, heartbeatState, liveRef } from '../src/main.js';

function make(plan = { revision: 3 }) {
  const state = { plan, swapping: false };
  const planClient = { get: async () => state.plan };
  const handlers = createControlHandlers({
    cfg: {}, ips: {}, state, planClient, ingest: {}, metrics: {}, shutdown: () => {},
  });
  return { state, handlers };
}

test('swap.begin / swap.end toggle state.swapping', async () => {
  const { state, handlers } = make();
  assert.equal((await handlers['swap.begin']({ type: 'swap.begin' })).ok, true);
  assert.equal(state.swapping, true);
  await handlers['swap.end']({ type: 'swap.end' });
  assert.equal(state.swapping, false);
});

test('heartbeat state contains swapping', async () => {
  const { state, handlers } = make();
  assert.deepEqual(heartbeatState(state), { planRevision: 3, swapping: false });
  await handlers['swap.begin']({});
  assert.equal(heartbeatState(state).swapping, true);
});

test('deps.swapping liveRef reflects the flag', async () => {
  const { state, handlers } = make();
  const swapping = liveRef(() => state.swapping === true);
  assert.equal(swapping(), false);
  await handlers['swap.begin']({});
  assert.equal(swapping(), true);
  await handlers['swap.end']({});
  assert.equal(swapping(), false);
});

test('plan.updated after swap.end clears a re-set flag', async () => {
  const { state, handlers } = make();
  await handlers['swap.begin']({});
  await handlers['swap.end']({});
  state.swapping = true; // stale state
  await handlers['plan.updated']({});
  assert.equal(state.swapping, false);
});
