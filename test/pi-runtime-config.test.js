import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ModelRuntime,
  SessionManager,
  createAgentSession,
} from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';

import {
  ARIAD_PI_DEFAULT_TOOLS,
  ARIAD_PI_DELIVERY_TOOLS,
  ARIAD_PI_REVIEW_TOOLS,
  piToolsForTask,
  ARIAD_PI_SPECIAL_NEEDS,
  ariadPiPaths,
  buildAriadPiModelsConfig,
  buildAriadPiSessionConfig,
  createAriadPiTerminalTool,
  resolveAriadPiModelRef,
} from '../src/runtime/pi-runtime-config.js';
import {
  piRoleResultToolSchema,
  piDeclaredRoleResultToolSchema,
  deliveryToolPolicy,
  piSessionManagerForSpec,
  ensureLocalPiModelsConfig,
} from '../src/runtime/pi-agent-session-provider.js';

test('Ariad bundles the Pi coding-agent SDK surface it depends on', () => {
  assert.equal(typeof createAgentSession, 'function');
  assert.equal(typeof ModelRuntime.create, 'function');
  assert.equal(typeof SessionManager.inMemory, 'function');
});

test('Ariad Pi model refs preserve production policy without fallback', () => {
  assert.deepEqual(resolveAriadPiModelRef('openai/gpt-5.6-terra'), {
    ariadRef: 'openai/gpt-5.6-terra',
    provider: 'openai',
    model: 'gpt-5.6-terra',
    auth: 'OPENAI_API_KEY-or-pi-auth',
  });
  assert.deepEqual(resolveAriadPiModelRef('openai-codex/gpt-5.6-terra'), {
    ariadRef: 'openai-codex/gpt-5.6-terra',
    provider: 'openai-codex',
    model: 'gpt-5.6-terra',
    auth: 'subscription-or-pi-auth',
  });
  assert.deepEqual(resolveAriadPiModelRef('meta/muse-spark-1.1'), {
    ariadRef: 'meta/muse-spark-1.1',
    provider: 'meta',
    model: 'muse-spark-1.1',
    auth: 'META_API_KEY-or-pi-auth',
  });
  assert.deepEqual(resolveAriadPiModelRef('llamacpp/qwen3.8-27b'), {
    ariadRef: 'llamacpp/qwen3.8-27b',
    provider: 'llamacpp',
    model: 'qwen3.8-27b',
    auth: 'none',
  });
  // No Ariad-side whitelist: any other provider delegates to Pi's
  // catalog / models.json and is resolved (or rejected) there.
  assert.deepEqual(resolveAriadPiModelRef('anthropic/claude-sonnet-4-5'), {
    ariadRef: 'anthropic/claude-sonnet-4-5',
    provider: 'anthropic',
    model: 'claude-sonnet-4-5',
    auth: 'pi-auth-or-environment',
  });
  assert.throws(
    () => resolveAriadPiModelRef('no-slash'),
    /Invalid Ariad model ref/,
  );
});

test('delivery roles share one tool declaration set while reviewer mutations are runtime-blocked', () => {
  const developer = piToolsForTask({ role: 'developer', taskKind: 'MILESTONE_TASK' });
  const tester = piToolsForTask({ role: 'tester', taskKind: 'MILESTONE_TASK' });
  const reviewer = piToolsForTask({ role: 'reviewer', taskKind: 'MILESTONE_TASK' });
  assert.deepEqual(developer, [...ARIAD_PI_DELIVERY_TOOLS]);
  assert.deepEqual(tester, developer);
  assert.deepEqual(reviewer, developer);
  const ws = { workspace: '/tmp/ariad-proj' };
  assert.equal(deliveryToolPolicy('reviewer', 'bash', { ...ws, input: { command: 'git status --short' } }), null, 'reviewer bash is available for git finalization');
  assert.equal(deliveryToolPolicy('reviewer', 'bash', { ...ws, input: { command: 'git add src/ && git commit -m "x"' } }), null);
  assert.equal(deliveryToolPolicy('reviewer', 'bash', { ...ws, input: { command: 'npm test' } })?.block, true, 'reviewer bash is git-only');
  assert.equal(deliveryToolPolicy('reviewer', 'bash', { ...ws, input: { command: 'git status; rm -rf build' } })?.block, true, 'every segment must be git');
  for (const forbidden of ['edit', 'write', 'ariad_memory_write']) {
    assert.equal(deliveryToolPolicy('reviewer', forbidden)?.block, true, forbidden);
    assert.equal(deliveryToolPolicy('developer', forbidden), null);
    assert.equal(deliveryToolPolicy('tester', forbidden), null);
  }
  const adhoc = piToolsForTask({ role: 'tech_lead', taskKind: 'ADHOC_ANALYSIS' });
  assert.deepEqual(adhoc, [...ARIAD_PI_REVIEW_TOOLS]);
  assert.equal(adhoc.includes('write'), false);
});

test('file tools can never touch Ariad state databases or audit logs (2026-11-03 incident)', () => {
  const ws = { workspace: '/tmp/ariad-proj' };
  for (const tool of ['read', 'edit', 'write']) {
    for (const target of ['.ariad/state.db', '.ariad/state2.db', '.ariad/state.db-wal', '.ariad/state.db-shm', '.ariad/memory.db', '.ariad/notifications.db-journal']) {
      const res = deliveryToolPolicy('tech_lead', tool, { ...ws, input: { path: target } });
      assert.equal(res?.block, true, `${tool} ${target}`);
      assert.match(res.reason, /PROTECTED_ARIAD_STATE/);
    }
  }
  // absolute paths into the workspace are judged by their resolved form
  assert.equal(deliveryToolPolicy('developer', 'write', { ...ws, input: { path: '/tmp/ariad-proj/.ariad/state.db' } })?.block, true);
  // audit logs: writes denied for every role, reads allowed
  for (const target of ['.ariad/debug-ops.jsonl', '.ariad/control-actions.jsonl']) {
    for (const tool of ['edit', 'write']) {
      const res = deliveryToolPolicy('developer', tool, { ...ws, input: { path: target } });
      assert.equal(res?.block, true, `${tool} ${target}`);
      assert.match(res.reason, /PROTECTED_ARIAD_AUDIT/);
    }
    assert.equal(deliveryToolPolicy('developer', 'read', { ...ws, input: { path: target } }), null);
  }
  // ordinary project files and non-.ariad databases stay untouched by this guard
  assert.equal(deliveryToolPolicy('developer', 'write', { ...ws, input: { path: 'src/main.gd' } }), null);
  assert.equal(deliveryToolPolicy('developer', 'edit', { ...ws, input: { path: '.ariad/docs/PROJECT.md' } }), null);
  assert.equal(deliveryToolPolicy('developer', 'read', { ...ws, input: { path: 'data/save.db' } }), null);
});

test('the human-approved requirements document is writable only by the PM in a requirements-authoring task (2026-11-15 incident)', () => {
  const ws = { workspace: '/tmp/ariad-proj' };
  const target = '.ariad/docs/REQUIREMENTS.md';
  // Planning and delivery roles read the document but never write it:
  // the Tech Lead rewrote the approved text to match a stale draft and
  // the requirements gate bounced on every subsequent run.
  for (const role of ['tech_lead', 'developer', 'tester', 'artist']) {
    for (const tool of ['edit', 'write']) {
      const res = deliveryToolPolicy(role, tool, { ...ws, input: { path: target } });
      assert.equal(res?.block, true, `${role} ${tool}`);
      assert.match(res.reason, /PROTECTED_REQUIREMENTS_DOC/);
    }
    assert.equal(deliveryToolPolicy(role, 'read', { ...ws, input: { path: target } }), null, `${role} read`);
  }
  // The PM authors the document only inside a requirements-authoring
  // task; in any other PM task (review, replan) it is just as protected.
  for (const purpose of ['REQUIREMENTS_AUTHORING', 'LOCAL_REPLAN_REQUIREMENTS']) {
    assert.equal(deliveryToolPolicy('pm', 'edit', { ...ws, taskPurpose: purpose, input: { path: target } }), null, `pm ${purpose} edit`);
    assert.equal(deliveryToolPolicy('pm', 'write', { ...ws, taskPurpose: purpose, input: { path: target } }), null, `pm ${purpose} write`);
  }
  for (const purpose of ['PM_REVIEW', null, undefined]) {
    const res = deliveryToolPolicy('pm', 'edit', { ...ws, taskPurpose: purpose, input: { path: target } });
    assert.equal(res?.block, true, `pm purpose=${purpose}`);
    assert.match(res.reason, /PROTECTED_REQUIREMENTS_DOC/);
  }
  // Other human-facing docs are not affected by this guard.
  assert.equal(deliveryToolPolicy('pm', 'edit', { ...ws, input: { path: '.ariad/docs/PROJECT.md' } }), null);
  assert.equal(deliveryToolPolicy('tech_lead', 'write', { ...ws, input: { path: '.ariad/docs/features/f-example.md' } }), null);
});

test('planning roles get minimal tool tiers and bash stays confined to the workspace', () => {
  const tl = piToolsForTask({ role: 'tech_lead', taskKind: 'PLANNING_TASK' });
  assert.equal(tl.includes('write'), true, 'tech lead authors artifact files');
  assert.equal(tl.includes('bash'), false, 'planning never runs a shell');
  for (const role of ['tech_lead_critic', 'plan_validator', 'project_debugger', 'interface_seal']) {
    const tools = piToolsForTask({ role, taskKind: 'PLANNING_TASK' });
    for (const forbidden of ['bash', 'edit', 'write']) assert.equal(tools.includes(forbidden), false, `${role} must not have ${forbidden}`);
    assert.equal(tools.includes('ariad_role_result'), true);
  }
  // PM owns the requirements document: it gets edit/write for documents,
  // but no bash and no planner/tree authoring tools.
  const pmTools = piToolsForTask({ role: 'pm', taskKind: 'PLANNING_TASK' });
  assert.equal(pmTools.includes('edit'), true, 'pm authors the requirements document');
  assert.equal(pmTools.includes('write'), true, 'pm authors the requirements document');
  for (const forbidden of ['bash', 'ariad_planner_patch', 'ariad_tree_patch']) assert.equal(pmTools.includes(forbidden), false, `pm must not have ${forbidden}`);
  const unknown = piToolsForTask({ role: 'some_future_role', taskKind: 'MILESTONE_TASK' });
  assert.equal(unknown.includes('bash'), false, 'unknown roles default to the read tier');
  assert.deepEqual(piToolsForTask({ role: 'artist', taskKind: 'MILESTONE_TASK' }), [...ARIAD_PI_DELIVERY_TOOLS, 'ariad_web_search', 'ariad_web_fetch']);

  const ws = { workspace: '/tmp/ariad-proj' };
  assert.equal(deliveryToolPolicy('developer', 'bash', { ...ws, input: { command: 'npm test' } }), null);
  assert.equal(deliveryToolPolicy('developer', 'bash', { ...ws, input: { command: 'cat src/main.js 2>/dev/null' } }), null);
  assert.equal(deliveryToolPolicy('developer', 'bash', { ...ws, input: { command: 'ls /tmp/ariad-proj/src' } }), null, 'absolute paths inside the workspace are fine');
  assert.equal(deliveryToolPolicy('developer', 'bash', { ...ws, input: { command: '/bin/echo ok' } }), null, 'absolute executable invocation is fine');
  assert.equal(deliveryToolPolicy('developer', 'bash', { ...ws, input: { command: 'cat /etc/passwd' } })?.block, true);
  assert.equal(deliveryToolPolicy('developer', 'bash', { ...ws, input: { command: 'find / -name "*.gd" 2>/dev/null' } })?.block, true);
  assert.equal(deliveryToolPolicy('developer', 'bash', { ...ws, input: { command: 'cd .. && ls' } })?.block, true);
  assert.equal(deliveryToolPolicy('developer', 'bash', { ...ws, input: { command: 'cat ~/.ssh/config' } })?.block, true);
});

test('tech lead planner artifacts are patch-only at runtime; creation stays open', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'ariad-tl-policy-'));
  try {
    const ws = { workspace };
    const milestone = '.ariad/artifacts/planner/milestones/M1.json';
    const contract = '.ariad/artifacts/planner/interfaces/features/game.json';
    const existing = path.join(workspace, milestone);
    fs.mkdirSync(path.dirname(existing), { recursive: true });
    fs.writeFileSync(existing, '{}\n');
    assert.equal(deliveryToolPolicy('tech_lead', 'edit', { ...ws, input: { path: milestone } })?.block, true, 'TL cannot edit existing milestone JSON');
    assert.equal(deliveryToolPolicy('tech_lead', 'edit', { ...ws, input: { path: contract } })?.block, true, 'TL cannot edit existing contract JSON');
    assert.equal(deliveryToolPolicy('tech_lead', 'write', { ...ws, input: { path: milestone } })?.block, true, 'TL cannot overwrite an existing planner file');
    assert.equal(deliveryToolPolicy('tech_lead', 'write', { ...ws, input: { path: '.ariad/artifacts/planner/milestones/M2.json' } }), null, 'TL may create a new planner file with write');
    assert.equal(deliveryToolPolicy('tech_lead', 'edit', { ...ws, input: { path: 'src/main.js' } }), null, 'TL edits outside planner artifacts are unaffected');
    assert.equal(deliveryToolPolicy('tech_lead', 'edit', { ...ws, input: { path: '.ariad/artifacts/planner/feature-tree-diff.json' } }), null, 'the disposable feature-tree diff stays directly editable');
    assert.equal(deliveryToolPolicy('developer', 'edit', { ...ws, input: { path: milestone } }), null, 'the guard is tech-lead specific');
    const tl = piToolsForTask({ role: 'tech_lead', taskKind: 'PLANNING_TASK' });
    assert.equal(tl.includes('ariad_planner_patch'), true, 'tech lead declares the planner patch tool');
    const critic = piToolsForTask({ role: 'tech_lead_critic', taskKind: 'PLANNING_TASK' });
    assert.equal(critic.includes('ariad_planner_patch'), false, 'read-tier planning roles do not get the patch tool');
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
});

test('Ariad generates local llama.cpp provider configuration from role models', () => {
  const config = buildAriadPiModelsConfig({
    developer: 'llamacpp/qwen3.8-27b',
    tester: 'llamacpp/qwen3.8-27b',
    tech_lead: 'openai/gpt-5.6-terra',
  }, { llamaCppBaseUrl: 'http://127.0.0.1:18080/v1' });

  assert.equal(config.providers.llamacpp.baseUrl, 'http://127.0.0.1:18080/v1');
  assert.deepEqual(config.providers.llamacpp.models[0].input, ['text', 'image'], 'generated llamacpp entries must declare image input: the local server runs with an mmproj vision projector, and Pi strips images for text-only models');
  assert.equal(config.providers.llamacpp.api, 'openai-completions');
  assert.deepEqual(
    config.providers.llamacpp.models[0].thinkingLevelMap,
    { minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'xhigh' },
    'llamacpp entries must map Pi thinking levels onto the chat-template-supported reasoning_effort set (Qwen4 templates reject medium)',
  );
  assert.deepEqual(
    config.providers.llamacpp.models.map(model => model.id),
    ['qwen3.8-27b'],
  );
});

test('Ariad generates local muse-inference provider configuration from role models', () => {
  const config = buildAriadPiModelsConfig({
    developer: 'museinference/glimmer_1_5',
    tester: 'museinference/glimmer_1_5',
    artist: 'meta/muse-ember-1.1',
  }, { museInferenceBaseUrl: 'http://127.0.0.1:8000/v1' });

  assert.equal(config.providers.museinference.baseUrl, 'http://127.0.0.1:8000/v1');
  assert.equal(config.providers.museinference.api, 'openai-completions');
  assert.deepEqual(config.providers.museinference.models[0].input, ['text', 'image']);
  assert.deepEqual(
    config.providers.museinference.models[0].thinkingLevelMap,
    { minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
    'muse-inference accepts medium natively; Pi levels pass through unmapped',
  );
  assert.equal(config.providers.museinference.models[0].contextWindow, 262144);
  assert.deepEqual(
    config.providers.museinference.models.map(model => model.id),
    ['glimmer_1_5'],
  );
  assert.equal(config.providers.llamacpp, undefined);
});

test('Ariad generates Meta provider entries for models Pi catalog lacks', () => {
  const config = buildAriadPiModelsConfig({
    artist: 'meta/muse-ember-1.1',
    developer: 'museinference/glimmer_1_5',
  });
  assert.equal(config.providers.meta.baseUrl, 'https://api.meta.ai/v1');
  assert.equal(config.providers.meta.api, 'openai-responses');
  assert.deepEqual(config.providers.meta.models.map(model => model.id), ['muse-ember-1.1']);
  assert.equal(config.providers.meta.models[0].cost.input, 0.07);
  assert.equal(config.providers.meta.models[0].thinkingLevelMap.medium, 'medium');
});

test('Pi ModelRuntime contains Codex and Meta providers and consumes Ariad local config', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ariad-pi-models-'));
  try {
    const authPath = path.join(root, 'auth.json');
    const modelsPath = path.join(root, 'models.json');
    fs.writeFileSync(authPath, '{}\n');
    fs.writeFileSync(modelsPath, JSON.stringify(buildAriadPiModelsConfig({
      developer: 'llamacpp/qwen3.8-27b',
    }), null, 2));

    const runtime = await ModelRuntime.create({
      authPath,
      modelsPath,
      allowModelNetwork: false,
      refreshOnCreate: false,
    });

    assert.ok(runtime.getProvider('openai'), 'Pi must bundle OpenAI API provider');
    assert.ok(runtime.getProvider('openai-codex'), 'Pi must bundle Codex subscription provider');
    assert.ok(runtime.getProvider('meta'), 'Pi must bundle Meta provider');
    assert.ok(runtime.getModel('llamacpp', 'qwen3.8-27b'), 'Ariad local model config must load');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Ariad Pi auth is global while project models and sessions stay workspace-local', () => {
  const original = process.env.ARIAD_PI_AUTH_PATH;
  process.env.ARIAD_PI_AUTH_PATH = '/tmp/ariad-global-auth.json';
  try {
    const paths = ariadPiPaths('/tmp/project-workspace');
    assert.equal(paths.authPath, '/tmp/ariad-global-auth.json');
    assert.equal(paths.modelsPath, '/tmp/project-workspace/.ariad/pi/models.json');
    assert.equal(paths.sessionsDir, '/tmp/project-workspace/.ariad/pi/sessions');
  } finally {
    if (original === undefined) delete process.env.ARIAD_PI_AUTH_PATH;
    else process.env.ARIAD_PI_AUTH_PATH = original;
  }
});

test('Ariad Pi sessions enable coding tools and persistent-session coordinates', () => {
  const workspace = '/tmp/demo';
  const config = buildAriadPiSessionConfig({
    workspace,
    role: 'tech_lead',
    modelRef: 'openai-codex/gpt-5.6-terra',
    roleModels: { tech_lead: 'openai-codex/gpt-5.6-terra' },
    sessionPolicy: 'persistent',
    sessionKey: 'tl:demo',
  });

  assert.deepEqual(config.tools, [...ARIAD_PI_DEFAULT_TOOLS]);
  assert.equal(config.model.provider, 'openai-codex');
  assert.equal(config.sessionKey, 'tl:demo');
  assert.deepEqual(config.paths, ariadPiPaths(workspace));
});

test('Ariad terminal result tool cleanly terminates a Pi tool batch', async () => {
  let submitted = null;
  const tool = createAriadPiTerminalTool({
    name: 'ariad_tech_lead_result',
    parameters: Type.Object({
      outcome: Type.String(),
      summary: Type.String(),
    }),
    submit: async payload => {
      submitted = payload;
      return { accepted: true };
    },
  });

  const result = await tool.execute('call-1', {
    outcome: 'PLANNED',
    summary: 'done',
  });

  assert.deepEqual(submitted, { outcome: 'PLANNED', summary: 'done' });
  assert.equal(result.terminate, true);
  assert.equal(result.details.accepted, true);
});

test('special-needs contract documents the OC-replacement capabilities Pi owns', () => {
  assert.equal(ARIAD_PI_SPECIAL_NEEDS.headlessSession, 'createAgentSession');
  assert.equal(ARIAD_PI_SPECIAL_NEEDS.cancellation, 'AgentSession.abort');
  assert.equal(ARIAD_PI_SPECIAL_NEEDS.terminalStructuredResult.includes('terminate=true'), true);
  assert.deepEqual(ARIAD_PI_SPECIAL_NEEDS.hostedProviders, ['openai', 'openai-codex', 'meta']);
  assert.equal(ARIAD_PI_SPECIAL_NEEDS.providerFallback, false);
});


test('Pi role result tool preserves Ariad strict role outcomes and structured delivery payloads', () => {
  const developer = piRoleResultToolSchema('developer');
  assert.deepEqual(
    developer.properties.outcome.anyOf.map(item => item.const),
    ['PASS', 'NOT_PASS'],
  );
  assert.equal(developer.properties.result.type, 'object');
  assert.equal(
    developer.properties.result.properties.interfaceRealizations.type,
    'array',
  );

  const tester = piRoleResultToolSchema('tester');
  assert.deepEqual(
    tester.properties.outcome.anyOf.map(item => item.const),
    ['PASS', 'NOT_PASS'],
  );
  assert.equal(tester.properties.result.type, 'object');
  assert.equal(tester.properties.result.properties.criteria.type, 'array');
  assert.equal(tester.properties.result.properties.interfaceVerifications.type, 'array');

  const reviewer = piRoleResultToolSchema('reviewer');
  assert.equal(reviewer.properties.result.type, 'object');
  assert.equal(reviewer.properties.result.properties.interfaceReviews.type, 'array');

  // The schema shown to the model is the schema that validates it:
  // declared === strict for every role. (Regression: a divergent declared
  // schema once marked tester criteria Optional while validation required
  // it, looping a live session on ~1000 rejected submissions.)
  for (const role of ['developer', 'tester', 'reviewer', 'test_engineer', 'artist', 'pm']) {
    assert.deepEqual(piDeclaredRoleResultToolSchema(role), piRoleResultToolSchema(role));
  }
  const declared = piDeclaredRoleResultToolSchema('tester');
  assert.equal(declared.properties.result.properties.criteria.type, 'array');
  assert.ok(declared.properties.result.properties.criteria.items.properties.evidenceType);
  assert.equal(declared.properties.result.properties.interfaceVerifications.type, 'array');
  assert.ok(declared.properties.result.required.includes('criteria'));
});


test('persistent Pi role sessions resume by session key while fresh roles are isolated and persisted', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ariad-pi-session-policy-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  const paths = ariadPiPaths(workspace);

  try {
    const first = piSessionManagerForSpec({
      role: 'pm',
      sessionPolicy: 'persistent',
      sessionKey: 'pm:P-session',
    }, paths, workspace);
    first.appendMessage({
      role: 'user',
      content: 'remember persistent-token-123',
      timestamp: Date.now(),
    });
    const firstFile = first.getSessionFile();
    assert.ok(firstFile);

    const resumed = piSessionManagerForSpec({
      role: 'pm',
      sessionPolicy: 'persistent',
      sessionKey: 'pm:P-session',
    }, paths, workspace);
    assert.equal(resumed.getSessionFile(), firstFile);
    assert.equal(
      resumed.buildSessionContext().messages.some(message =>
        message.role === 'user'
        && typeof message.content === 'string'
        && message.content.includes('persistent-token-123')),
      true,
    );

    const isolated = piSessionManagerForSpec({
      role: 'tech_lead',
      sessionPolicy: 'persistent',
      sessionKey: 'tl:P-session',
    }, paths, workspace);
    assert.notEqual(isolated.getSessionDir(), resumed.getSessionDir());
    assert.equal(isolated.buildSessionContext().messages.length, 0);

    const fresh = piSessionManagerForSpec({
      projectId: 'P-session',
      taskId: 'T-fresh',
      attemptId: 'P-session:T-fresh:developer:1',
      role: 'developer',
      sessionPolicy: 'fresh',
    }, paths, workspace);
    fresh.appendMessage({
      role: 'user',
      content: 'fresh-token',
      timestamp: Date.now(),
    });
    assert.ok(fresh.getSessionFile());
    const freshAgain = piSessionManagerForSpec({
      projectId: 'P-session',
      taskId: 'T-fresh',
      attemptId: 'P-session:T-fresh:developer:2',
      role: 'developer',
      sessionPolicy: 'fresh',
    }, paths, workspace);
    assert.notEqual(freshAgain.getSessionDir(), fresh.getSessionDir());
    assert.equal(freshAgain.buildSessionContext().messages.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('concurrent remote-role setup preserves local llama.cpp models', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ariad-pi-shared-models-'));
  const file = path.join(root, 'models.json');
  try {
    assert.equal(ensureLocalPiModelsConfig(file, { developer: 'llamacpp/qwen3.8-27b' }), true);
    const previous = fs.readFileSync(file, 'utf8');
    assert.equal(ensureLocalPiModelsConfig(file, { artist: 'meta/muse-ember-1.1' }), true);
    const afterMeta = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.deepEqual(afterMeta.providers.llamacpp, JSON.parse(previous).providers.llamacpp, 'Muse run must not overwrite llama config');
    assert.deepEqual(afterMeta.providers.meta.models.map(x => x.id), ['muse-ember-1.1']);
    assert.equal(ensureLocalPiModelsConfig(file, { tester: 'llamacpp/other-local-model' }), true);
    const ids = JSON.parse(fs.readFileSync(file, 'utf8')).providers.llamacpp.models.map(x => x.id);
    assert.deepEqual(ids, ['qwen3.8-27b', 'other-local-model']);
    assert.equal(ensureLocalPiModelsConfig(file, { developer: 'llamacpp/qwen3.8-27b' }), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
