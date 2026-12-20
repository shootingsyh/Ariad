import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AriadService } from '../src/runtime/ariad-service.js';
import { AriadProjectManager } from '../src/runtime/project-manager.js';
import { ARIAD_MODEL_ROLES } from '../src/runtime/role-models.js';
import { PydanticRuntimeClient, PydanticV2Provider } from './helpers/pydantic-v2-provider.js';
import { SQLiteV2Store } from '../src/v2/sqlite-store.js';

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('fresh NEW project start enqueues REQUIREMENTS_AUTHORING once (requirements before features) without delivery tasks', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ariad-bootstrap-start-'));
  const manager = new AriadProjectManager({ projectsRoot: root });
  const project = manager.create('fresh-project', {
    goal: 'Build an accessible task tracker',
    roleModels: Object.fromEntries(ARIAD_MODEL_ROLES.map(role => [role, 'test/runtime'])),
  });
  const provider = new PydanticV2Provider(new PydanticRuntimeClient(), {
    resolveModelConfig: () => ({ kind: 'test', model: 'noop', result: {} }),
  });
  const service = new AriadService({ manager, provider });
  try {
    await service.ensureRunning(project.id);
    await service.ensureRunning(project.id);
    const store = service.runtimeFor(manager.status(project.id)).store;
    const requests = store.listPlanningRequests(project.id);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].request.purpose, 'REQUIREMENTS_AUTHORING');
    assert.equal(requests[0].request.instruction, project.goal);
    assert.equal(store.getProject(project.id).deliveryEnabled, false);
    assert.deepEqual(store.listTasksByScope(project.id, 'delivery'), []);
  } finally {
    await service.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AriadService owns reconcile and pause/resume without OpenClaw', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ariad-core-service-'));
  const manager = new AriadProjectManager({ projectsRoot: root });
  const roleModels = Object.fromEntries(ARIAD_MODEL_ROLES.map(role => [role, 'test/runtime']));
  const project = manager.create('service-project', {
    goal: 'Exercise Ariad-owned reconcile.',
    roleModels,
  });

  const seed = new SQLiteV2Store(project.stateDb);
  seed.createProject({
    id: project.id,
    spec: project.goal,
    workspace: project.workspace,
    deliveryEnabled: true,
  });
  seed.createTask({ taskKind: 'MILESTONE_TASK',
    id: 'T-service',
    projectId: project.id,
    stage: 'developer',
    state: 'READY',
    title: 'Exercise service reconcile',
    intent: 'Complete through the default role pipeline.',
    acceptanceCriteria: [],
  });
  seed.close();

  const provider = new PydanticV2Provider(new PydanticRuntimeClient(), { resolveModelConfig: (_model, context) => ({ kind: 'test', model: context.role, result: context.role === 'test_engineer' ? { testPlan: { testCases: [{ entry: 'src/index.js', command: 'node --check src/index.js', covers: [], executionScope: ['src/index.js'] }] } } : {} }) });
  const serviceErrors = [];
  const service = new AriadService({
    logger: { error: message => serviceErrors.push(String(message)) },
    manager,
    provider,
    safetyIntervalMs: 60_000,
  });

  try {
    await service.start();
    await service.ensureRunning(project.id);
    await service.ensurePaused(project.id);
    await service.reconcile();

    let taskStore = new SQLiteV2Store(project.stateDb);
    let task = taskStore.getTask('T-service');
    taskStore.close();
    assert.equal(task.state, 'READY');
    assert.equal(manager.status(project.id).desiredState, 'PAUSED');

    await service.ensureResumed(project.id);
    for (let i = 0; i < 300; i += 1) {
      await service.reconcile();
      const status = service.status(project.id);
      if (status.executionState === 'SUCCEEDED') break;
      await sleep(10);
    }

    const status = service.status(project.id);
    assert.equal(status.executionState, 'SUCCEEDED', JSON.stringify({ serviceErrors, status, task: service.runtimeFor(manager.status(project.id)).store.getTask('T-service')?.state }));
    assert.equal(status.runtime, 'standalone');

    taskStore = new SQLiteV2Store(project.stateDb);
    task = taskStore.getTask('T-service');
    taskStore.close();
    assert.equal(task.state, 'DONE');
    assert.deepEqual(
      task.history.filter(entry => entry.type === 'ROLE_RESULT').map(entry => entry.role),
      ['developer', 'reviewer'],
    );
  } finally {
    await service.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('iterated DB-first project start enqueues requirements authoring even in TAKEOVER mode', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ariad-iter-start-'));
  const manager = new AriadProjectManager({ projectsRoot: root });
  const project = manager.create('iterated-project', {
    goal: 'Evolve the existing tool to its next version',
    mode: 'TAKEOVER',
    roleModels: Object.fromEntries(ARIAD_MODEL_ROLES.map(role => [role, 'test/runtime'])),
  });
  const provider = new PydanticV2Provider(new PydanticRuntimeClient(), {
    resolveModelConfig: () => ({ kind: 'test', model: 'noop', result: {} }),
  });
  const service = new AriadService({ manager, provider });
  try {
    const store = service.runtimeFor(manager.status(project.id)).store;
    store.updateProject(project.id, store.getProject(project.id).version, { versionedTree: true });
    await service.ensureRunning(project.id);
    await service.ensureRunning(project.id);
    const requests = store.listPlanningRequests(project.id);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].request.purpose, 'REQUIREMENTS_AUTHORING');
    assert.equal(requests[0].context.iteration, true);
  } finally {
    await service.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readGeneration isolates a project whose state DB is unreadable', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ariad-readgen-isolation-'));
  const goodDb = path.join(root, 'good.db');
  const badDb = path.join(root, 'bad.db');
  fs.writeFileSync(badDb, 'this is not a sqlite database');
  const warnings = [];
  const manager = {
    list: () => [
      { id: 'bad-project', stateDb: badDb },
      { id: 'good-project', stateDb: goodDb },
    ],
  };
  const service = new AriadService({
    manager,
    provider: { id: 'test-provider' },
    logger: { warn: message => warnings.push(message), error: () => {} },
  });
  try {
    // The bad project is listed first: before the isolation fix its throw
    // aborted the summed read and ReconcileTrigger never ran reconcile()
    // for ANY project (2026-11-01 daemon freeze).
    const generation = service.readGeneration();
    assert.equal(typeof generation, 'number');
    assert.ok(warnings.some(message => message.includes('bad-project')));
    // A second pass keeps isolating instead of caching the failure.
    assert.equal(service.readGeneration(), generation);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
