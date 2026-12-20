import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { ExternalProvider, isExternalModelRef } from '../src/v2/external-provider.js';
import { normalizeRoleModels } from '../src/runtime/role-models.js';
import { createDefaultV2Roles } from '../src/v2/default-roles.js';
import { SQLiteV2Store } from '../src/v2/sqlite-store.js';
import { V2Scheduler } from '../src/v2/scheduler.js';
import { V2Supervisor } from '../src/v2/supervisor.js';
import { RoleRegistry } from '../src/v2/role-registry.js';
import { ProviderRegistry } from '../src/v2/provider-registry.js';
import { ResourcePool } from '../src/v2/resource-pool.js';
import { StandaloneProjectRuntime } from '../src/runtime/standalone-project-runtime.js';
import { milestoneResultTransition } from '../src/v2/milestone-result-executor.js';

const CONTRACT = {
  mediaType: 'image',
  outputs: [{ path: 'assets/hero.png', format: 'png', dimensions: { width: 512, height: 512 } }],
  inputs: [],
  consumers: ['C1'],
};

test('external ref binds only the artist role', () => {
  assert.equal(normalizeRoleModels({ artist: 'external/mumu' }).artist, 'external/mumu');
  assert.throws(() => normalizeRoleModels({ developer: 'external/mumu' }), /only artist may be bound/);
  assert.throws(() => normalizeRoleModels({ art_reviewer: 'external/mumu' }), /only artist may be bound/);
  assert.equal(isExternalModelRef('external/mumu'), true);
  assert.equal(isExternalModelRef('meta/muse-ember-1.1'), false);
});

test('external provider parks: start hands out a handle, poll stays RUNNING, cancel is a no-op', async () => {
  const provider = new ExternalProvider();
  const handle = await provider.start({ projectId: 'P', taskId: 'A1', attemptId: 'P:A1:artist:1' });
  assert.equal(handle.externalId, 'external:P:A1:artist:1');
  assert.deepEqual(await provider.poll(handle), { state: 'RUNNING' });
  assert.deepEqual(await provider.poll(handle), { state: 'RUNNING' });
  assert.deepEqual(await provider.cancel(handle), { state: 'CANCELLED' });
});

test('external artist spec routes to the external provider with no local resources', () => {
  const roles = createDefaultV2Roles({
    store: {}, workspace: tmpdir(), artPipelineEnabled: true,
    resolveRoleExecutionMetadata: role => ({ modelRef: role === 'artist' ? 'external/mumu' : 'meta/x' }),
  });
  const task = { id: 'A1', taskKind: 'ART_TASK', stage: 'artist', state: 'READY', mediaType: 'image', contract: CONTRACT, history: [] };
  const spec = roles.artist.prepare({ task });
  assert.equal(spec.provider, 'external');
  assert.deepEqual(spec.resources, []);
});

function makeRuntime(dir, roleModels) {
  return new StandaloneProjectRuntime({
    project: {
      id: 'P', workspace: dir, stateDb: join(dir, 'state.db'),
      goal: 'probe', mode: 'TAKEOVER', artPipeline: { enabled: true },
    },
    provider: { id: 'fake', start: async () => ({ externalId: 'x' }), poll: async () => ({ state: 'RUNNING' }), cancel: async () => {} },
    resolveRoleModel: role => roleModels[role] ?? null,
  });
}

test('external art dispatches flat, parks, submits, and routes to art_reviewer', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-external-'));
  const runtime = makeRuntime(dir, { artist: 'external/mumu', art_reviewer: 'meta/x' });
  try {
    runtime.store.updateProject('P', runtime.store.getProject('P').version, { deliveryEnabled: true });
    runtime.store.createTask({
      id: 'A1', projectId: 'P', taskKind: 'ART_TASK', scope: 'delivery',
      stage: 'artist', state: 'READY', dependsOn: [], mediaType: 'image', contract: CONTRACT,
      title: 'Hero art', acceptanceCriteria: ['hero matches contract'],
    });
    runtime.store.createTask({
      id: 'C1', projectId: 'P', taskKind: 'FEATURE_TASK', scope: 'delivery',
      stage: 'developer', state: 'READY', dependsOn: ['A1'],
    });

    // Queue shows it before dispatch; submit before dispatch is refused.
    let queue = runtime.externalQueue().queue;
    assert.equal(queue.length, 1);
    assert.equal(queue[0].taskId, 'A1');
    assert.equal(queue[0].state, 'READY');
    assert.deepEqual(queue[0].contract, CONTRACT);
    assert.throws(
      () => runtime.externalSubmit('A1', { summary: 'done', artifacts: ['assets/hero.png'] }),
      /not parked on the external provider/,
    );

    await runtime.scheduler.tick('P');
    let task = runtime.store.getTask('A1');
    assert.equal(task.state, 'WORKING');
    assert.equal(task.execution.provider, 'external');
    assert.deepEqual(task.execution.resources, []);

    // Supervisor poll leaves it parked, no incident, no interruption.
    const incidents = [];
    const supervisor = new V2Supervisor({
      store: runtime.store, providers: runtime.providers,
      resources: runtime.resources, incidentSink: async i => incidents.push(i),
    });
    await supervisor.audit('P');
    task = runtime.store.getTask('A1');
    assert.equal(task.state, 'WORKING');
    assert.deepEqual(incidents, []);

    // Artifact validation: outside workspace and missing file refused.
    assert.throws(
      () => runtime.externalSubmit('A1', { summary: 'done', artifacts: ['../evil.png'] }),
      /outside project workspace/,
    );
    assert.throws(
      () => runtime.externalSubmit('A1', { summary: 'done', artifacts: ['assets/hero.png'] }),
      /does not exist/,
    );

    mkdirSync(join(dir, 'assets'), { recursive: true });
    writeFileSync(join(dir, 'assets/hero.png'), 'png-bytes');
    const submitted = runtime.externalSubmit('A1', {
      summary: 'cloud-generated hero; provenance: test model, prompt v1',
      artifacts: ['assets/hero.png'],
    });
    assert.equal(submitted.state, 'RESULT_READY');
    task = runtime.store.getTask('A1');
    const result = task.history.at(-1);
    assert.equal(result.type, 'ROLE_RESULT');
    assert.equal(result.role, 'artist');
    assert.equal(result.outcome, 'PASS');
    assert.deepEqual(result.artifacts, ['assets/hero.png']);
    assert.equal(result.result.operatorSubmit, true);
    assert.equal(result.result.submittedBy, 'external/mumu');

    // Owner rule 2026-12-19: operator-submitted external art is
    // accepted directly - DONE, no art_reviewer adjudication.
    await runtime.scheduler.tick('P');
    task = runtime.store.getTask('A1');
    assert.equal(task.state, 'DONE');
    assert.equal(task.stage, 'artist');
    assert.ok(task.history.some(h => h.type === 'EXTERNAL_OPERATOR_ACCEPTED'));
    queue = runtime.externalQueue().queue;
    assert.deepEqual(queue, []);
  } finally {
    runtime.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('external artist never opens a media residency window', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-external-residency-'));
  const store = new SQLiteV2Store(join(dir, 'state.db'));
  try {
    store.createProject({ id: 'P', artPipeline: { enabled: true } });
    const roles = new RoleRegistry();
    roles.register('artist', { prepare: () => ({ provider: 'external', resources: [] }), transition: () => ({ state: 'DONE' }) });
    roles.register('developer', { prepare: () => ({ provider: 'fake', resources: ['local-llm'] }), transition: () => ({ state: 'DONE' }) });
    const providers = new ProviderRegistry();
    providers.register(new ExternalProvider());
    providers.register({ id: 'fake', start: async () => ({ externalId: 'x' }), poll: async () => ({ state: 'RUNNING' }), cancel: async () => {} });
    const calls = [];
    const residency = {
      stopService: async s => { calls.push(`stop:${s}`); return { status: 'stopped' }; },
      startService: async s => { calls.push(`start:${s}`); return { status: 'started' }; },
      writeHold: () => calls.push('hold'),
      clearHold: () => calls.push('unhold'),
    };
    const scheduler = new V2Scheduler({
      store, roles, providers,
      resources: new ResourcePool({ 'local-llm': 1, 'local-media': 1 }),
      residency, externalArt: () => true,
    });
    // Blocked consumer would normally open a window immediately.
    store.createTask({
      id: 'A1', projectId: 'P', taskKind: 'ART_TASK', scope: 'delivery',
      stage: 'artist', state: 'READY', dependsOn: [], mediaType: 'image', contract: CONTRACT,
    });
    store.createTask({
      id: 'C1', projectId: 'P', taskKind: 'FEATURE_TASK', scope: 'delivery',
      stage: 'developer', state: 'READY', dependsOn: ['A1'],
    });
    await scheduler.tick('P');
    assert.deepEqual(calls, []);
    assert.equal(store.getTask('A1').state, 'WORKING');
    assert.equal(store.getProject('P').serviceResidency ?? null, null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('non-operator artist PASS still routes to art_reviewer', () => {
  const task = { id: 'A1', taskKind: 'ART_TASK', stage: 'artist', history: [] };
  const next = milestoneResultTransition(task, { outcome: 'PASS', result: {} });
  assert.equal(next.stage, 'art_reviewer');
  assert.equal(next.state, 'READY');
  const trusted = milestoneResultTransition(task, {
    outcome: 'PASS', result: { operatorSubmit: true, submittedBy: 'external/mumu' },
  });
  assert.equal(trusted.state, 'DONE');
});
