import test from 'node:test';
import assert from 'node:assert/strict';
import { milestoneResultTransition } from '../src/v2/milestone-result-executor.js';

const task = (stage, extra = {}) => ({ taskKind: 'MILESTONE_TASK', stage, history: [], ...extra });

// Owner model (2026-12-19): developer (own unit tests) -> reviewer
// (feature check status) -> ux_reviewer when declared. No separate
// test_engineer/tester stages.
test('developer passes straight to reviewer; failure cannot pass', () => {
  assert.equal(milestoneResultTransition(task('developer'), { outcome: 'PASS' }).stage, 'reviewer');
  assert.equal(milestoneResultTransition(task('developer'), { outcome: 'NOT_PASS' }).stage, 'developer');
  const history = Array.from({ length: 3 }, () => ({ type: 'ROLE_RESULT', role: 'developer', outcome: 'NOT_PASS' }));
  assert.equal(milestoneResultTransition(task('developer', { history }), { outcome: 'NOT_PASS' }).stage, 'project_debugger');
});

test('reviewer PASS completes; NOT_PASS returns to developer, bounded', () => {
  assert.equal(milestoneResultTransition(task('reviewer'), { outcome: 'PASS' }).state, 'DONE');
  assert.equal(milestoneResultTransition(task('reviewer'), { outcome: 'NOT_PASS' }).stage, 'developer');
  const history = Array.from({ length: 3 }, () => ({ type: 'ROLE_RESULT', role: 'reviewer', outcome: 'NOT_PASS' }));
  assert.equal(milestoneResultTransition(task('reviewer', { history }), { outcome: 'NOT_PASS' }).stage, 'project_debugger');
});

test('reviewer can request optional UX review', () => {
  assert.equal(milestoneResultTransition(task('reviewer', { ux: { required: true } }),
    { outcome: 'PASS' }, { uxReviewEnabled: true }).stage, 'ux_reviewer');
});

test('developer unknown or system outcome escalates immediately', () => {
  for (const outcome of ['SYSTEM_RUNTIME_FAILURE', 'MODEL_CAPABILITY_MISMATCH', 'UNKNOWN']) {
    assert.equal(milestoneResultTransition(task('developer'), { outcome }).stage, 'project_debugger');
  }
});

test('ux rejection returns to the artist first when the task flow includes one (2026-11-14)', () => {
  const artistResult = { type: 'ROLE_RESULT', role: 'artist', outcome: 'PASS' };
  const withArtist = task('ux_reviewer', { history: [artistResult] });
  assert.equal(milestoneResultTransition(withArtist, { outcome: 'NOT_PASS' }).stage, 'artist');
  const artFlag = task('ux_reviewer', { art: { required: true } });
  assert.equal(milestoneResultTransition(artFlag, { outcome: 'NOT_PASS' }).stage, 'artist');
  assert.equal(milestoneResultTransition(task('ux_reviewer'), { outcome: 'NOT_PASS' }).stage, 'developer');
  const history = Array.from({ length: 3 }, () => ({ type: 'ROLE_RESULT', role: 'ux_reviewer', outcome: 'NOT_PASS' }));
  assert.equal(milestoneResultTransition(task('ux_reviewer', { history: [artistResult, ...history] }), { outcome: 'NOT_PASS' }).stage, 'project_debugger');
});
