const test = require('node:test');
const assert = require('node:assert/strict');
const { DEFAULT_STATE } = require('../server/config');
const { createTimer } = require('../server/timer');
const { handleEvent } = require('../server/twitch');

function cheer(bits, config, remainingMs = 0) {
  const state = structuredClone(DEFAULT_STATE);
  Object.assign(state.config, config);
  state.timer.remainingMs = remainingMs;
  const timer = createTimer(state, { emit() {} });
  handleEvent(state, timer, 'channel.cheer', { bits, user_name: 'Viewer' });
  return state;
}

test('96 bits at 100 bits/min adds 57.6 seconds regardless of target progress', () => {
  for (const targetTimeMs of [null, 3_600_000]) {
    for (const remainingMs of [0, 1_800_000, 5_400_000]) {
      const state = cheer(96, { bitsPerMinute: 100, targetTimeMs }, remainingMs);
      assert.equal(state.timer.remainingMs, remainingMs + 57_600);
      assert.equal(state.eventLog.length, 1);
      assert.equal(state.eventLog[0].ms, 57_600);
      assert.equal(state.eventLog[0].detail, 'Viewer cheered 96 bits');
    }
  }
});

test('cheers use the configured rate even for a single bit', () => {
  assert.equal(cheer(100, { bitsPerMinute: 100 }).timer.remainingMs, 60_000);
  assert.equal(cheer(1, { bitsPerMinute: 250 }).timer.remainingMs, 240);
});

test('a Twitch retry is ignored while identical cheers with distinct IDs count', () => {
  const state = structuredClone(DEFAULT_STATE);
  const timer = createTimer(state, { emit() {} });
  const event = { bits: 96, user_name: 'Viewer' };
  for (const id of ['first', 'first', 'second']) {
    handleEvent(state, timer, 'channel.cheer', event, id);
  }
  assert.deepEqual(state.eventLog.map(entry => entry.ms), [57_600, 57_600]);
  assert.equal(state.timer.remainingMs, 115_200);
});

test('an invalid bit count or rate cannot add time', () => {
  assert.equal(cheer(0, { bitsPerMinute: 100 }).eventLog.length, 0);
  assert.equal(cheer(96, { bitsPerMinute: 0 }).eventLog.length, 0);
  assert.equal(cheer(Infinity, { bitsPerMinute: 100 }).eventLog.length, 0);
});

test('the hard cap still limits and blocks cheer credits', () => {
  const config = { bitsPerMinute: 100, hardCapMs: 60_000 };
  const state = cheer(96, config, 50_000);
  assert.equal(state.timer.remainingMs, 60_000);
  assert.equal(state.eventLog[0].ms, 10_000);
  assert.equal(cheer(96, config, 60_000).eventLog.length, 0);
});
