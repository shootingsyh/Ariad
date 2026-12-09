import { execFile } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { probeLocalEndpoint } from './config-service.js';

// A systemd user unit name: no shell metacharacters, no whitespace. The
// name is only ever passed as an argv element to systemctl, never through
// a shell; the pattern is defence in depth, not the primary guard.
const UNIT_PATTERN = /^[A-Za-z0-9_.@-]+$/;

export function isValidLocalModelServiceUnit(unit) {
  return typeof unit === 'string' && unit.length >= 1 && unit.length <= 128 && UNIT_PATTERN.test(unit);
}

function systemctlService(action) {
  return unit => new Promise((resolve, reject) => {
    execFile('systemctl', ['--user', action, unit], { timeout: 30000 }, error => {
      if (error) reject(error);
      else resolve();
    });
  });
}

const defaultStartService = systemctlService('start');
const defaultStopService = systemctlService('stop');

const defaultSleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Poll the endpoint until it reaches the wanted reachability or the
// deadline passes. Returns true when the wanted state was observed.
async function waitForEndpoint({ baseUrl, probe, sleep, timeoutMs, intervalMs, wantReachable }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await probe(baseUrl).catch(() => null);
    if (Boolean(result?.reachable) === wantReachable) return true;
    if (Date.now() >= deadline) return false;
    await sleep(intervalMs);
  }
}

// Probe the endpoint a few times before concluding it is down. A busy
// llama-server (both slots mid-generation over a large KV cache) can
// take longer than one short probe timeout to answer /models; starting
// the systemd unit on that evidence alone restarts a healthy server and
// throws away its loaded model. A refused connection fails fast, so a
// genuinely down endpoint only pays the retry sleeps.
async function probeBeforeStart({ baseUrl, probe, sleep, attempts, intervalMs, timeoutMs }) {
  let last = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    last = await probe(baseUrl, { timeoutMs }).catch(() => null);
    if (last?.reachable) return last;
    if (attempt + 1 < attempts) await sleep(intervalMs);
  }
  return last;
}

/**
 * Make sure the configured local model endpoint is serving, starting its
 * systemd user service when it is not. Configured via the daemon config
 * key `localModelService` (`ariad config local-service <unit>`).
 *
 * Never throws: a local model is an optional accelerator, so a failure
 * here must not stop the daemon or any cloud-backed work. The caller is
 * expected to fire-and-forget this while the daemon starts serving.
 */
export async function ensureLocalModelService({
  baseUrl,
  serviceUnit,
  probe = probeLocalEndpoint,
  startService = defaultStartService,
  sleep = defaultSleep,
  timeoutMs = 180000,
  intervalMs = 2000,
  probeAttempts = 3,
  probeRetryIntervalMs = 3000,
  probeTimeoutMs = 10000,
  log = () => {},
} = {}) {
  if (!isValidLocalModelServiceUnit(serviceUnit)) {
    return { status: 'skipped', reason: 'no valid localModelService configured' };
  }
  try {
    const first = await probeBeforeStart({ baseUrl, probe, sleep, attempts: probeAttempts, intervalMs: probeRetryIntervalMs, timeoutMs: probeTimeoutMs });
    if (first?.reachable) return { status: 'already-up', baseUrl };
    log(`[local-model] endpoint ${baseUrl} not reachable (${first?.error ?? 'unknown error'}); starting ${serviceUnit}`);
    await startService(serviceUnit);
  } catch (error) {
    log(`[local-model] could not start ${serviceUnit}: ${error?.message ?? error}`);
    return { status: 'start-failed', reason: String(error?.message ?? error) };
  }
  const up = await waitForEndpoint({ baseUrl, probe, sleep, timeoutMs, intervalMs, wantReachable: true });
  if (up) {
    log(`[local-model] endpoint ${baseUrl} is up`);
    return { status: 'started', baseUrl };
  }
  log(`[local-model] endpoint ${baseUrl} still not reachable after ${timeoutMs}ms`);
  return { status: 'timeout', baseUrl };
}

/**
 * Start the local model service unconditionally (unless already serving)
 * and wait until the endpoint answers. This is the art-window close path:
 * unlike ensure, the caller must know whether the restart worked, because
 * local dispatch stays gated shut until it does. Never throws; the
 * returned status is the contract ('started' | 'already-up' | 'timeout' |
 * 'start-failed' | 'skipped').
 */
export async function startLocalModelService({
  baseUrl,
  serviceUnit,
  probe = probeLocalEndpoint,
  startService = defaultStartService,
  sleep = defaultSleep,
  timeoutMs = 180000,
  intervalMs = 2000,
  probeAttempts = 3,
  probeRetryIntervalMs = 3000,
  probeTimeoutMs = 10000,
  log = () => {},
} = {}) {
  if (!isValidLocalModelServiceUnit(serviceUnit)) {
    return { status: 'skipped', reason: 'no valid localModelService configured' };
  }
  try {
    const first = await probeBeforeStart({ baseUrl, probe, sleep, attempts: probeAttempts, intervalMs: probeRetryIntervalMs, timeoutMs: probeTimeoutMs });
    if (first?.reachable) return { status: 'already-up', baseUrl };
    await startService(serviceUnit);
  } catch (error) {
    log(`[local-model] could not start ${serviceUnit}: ${error?.message ?? error}`);
    return { status: 'start-failed', reason: String(error?.message ?? error) };
  }
  const up = await waitForEndpoint({ baseUrl, probe, sleep, timeoutMs, intervalMs, wantReachable: true });
  if (up) {
    log(`[local-model] endpoint ${baseUrl} is up`);
    return { status: 'started', baseUrl };
  }
  log(`[local-model] endpoint ${baseUrl} still not reachable after ${timeoutMs}ms`);
  return { status: 'timeout', baseUrl };
}

/**
 * Stop the local model service and wait until the endpoint stops
 * answering. This is the art-window open path: the GPU must actually be
 * free before a media batch starts, so 'stopped' is only reported once
 * the endpoint is observed down. Never throws; the returned status is
 * 'stopped' | 'already-down' | 'timeout' | 'stop-failed' | 'skipped'.
 */
export async function stopLocalModelService({
  baseUrl,
  serviceUnit,
  probe = probeLocalEndpoint,
  stopService = defaultStopService,
  sleep = defaultSleep,
  timeoutMs = 60000,
  intervalMs = 1000,
  log = () => {},
} = {}) {
  if (!isValidLocalModelServiceUnit(serviceUnit)) {
    return { status: 'skipped', reason: 'no valid localModelService configured' };
  }
  try {
    const first = await probe(baseUrl).catch(() => null);
    if (!first?.reachable) return { status: 'already-down', baseUrl };
    await stopService(serviceUnit);
  } catch (error) {
    log(`[local-model] could not stop ${serviceUnit}: ${error?.message ?? error}`);
    return { status: 'stop-failed', reason: String(error?.message ?? error) };
  }
  const down = await waitForEndpoint({ baseUrl, probe, sleep, timeoutMs, intervalMs, wantReachable: false });
  if (down) {
    log(`[local-model] endpoint ${baseUrl} is down`);
    return { status: 'stopped', baseUrl };
  }
  log(`[local-model] endpoint ${baseUrl} still reachable ${timeoutMs}ms after stop`);
  return { status: 'timeout', baseUrl };
}

// ---------------------------------------------------------------------
// Art-window hold marker.
//
// While an art window is open the local model service is intentionally
// down. The llama-ensure cron script would otherwise read that as a
// crash and resurrect a competing instance with its own flags, racing
// the systemd unit for the port. The window protocol therefore writes
// this marker before stopping the service and clears it after the
// restart; ensure checks the marker first and stands down while a fresh
// one exists. Freshness is the file mtime: a marker older than
// WINDOW_HOLD_MAX_AGE_MS is stale (a daemon died mid-window without
// clearing it) and no longer holds ensure back. The window protocol
// refreshes the marker as batch work completes, so a live long window
// never goes stale.
// ---------------------------------------------------------------------

export const WINDOW_HOLD_MAX_AGE_MS = 12 * 60 * 60 * 1000;

export function defaultWindowHoldPath() {
  return join(homedir(), '.cache', 'llamacpp', 'ariad-window-hold.json');
}

export function writeWindowHold({ holdPath = defaultWindowHoldPath(), windowId, mediaType = null, now = new Date() } = {}) {
  mkdirSync(dirname(holdPath), { recursive: true });
  const payload = { windowId: windowId ?? null, mediaType, since: now.toISOString() };
  writeFileSync(holdPath, JSON.stringify(payload));
  return payload;
}

export function clearWindowHold({ holdPath = defaultWindowHoldPath() } = {}) {
  rmSync(holdPath, { force: true });
}

export function readWindowHold({ holdPath = defaultWindowHoldPath() } = {}) {
  try {
    const parsed = JSON.parse(readFileSync(holdPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function isWindowHoldActive(hold, nowMs = Date.now()) {
  if (!hold?.since) return false;
  const sinceMs = Date.parse(hold.since);
  if (!Number.isFinite(sinceMs)) return false;
  const age = nowMs - sinceMs;
  return age >= 0 && age < WINDOW_HOLD_MAX_AGE_MS;
}
