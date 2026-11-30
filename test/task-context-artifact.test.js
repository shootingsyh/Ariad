import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTaskContextArtifact } from '../src/runtime/task-context-artifact.js';

const bound = (kind, file, snippet) => ({
  anchor: { kind: 'range', file, startLine: 1, endLine: 2 },
  resolved: { fileHash: 'abc', range: { startLine: 1, endLine: 2 }, snippet, resolver: 'static-preload' },
});

test('task context artifact deduplicates contracts, strips source snippets, and keeps ordered role slots', () => {
  const boundaryContext = {
    principle: 'shared',
    owningFeatures: [{
      id: 'F1', title: 'Owner', interfaces: [{
        id: 'I1', contract: { input: {}, output: {} },
        binding: {
          realization: [bound('realization', 'src/a.gd', ['secret source line'])],
          verification: [bound('verification', 'tests/a.gd', ['large test source'])],
        },
      }],
    }],
    referencedFeatureInterfaces: [
      { id: 'F1', title: 'duplicate owner', interfaces: [{ id: 'I1', binding: { realization: [] } }] },
      { id: 'F2', title: 'dependency', interfaces: [{ id: 'I2', contract: { input: {} }, binding: null }] },
    ],
    milestones: [{ id: 'M1' }],
    parentExpectations: [{ featureId: 'P1' }],
    milestoneUses: [{ milestoneId: 'M1', featureId: 'F1' }],
  };
  const task = {
    id: 'T1', title: 'Task', intent: 'do it', acceptanceCriteria: ['AC1'],
    interfaceIds: ['I1'], logicalRefs: ['F1'], milestoneId: 'M1',
    history: [
      { type: 'ROLE_RESULT', role: 'developer', outcome: 'PASS', summary: 'implemented', keyPoints: [], artifacts: [], result: { interfaceRealizations: [{ interfaceId: 'I1' }] } },
      { type: 'SYSTEM_INTERRUPTION', role: 'tester', failure: 'old transient failure' },
    ],
  };
  const artifact = buildTaskContextArtifact({ task, boundaryContext });
  assert.deepEqual(Object.keys(artifact), [
    'schema', 'task', 'contracts', 'interfaceLookup', 'memories', 'dependencies', 'artist', 'developer', 'automatedRegression', 'tester', 'reviewer', 'repair',
  ]);
  assert.deepEqual(artifact.contracts.referencedFeatureInterfaces.map(x => x.id), ['F2']);
  assert.equal('binding' in artifact.contracts.owningFeatures[0].interfaces[0], false);
  assert.equal(artifact.developer.interfaceRealizations.length, 1);
  assert.deepEqual(artifact.developer.interfaceRealizations[0].anchors[0], { file: 'src/a.gd', startLine: 1 });
  assert.equal(JSON.stringify(artifact.developer).includes('fileHash'), false);
  assert.equal(artifact.tester.interfaceVerifications.length, 1);
  assert.equal(artifact.reviewer, null);
  assert.equal(JSON.stringify(artifact).includes('secret source line'), false);
  assert.equal(JSON.stringify(artifact).includes('large test source'), false);
});

test('task artifact keeps stable fields before stage slots so later stages extend the cacheable prefix', () => {
  const boundaryContext = {
    principle: 'shared',
    owningFeatures: [{ id: 'F1', interfaces: [{ id: 'I1', contract: { input: {}, output: {} }, binding: null }] }],
    referencedFeatureInterfaces: [], milestones: [], parentExpectations: [], milestoneUses: [],
  };
  const base = { id: 'T2', title: 'Stable prefix', intent: 'x', acceptanceCriteria: ['AC1'], interfaceIds: ['I1'], logicalRefs: ['F1'], history: [] };
  const before = JSON.stringify(buildTaskContextArtifact({ task: base, boundaryContext }));
  const afterDeveloper = JSON.stringify(buildTaskContextArtifact({
    task: { ...base, history: [{ type: 'ROLE_RESULT', role: 'developer', outcome: 'PASS', summary: 'done', keyPoints: [], artifacts: [], result: {} }] },
    boundaryContext,
  }));
  const developerOffsetBefore = before.indexOf('"developer":');
  const developerOffsetAfter = afterDeveloper.indexOf('"developer":');
  assert.equal(before.slice(0, developerOffsetBefore), afterDeveloper.slice(0, developerOffsetAfter));
  assert.ok(developerOffsetBefore > before.indexOf('"contracts":'));
});

test('tester evidence-packaging seal repair explicitly forbids rerunning fresh tests', () => {
  const artifact = buildTaskContextArtifact({
    task: {
      id: 'T-repair',
      title: 'Repair tester result packaging',
      history: [
        {
          type: 'ROLE_RESULT',
          role: 'tester',
          outcome: 'PASS',
          summary: 'Fresh behavioral suite passed.',
          keyPoints: ['suite A PASS'],
          artifacts: ['tests/a.gd'],
          result: {
            criteria: [{ criterionId: 'AC1', status: 'SATISFIED', evidence: [{ suite: 'A', result: 'PASS' }] }],
            interfaceVerifications: [{ interfaceId: 'I1', evidence: [] }],
          },
        },
        {
          type: 'ROLE_SEAL_FAILED',
          ownerRole: 'tester',
          repairRole: 'tester',
          failures: [{ interfaceId: 'I1', reason: 'MISSING_INTERFACE_VERIFICATION_EVIDENCE' }],
        },
      ],
    },
    boundaryContext: null,
  });
  const event = artifact.repair.events.at(-1);
  assert.equal(event.repairKind, 'RESULT_EVIDENCE_PACKAGING');
  assert.equal(event.rerunRequired, false);
  assert.match(event.repairInstruction, /Do not rerun tests/);
  assert.match(artifact.tester.summary, /Fresh behavioral suite passed/);
});


test('task context artifact falls back to role-result submissions when no boundary bindings exist', () => {
  const task = {
    id: 'T9', title: 'Sealed chain', intent: 'bind the interface', acceptanceCriteria: ['AC1'],
    interfaceIds: [], logicalRefs: [],
    history: [
      { type: 'ROLE_RESULT', role: 'developer', outcome: 'PASS', summary: 'implemented', keyPoints: [], artifacts: [], result: { interfaceRealizations: [{ interfaceId: 'I9', anchors: [{ kind: 'symbol', file: 'src/x.gd', symbol: 'go', startLine: 3, endLine: 5, fileHash: 'abc123', status: 'VALID' }] }] } },
      { type: 'ROLE_RESULT', role: 'tester', outcome: 'PASS', summary: 'verified', keyPoints: [], artifacts: [], result: { criteria: [], interfaceVerifications: [{ interfaceId: 'I9', evidence: [{ type: 'log', detail: 'fresh run' }], anchors: [{ kind: 'range', file: 'tests/x.gd', startLine: 1, endLine: 9, status: 'VALID' }] }] } },
    ],
  };
  const artifact = buildTaskContextArtifact({ task, boundaryContext: null });
  assert.equal(artifact.contracts, null);
  assert.equal(artifact.developer.interfaceRealizations.length, 1);
  assert.equal(artifact.developer.interfaceRealizations[0].interfaceId, 'I9');
  assert.equal(artifact.developer.interfaceRealizations[0].anchors[0].symbol, 'go');
  assert.equal(artifact.developer.interfaceRealizations[0].anchors[0].fileHash, 'abc123');
  assert.equal(artifact.tester.interfaceVerifications.length, 1);
  assert.equal(artifact.tester.interfaceVerifications[0].interfaceId, 'I9');
  assert.equal(artifact.tester.interfaceVerifications[0].anchors[0].file, 'tests/x.gd');
});
