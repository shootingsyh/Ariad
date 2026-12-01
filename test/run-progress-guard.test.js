import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PiAgentSessionProvider,
  createRunProgressGuard,
  runProgressGuardLimits,
  MAX_IDENTICAL_TOOL_CALL_STREAK,
  MAX_TOOL_CALLS_PER_RUN,
} from '../src/runtime/pi-agent-session-provider.js';

// The 2026-12-01 SRPG incident: a developer session issued one identical
// bash probe of spec-export/prod.json 791 times over ~8 hours, each time
// getting the same one-word result. Compaction re-injected the same
// summary 15 times, so the loop survived compaction; only an operator
// daemon restart stopped it, and the single dispatch slot (plus every
// task queued behind it) was blocked the whole time.

test('identical call + identical result trips the loop breaker at the limit', () => {
  const guard = createRunProgressGuard();
  const input = { command: 'python3 -c "walk prod.json"' };
  for (let i = 0; i < MAX_IDENTICAL_TOOL_CALL_STREAK - 1; i++) {
    assert.equal(guard.noteToolResult('bash', input, 'done', false), null);
  }
  const trip = guard.noteToolResult('bash', input, 'done', false);
  assert.equal(trip.kind, 'ARIAD_LOOP_DETECTED');
  assert.match(trip.detail, /bash/);
  assert.equal(guard.tripped, trip);
});

test('a different result resets the streak', () => {
  const guard = createRunProgressGuard({ loopStreakLimit: 3 });
  const input = { command: 'cat status' };
  guard.noteToolResult('bash', input, 'building', false);
  guard.noteToolResult('bash', input, 'building', false);
  assert.equal(guard.noteToolResult('bash', input, 'done', false), null, 'result change resets');
  guard.noteToolResult('bash', input, 'done', false);
  const trip = guard.noteToolResult('bash', input, 'done', false);
  assert.equal(trip.kind, 'ARIAD_LOOP_DETECTED');
});

test('different arguments or an error flag reset the streak; key order does not matter', () => {
  const guard = createRunProgressGuard({ loopStreakLimit: 3 });
  guard.noteToolResult('read', { path: 'a.txt', offset: 1 }, 'x', false);
  guard.noteToolResult('read', { offset: 1, path: 'a.txt' }, 'x', false);
  assert.equal(guard.snapshot().streak, 2, 'same args in different key order keep the streak');
  guard.noteToolResult('read', { path: 'a.txt', offset: 1 }, 'x', true);
  assert.equal(guard.snapshot().streak, 1, 'error flag change resets');
  guard.noteToolResult('read', { path: 'b.txt', offset: 1 }, 'x', true);
  assert.equal(guard.snapshot().streak, 1, 'argument change resets');
  assert.equal(guard.tripped, null);
});

test('the per-run tool-call budget trips past the cap', () => {
  const guard = createRunProgressGuard({ maxToolCalls: 3 });
  assert.equal(guard.noteToolCall('read', { path: 'a' }), null);
  assert.equal(guard.noteToolCall('grep', { pattern: 'b' }), null);
  assert.equal(guard.noteToolCall('bash', { command: 'c' }), null);
  const trip = guard.noteToolCall('read', { path: 'd' });
  assert.equal(trip.kind, 'ARIAD_RUN_BUDGET_EXCEEDED');
  assert.equal(guard.snapshot().totalCalls, 4);
});

test('guard limits come from env with defaults for missing or invalid values', () => {
  assert.deepEqual(runProgressGuardLimits({}), {
    loopStreakLimit: MAX_IDENTICAL_TOOL_CALL_STREAK,
    maxToolCalls: MAX_TOOL_CALLS_PER_RUN,
  });
  assert.deepEqual(runProgressGuardLimits({ ARIAD_RUN_LOOP_STREAK: '2', ARIAD_RUN_MAX_TOOL_CALLS: '9' }), {
    loopStreakLimit: 2,
    maxToolCalls: 9,
  });
  assert.deepEqual(runProgressGuardLimits({ ARIAD_RUN_LOOP_STREAK: 'nope', ARIAD_RUN_MAX_TOOL_CALLS: '-1' }), {
    loopStreakLimit: MAX_IDENTICAL_TOOL_CALL_STREAK,
    maxToolCalls: MAX_TOOL_CALLS_PER_RUN,
  });
});

test('a run whose guard trips is aborted and fails with the loop verdict', async () => {
  process.env.ARIAD_RUN_WATCHDOG_INTERVAL_MS = '25';
  try {
    const guard = createRunProgressGuard({ loopStreakLimit: 3, maxToolCalls: 100 });
    let aborted = false;
    const provider = new PiAgentSessionProvider({
      createRunSession: async () => {
        const session = {
          messages: [],
          prompt() {
            return new Promise((resolve) => { this._resolve = resolve; });
          },
          abort() { aborted = true; this._resolve?.(); },
          dispose() {},
        };
        return { session, getTerminalResult: () => null, getRunProgressGuard: () => guard };
      },
    });
    const handle = await provider.start({
      projectId: 'P', taskId: 'T', role: 'developer', attemptId: 'P:T:1',
      sessionPolicy: 'fresh', context: { role: 'developer', roleModelRef: 'llamacpp/qwen3.8-27b' },
      prompt: 'Do the work',
    });
    // The looping tool traffic the extension hooks would report.
    for (let i = 0; i < 3; i++) guard.noteToolResult('bash', { command: 'walk' }, 'done', false);
    assert.equal(guard.tripped?.kind, 'ARIAD_LOOP_DETECTED');
    await provider.runs.get(handle.externalId).promise;
    const state = await provider.poll(handle);
    assert.equal(state.state, 'FAILED');
    assert.match(state.failure, /ARIAD_LOOP_DETECTED/);
    assert.equal(aborted, true, 'the watchdog aborted the stuck session');
    await provider.close();
  } finally {
    delete process.env.ARIAD_RUN_WATCHDOG_INTERVAL_MS;
  }
});

test('a run under the limits is untouched by the watchdog', async () => {
  process.env.ARIAD_RUN_WATCHDOG_INTERVAL_MS = '25';
  try {
    const guard = createRunProgressGuard({ loopStreakLimit: 3, maxToolCalls: 100 });
    const provider = new PiAgentSessionProvider({
      createRunSession: async () => {
        const session = {
          messages: [],
          async prompt() { this.messages.push({ role: 'assistant', stopReason: 'stop' }); },
          dispose() {},
        };
        return {
          session,
          getTerminalResult: () => ({ outcome: 'PASS', summary: 'done', keyPoints: [] }),
          getRunProgressGuard: () => guard,
        };
      },
    });
    const handle = await provider.start({
      projectId: 'P', taskId: 'T', role: 'developer', attemptId: 'P:T:1',
      sessionPolicy: 'fresh', context: { role: 'developer', roleModelRef: 'llamacpp/qwen3.8-27b' },
      prompt: 'Do the work',
    });
    guard.noteToolResult('bash', { command: 'ls' }, 'a b c', false);
    guard.noteToolResult('bash', { command: 'ls' }, 'a b c', false);
    await provider.runs.get(handle.externalId).promise;
    const state = await provider.poll(handle);
    assert.equal(state.state, 'COMPLETED');
    await provider.close();
  } finally {
    delete process.env.ARIAD_RUN_WATCHDOG_INTERVAL_MS;
  }
});
