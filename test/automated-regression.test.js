import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';

import { discoverCiTests, readAutomatedRegression, regressionReportPath, runAutomatedRegression } from '../src/runtime/automated-regression.js';

function initRepo(root) {
  execFileSync('git', ['init', '-q'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root });
}

test('two-level locality discovery selects every leaf CI in the artifact and parent directories', () => {
  const root = mkdtempSync(join(tmpdir(), 'ariad-regression-discovery-'));
  initRepo(root);
  mkdirSync(join(root, 'scripts', 'policies', '__tests__'), { recursive: true });
  mkdirSync(join(root, 'scripts', '__tests__'), { recursive: true });
  mkdirSync(join(root, '__tests__'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'policies', 'retreat_policy.gd'), 'extends RefCounted\n');
  writeFileSync(join(root, 'scripts', 'policies', '__tests__', 'retreat_policy__test.gd'), '# leaf\n');
  writeFileSync(join(root, 'scripts', 'policies', '__tests__', 'sibling__test.gd'), '# sibling\n');
  writeFileSync(join(root, 'scripts', '__tests__', 'policies__test.gd'), '# folder\n');
  writeFileSync(join(root, '__tests__', 'scripts__test.gd'), '# too broad\n');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
  writeFileSync(join(root, 'scripts', 'policies', 'retreat_policy.gd'), 'extends RefCounted\n# changed\n');

  const found = discoverCiTests({ workspace: root });
  assert.deepEqual(found.artifacts, ['scripts/policies/retreat_policy.gd']);
  // Own directory AND parent directory, in full: the sibling leaf CI is
  // selected alongside the name-derived leaf and folder tests. The
  // grandparent directory (root __tests__) stays out of scope.
  assert.deepEqual(found.tests, [
    'scripts/policies/__tests__/retreat_policy__test.gd',
    'scripts/__tests__/policies__test.gd',
    'scripts/policies/__tests__/sibling__test.gd',
  ]);
  assert.deepEqual(found.coverageGaps, []);
});

test('locality discovery selects a sibling leaf CI from the artifact own directory', () => {
  const root = mkdtempSync(join(tmpdir(), 'ariad-regression-sibling-'));
  initRepo(root);
  mkdirSync(join(root, 'data', 'maps', '__tests__'), { recursive: true });
  mkdirSync(join(root, '__tests__'), { recursive: true });
  writeFileSync(join(root, 'data', 'maps', 'ch06.json'), '{}\n');
  writeFileSync(join(root, 'data', 'maps', '__tests__', 'ch05__test.gd'), '# sibling\n');
  writeFileSync(join(root, '__tests__', 'data__test.gd'), '# broad\n');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
  writeFileSync(join(root, 'data', 'maps', 'ch06.json'), '{"changed":true}\n');

  const found = discoverCiTests({ workspace: root });
  assert.deepEqual(found.tests, ['data/maps/__tests__/ch05__test.gd']);
  assert.deepEqual(found.coverageGaps, []);
});

test('locality discovery reports a coverage gap when neither locality directory has leaf CIs', () => {
  const root = mkdtempSync(join(tmpdir(), 'ariad-regression-gap-'));
  initRepo(root);
  mkdirSync(join(root, 'data', 'maps'), { recursive: true });
  writeFileSync(join(root, 'data', 'maps', 'ch06.json'), '{}\n');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
  writeFileSync(join(root, 'data', 'maps', 'ch06.json'), '{"changed":true}\n');

  const found = discoverCiTests({ workspace: root });
  assert.deepEqual(found.tests, []);
  assert.deepEqual(found.coverageGaps, ['data/maps/ch06.json']);
});

test('project-pinned cross-directory guards merge into selection and missing pins are reported', () => {
  const root = mkdtempSync(join(tmpdir(), 'ariad-regression-pins-'));
  mkdirSync(join(root, 'assets', 'art', 'manifest'), { recursive: true });
  mkdirSync(join(root, 'scripts', 'battle', '__tests__'), { recursive: true });
  mkdirSync(join(root, '.ariad'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'battle', '__tests__', 'props_guard__test.gd'), '# guard\n');
  writeFileSync(join(root, '.ariad', 'regression-pins.json'), JSON.stringify({
    pins: {
      'assets/art/manifest/props.json': [
        'scripts/battle/__tests__/props_guard__test.gd',
        'scripts/battle/__tests__/missing__test.gd',
      ],
    },
  }));

  const found = discoverCiTests({ workspace: root, changedFiles: ['assets/art/manifest/props.json'] });
  assert.deepEqual(found.tests, ['scripts/battle/__tests__/props_guard__test.gd']);
  assert.deepEqual(found.coverageGaps, []);
  assert.deepEqual(found.byArtifact[0].pinsMissing, ['scripts/battle/__tests__/missing__test.gd']);
});

test('runner persists two-level CI report', () => {
  const root = mkdtempSync(join(tmpdir(), 'ariad-regression-run-'));
  const artifacts = join(root, '.ariad', 'artifacts');
  initRepo(root);
  mkdirSync(join(root, 'scripts', 'policies', '__tests__'), { recursive: true });
  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'policies', 'retreat_policy.gd'), 'extends RefCounted\n');
  writeFileSync(join(root, 'scripts', 'policies', '__tests__', 'retreat_policy__test.gd'), '# fixture\n');
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
  writeFileSync(join(root, 'scripts', 'policies', 'retreat_policy.gd'), 'extends RefCounted\n# changed\n');
  symlinkSync('/bin/true', join(root, 'bin', 'godot'));

  const priorPath = process.env.PATH;
  process.env.PATH = `${join(root, 'bin')}:${priorPath}`;
  try {
    const report = runAutomatedRegression({
      workspace: root,
      artifactRoot: artifacts,
      task: { id: 'focus-task', verification: [] },
      timeoutMs: 5000,
    });
    assert.equal(report.summary.status, 'PASS');
    assert.equal(report.summary.discovered, 1);
    assert.equal(report.tests[0].test, 'scripts/policies/__tests__/retreat_policy__test.gd');
    assert.equal(readAutomatedRegression(artifacts, 'focus-task').summary.passed, 1);
    assert.equal(JSON.parse(readFileSync(regressionReportPath(artifacts, 'focus-task'), 'utf8')).schema, 'ariad-automated-regression-v2');
  } finally {
    process.env.PATH = priorPath;
  }
});

test('runner records env-skips as SKIP, not PASS or FAIL', () => {
  const root = mkdtempSync(join(tmpdir(), 'ariad-regression-skip-'));
  const artifacts = join(root, '.ariad', 'artifacts');
  initRepo(root);
  mkdirSync(join(root, 'scripts', 'policies', '__tests__'), { recursive: true });
  mkdirSync(join(root, 'bin'), { recursive: true });
  writeFileSync(join(root, 'scripts', 'policies', 'retreat_policy.gd'), 'extends RefCounted\n');
  for (const name of ['pass__test.gd', 'skip2__test.gd', 'skip0__test.gd', 'fail__test.gd']) {
    writeFileSync(join(root, 'scripts', 'policies', '__tests__', name), '# fixture\n');
  }
  execFileSync('git', ['add', '.'], { cwd: root });
  execFileSync('git', ['commit', '-qm', 'base'], { cwd: root });
  writeFileSync(join(root, 'scripts', 'policies', 'retreat_policy.gd'), 'extends RefCounted\n# changed\n');
  writeFileSync(join(root, 'bin', 'godot'), [
    '#!/bin/sh',
    'case "$*" in',
    '  *skip2*) echo "THING_ENV missing prerequisite"; exit 2 ;;',
    '  *skip0*) echo "THING_SKIP (ENV) missing prerequisite"; exit 0 ;;',
    '  *fail*) echo "boom"; exit 1 ;;',
    '  *) echo "ok"; exit 0 ;;',
    'esac',
    '',
  ].join('\n'), { mode: 0o755 });

  const priorPath = process.env.PATH;
  process.env.PATH = `${join(root, 'bin')}:${priorPath}`;
  try {
    const report = runAutomatedRegression({
      workspace: root,
      artifactRoot: artifacts,
      task: { id: 'skip-task', verification: [] },
      timeoutMs: 5000,
    });
    const byTest = Object.fromEntries(report.tests.map(item => [item.test.split('/').pop(), item]));
    assert.equal(byTest['pass__test.gd'].status, 'PASS');
    assert.equal(byTest['skip2__test.gd'].status, 'SKIP');
    assert.equal(byTest['skip2__test.gd'].exitCode, 2);
    assert.equal(byTest['skip0__test.gd'].status, 'SKIP');
    assert.equal(byTest['fail__test.gd'].status, 'FAIL');
    assert.equal(report.summary.passed, 1);
    assert.equal(report.summary.failed, 1);
    assert.equal(report.summary.skipped, 2);
    assert.equal(report.summary.status, 'FAIL');
  } finally {
    process.env.PATH = priorPath;
  }
});
