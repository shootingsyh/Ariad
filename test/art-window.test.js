import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SQLiteV2Store } from '../src/v2/sqlite-store.js';
import { V2Scheduler } from '../src/v2/scheduler.js';
import { RoleRegistry } from '../src/v2/role-registry.js';
import { ProviderRegistry } from '../src/v2/provider-registry.js';
import { ResourcePool } from '../src/v2/resource-pool.js';
import { StandaloneProjectRuntime } from '../src/runtime/standalone-project-runtime.js';
import {
  artDemandByMedia,
  blockedArtByMedia,
  evaluateMediaSwitch,
  residencyBatchInFlight,
  residencyBatchSettled,
} from '../src/v2/service-residency.js';

// Service residency (art pipeline design v2, step 4): the GPU is
// shared by two resident services - llamacpp ('local-llm') and the
// media stack ('local-media'). Media work is grouped into residency
// batches because switching services is expensive.

const HOUR = 60 * 60 * 1000;

function artTask(id, mediaType = 'image', extra = {}) {
  return {
    id, taskKind: 'ART_TASK', state: 'READY', stage: 'artist', mediaType,
    createdAt: new Date().toISOString(), dependsOn: [], scope: 'delivery', ...extra,
  };
}

test('demand groups pending artist-stage ART_TASKs by media type only', () => {
  const demand = artDemandByMedia([
    artTask('a1', 'image'),
    artTask('a2', 'image'),
    artTask('v1', 'video'),
    artTask('a3', 'image', { stage: 'art_reviewer' }),
    artTask('a4', 'image', { state: 'WORKING' }),
    { id: 'f1', taskKind: 'FEATURE_TASK', state: 'READY', stage: 'developer' },
  ]);
  assert.deepEqual([...demand.keys()].sort(), ['image', 'video']);
  assert.deepEqual(demand.get('image').map(t => t.id), ['a1', 'a2']);
  assert.deepEqual(demand.get('video').map(t => t.id), ['v1']);
});

test('blocked consumer: only consumers whose unmet deps are all art count', () => {
  const tasks = [
    artTask('a1'),
    { id: 'c1', taskKind: 'FEATURE_TASK', state: 'READY', stage: 'developer', dependsOn: ['a1'], scope: 'delivery' },
    { id: 'c2', taskKind: 'FEATURE_TASK', state: 'READY', stage: 'developer', dependsOn: ['a1', 'f9'], scope: 'delivery' },
    { id: 'f9', taskKind: 'FEATURE_TASK', state: 'READY', stage: 'developer', dependsOn: [], scope: 'delivery' },
    artTask('a2', 'image', { state: 'DONE' }),
    { id: 'c3', taskKind: 'FEATURE_TASK', state: 'READY', stage: 'developer', dependsOn: ['a2'], scope: 'delivery' },
  ];
  const blocked = blockedArtByMedia(tasks);
  assert.deepEqual([...blocked.get('image') ?? []], ['a1']);
});

test('switch triggers: blocked fires at once, accumulation at batch size, wait at max age', () => {
  const now = Date.now();
  const withConsumer = [
    artTask('a1'),
    { id: 'c1', taskKind: 'FEATURE_TASK', state: 'READY', stage: 'developer', dependsOn: ['a1'], scope: 'delivery' },
  ];
  assert.equal(evaluateMediaSwitch({ tasks: withConsumer, nowMs: now }).reason, 'blocked-consumer');

  const ten = Array.from({ length: 10 }, (_, i) => artTask(`a${i}`));
  const localWork = { id: 'f1', taskKind: 'FEATURE_TASK', state: 'READY', stage: 'developer', dependsOn: [], scope: 'delivery' };
  assert.equal(evaluateMediaSwitch({ tasks: [...ten, localWork], nowMs: now }).reason, 'accumulation');
  assert.equal(evaluateMediaSwitch({ tasks: [...ten.slice(0, 9), localWork], nowMs: now }), null);

  const old = artTask('a1', 'image', { createdAt: new Date(now - 25 * HOUR).toISOString() });
  assert.equal(evaluateMediaSwitch({ tasks: [old, localWork], nowMs: now }).reason, 'waited-too-long');
});

test('idle trigger: pending art runs when nothing local is waiting, never into a local gap', () => {
  const now = Date.now();
  assert.equal(evaluateMediaSwitch({ tasks: [artTask('a1')], nowMs: now }).reason, 'idle-machine');
  const localWork = { id: 'f1', taskKind: 'FEATURE_TASK', state: 'READY', stage: 'developer', dependsOn: [], scope: 'delivery' };
  assert.equal(evaluateMediaSwitch({ tasks: [artTask('a1'), localWork], nowMs: now }), null);
});

test('batch settlement: done or routed-out settles, in-flight does not', () => {
  const residency = { batchTaskIds: ['a1', 'a2'] };
  const done = [artTask('a1', 'image', { state: 'DONE' }), artTask('a2', 'image', { state: 'NEEDS_HUMAN' })];
  assert.equal(residencyBatchSettled(done, residency), true);
  assert.equal(residencyBatchInFlight(done, residency), false);
  const flying = [artTask('a1', 'image', { state: 'DONE' }), artTask('a2', 'image', { state: 'WORKING' })];
  assert.equal(residencyBatchSettled(flying, residency), false);
  assert.equal(residencyBatchInFlight(flying, residency), true);
});

// ---------------------------------------------------------------------
// Scheduler integration, with fake residency ops.

function makeWorld({ withResidency = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-art-window-'));
  const store = new SQLiteV2Store(join(dir, 'state.db'));
  store.createProject({ id: 'P', artPipeline: { enabled: true } });
  const roles = new RoleRegistry();
  roles.register('developer', { prepare: () => ({ provider: 'fake', resources: ['local-llm'] }), transition: () => ({ state: 'DONE' }) });
  roles.register('artist', { prepare: () => ({ provider: 'fake', resources: ['local-media'] }), transition: () => ({ state: 'DONE' }) });
  roles.register('art_reviewer', { prepare: () => ({ provider: 'fake', resources: [] }), transition: () => ({ state: 'DONE' }) });
  const providers = new ProviderRegistry();
  providers.register({
    id: 'fake',
    async start() { return { externalId: 'x' }; },
    async poll() { return { state: 'RUNNING' }; },
    async cancel() {},
  });
  const resources = new ResourcePool({ 'local-llm': 1, 'local-media': 1 });
  const calls = [];
  const residency = withResidency
    ? {
        stopService: async service => { calls.push(`stop:${service}`); return { status: 'stopped' }; },
        startService: async service => { calls.push(`start:${service}`); return { status: 'started' }; },
        writeHold: () => { calls.push('hold'); },
        clearHold: () => { calls.push('unhold'); },
      }
    : null;
  const scheduler = new V2Scheduler({ store, roles, providers, resources, residency });
  return { dir, store, scheduler, calls };
}

function addArt(store, id = 'A1') {
  store.createTask({
    id, projectId: 'P', taskKind: 'ART_TASK', scope: 'delivery',
    stage: 'artist', state: 'READY', dependsOn: [], mediaType: 'image',
    contract: { outputs: [{ path: 'assets/a.png', format: 'png' }], consumers: ['C1'] },
  });
}

function addConsumer(store) {
  store.createTask({
    id: 'C1', projectId: 'P', taskKind: 'FEATURE_TASK', scope: 'delivery',
    stage: 'developer', state: 'READY', dependsOn: ['A1'],
  });
}

test('window lifecycle: blocked consumer opens a window, batch runs gated, settle restarts llama and unblocks the consumer', async () => {
  const { dir, store, scheduler, calls } = makeWorld();
  try {
    addArt(store);
    addConsumer(store);
    await scheduler.tick('P');
    assert.deepEqual(calls.filter(c => c.startsWith('stop')), ['stop:llama']);
    assert.equal(store.getTask('A1').state, 'WORKING');
    assert.equal(store.getTask('C1').state, 'READY'); // gated: local service not resident
    assert.equal(store.getProject('P').serviceResidency?.service, 'media');

    const a1 = store.getTask('A1');
    store.updateTask('A1', a1.version, { state: 'DONE', execution: null });
    await scheduler.tick('P');
    assert.deepEqual(calls.filter(c => c.startsWith('start')), ['start:llama']);
    assert.equal(store.getProject('P').serviceResidency, null);
    assert.equal(store.getTask('C1').state, 'WORKING'); // consumer unblocked after the window
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('no switch while local work is waiting: the art task simply stays gated', async () => {
  const { dir, store, scheduler, calls } = makeWorld();
  try {
    addArt(store);
    store.createTask({
      id: 'L1', projectId: 'P', taskKind: 'FEATURE_TASK', scope: 'delivery',
      stage: 'developer', state: 'READY', dependsOn: [],
    });
    await scheduler.tick('P');
    assert.deepEqual(calls.filter(c => c.startsWith('stop')), []);
    assert.equal(store.getTask('L1').state, 'WORKING');
    assert.equal(store.getTask('A1').state, 'READY');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('dormant without residency ops: art dispatches flat, no gate', async () => {
  const { dir, store, scheduler } = makeWorld({ withResidency: false });
  try {
    addArt(store);
    await scheduler.tick('P');
    assert.equal(store.getTask('A1').state, 'WORKING');
    assert.equal(store.getProject('P').serviceResidency ?? null, null);
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

// Regression (2026-12-06): set-art-pipeline writes only the manifest
// (project.json), but the scheduler reads the project from the store -
// the flag never reached the store, so the residency gate saw
// artPipeline as undefined and the media window could never open.
// The runtime must sync the manifest flag into the store record at
// construction (project start).
test('runtime construction syncs the manifest artPipeline flag into the store project record', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-art-flag-'));
  try {
    const runtime = new StandaloneProjectRuntime({
      project: {
        id: 'flag-probe', workspace: dir, stateDb: join(dir, 'state.db'),
        goal: 'probe', mode: 'TAKEOVER', versionedTree: true,
        artPipeline: { enabled: true },
      },
      provider: { id: 'fake', start: async () => {}, poll: async () => null, cancel: async () => {} },
      resolveRoleModel: () => null,
    });
    try {
      assert.equal(runtime.store.getProject('flag-probe').artPipeline?.enabled, true);
    } finally {
      runtime.close();
    }
    const disabled = new StandaloneProjectRuntime({
      project: {
        id: 'flag-probe-off', workspace: dir, stateDb: join(dir, 'state-off.db'),
        goal: 'probe', mode: 'TAKEOVER', versionedTree: true,
        artPipeline: { enabled: false },
      },
      provider: { id: 'fake', start: async () => {}, poll: async () => null, cancel: async () => {} },
      resolveRoleModel: () => null,
    });
    try {
      assert.equal(disabled.store.getProject('flag-probe-off').artPipeline?.enabled, false);
    } finally {
      disabled.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('batch settlement: a member parked in WAITING_REPLAN settles the batch', () => {
  const residency = { batchTaskIds: ['a1', 'a2'] };
  const parked = [artTask('a1', 'image', { state: 'DONE' }), artTask('a2', 'image', { state: 'WAITING_REPLAN' })];
  assert.equal(residencyBatchSettled(parked, residency), true);
  assert.equal(residencyBatchInFlight(parked, residency), false);
  const stillFlying = [artTask('a1', 'image', { state: 'WORKING' }), artTask('a2', 'image', { state: 'WAITING_REPLAN' })];
  assert.equal(residencyBatchSettled(stillFlying, residency), false);
});

// Regression (SRPG, 2026-12-08): an image window whose batch held a
// task parked in WAITING_REPLAN could never settle - the parked
// task's prerequisites were local tasks the open window itself was
// gating - so the window held the GPU and the whole local queue
// stalled for over a day. A parked member must release the window;
// the replan path keeps owning the parked task itself.
test('window with a parked (WAITING_REPLAN) batch member closes and unblocks local work', async () => {
  const { dir, store, scheduler, calls } = makeWorld();
  try {
    store.createTask({
      id: 'A1', projectId: 'P', taskKind: 'ART_TASK', scope: 'delivery',
      stage: 'artist', state: 'WAITING_REPLAN', dependsOn: [], mediaType: 'image',
      contract: { outputs: [{ path: 'assets/a.png', format: 'png' }], consumers: [] },
    });
    store.createTask({
      id: 'L1', projectId: 'P', taskKind: 'FEATURE_TASK', scope: 'delivery',
      stage: 'developer', state: 'READY', dependsOn: [],
    });
    const project = store.getProject('P');
    store.updateProject('P', project.version, {
      serviceResidency: {
        service: 'media', mediaType: 'image', batchTaskIds: ['A1'],
        reason: 'blocked-consumer', openedAt: new Date().toISOString(),
      },
    });
    await scheduler.tick('P');
    assert.deepEqual(calls.filter(c => c.startsWith('start')), ['start:llama']);
    assert.equal(store.getProject('P').serviceResidency ?? null, null);
    assert.equal(store.getTask('L1').state, 'WORKING');
    assert.equal(store.getTask('A1').state, 'WAITING_REPLAN');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('batch settlement with a runnability oracle: unrunnable members release, runnable hold', () => {
  const residency = { batchTaskIds: ['a1', 'a2'] };
  const tasks = [artTask('a1'), artTask('a2')];
  assert.equal(residencyBatchSettled(tasks, residency), false);
  assert.equal(residencyBatchSettled(tasks, residency, { isRunnable: () => false }), true);
  assert.equal(residencyBatchSettled(tasks, residency, { isRunnable: task => task.id === 'a1' }), false);
});

// Regression (SRPG, 2026-12-08, second half of the same stall): the
// batch also held two artist tasks whose only prerequisite was a
// local developer task the open window was gating. They were READY
// but could never run inside the window, so the window had to close
// for their prerequisite - not for them.
test('window closes when batch members are READY but unrunnable behind gated local work', async () => {
  const { dir, store, scheduler, calls } = makeWorld();
  try {
    store.createTask({
      id: 'L0', projectId: 'P', taskKind: 'FEATURE_TASK', scope: 'delivery',
      stage: 'developer', state: 'READY', dependsOn: [],
    });
    store.createTask({
      id: 'A2', projectId: 'P', taskKind: 'ART_TASK', scope: 'delivery',
      stage: 'artist', state: 'READY', dependsOn: ['L0'], mediaType: 'image',
      contract: { outputs: [{ path: 'assets/a2.png', format: 'png' }], consumers: [] },
    });
    const project = store.getProject('P');
    store.updateProject('P', project.version, {
      serviceResidency: {
        service: 'media', mediaType: 'image', batchTaskIds: ['A2'],
        reason: 'blocked-consumer', openedAt: new Date().toISOString(),
      },
    });
    await scheduler.tick('P');
    assert.deepEqual(calls.filter(c => c.startsWith('start')), ['start:llama']);
    assert.equal(store.getProject('P').serviceResidency ?? null, null);
    assert.equal(store.getTask('L0').state, 'WORKING');
    assert.equal(store.getTask('A2').state, 'READY');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});
