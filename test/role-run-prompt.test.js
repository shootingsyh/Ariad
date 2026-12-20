import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildStandaloneRolePrompt,
  deriveExecutionHandoff,
} from '../src/runtime/role-run-prompt.js';

test('standalone role prompt contains assigned task contract and bounded prior context', () => {
  const history = [
    {
      type: 'TAKEOVER_NOTE',
      summary: 'Reuse the existing entry lifecycle path.',
      files: ['scripts/ui/title.gd', 'scripts/autoload/game_state.gd'],
    },
    {
      type: 'ROLE_RESULT',
      role: 'developer',
      outcome: 'NOT_PASS',
      summary: 'Located the entry path but did not implement.',
      executionContext: {
        readFiles: [
          'scripts/ui/title.gd',
          'scripts/autoload/game_state.gd',
          'scripts/ui/map_select.gd',
        ],
        writtenFiles: [],
        commands: [
          { command: "rg -n 'new_game|record_victory' scripts", exitCode: 0 },
        ],
      },
    },
  ];

  const prompt = buildStandaloneRolePrompt({
    v2Prompt: 'You are the developer.',
    task: {
      id: 'T1',
      title: 'Entry prefix route',
      intent: 'Build the title-to-CH1 route manifest and checkpoint harness.',
      acceptanceCriteria: ['Route all 18 prefix maps through normal UI progression.'],
      history,
    },
    devCycle: 2,
  });

  assert.match(prompt, /ASSIGNED TASK/);
  assert.match(prompt, /Entry prefix route/);
  assert.match(prompt, /Route all 18 prefix maps/);
  assert.match(prompt, /RELEVANT PRIOR TASK HISTORY/);
  assert.match(prompt, /Reuse the existing entry lifecycle path/);
  assert.match(prompt, /ARIAD EXECUTION HANDOFF/);
  assert.match(prompt, /scripts\/ui\/title\.gd/);
  assert.match(prompt, /scripts\/autoload\/game_state\.gd/);
  assert.match(prompt, /Start from them instead of repeating repository-wide discovery/);
});

test('execution handoff deduplicates and bounds concrete tool-derived anchors', () => {
  const history = [
    {
      type: 'SYSTEM_INTERRUPTION',
      executionContext: {
        readFiles: ['a.gd', 'b.gd', 'a.gd'],
        writtenFiles: ['out.gd'],
        commands: [{ command: 'rg foo', exitCode: 0 }],
      },
    },
    {
      type: 'ROLE_RESULT',
      executionContext: {
        readFiles: ['b.gd', 'c.gd'],
        writtenFiles: ['out.gd', 'test.gd'],
        commands: [{ command: 'godot --headless --script test.gd', exitCode: 1 }],
      },
    },
  ];

  assert.deepEqual(deriveExecutionHandoff(history), {
    confirmedFiles: ['a.gd', 'b.gd', 'c.gd'],
    modifiedFiles: ['out.gd', 'test.gd'],
    recentCommands: [
      { command: 'rg foo', exitCode: 0 },
      { command: 'godot --headless --script test.gd', exitCode: 1 },
    ],
  });
});


test('standalone role prompt carries durable interface seal feedback into the next fresh role run', () => {
  const prompt = buildStandaloneRolePrompt({
    v2Prompt: 'You are the developer.',
    task: {
      id: 'T-seal',
      title: 'Implement project interface',
      history: [{
        type: 'INTERFACE_SEAL_FAILED',
        role: 'interface_seal',
        featureId: 'project', checkIds: ['c1'],
        failures: [{
          interfaceId: 'project-run',
          reason: 'MISSING_REALIZATION_BINDING',
        }],
      }],
    },
  });

  assert.match(prompt, /INTERFACE SEAL FEEDBACK/);
  assert.match(prompt, /project-run/);
  assert.match(prompt, /MISSING_REALIZATION_BINDING/);
  assert.match(prompt, /Preserve completed implementation work/);
  assert.match(prompt, /result\.interfaceRealizations/);
});

test('canonical delivery task artifact is serialized once before the role-specific tail', () => {
  const artifact = {
    schema: 'ariad-task-context-v1',
    task: { id: 'T-cache', title: 'Cache-stable task' },
    contracts: { owningFeatures: [{ id: 'F1' }] },
    dependencies: null,
    artist: null,
    developer: null,
    tester: null,
    reviewer: null,
    repair: null,
  };
  const prompt = buildStandaloneRolePrompt({
    role: 'reviewer',
    taskArtifact: artifact,
    taskArtifactPath: '/tmp/T-cache.json',
    roleProtocol: 'REVIEW ONLY THE PROVIDED EVIDENCE',
    roleBoundaryContext: { shouldNotAppear: true },
    task: { id: 'legacy-duplicate', history: [{ type: 'ROLE_RESULT', role: 'developer' }] },
  });
  assert.equal(prompt.match(/ARIAD TASK ARTIFACT/g)?.length, 1);
  assert.equal(prompt.match(/\"schema\": \"ariad-task-context-v1\"/g)?.length, 1);
  assert.equal(prompt.includes('ARIAD ROLE BOUNDARY CONTEXT'), false);
  assert.equal(prompt.includes('legacy-duplicate'), false);
  assert.ok(prompt.indexOf('ARIAD TASK ARTIFACT') < prompt.indexOf('ACTIVE ROLE PROTOCOL'));
  assert.ok(prompt.indexOf('ACTIVE ROLE PROTOCOL') < prompt.indexOf('\n\nACTIVE ROLE\n'));
});

test('role prompt surfaces human decisions and renders routing fields that exist (2026-11-21)', () => {
  const history = [
    { type: 'DEBUGGER_ROUTE', role: 'project_debugger', route: 'developer', diagnosis: 'WRONG_IMPLEMENTATION_APPROACH', guidance: 'Fix the approach.' },
    { type: 'HUMAN_DECISION', decision: 'Contract repaired; use RETRY_WITH_GUIDANCE.', at: '2026-11-21T17:22:25.513Z' },
  ];
  const prompt = buildStandaloneRolePrompt({
    v2Prompt: 'You are the project debugger.',
    task: { id: 'T1', title: 'Escalated task', intent: 'Verify the repair.', acceptanceCriteria: [], history },
  });
  assert.match(prompt, /humanDecisions/);
  assert.match(prompt, /Contract repaired; use RETRY_WITH_GUIDANCE\./);
  assert.match(prompt, /"route": "developer"/);
  assert.match(prompt, /"diagnosis": "WRONG_IMPLEMENTATION_APPROACH"/);
  assert.doesNotMatch(prompt, /"targetStage": null/);
});
