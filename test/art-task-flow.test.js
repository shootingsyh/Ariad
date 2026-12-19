import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  TASK_KINDS, DELIVERY_KINDS, isArtTask, isDeliveryKind, scopeOfTask, controlTaskPolicyFailure,
} from '../src/v2/control-task-policy.js';
import { roleExecutorBinding } from '../src/v2/role-executor-binding.js';
import { executorTransitionFromResult } from '../src/v2/role-executor-transition.js';
import { milestoneResultTransition } from '../src/v2/milestone-result-executor.js';
import { RoleResultDispatcher } from '../src/v2/role-result-dispatcher.js';
import { createDefaultV2Roles } from '../src/v2/default-roles.js';
import { artSpecForTask } from '../src/v2/art-capabilities.js';
import { normalizeRoleModels, requireCompleteRoleModels, requiredModelRoles } from '../src/runtime/role-models.js';
import { mcpServersAllowedFor } from '../src/runtime/pi-agent-session-provider.js';
import { VersionedStore } from '../src/v2/versioned-store.js';

const CONTRACT = {
  mediaType: 'image',
  outputs: [{
    path: 'assets/hero.png', format: 'png',
    dimensions: { width: 512, height: 512 },
    styleReferences: ['brief.md'],
    acceptancePoints: ['opaque background'],
  }],
  inputs: [],
  consumers: ['T-consumer'],
};

function artTask(extra = {}) {
  return {
    id: 'A1', projectId: 'P', version: 1, taskKind: 'ART_TASK',
    stage: 'artist', state: 'READY', mediaType: 'image', contract: CONTRACT,
    history: [], ...extra,
  };
}

function roleResult(role, outcome, extra = {}) {
  return { type: 'ROLE_RESULT', role, outcome, ...extra };
}

test('ART_TASK is a delivery kind with delivery scope and no control-policy failure', () => {
  assert.ok(DELIVERY_KINDS.includes(TASK_KINDS.ART_TASK));
  assert.equal(isDeliveryKind(TASK_KINDS.ART_TASK), true);
  assert.equal(isArtTask(artTask()), true);
  assert.equal(isArtTask({ taskKind: 'FEATURE_TASK' }), false);
  assert.equal(scopeOfTask(artTask()), 'delivery');
  assert.equal(controlTaskPolicyFailure(artTask()), null);
});

test('spec validation accepts an ART_TASK and retains its contract', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ariad-art-task-'));
  try {
    const vs = new VersionedStore(path.join(dir, 'state.db'));
    vs.initProject('art-proj');
    const draft = vs.createDraft({ createdBy: 'tl' });
    vs.applyTreeOps([
      { op: 'upsertContract', contract: { id: 'media', nodeType: 'feature', behavior: ['Media assets exist.'], exportedInterfaces: ['art:A1:hero'] } },
      { op: 'upsertTask', task: { id: 'ROOT', taskKind: 'MILESTONE_TASK', title: 'Root', intent: 'Finish', acceptanceCriteria: ['done'], testStrategy: 'review' } },
      { op: 'upsertTask', task: { id: 'A1', taskKind: 'ART_TASK', featureId: 'media', title: 'Hero art', intent: 'Produce hero', parentId: 'ROOT', dependsOn: [], acceptanceCriteria: ['hero matches contract'], mediaType: 'image', contract: CONTRACT, interfaceIds: ['art:A1:hero'] } },
      { op: 'upsertTask', task: { id: 'T-consumer', taskKind: 'FEATURE_TASK', featureId: 'media', title: 'Integrate hero', intent: 'Integrate', parentId: 'ROOT', dependsOn: ['A1'], acceptanceCriteria: ['hero on screen'], testStrategy: 'screenshot review' } },
    ]);
    assert.deepEqual(vs.validateVersion(draft.version), []);
    const spec = vs.listSpecTasks(draft.version).find(task => task.id === 'A1');
    assert.equal(spec.taskKind, 'ART_TASK');
    assert.equal(spec.mediaType, 'image');
    assert.deepEqual(spec.contract, CONTRACT);
    vs.close();
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('art executor binding and signal transitions', () => {
  assert.equal(roleExecutorBinding(artTask()).machine.id, 'art-executor');
  assert.equal(roleExecutorBinding(artTask()).state, 'ARTIST');
  assert.equal(roleExecutorBinding(artTask({ stage: 'art_reviewer' })).state, 'ART_REVIEW');
  const pass = executorTransitionFromResult(artTask(), 'PASS');
  assert.deepEqual(pass.patch, { state: 'READY', stage: 'art_reviewer' });
  const reviewed = executorTransitionFromResult(artTask({ stage: 'art_reviewer' }), 'PASS');
  assert.deepEqual(reviewed.patch, { state: 'DONE' });
  const retry = executorTransitionFromResult(artTask({ stage: 'art_reviewer' }), 'RETRY');
  assert.deepEqual(retry.patch, { state: 'READY', stage: 'artist' });
  const repaired = executorTransitionFromResult(artTask({ stage: 'project_debugger' }), 'REPAIRED');
  assert.deepEqual(repaired.patch, { state: 'READY', stage: 'artist' });
  const human = executorTransitionFromResult(artTask({ stage: 'project_debugger' }), 'NEEDS_HUMAN');
  assert.deepEqual(human.patch, { state: 'NEEDS_HUMAN' });
});

test('milestone executor routes ART_TASK artist and art_reviewer results', () => {
  const pass = milestoneResultTransition(artTask(), roleResult('artist', 'PASS'));
  assert.deepEqual(pass, { state: 'READY', stage: 'art_reviewer' });

  const failed = milestoneResultTransition(artTask(), roleResult('artist', 'NOT_PASS', { summary: 'no tool' }));
  assert.equal(failed.state, 'READY');
  assert.equal(failed.stage, 'project_debugger');
  assert.equal(failed.transitionHistory.type, 'ARTIST_REPAIR_FAILED');

  const capability = milestoneResultTransition(artTask(), roleResult('artist', 'NEEDS_CAPABILITY', {
    summary: 'no video tool', result: { missingCapabilities: ['video.create'], recommendations: [] },
  }));
  assert.equal(capability.transitionHistory.type, 'CAPABILITY_REQUIRED');
  assert.deepEqual(capability.transitionHistory.missingCapabilities, ['video.create']);

  const reviewed = milestoneResultTransition(artTask({ stage: 'art_reviewer' }), roleResult('art_reviewer', 'PASS'));
  assert.deepEqual(reviewed, { state: 'DONE' });

  const rejected = milestoneResultTransition(artTask({ stage: 'art_reviewer' }), roleResult('art_reviewer', 'NOT_PASS'));
  assert.deepEqual(rejected, { state: 'READY', stage: 'artist' });

  const thriceRejected = artTask({
    stage: 'art_reviewer',
    history: [
      roleResult('art_reviewer', 'NOT_PASS'), roleResult('artist', 'PASS'),
      roleResult('art_reviewer', 'NOT_PASS'), roleResult('artist', 'PASS'),
      roleResult('art_reviewer', 'NOT_PASS'),
    ],
  });
  const escalated = milestoneResultTransition(thriceRejected, roleResult('art_reviewer', 'NOT_PASS'));
  assert.deepEqual(escalated, { state: 'READY', stage: 'project_debugger' });
});

test('art_reviewer CONTRACT_DEFECT parks the task for a contract replan', () => {
  const next = milestoneResultTransition(
    artTask({ stage: 'art_reviewer' }),
    roleResult('art_reviewer', 'CONTRACT_DEFECT', { summary: 'no dimensions', result: { missing: ['dimensions'] } }),
  );
  assert.equal(next.state, 'WAITING_REPLAN');
  assert.equal(next.stage, 'artist');
  assert.equal(next.planningRequest.request.purpose, 'REPLAN_TASK');
  assert.equal(next.planningRequest.request.taskId, 'A1');
  assert.deepEqual(next.planningRequest.request.diagnosis, { missing: ['dimensions'] });
  assert.equal(next.transitionHistory.type, 'ART_CONTRACT_DEFECT');
});

test('ART_TASK debugger routes return to the artist, never the developer', () => {
  const guided = milestoneResultTransition(
    artTask({ stage: 'project_debugger' }),
    roleResult('project_debugger', 'RETRY_WITH_GUIDANCE', { result: { guidance: 'redo the palette' } }),
  );
  assert.equal(guided.state, 'READY');
  assert.equal(guided.transitionHistory.route, 'artist');

  const tooLarge = milestoneResultTransition(
    artTask({ stage: 'project_debugger' }),
    roleResult('project_debugger', 'TASK_TOO_LARGE', { result: { guidance: 'split it' } }),
  );
  assert.equal(tooLarge.state, 'WAITING_REPLAN');
  assert.equal(tooLarge.stage, 'artist');
  assert.equal(tooLarge.planningRequest.request.purpose, 'REPLAN_TASK');
});

test('ordinary tasks keep the role-transition fallback for their artist stage', () => {
  const feature = {
    id: 'F1', projectId: 'P', version: 1, taskKind: 'FEATURE_TASK', stage: 'artist', state: 'RESULT_READY', history: [],
  };
  assert.equal(milestoneResultTransition(feature, roleResult('artist', 'PASS')), null);
});

test('dispatcher advances an ART_TASK through artist -> art_reviewer -> DONE', async () => {
  let task = artTask({ state: 'RESULT_READY', history: [roleResult('artist', 'PASS')] });
  const planningRequests = [];
  const store = {
    listTasksByStates: () => (task.state === 'RESULT_READY' ? [task] : []),
    updateTask(id, version, patch) {
      assert.equal(version, task.version);
      task = { ...task, ...patch, version: version + 1 };
      return task;
    },
    appendTaskHistory(id, version, entry) {
      assert.equal(version, task.version);
      task = { ...task, history: [...task.history, entry], version: version + 1 };
      return task;
    },
    applyExecutorPlanningRequest({ taskId, patch, planningRequest }) {
      planningRequests.push(planningRequest);
      task = { ...task, ...patch, version: task.version + 1 };
      return task;
    },
  };
  const roles = { get: () => ({ transition: () => { throw new Error('role fallback must not run for art stages'); } }) };
  const dispatcher = new RoleResultDispatcher({ store, roles });

  await dispatcher.advanceResults('P');
  assert.equal(task.state, 'READY');
  assert.equal(task.stage, 'art_reviewer');

  task = { ...task, state: 'RESULT_READY', history: [...task.history, roleResult('art_reviewer', 'NOT_PASS')] };
  await dispatcher.advanceResults('P');
  assert.equal(task.state, 'READY');
  assert.equal(task.stage, 'artist');

  task = { ...task, state: 'RESULT_READY', history: [...task.history, roleResult('artist', 'PASS')] };
  await dispatcher.advanceResults('P');
  assert.equal(task.stage, 'art_reviewer');

  task = { ...task, state: 'RESULT_READY', history: [...task.history, roleResult('art_reviewer', 'PASS')] };
  await dispatcher.advanceResults('P');
  assert.equal(task.state, 'DONE');
  assert.deepEqual(planningRequests, []);
});

test('default roles register art_reviewer and feed the contract to both art roles', () => {
  const roles = createDefaultV2Roles({ store: {}, workspace: os.tmpdir() });
  assert.ok(roles.art_reviewer, 'art_reviewer role is registered');
  assert.ok(roles.artist, 'artist role is registered');

  const artistSpec = roles.artist.prepare({ task: artTask() });
  assert.ok(artistSpec.provider);
  assert.deepEqual(artistSpec.context.artContract, CONTRACT);
  assert.deepEqual(artistSpec.context.capabilityRequirements, ['image.create', 'image.review']);
  assert.equal(artistSpec.context.artPipelineEnabled, undefined);

  const reviewerSpec = roles.art_reviewer.prepare({ task: artTask({ stage: 'art_reviewer' }) });
  assert.ok(reviewerSpec.provider);
  assert.deepEqual(reviewerSpec.context.artContract, CONTRACT);

  assert.deepEqual(
    roles.artist.transition({ task: artTask(), result: { outcome: 'PASS' } }),
    { stage: 'art_reviewer', state: 'READY' },
  );
  assert.deepEqual(
    roles.art_reviewer.transition({ task: artTask({ stage: 'art_reviewer' }), result: { outcome: 'PASS' } }),
    { state: 'DONE' },
  );
  const defect = roles.art_reviewer.transition({
    task: artTask({ stage: 'art_reviewer' }), result: { outcome: 'CONTRACT_DEFECT', summary: 'vague' },
  });
  assert.equal(defect.state, 'WAITING_REPLAN');
  assert.equal(defect.planningRequest.request.purpose, 'REPLAN_TASK');

  const enabled = createDefaultV2Roles({ store: {}, workspace: os.tmpdir(), artPipelineEnabled: true });
  const enabledSpec = enabled.artist.prepare({ task: artTask() });
  assert.equal(enabledSpec.context.artPipelineEnabled, true);
});

test('artSpecForTask normalizes contracts and leaves ordinary art fields untouched', () => {
  const spec = artSpecForTask(artTask());
  assert.equal(spec.required, true);
  assert.deepEqual(spec.media, ['image']);
  assert.deepEqual(spec.deliverables, ['assets/hero.png']);
  assert.deepEqual(spec.contract, CONTRACT);
  const ordinary = { taskKind: 'FEATURE_TASK', art: { required: true, media: ['image'] } };
  assert.deepEqual(artSpecForTask(ordinary), ordinary.art);
});

test('art_reviewer model binding is cloud-pinned and required only when the pipeline is enabled', () => {
  assert.equal(normalizeRoleModels({ art_reviewer: 'meta/muse-spark-1.3-contributor' }).art_reviewer, 'meta/muse-spark-1.3-contributor');
  assert.throws(
    () => normalizeRoleModels({ art_reviewer: 'llamacpp/qwen3.8-27b' }),
    /must not be a local \(llamacpp\/museinference\) model/,
  );
  assert.ok(!requiredModelRoles({}).includes('art_reviewer'));
  assert.ok(requiredModelRoles({ artPipelineEnabled: true }).includes('art_reviewer'));
  const base = {
    artist: 'meta/a', developer: 'meta/d', tester: 'meta/t', reviewer: 'meta/r',
    project_debugger: 'meta/pd', tech_lead: 'meta/tl', tech_lead_critic: 'meta/c', pm: 'meta/pm',
  };
  assert.throws(
    () => requireCompleteRoleModels(base, { roles: requiredModelRoles({ artPipelineEnabled: true }) }),
    /missing: art_reviewer/,
  );
  assert.deepEqual(
    requireCompleteRoleModels({ ...base, art_reviewer: 'meta/muse-spark-1.3-contributor' }, { roles: requiredModelRoles({ artPipelineEnabled: true }) }).art_reviewer,
    'meta/muse-spark-1.3-contributor',
  );
});

test('media tools exist only inside ART_TASK executions once the pipeline is enabled', () => {
  assert.equal(mcpServersAllowedFor({ role: 'artist' }), true);
  assert.equal(mcpServersAllowedFor({ role: 'artist', taskKind: 'FEATURE_TASK' }), true);
  assert.equal(mcpServersAllowedFor({ role: 'artist', taskKind: 'FEATURE_TASK', context: { artPipelineEnabled: true } }), false);
  assert.equal(mcpServersAllowedFor({ role: 'artist', taskKind: 'ART_TASK', context: { artPipelineEnabled: true } }), true);
  assert.equal(mcpServersAllowedFor({ role: 'developer', taskKind: 'ART_TASK', context: { artPipelineEnabled: true } }), false);
  assert.equal(mcpServersAllowedFor({ role: 'art_reviewer', taskKind: 'ART_TASK', context: { artPipelineEnabled: true } }), false);
});
