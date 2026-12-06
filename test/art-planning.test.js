import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { VersionedStore } from '../src/v2/versioned-store.js';
import { SQLiteV2Store } from '../src/v2/sqlite-store.js';
import { VersionedTaskStore } from '../src/v2/versioned-task-store.js';
import { promoteVersionedDraft } from '../src/v2/versioned-promotion.js';
import fs from 'node:fs';
import path from 'node:path';
import { projectDocsRoot, recordRequirementsApproval, recordUxDesignApproval } from '../src/v2/project-docs.js';
import { plannerPrompt, criticPrompt } from '../src/v2/role-prompts.js';

const MEDIA_CONTRACT = { id: 'media', nodeType: 'feature', behavior: ['Media assets exist.'], exportedInterfaces: ['art:A1:hero'] };

function artTaskSpec(overrides = {}) {
  return {
    id: 'A1', taskKind: 'ART_TASK', featureId: 'media', title: 'Hero art', intent: 'Produce hero',
    parentId: 'ROOT', dependsOn: [], acceptanceCriteria: ['hero matches contract'],
    mediaType: 'image',
    contract: {
      outputs: [{
        path: 'assets/hero.png', format: 'png', dimensions: { width: 512, height: 512 },
        styleReferences: ['brief.md'], acceptancePoints: ['opaque background'],
      }],
      inputs: [], consumers: ['T-consumer'],
    },
    interfaceIds: ['art:A1:hero'],
    ...overrides,
  };
}

function buildStore(t, tasks) {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-art-plan-'));
  const vs = new VersionedStore(join(dir, 'state.db'));
  vs.initProject('art-proj');
  const draft = vs.createDraft({ createdBy: 'tl' });
  vs.applyTreeOps([
    { op: 'upsertContract', contract: MEDIA_CONTRACT },
    { op: 'upsertTask', task: { id: 'ROOT', taskKind: 'MILESTONE_TASK', title: 'Root', intent: 'Finish', acceptanceCriteria: ['done'], testStrategy: 'review' } },
    ...tasks.map(task => ({ op: 'upsertTask', task })),
  ]);
  t.after(() => { vs.close(); rmSync(dir, { recursive: true, force: true }); });
  return { vs, version: draft.version };
}

const CONSUMER = {
  id: 'T-consumer', taskKind: 'FEATURE_TASK', featureId: 'media', title: 'Integrate hero',
  intent: 'Integrate', parentId: 'ROOT', dependsOn: ['A1'], acceptanceCriteria: ['hero on screen'], testStrategy: 'screenshot review',
};

test('art contract gate accepts a complete ART_TASK and stays dormant without the flag', (t) => {
  const { vs, version } = buildStore(t, [artTaskSpec(), CONSUMER]);
  assert.deepEqual(vs.validateVersion(version, { requireArtContracts: true }), []);
  assert.deepEqual(vs.validateVersion(version), []);
});

test('art contract gate rejects incomplete contracts with named defects', (t) => {
  const cases = [
    [{ mediaType: 'hologram' }, /mediaType must be image, video, or audio/],
    [{ contract: null }, /requires a contract object/],
    [{ contract: { outputs: [], inputs: [], consumers: ['T-consumer'] } }, /outputs must name at least one output/],
    [{ contract: { outputs: [{ format: 'png', dimensions: { width: 1, height: 1 }, acceptancePoints: ['x'] }], inputs: [], consumers: ['T-consumer'] } }, /outputs\[0\]\.path is required/],
    [{ contract: { outputs: [{ path: 'a.png', format: 'png', acceptancePoints: ['x'] }], inputs: [], consumers: ['T-consumer'] } }, /requires dimensions/],
    [{ contract: { outputs: [{ path: 'a.png', format: 'png', dimensions: { width: 1, height: 1 }, acceptancePoints: [] }], inputs: [], consumers: ['T-consumer'] } }, /acceptancePoints must name at least one point/],
    [{ contract: { outputs: [{ path: 'a.png', format: 'png', dimensions: { width: 1, height: 1 }, acceptancePoints: ['x'] }], inputs: [], consumers: [] } }, /consumers must name at least one consuming task/],
    [{ contract: { outputs: [{ path: 'a.png', format: 'png', dimensions: { width: 1, height: 1 }, acceptancePoints: ['x'] }], inputs: [], consumers: ['T-ghost'] } }, /not a task in this version/],
    [{ interfaceIds: [] }, /carried in interfaceIds/],
  ];
  for (const [overrides, pattern] of cases) {
    const { vs, version } = buildStore(t, [artTaskSpec(overrides), CONSUMER]);
    const errors = vs.validateVersion(version, { requireArtContracts: true });
    assert.ok(errors.some(error => pattern.test(error)), `${pattern} not in: ${errors.join('; ')}`);
    // Dormant by default: none of these gate a project that has not opted in.
    assert.deepEqual(vs.validateVersion(version), []);
  }
});

test('art contract gate requires consumers wired with dependsOn and rejects production on ordinary tasks', (t) => {
  const unwired = { ...CONSUMER, dependsOn: [] };
  const { vs, version } = buildStore(t, [artTaskSpec(), unwired]);
  const errors = vs.validateVersion(version, { requireArtContracts: true });
  assert.ok(errors.some(error => /does not depend on this ART_TASK/.test(error)), errors.join('; '));

  const legacy = {
    id: 'T-legacy', taskKind: 'FEATURE_TASK', featureId: 'media', title: 'Legacy art carrier',
    intent: 'Old shape', parentId: 'ROOT', dependsOn: [], acceptanceCriteria: ['assets ready'],
    testStrategy: 'review', art: { required: true, media: ['image'], deliverables: ['x.png'] },
  };
  const second = buildStore(t, [artTaskSpec(), CONSUMER, legacy]);
  const legacyErrors = second.vs.validateVersion(second.version, { requireArtContracts: true });
  assert.ok(legacyErrors.some(error => /belongs in an ART_TASK/.test(error)), legacyErrors.join('; '));
  assert.deepEqual(second.vs.validateVersion(second.version), []);
});

test('audio and video contracts accept duration in place of dimensions', (t) => {
  const audio = artTaskSpec({
    id: 'A2', mediaType: 'audio', interfaceIds: ['art:A1:hero'],
    contract: {
      outputs: [{ path: 'assets/theme.ogg', format: 'ogg', duration: 90, acceptancePoints: ['loops cleanly'] }],
      inputs: [], consumers: ['T-consumer'],
    },
  });
  const consumer2 = { ...CONSUMER, dependsOn: ['A2'] };
  const { vs, version } = buildStore(t, [audio, consumer2]);
  assert.deepEqual(vs.validateVersion(version, { requireArtContracts: true }), []);

  const noDuration = artTaskSpec({
    id: 'A2', mediaType: 'audio', interfaceIds: ['art:A1:hero'],
    contract: {
      outputs: [{ path: 'assets/theme.ogg', format: 'ogg', acceptancePoints: ['loops cleanly'] }],
      inputs: [], consumers: ['T-consumer'],
    },
  });
  const second = buildStore(t, [noDuration, consumer2]);
  const errors = second.vs.validateVersion(second.version, { requireArtContracts: true });
  assert.ok(errors.some(error => /requires a duration for audio output/.test(error)), errors.join('; '));
});

test('promoted ART_TASKs enter delivery at the artist stage', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-art-entry-'));
  const file = join(dir, 'state.db');
  const runtime = new SQLiteV2Store(file);
  runtime.createProject({ id: 'proj', name: 'P' });
  const vs = new VersionedStore(file);
  vs.initProject('proj');
  t.after(() => { vs.close(); runtime.db.close(); rmSync(dir, { recursive: true, force: true }); });
  vs.createDraft({ createdBy: 'tl' });
  const plain = {
    id: 'T-plain', taskKind: 'FEATURE_TASK', featureId: 'media', title: 'Plain', intent: 'Code',
    parentId: 'ROOT', dependsOn: [], acceptanceCriteria: ['works'], testStrategy: 'unit',
  };
  const legacyArt = {
    id: 'T-legacy', taskKind: 'FEATURE_TASK', featureId: 'media', title: 'Legacy', intent: 'Old shape',
    parentId: 'ROOT', dependsOn: [], acceptanceCriteria: ['assets'], testStrategy: 'review',
    art: { required: true, media: ['image'], deliverables: ['x.png'] },
  };
  vs.applyTreeOps([
    { op: 'upsertContract', contract: MEDIA_CONTRACT },
    { op: 'upsertTask', task: { id: 'ROOT', taskKind: 'MILESTONE_TASK', title: 'Root', intent: 'Finish', acceptanceCriteria: ['done'], testStrategy: 'review' } },
    { op: 'upsertTask', task: artTaskSpec() },
    { op: 'upsertTask', task: CONSUMER },
    { op: 'upsertTask', task: plain },
    { op: 'upsertTask', task: legacyArt },
  ]);
  promoteVersionedDraft({ versionedStore: vs, approvedBy: 'pm' });
  const stages = Object.fromEntries(vs.effectiveTasks().map(task => [task.id, task.stage]));
  assert.equal(stages.A1, 'artist');
  assert.equal(stages['T-legacy'], 'artist');
  assert.equal(stages['T-plain'], 'developer');
  assert.equal(stages['T-consumer'], 'developer');
});

test('promotion refuses an incomplete art contract only when the pipeline is enabled', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-art-promo-'));
  const vs = new VersionedStore(join(dir, 'state.db'));
  vs.initProject('art-proj');
  t.after(() => { vs.close(); rmSync(dir, { recursive: true, force: true }); });
  vs.createDraft({ createdBy: 'tl' });
  vs.applyTreeOps([
    { op: 'upsertContract', contract: MEDIA_CONTRACT },
    { op: 'upsertTask', task: { id: 'ROOT', taskKind: 'MILESTONE_TASK', title: 'Root', intent: 'Finish', acceptanceCriteria: ['done'], testStrategy: 'review' } },
    { op: 'upsertTask', task: artTaskSpec({ contract: { outputs: [], inputs: [], consumers: [] } }) },
    { op: 'upsertTask', task: CONSUMER },
  ]);
  assert.throws(
    () => promoteVersionedDraft({ versionedStore: vs, approvedBy: 'pm', artPipelineEnabled: true }),
    /TREE_VALIDATION_FAILED/,
  );
  const landed = promoteVersionedDraft({ versionedStore: vs, approvedBy: 'pm' });
  assert.equal(landed.version, 1);
});

test('TL triage can insert an ART_TASK fix at the artist stage plus a dependent re-verification task', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-art-fix-'));
  const file = join(dir, 'state.db');
  const runtime = new SQLiteV2Store(file);
  runtime.createProject({ id: 'proj', name: 'P', versionedTree: true });
  const seed = new VersionedStore(file);
  seed.initProject('proj');
  const facade = new VersionedTaskStore(runtime);
  t.after(() => { facade.close(); seed.close(); runtime.db.close(); rmSync(dir, { recursive: true, force: true }); });
  seed.createDraft({ createdBy: 'tl' });
  seed.applyTreeOps([
    { op: 'upsertContract', contract: MEDIA_CONTRACT },
    { op: 'upsertTask', task: { id: 'ROOT', taskKind: 'MILESTONE_TASK', title: 'Root', intent: 'Finish', acceptanceCriteria: ['done'], testStrategy: 'review' } },
    { op: 'upsertTask', task: artTaskSpec() },
    { op: 'upsertTask', task: CONSUMER },
  ]);
  promoteVersionedDraft({ versionedStore: seed, approvedBy: 'pm' });

  const issue = runtime.createIssue({ projectId: 'proj', title: 'Hero art wrong palette', description: 'Integrated artifact is defective' });
  const fix = facade.insertTriagedFixTask({
    projectId: 'proj', issueId: issue.id, actor: 'tech_lead',
    task: {
      id: 'fix-art-1', taskKind: 'ART_TASK', title: 'Reproduce hero art', mediaType: 'image',
      contract: artTaskSpec().contract, dependsOn: [],
    },
  });
  assert.equal(fix.stage, 'artist');
  assert.equal(fix.state, 'READY');
  assert.equal(fix.queue, 'issue');

  const reverify = facade.insertTriagedFixTask({
    projectId: 'proj', issueId: issue.id, actor: 'tech_lead',
    task: { id: 'reverify-1', taskKind: 'FEATURE_TASK', title: 'Re-verify hero in situ', dependsOn: ['fix-art-1'] },
  });
  assert.equal(reverify.stage, 'developer');
  assert.deepEqual(reverify.dependsOn, ['fix-art-1']);
  assert.deepEqual(runtime.getIssue(issue.id).assignedTaskIds.sort(), ['fix-art-1', 'reverify-1']);
});

const STUB_STORE = {
  listPlanningRequests: () => [], listTasks: () => [], listAllTasks: () => [],
  listTasksByStates: () => [], listTasksByFlow: () => [], listTasksByScope: () => [],
  listHumanDecisions: () => [],
};

test('planner prompt carries the art rules only when the pipeline is enabled', () => {
  const project = { id: 'P', spec: 'spec', mode: 'NEW' };
  const task = {
    id: 't1', projectId: 'P',
    input: {
      purpose: 'PLANNER_DECOMPOSE',
      requests: [{ id: 'r1', request: { purpose: 'TRIAGE_AND_ASSIGN_ISSUE', issueId: 'i1' }, context: {} }],
    },
  };
  const enabled = plannerPrompt({ store: STUB_STORE, project, artifactRoot: '/tmp', task, artPipelineEnabled: true });
  assert.match(enabled, /ART PIPELINE \(ENABLED FOR THIS PROJECT\)/);
  assert.match(enabled, /ARTIFACT-DEFECT TRIAGE/);
  assert.match(enabled, /re-verification task per affected consumer/);
  const disabled = plannerPrompt({ store: STUB_STORE, project, artifactRoot: '/tmp', task });
  assert.ok(!disabled.includes('ART PIPELINE (ENABLED FOR THIS PROJECT)'));
  assert.ok(!disabled.includes('ARTIFACT-DEFECT TRIAGE'));
});

test('critic prompt carries contract completeness only when the pipeline is enabled', () => {
  const project = { id: 'P', spec: 'spec', mode: 'NEW' };
  const task = { id: 'c1', projectId: 'P', input: { purpose: 'PLANNER_CRITIC' }, history: [] };
  const enabled = criticPrompt({ store: STUB_STORE, project, artifactRoot: '/tmp', task, artPipelineEnabled: true });
  assert.match(enabled, /ART CONTRACTS \(this project runs the art pipeline\)/);
  assert.match(enabled, /contract completeness/);
  const disabled = criticPrompt({ store: STUB_STORE, project, artifactRoot: '/tmp', task });
  assert.ok(!disabled.includes('ART CONTRACTS'));
});

// UX design gate (owner rule, 2026-12-06): a UI project settles its
// UX design outline with the owner before art work is promoted, and
// once the outline is approved every live ART_TASK contract must
// cite it.
function artTaskWithInputs(inputs, styleReferences = ['brief.md']) {
  const spec = artTaskSpec();
  spec.contract = {
    outputs: [{ path: 'assets/hero.png', format: 'png', dimensions: { width: 512, height: 512 }, styleReferences, acceptancePoints: ['opaque background'] }],
    inputs, consumers: ['T-consumer'],
  };
  return spec;
}

test('UX design reference gate: live ART_TASK contracts must cite the approved outline', (t) => {
  const noRef = buildStore(t, [artTaskWithInputs([]), CONSUMER]);
  const errors = noRef.vs.validateVersion(noRef.version, { requireArtContracts: true, requireUxDesignReference: true });
  assert.ok(errors.some(e => e.includes('A1') && e.includes('UX_DESIGN')), errors.join('; '));
  assert.deepEqual(noRef.vs.validateVersion(noRef.version, { requireArtContracts: true }), []);

  const withRef = buildStore(t, [artTaskWithInputs(['.ariad/docs/UX_DESIGN.md']), CONSUMER]);
  assert.deepEqual(withRef.vs.validateVersion(withRef.version, { requireArtContracts: true, requireUxDesignReference: true }), []);

  const viaStyleRefs = buildStore(t, [artTaskWithInputs([], ['.ariad/docs/UX_DESIGN.md']), CONSUMER]);
  assert.deepEqual(viaStyleRefs.vs.validateVersion(viaStyleRefs.version, { requireArtContracts: true, requireUxDesignReference: true }), []);
});

function buildPromotionWorkspace(t, tasks) {
  const dir = mkdtempSync(join(tmpdir(), 'ariad-ux-gate-'));
  const docs = projectDocsRoot(dir);
  fs.mkdirSync(docs, { recursive: true });
  fs.writeFileSync(path.join(docs, 'REQUIREMENTS.md'), '# Requirements\n\nBuild the thing.\n');
  recordRequirementsApproval(dir, { approvedBy: 'human' });
  const vs = new VersionedStore(join(dir, 'state.db'));
  vs.initProject('ux-proj');
  const draft = vs.createDraft({ createdBy: 'tl' });
  vs.applyTreeOps([
    { op: 'upsertContract', contract: MEDIA_CONTRACT },
    { op: 'upsertTask', task: { id: 'ROOT', taskKind: 'MILESTONE_TASK', title: 'Root', intent: 'Finish', acceptanceCriteria: ['done'], testStrategy: 'review' } },
    ...tasks.map(task => ({ op: 'upsertTask', task })),
  ]);
  t.after(() => { vs.close(); rmSync(dir, { recursive: true, force: true }); });
  return { vs, dir, docs };
}

test('promotion of an art draft requires a finalized, approved UX design outline', (t) => {
  const { vs, dir, docs } = buildPromotionWorkspace(t, [artTaskWithInputs(['.ariad/docs/UX_DESIGN.md']), CONSUMER]);
  assert.throws(
    () => promoteVersionedDraft({ versionedStore: vs, workspace: dir, artPipelineEnabled: true }),
    /UX_DESIGN_NOT_FINALIZED/,
  );
  fs.writeFileSync(path.join(docs, 'UX_DESIGN.md'), '# UX Design\n\nStyle.\n');
  assert.throws(
    () => promoteVersionedDraft({ versionedStore: vs, workspace: dir, artPipelineEnabled: true }),
    /UX_DESIGN_NOT_APPROVED/,
  );
  recordUxDesignApproval(dir, { approvedBy: 'human' });
  const result = promoteVersionedDraft({ versionedStore: vs, workspace: dir, artPipelineEnabled: true });
  assert.equal(result.version > 0, true);
});

test('promotion with an approved outline still rejects ART contracts that do not cite it', (t) => {
  const { vs, dir, docs } = buildPromotionWorkspace(t, [artTaskWithInputs([]), CONSUMER]);
  fs.writeFileSync(path.join(docs, 'UX_DESIGN.md'), '# UX Design\n\nStyle.\n');
  recordUxDesignApproval(dir, { approvedBy: 'human' });
  assert.throws(
    () => promoteVersionedDraft({ versionedStore: vs, workspace: dir, artPipelineEnabled: true }),
    /TREE_VALIDATION_FAILED.*UX_DESIGN/,
  );
});
