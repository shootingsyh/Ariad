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

function createMockProject(prefix = 'ariad-mock-state-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const manager = new AriadProjectManager({ projectsRoot: root });
  const roleModels = Object.fromEntries(ARIAD_MODEL_ROLES.map(role => [role, 'test/runtime']));
  const project = manager.create('mock-project', {
    goal: 'Exercise Ariad state transitions.',
    roleModels,
  });

  const store = new SQLiteV2Store(project.stateDb);
  store.createProject({
    id: project.id,
    spec: project.goal,
    workspace: project.workspace,
    deliveryEnabled: true,
  });
  store.createTask({ taskKind: 'MILESTONE_TASK',
    id: 'T-mock',
    projectId: project.id,
    stage: 'developer',
    state: 'READY',
    title: 'Mock state transition task',
    intent: 'Exercise realistic lifecycle transitions.',
    acceptanceCriteria: [],
  });
  store.close();

  return { root, manager, project };
}

async function reconcileUntil(service, projectId, predicate, limit = 500) {
  const snapshots = [];
  for (let i = 0; i < limit; i += 1) {
    await service.reconcile();
    const status = service.status(projectId);
    const store = new SQLiteV2Store(status.stateDb);
    const task = store.getTask('T-mock');
    store.close();
    snapshots.push({
      projectState: status.executionState,
      desiredState: status.desiredState,
      stage: task.stage,
      state: task.state,
    });
    if (predicate({ status, task, snapshots })) return { status, task, snapshots };
    await sleep(10);
  }
  throw new Error(`condition not reached; last=${JSON.stringify(snapshots.at(-1))}`);
}

test('mock project retries business failure through developer and then succeeds', async () => {
  const { root, manager, project } = createMockProject('ariad-mock-business-');
  const roleStarts = [];
  let testerRuns = 0;

  const provider = new PydanticV2Provider(new PydanticRuntimeClient(), {
    resolveModelRef: (_projectId, role) => `test/${role}`,
    resolveModelConfig: (_modelRef, context) => {
      roleStarts.push(context.role);
      if (context.role === 'tester') {
        testerRuns += 1;
        return {
          kind: 'test',
          model: 'tester',
          outcome: testerRuns === 1 ? 'NOT_PASS' : 'PASS',
          summary: testerRuns === 1 ? 'Mock verification failed.' : 'Mock verification passed.',
        };
      }
      return {
        kind: 'test',
        result: context.role === 'test_engineer' ? { testPlan: { testCases: [{ entry: 'src/index.js', command: 'node --check src/index.js', covers: [], executionScope: ['src/index.js'] }] } } : {},
        model: context.role,
        outcome: 'PASS',
        summary: `Mock ${context.role} completed.`,
      };
    },
  });

  const service = new AriadService({ manager, provider, safetyIntervalMs: 60_000 });

  try {
    await service.ensureRunning(project.id);

    const { status, task, snapshots } = await reconcileUntil(
      service,
      project.id,
      ({ status }) => status.executionState === 'SUCCEEDED',
    );

    assert.equal(status.executionState, 'SUCCEEDED');
    assert.equal(task.state, 'DONE');
    assert.equal(task.stage, 'reviewer');

    const roleResults = task.history.filter(entry => entry.type === 'ROLE_RESULT');
    assert.deepEqual(
      roleResults.map(entry => [entry.role, entry.outcome]),
      [
        ['developer', 'PASS'],
        ['test_engineer', 'PASS'],
        ['tester', 'NOT_PASS'],
        ['developer', 'PASS'],
        ['test_engineer', 'PASS'],
        ['tester', 'PASS'],
        ['reviewer', 'PASS'],
      ],
    );
    assert.deepEqual(roleStarts, ['developer', 'test_engineer', 'tester', 'developer', 'test_engineer', 'tester', 'reviewer']);

    assert.ok(snapshots.some(s => s.stage === 'developer' && s.state === 'WORKING'));
    assert.ok(snapshots.some(s => s.stage === 'tester'));
    assert.ok(snapshots.some(s => s.stage === 'reviewer'));
  } finally {
    await service.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('mock project system block is diagnosed and the debugger requeues it', async () => {
  const { root, manager, project } = createMockProject('ariad-mock-recovery-');
  let developerRuns = 0;

  const provider = new PydanticV2Provider(new PydanticRuntimeClient(), {
    resolveModelRef: (_projectId, role) => `test/${role}`,
    resolveModelConfig: (_modelRef, context) => {
      if (context.role === 'developer') {
        developerRuns += 1;
        if (developerRuns <= 3) {
          return {
            kind: 'test',
            model: 'developer',
            scenario: 'empty-always',
          };
        }
      }
      if (context.role === 'project_debugger') {
        return {
          kind: 'test',
          model: 'project_debugger',
          outcome: 'SYSTEM_RUNTIME_FAILURE',
          summary: 'Mock runtime failure: sessions ended without submitting results.',
          result: { guidance: 'Re-run the developer with a fresh session.' },
        };
      }
      return {
        kind: 'test',
        result: context.role === 'test_engineer' ? { testPlan: { testCases: [{ entry: 'src/index.js', command: 'node --check src/index.js', covers: [], executionScope: ['src/index.js'] }] } } : {},
        model: context.role,
        outcome: 'PASS',
        summary: `Recovered ${context.role} completed.`,
      };
    },
  });

  const service = new AriadService({ manager, provider, safetyIntervalMs: 60_000 });

  try {
    await service.ensureRunning(project.id);

    // The system-blocked task no longer parks the project at FAILED:
    // the supervisor runs a debugger session on it directly and the
    // runtime-failure verdict is auto-carried back into a developer
    // work order.
    const diagnosed = await reconcileUntil(
      service,
      project.id,
      ({ task }) => task.history.some(entry => entry.type === 'DEBUGGER_ROUTE' && entry.autoCarried === true),
    );

    assert.equal(
      diagnosed.task.history.filter(entry => entry.type === 'SYSTEM_INTERRUPTION').length,
      3,
    );
    const route = diagnosed.task.history.find(entry => entry.type === 'DEBUGGER_ROUTE');
    assert.equal(route.diagnosis, 'SYSTEM_RUNTIME_FAILURE');
    assert.equal(route.route, 'developer');

    // Supervisor-managed diagnosis (2026-11-22): no diagnostic task is
    // created - the session ran on the blocked task itself, its start
    // is recorded in the task's own history, and the verdict cleared
    // the run handle when it landed.
    const diagStore = new SQLiteV2Store(project.stateDb);
    assert.equal(diagStore.getTask('debug:T-mock:1') ?? null, null);
    assert.equal(
      diagStore.listAllTasks(project.id).filter(task => task.taskKind === 'DIAGNOSTIC').length,
      0,
    );
    diagStore.close();
    assert.ok(diagnosed.task.history.some(entry => entry.type === 'SYSTEM_DIAGNOSIS_STARTED'));
    assert.equal(diagnosed.task.diagnosisRun, null);

    const recovered = await reconcileUntil(
      service,
      project.id,
      ({ status }) => status.executionState === 'SUCCEEDED',
    );

    assert.equal(recovered.task.state, 'DONE');
    assert.equal(recovered.status.executionState, 'SUCCEEDED');
    assert.equal(developerRuns, 4);
    assert.deepEqual(
      recovered.task.history
        .filter(entry => entry.type === 'ROLE_RESULT')
        .map(entry => [entry.role, entry.outcome]),
      [
        ['developer', 'PASS'],
        ['test_engineer', 'PASS'],
        ['tester', 'PASS'],
        ['reviewer', 'PASS'],
      ],
    );
  } finally {
    await service.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('pause lets in-flight role settle but prevents next role dispatch until resume', async () => {
  const { root, manager, project } = createMockProject('ariad-mock-pause-');
  let developerRuns = 0;
  const provider = new PydanticV2Provider(new PydanticRuntimeClient(), {
    resolveModelConfig: (_modelRef, context) => {
      if (context.role === 'developer' && developerRuns++ === 0) {
        return {
          kind: 'test',
          model: 'developer',
          scenario: 'long-command',
          command: 'sleep 0.3',
          timeoutSeconds: 2,
          outcome: 'PASS',
        };
      }
      return {
        kind: 'test',
        result: context.role === 'test_engineer' ? { testPlan: { testCases: [{ entry: 'src/index.js', command: 'node --check src/index.js', covers: [], executionScope: ['src/index.js'] }] } } : {},
        model: context.role,
        outcome: 'PASS',
        summary: `Mock ${context.role} completed.`,
      };
    },
  });
  const service = new AriadService({ manager, provider, safetyIntervalMs: 60_000 });

  try {
    await service.ensureRunning(project.id);
    await service.reconcile();

    let store = new SQLiteV2Store(project.stateDb);
    let task = store.getTask('T-mock');
    store.close();
    assert.equal(task.stage, 'developer');
    assert.equal(task.state, 'WORKING');

    await service.ensurePaused(project.id);

    for (let i = 0; i < 100; i += 1) {
      await service.reconcile();
      store = new SQLiteV2Store(project.stateDb);
      task = store.getTask('T-mock');
      store.close();
      if (task.state === 'RESULT_READY') break;
      await sleep(10);
    }

    assert.equal(manager.status(project.id).desiredState, 'PAUSED');
    assert.equal(task.stage, 'developer');
    assert.equal(task.state, 'RESULT_READY');

    await service.reconcile();
    store = new SQLiteV2Store(project.stateDb);
    task = store.getTask('T-mock');
    store.close();
    assert.equal(task.stage, 'developer');
    assert.equal(task.state, 'RESULT_READY');

    await service.ensureResumed(project.id);
    const recovered = await reconcileUntil(
      service,
      project.id,
      ({ status }) => status.executionState === 'SUCCEEDED',
    );
    assert.equal(recovered.task.state, 'DONE');
  } finally {
    await service.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stop cancels in-flight role and requeues task without consuming attempt', async () => {
  const { root, manager, project } = createMockProject('ariad-mock-stop-');
  const provider = new PydanticV2Provider(new PydanticRuntimeClient(), {
    resolveModelConfig: (_modelRef, context) => ({
      kind: 'test',
      model: context.role,
      scenario: context.role === 'developer' ? 'long-command' : 'tool-then-result',
      command: 'sleep 5',
      timeoutSeconds: 10,
      outcome: 'PASS',
    }),
  });
  const service = new AriadService({ manager, provider, safetyIntervalMs: 60_000 });

  try {
    await service.ensureRunning(project.id);
    await service.reconcile();

    let store = new SQLiteV2Store(project.stateDb);
    let task = store.getTask('T-mock');
    store.close();
    assert.equal(task.state, 'WORKING');

    const stopped = await service.ensureStopped(project.id);
    assert.deepEqual(stopped.cancelledTasks, ['T-mock']);
    assert.equal(manager.status(project.id).desiredState, 'STOPPED');

    store = new SQLiteV2Store(project.stateDb);
    task = store.getTask('T-mock');
    store.close();
    assert.equal(task.state, 'READY');
    const cancellation = task.history.at(-1);
    assert.equal(cancellation.type, 'SYSTEM_INTERRUPTION');
    assert.equal(cancellation.consumeAttempt, false);
    assert.equal(cancellation.cancelled, true);
  } finally {
    await service.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('decision on a diagnosis gate recovers the blocked task in-step', async () => {
  const { root, manager, project } = createMockProject('ariad-mock-gate-');
  const seed = new SQLiteV2Store(project.stateDb);
  const business = seed.getTask('T-mock');
  seed.updateTask(business.id, business.version, {
    state: 'SYSTEM_BLOCKED',
    execution: null,
    history: [...(business.history ?? []), {
      type: 'SYSTEM_DIAGNOSIS', role: 'project_debugger', blockedTaskId: 'T-mock',
      diagnosis: 'MODEL_CAPABILITY_MISMATCH', summary: 'provider unavailable',
      at: new Date().toISOString(),
    }],
  });
  seed.close();
  manager.setDesiredState(project.id, 'RUNNING');
  manager.setExecutionState(project.id, 'NEEDS_HUMAN');
  const provider = new PydanticV2Provider(new PydanticRuntimeClient());
  const service = new AriadService({ manager, provider, safetyIntervalMs: 60_000 });
  try {
    const decision = await service.submitDecision(project.id, 'Cause repaired; retry.');
    assert.equal(decision.result.taskState, 'READY');
    const store = new SQLiteV2Store(project.stateDb);
    const blocked = store.getTask('T-mock');
    store.close();
    assert.equal(blocked.state, 'READY');
    assert.equal(blocked.history.at(-1).type, 'HUMAN_DECISION');
  } finally {
    await service.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('system NEEDS_HUMAN decision closes debugger gate and resume recovers blocked task', async () => {
  const { root, manager, project } = createMockProject('ariad-mock-human-');
  const seed = new SQLiteV2Store(project.stateDb);
  let business = seed.getTask('T-mock');
  seed.updateTask(business.id, business.version, {
    state: 'SYSTEM_BLOCKED',
    execution: null,
  });
  seed.createControlFlow({
    projectId: project.id,
    flowId: 'debug-flow',
    tasks: [{
      id: 'debug:T-mock:1',
      stage: 'project_debugger',
      state: 'NEEDS_HUMAN',
      dependsOn: [],
      input: { blockedTaskId: 'T-mock' },
    }],
  });
  seed.close();
  manager.setDesiredState(project.id, 'RUNNING');
  manager.setExecutionState(project.id, 'NEEDS_HUMAN');

  const provider = new PydanticV2Provider(new PydanticRuntimeClient());
  const service = new AriadService({ manager, provider, safetyIntervalMs: 60_000 });

  try {
    const decision = await service.submitDecision(project.id, 'Runtime repair completed; resume.');
    assert.equal(decision.result.systemDiagnosis, true);
    assert.equal(decision.result.taskState, 'DONE');
    assert.equal(manager.status(project.id).executionState, 'FAILED');

    let store = new SQLiteV2Store(project.stateDb);
    let debugTask = store.getTask('debug:T-mock:1');
    let blocked = store.getTask('T-mock');
    store.close();
    assert.equal(debugTask.state, 'DONE');
    assert.equal(blocked.state, 'SYSTEM_BLOCKED');

    const resumed = await service.ensureResumed(project.id);
    assert.deepEqual(resumed.recoveredTasks, ['T-mock']);

    store = new SQLiteV2Store(project.stateDb);
    blocked = store.getTask('T-mock');
    store.close();
    assert.equal(blocked.state, 'READY');
    assert.equal(
      blocked.history.filter(entry => entry.type === 'SYSTEM_RECOVERY').length,
      1,
    );
  } finally {
    await service.stop();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
