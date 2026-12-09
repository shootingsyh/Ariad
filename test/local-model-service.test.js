import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ensureLocalModelService, isValidLocalModelServiceUnit } from '../src/runtime/local-model-service.js';

const BASE = 'http://127.0.0.1:18080/v1';
const UNIT = 'openclaw-llama.service';

test('unit name validation accepts plain unit names and rejects shell-shaped input', () => {
  assert.equal(isValidLocalModelServiceUnit(UNIT), true);
  assert.equal(isValidLocalModelServiceUnit('llama.service'), true);
  assert.equal(isValidLocalModelServiceUnit('foo; rm -rf /'), false);
  assert.equal(isValidLocalModelServiceUnit('a b'), false);
  assert.equal(isValidLocalModelServiceUnit(''), false);
  assert.equal(isValidLocalModelServiceUnit(null), false);
  assert.equal(isValidLocalModelServiceUnit(undefined), false);
});

test('an already-up endpoint is left alone', async () => {
  let starts = 0;
  const result = await ensureLocalModelService({
    baseUrl: BASE, serviceUnit: UNIT,
    probe: async () => ({ reachable: true }),
    startService: async () => { starts += 1; },
  });
  assert.equal(result.status, 'already-up');
  assert.equal(starts, 0);
});

test('an endpoint that answers on a pre-start retry is left alone', async () => {
  let probes = 0;
  let startedWith = null;
  const result = await ensureLocalModelService({
    baseUrl: BASE, serviceUnit: UNIT,
    probe: async () => { probes += 1; return { reachable: probes >= 3 }; },
    startService: async unit => { startedWith = unit; },
    sleep: async () => {},
    timeoutMs: 60000, intervalMs: 1,
  });
  assert.equal(result.status, 'already-up');
  assert.equal(startedWith, null);
});

test('a down endpoint is started and awaited until reachable', async () => {
  let probes = 0;
  let startedWith = null;
  const result = await ensureLocalModelService({
    baseUrl: BASE, serviceUnit: UNIT,
    probe: async () => { probes += 1; return { reachable: probes >= 5 }; },
    startService: async unit => { startedWith = unit; },
    sleep: async () => {},
    timeoutMs: 60000, intervalMs: 1,
  });
  assert.equal(result.status, 'started');
  assert.equal(startedWith, UNIT);
});

test('an endpoint that never comes up times out without throwing', async () => {
  const result = await ensureLocalModelService({
    baseUrl: BASE, serviceUnit: UNIT,
    probe: async () => ({ reachable: false, error: 'refused' }),
    startService: async () => {},
    sleep: async () => {},
    timeoutMs: 20, intervalMs: 1,
  });
  assert.equal(result.status, 'timeout');
});

test('a start failure is reported, never thrown', async () => {
  const result = await ensureLocalModelService({
    baseUrl: BASE, serviceUnit: UNIT,
    probe: async () => ({ reachable: false, error: 'refused' }),
    startService: async () => { throw new Error('systemctl missing'); },
    sleep: async () => {},
  });
  assert.equal(result.status, 'start-failed');
  assert.match(result.reason, /systemctl missing/);
});

test('a missing or invalid unit is skipped without probing', async () => {
  let probes = 0;
  const result = await ensureLocalModelService({
    baseUrl: BASE, serviceUnit: 'bad unit!',
    probe: async () => { probes += 1; return { reachable: true }; },
    startService: async () => {},
  });
  assert.equal(result.status, 'skipped');
  assert.equal(probes, 0);
});

import { mkdtempSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  clearWindowHold,
  isWindowHoldActive,
  readWindowHold,
  startLocalModelService,
  stopLocalModelService,
  writeWindowHold,
  WINDOW_HOLD_MAX_AGE_MS,
} from '../src/runtime/local-model-service.js';

test('stop: an already-down endpoint is left alone', async () => {
  let stops = 0;
  const result = await stopLocalModelService({
    baseUrl: BASE, serviceUnit: UNIT,
    probe: async () => ({ reachable: false, error: 'refused' }),
    stopService: async () => { stops += 1; },
  });
  assert.equal(result.status, 'already-down');
  assert.equal(stops, 0);
});

test('stop: a serving endpoint is stopped and awaited until unreachable', async () => {
  let probes = 0;
  let stoppedWith = null;
  const result = await stopLocalModelService({
    baseUrl: BASE, serviceUnit: UNIT,
    probe: async () => { probes += 1; return { reachable: probes < 3 }; },
    stopService: async unit => { stoppedWith = unit; },
    sleep: async () => {},
    timeoutMs: 60000, intervalMs: 1,
  });
  assert.equal(result.status, 'stopped');
  assert.equal(stoppedWith, UNIT);
});

test('stop: an endpoint that stays up times out without throwing', async () => {
  const result = await stopLocalModelService({
    baseUrl: BASE, serviceUnit: UNIT,
    probe: async () => ({ reachable: true }),
    stopService: async () => {},
    sleep: async () => {},
    timeoutMs: 20, intervalMs: 1,
  });
  assert.equal(result.status, 'timeout');
});

test('stop: a stop failure is reported, never thrown', async () => {
  const result = await stopLocalModelService({
    baseUrl: BASE, serviceUnit: UNIT,
    probe: async () => ({ reachable: true }),
    stopService: async () => { throw new Error('systemctl missing'); },
  });
  assert.equal(result.status, 'stop-failed');
  assert.match(result.reason, /systemctl missing/);
});

test('start: an endpoint that answers on a pre-start retry is left alone', async () => {
  let probes = 0;
  let starts = 0;
  const result = await startLocalModelService({
    baseUrl: BASE, serviceUnit: UNIT,
    probe: async () => { probes += 1; return { reachable: probes >= 3 }; },
    startService: async () => { starts += 1; },
    sleep: async () => {},
    timeoutMs: 60000, intervalMs: 1,
  });
  assert.equal(result.status, 'already-up');
  assert.equal(starts, 0);
});

test('start: a down endpoint is started and awaited (window-close path)', async () => {
  let probes = 0;
  const result = await startLocalModelService({
    baseUrl: BASE, serviceUnit: UNIT,
    probe: async () => { probes += 1; return { reachable: probes >= 5 }; },
    startService: async () => {},
    sleep: async () => {},
    timeoutMs: 60000, intervalMs: 1,
  });
  assert.equal(result.status, 'started');
});

test('start: an already-up endpoint is reported without a start call', async () => {
  let starts = 0;
  const result = await startLocalModelService({
    baseUrl: BASE, serviceUnit: UNIT,
    probe: async () => ({ reachable: true }),
    startService: async () => { starts += 1; },
  });
  assert.equal(result.status, 'already-up');
  assert.equal(starts, 0);
});

test('window hold: write, read, clear round-trip', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-hold-'));
  const holdPath = join(dir, 'nested', 'hold.json');
  assert.equal(readWindowHold({ holdPath }), null);
  const payload = writeWindowHold({ holdPath, windowId: 'w-1', mediaType: 'image', now: new Date('2026-12-05T12:00:00Z') });
  assert.equal(payload.windowId, 'w-1');
  const onDisk = JSON.parse(readFileSync(holdPath, 'utf8'));
  assert.equal(onDisk.mediaType, 'image');
  assert.ok(statSync(holdPath).isFile());
  assert.deepEqual(readWindowHold({ holdPath }), payload);
  clearWindowHold({ holdPath });
  assert.equal(readWindowHold({ holdPath }), null);
  clearWindowHold({ holdPath }); // clearing twice is a no-op, not an error
});

test('window hold: freshness window is bounded by WINDOW_HOLD_MAX_AGE_MS', () => {
  const t0 = Date.parse('2026-12-05T12:00:00Z');
  const hold = { windowId: 'w-1', since: new Date(t0).toISOString() };
  assert.equal(isWindowHoldActive(hold, t0 + 1000), true);
  assert.equal(isWindowHoldActive(hold, t0 + WINDOW_HOLD_MAX_AGE_MS - 1), true);
  assert.equal(isWindowHoldActive(hold, t0 + WINDOW_HOLD_MAX_AGE_MS), false);
  assert.equal(isWindowHoldActive(null), false);
  assert.equal(isWindowHoldActive({}), false);
  assert.equal(isWindowHoldActive({ since: 'not a date' }), false);
});
